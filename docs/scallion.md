# Scallion (c0mpute network)

**Status:** routes through c0mpute's experimental Scallion client when switched on; fails closed (helper 3.6.1)
**Owner:** desktop (`apps/desktop`)
**Scope:** an honest switch for c0mpute's relay network. **Experimental, unreviewed, not anonymity.**

---

## What it is

Scallion is the onion-style relay network being built on
[c0mpute](https://c0mpute.com): signed relay descriptors, a three-hop telescoped
handshake, and a stream layer with an exit policy, carried over the c0mpute
libp2p network. It is not Tor and has none of Tor's review history.

## What TronBrowser does with it today

c0mpute's doctor still says the client is not production ready, and it will
keep saying so until an independent review:

```
$ c0mpute scallion doctor --mode native --json
{"mode":"native","ready":false,"blockers":[...],"built_experimental":[...],"production_ready":false}
```

But the CLI ships an **experimental loopback SOCKS5 client**,
`c0mpute scallion start` (three-hop circuits, names resolved at the exit, no
direct fallback). Since helper 3.6.0 TronBrowser uses it when you switch
Scallion on. The setting is still **off by default** and **fails closed**:

| State | What Settings and the sidebar say | Toggle |
| --- | --- | --- |
| c0mpute CLI not found | "Not installed", with an **Install** button | disabled |
| Installed, CLI too old for `scallion start`, doctor not ready | "Scallion client not ready: *blockers*. TronBrowser traffic is NOT going through Scallion." | disabled |
| Installed, CLI has `scallion start` (today) | "Experimental Scallion client available", the doctor's caveats listed. Off until switched on. | enabled |
| Switched on, circuit opened and verified | "On: routed through Scallion (experimental client)" | enabled |
| Switched on, no three-hop path | "found no working three-hop path ... stayed on normal browsing" | enabled |
| Doctor ready + loopback `socks` that accepts connections (future) | "Scallion client ready". Off until switched on. | enabled |

A path needs at least three relays that **carry** traffic
(`c0mpute scallion carry on`), on three different networks (no two in one
IPv4 /16 or declared family), one of them an exit for port 443. The
Profullstack fleet carries, and every fleet node is an exit for 80/443
(2026-12-12: nine nodes on five networks), so a path exists; with fewer
carriers the switch refuses with `no-path`.

Where it lives:

- **Settings** (the options page) has the full **Scallion (c0mpute network)**
  section: state, the doctor's blockers, Install, the switch, and the installer
  output tail.
- The **AI sidebar** has a **🌱 Scallion** button next to 🧅 Tor and 🤘 Pit. It is
  greyed out while Scallion cannot route; clicking it shows the plain status and
  a link to Settings.

## Back end: the network helper

The same loopback helper that runs Tor and the pit resolver
(`apps/desktop/launcher/tron-tor-helper`, `127.0.0.1:9061`) serves:

| Route | Does |
| --- | --- |
| `GET /scallion/status` | `{installed, path, version, doctor, ready, socks, routing, error, install}` |
| `POST /scallion/install` | Installs the c0mpute **CLI only** (see below), waits up to 240 s, returns the status with `install: {running, exitCode, tail, error}` |
| `POST /scallion/start` | 200 `{started: true, routing: true, socks, host, port}` only when allowed; otherwise 409 `{started: false, error, blockers}` |
| `POST /scallion/stop` | `{stopped: true, routing: false}` |

Same rules as the other routes: literal `127.0.0.1` Host, no web origins, POST
for anything that changes state.

**Finding the CLI:** `TRON_C0MPUTE_BIN` if set, else `c0mpute` on `PATH`, then
`~/.local/bin/c0mpute`, `$C0MPUTE_HOME/bin/c0mpute` and `~/.c0mpute/bin/c0mpute`
(where the c0mpute installer puts it; the launcher's `PATH` often lacks it).
Every call sets `C0MPUTE_NO_AUTO_UPDATE=1`, so checking status never upgrades
the CLI.

**Install** runs only on an explicit click:

```
curl -fsSL https://c0mpute.com/install.sh | sh -s -- --minimal --no-start --no-exec
```

`--minimal` skips CoinPay, Infernet, transcode, the TUI and ThreatCrush.
`--no-start` matters: without it the c0mpute installer enables and starts the
worker service even with `--minimal`. `--no-exec` stops it from exec'ing a new
shell. The helper downloads the script to a file first (a failed download is a
failed install, not half a script), runs it with no stdin and in a new session
(no terminal, so it asks nothing and any `sudo` fails fast), and keeps the last
40 lines of output. Not offered on Windows.

**Start** (`POST /scallion/start`) clears routing in one of two ways:

1. **Doctor ready** (future): `c0mpute scallion doctor --mode native --json`
   says `"ready": true` and carries `"socks": "127.0.0.1:PORT"` (also
   `localhost:PORT` or `[::1]:PORT`; any non-loopback host is ignored) and
   something accepts a TCP connection there.
2. **Experimental client** (today): the CLI answers `scallion start --help`.
   The helper runs `c0mpute scallion start --bind 127.0.0.1 --port 9111`
   (`TRON_SCALLION_SOCKS_PORT`) in its own session, logging to
   `~/.tronbrowser/tor/scallion-client.log`, and sends a real SOCKS5 CONNECT by
   name to `my.ip.pit.world:443` through it, retrying for up to 75 s
   (`TRON_SCALLION_START_BUDGET`) while the client learns the relay directory.
   Reply 0 means a three-hop circuit opened and the exit reached the host: only
   then is routing cleared. The response carries the client's relay counts
   (`relays_known`, `relays_carrying`, `exits_known`).

Otherwise it refuses with the reason (`not-installed`, `doctor-unavailable: …`,
`not-ready`, `no-socks`, `socks-unreachable`, `no-path`, `client-exited`,
`port-in-use`) and the doctor's `blockers`, and kills any client it started.
`POST /scallion/stop`, helper shutdown and a refused start all stop the client,
with SIGINT first: it is the client's clean stop and removes its "running"
record, while SIGTERM kills it at once and leaves that record behind, after
which `scallion start` refuses ("already running"). Before starting, the helper
clears such a stale record with `c0mpute scallion stop`, only if its pid is dead.
`GET /scallion/status` never starts one.

## Routing in the extension

When the helper clears it, the background routes exactly like the 🧅 Tor
toggle: `chrome.proxy` `fixed_servers` SOCKS5 to that endpoint (loopback
bypassed), plus the WebRTC guard (`disable_non_proxied_udp`). It then fetches
`https://my.ip.pit.world/?format=json` through the proxy; if that fails it puts
the proxy back to `system`, tells the helper to stop, and reports
`verify-failed`. It never leaves a dead proxy behind.

**Exclusive with Tor and the pit**, the same way those two are with each other:

- Tor on: refuses Scallion (`tor-on`); turning Tor on takes Scallion down first.
- Scallion on: turns the pit off first; turning the pit on refuses (`scallion-on`),
  because the pit's PAC asks the system resolver about every host, which would
  leak lookups outside the proxy.

Like the other toggles it is off again on every fresh browser start; a service
worker restart mid-session re-applies the proxy only if the helper still has
routing cleared and the doctor still says ready.

## The contract for the c0mpute side

`c0mpute scallion start [--bind 127.0.0.1] [--port N]` is the experimental
client the helper runs today; `c0mpute scallion status --json` gives its
`socks_client` counters. A production-ready client can also turn this on
without a TronBrowser release by:

1. running a local SOCKS5 server (CONNECT, domain names resolved by the client
   inside Scallion) on a loopback port, and
2. making `c0mpute scallion doctor --mode native --json` print `"ready": true`
   and `"socks": "127.0.0.1:PORT"` while it is up.

Exit code and stray log lines do not matter: the helper parses the outermost
JSON object from stdout (then stderr).

## What this is NOT

- **Not anonymity.** Scallion has had no independent security review, and its
  multi-host and leak tests ran only on one operator's hosts; today every exit
  is run by Profullstack. Never rely on it for safety. For
  that, use [Tor Browser](https://www.torproject.org/).
- **Not a relay.** TronBrowser only ever acts as a client here; installing the
  CLI with these flags starts no worker and carries nobody else's traffic.

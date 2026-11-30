# tron-headless

TronBrowser's engine (portable ungoogled-chromium, the same pinned build the
launcher bundles and the MCP relay runs) headless in a container, with the
Chrome DevTools Protocol published on port 9222. c0mpute browser nodes run it
for distributed browsing.

```
docker run --rm --cap-drop ALL --security-opt no-new-privileges \
  --shm-size 1g --memory 2g -p 127.0.0.1:9222:9222 \
  ghcr.io/profullstack/tron-headless:latest
curl -s http://127.0.0.1:9222/json/version
```

Image: `ghcr.io/profullstack/tron-headless`, tags `vX.Y.Z` (each TronBrowser
release) and `latest`, `linux/amd64`. Built and pushed by
`.github/workflows/tron-headless.yml` on `v*` tags (and by hand via
workflow_dispatch); every PR that touches this directory builds it and runs the
smoke test below.

## Contract

| | |
| --- | --- |
| Base | `debian:bookworm-slim`, pinned by digest |
| Engine | ungoogled-chromium portable Linux `152.0.7977.82-1` at `/opt/ungoogled-chromium/chrome`, tarball sha256-verified at build |
| Fonts | Liberation, DejaVu, Noto Color Emoji, Noto CJK |
| User | `1000:1000` (`tron`), `HOME=/home/tron` (writable), profile at `$HOME/profile` |
| Entrypoint | `tini -g -- /usr/local/bin/tron-headless` |
| CMD | `sleep infinity` (replace it with your own; see Lifecycle) |
| Port | `9222`: CDP, socat to Chromium's `127.0.0.1:9223` |

Chromium is started with:

```
--headless=new --remote-debugging-address=127.0.0.1 --remote-debugging-port=9223
--user-data-dir=$HOME/profile --window-size=${TRON_WINDOW:-1280,800}
--no-first-run --no-default-browser-check --disable-background-networking
--disable-sync --disable-component-update --disable-gpu --mute-audio --no-sandbox
[--proxy-server=$TRON_PROXY]   (only when TRON_PROXY is set)
about:blank                    (so one page target exists)
```

`--no-sandbox` is deliberate: the container runs as uid 1000 with
`--cap-drop ALL` and `no-new-privileges`, so Chromium cannot set up the user
namespaces its own sandbox needs. The container is the sandbox.

### Env

| Var | Default | Effect |
| --- | --- | --- |
| `TRON_WINDOW` | `1280,800` | `--window-size` (new headless reserves some of it for browser UI; set the page size with `Emulation.setDeviceMetricsOverride` if you need exact pixels) |
| `TRON_PROXY` | unset | `--proxy-server` value, e.g. `socks5://10.0.0.2:1080` |

### Lifecycle

The entrypoint starts Chromium, waits for its DevTools port, starts socat, then
runs the CMD in the foreground. **Whichever of Chromium, socat or the CMD exits
first ends the container**, with that process's exit status; the others get
SIGTERM, then SIGKILL after 5 s. `docker stop` exits 143. So a node can bound a
session with a CMD that loops until an expiry file passes.

### Connecting

`GET http://<published host:port>/json/version` returns
`webSocketDebuggerUrl` built from the request's `Host` header, so it points at
the published address. Chromium refuses DevTools requests whose `Host` is not
an IP address or `localhost`, so connect by IP (as the published port does),
not by a container DNS name. Then over that WebSocket: `Target.getTargets`,
`Target.attachToTarget {flatten: true}`, and `Page.*` on the session.

## Smoke test

```
docker build -t tron-headless docker/tron-headless
docker run -d --name th --cap-drop ALL --security-opt no-new-privileges \
  --shm-size 1g --memory 2g -p 127.0.0.1:9222:9222 tron-headless
node docker/tron-headless/smoke.mjs http://127.0.0.1:9222 shot.png   # Node 22+
```

It polls `/json/version`, attaches to the page, navigates to a `data:` URL,
reads `document.title`, takes a screencast frame and a PNG screenshot, and exits
non-zero if any step is missing.

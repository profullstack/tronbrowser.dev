# tron-headless

TronBrowser as users get it, in a container, with the Chrome DevTools Protocol
published on port 9222. c0mpute browser nodes rent it out as remote TronBrowser
sessions (distributed browsing).

It is not a bare Chromium. The image runs the release launcher
(`apps/desktop/launcher/tronbrowser`) from the same tree `build-release.sh`
stages into `tronbrowser-linux-x64.tar.gz`, so a session gets:

- the bundled extensions loaded with `--load-extension`: the **TronBrowser**
  extension (AI sidebar, New Tab page, CoinPay login, Tor/Pit/Scallion toggles,
  w3bs:// and tel:/sms: links), **MarkSyncr** and **CoinPay Wallet** when the
  build could fetch them (`extensions/marksyncr`, `extensions/coinpay-wallet`);
- the launcher's profile defaults: pit.world as the default search engine,
  New Tab on startup, its feature flags and privacy switches;
- TronBrowser's pinned engine, ungoogled-chromium portable Linux
  `152.0.7977.82-1` (the one `install.sh ensure_engine` installs).

```
docker run --rm --cap-drop ALL --security-opt no-new-privileges \
  --shm-size 1g --memory 2g --cpus 1 --pids-limit 1024 \
  -p 127.0.0.1:9222:9222 ghcr.io/profullstack/tron-headless:latest
curl -s http://127.0.0.1:9222/json/version
```

Image: `ghcr.io/profullstack/tron-headless`, tags `vX.Y.Z` (each TronBrowser
release) and `latest`, `linux/amd64`. Built and pushed by
`.github/workflows/tron-headless.yml` on `v*` tags (and by hand via
workflow_dispatch); every PR that touches this directory, the launcher, the
extensions or `build-release.sh` builds it and runs the smoke test below.

## Which TronBrowser is this

| Where | What |
| --- | --- |
| `GET /json/version` → `User-Agent` | Chrome's UA for the engine plus ` TronBrowser/X.Y.Z` (also `navigator.userAgent`) |
| Image labels | `org.opencontainers.image.version`, `dev.tronbrowser.version`, `dev.tronbrowser.engine` |
| Files | `/etc/tronbrowser-version`, `/opt/tronbrowser/VERSION` |
| The extension | `chrome.runtime.getManifest()` on the New Tab page: `name: "TronBrowser"`, `version: "X.Y.Z"` |

`/json/version` → `Browser` stays `Chrome/152.…`: that string is compiled into
the engine.

## Contract

| | |
| --- | --- |
| Base | `debian:bookworm-slim`, pinned by digest |
| Engine | `/opt/ungoogled-chromium/chrome` (on PATH as `ungoogled-chromium`), tarball sha256-verified at build |
| TronBrowser | release tree at `/opt/tronbrowser` (launcher, helpers, `extensions/`), `tronbrowser` on PATH |
| Display | Xvfb `:99`, screen = `TRON_WINDOW` |
| Fonts | Liberation, DejaVu, Noto Color Emoji, Noto CJK |
| User | `1000:1000` (`tron`), `HOME=/home/tron` (writable), profile at `$HOME/.tronbrowser` (the launcher's default) |
| Entrypoint | `tini -g -- /usr/local/bin/tron-headless` |
| CMD | `sleep infinity` (replace it with your own; see Lifecycle) |
| Port | `9222`: CDP, socat to the browser's `127.0.0.1:9223` |
| Runs under | `--cap-drop ALL --security-opt no-new-privileges --shm-size 1g --memory 2g --cpus 1 --pids-limit 1024` |

The entrypoint runs `/opt/tronbrowser/tronbrowser` with
`TRON_AUTOMATION_PORT=9223`, `TRONBROWSER_GPU=off`,
`TRONBROWSER_NO_EXT_UPDATE=1` (the image runs exactly its release's
extensions; the desktop launcher would fetch newer ones from the store for the
next launch, and a container has no next launch) and these extra switches:

```
--remote-debugging-address=127.0.0.1 --window-size=${TRON_WINDOW:-1280,800}
--window-position=0,0 --mute-audio --disable-component-update
--password-store=basic --no-sandbox --user-agent=<Chrome UA> TronBrowser/X.Y.Z
[--proxy-server=$TRON_PROXY]   (only when TRON_PROXY is set)
```

`--no-sandbox` is deliberate: the container runs as uid 1000 with
`--cap-drop ALL` and `no-new-privileges`, so Chromium cannot set up the user
namespaces its own sandbox needs. The container is the sandbox.

Not in the image: the automation runtime (`sdk/`, for `tron snapshot|run|mcp`;
the browser is driven over CDP instead) and the Moshpit root CA that
`install.sh` adds (https on Moshpit names warns here).

### Env

| Var | Default | Effect |
| --- | --- | --- |
| `TRON_WINDOW` | `1280,800` | browser window and Xvfb screen size. The page area is smaller by the toolbar; set exact page pixels with `Emulation.setDeviceMetricsOverride` |
| `TRON_PROXY` | unset | `--proxy-server` value, e.g. `socks5://10.0.0.2:1080` |
| `TRON_USER_AGENT` | unset | unset: Chrome UA + ` TronBrowser/X.Y.Z`; empty: the engine's own UA; otherwise used as is |
| `TRON_DISPLAY` | `xvfb` | `headless` runs the launcher's `TRON_AUTOMATION_HEADLESS` (`--headless=new`) instead; see below |
| `TRON_EXTENSIONS` | unset | comma-separated TronBrowser store slugs to add for this container, e.g. `threatcrush,b1dz-sync`; see Extensions |
| `TRON_EXTENSIONS_OFF` | unset | comma-separated bundled extensions to switch off: `marksyncr`, `coinpay-wallet` (alias `coinpay`); `ai-sidebar` (TronBrowser itself) always stays on |
| `TRONBROWSER_STORE` | `https://tronbrowser.dev` | the store `TRON_EXTENSIONS` fetches from |

### Extensions

Bundled in the image under `/opt/tronbrowser/extensions/`, each loaded with
`--load-extension`:

| Dir | Extension | Source |
| --- | --- | --- |
| `ai-sidebar` | TronBrowser (New Tab, AI sidebar, toggles) | this repo |
| `marksyncr` | MarkSyncr | its GitHub release, else the Chrome Web Store (`build-release.sh`) |
| `coinpay-wallet` | CoinPay Portal Wallet | the store's `coinpay-wallet` `.version.bundleUrl`, at image build (Dockerfile) |

The MarkSyncr and CoinPay Wallet fetches are non-fatal: a build that cannot
reach them ships without them. A dir name is the extension's store slug.

Before the launcher starts, the entrypoint applies two per-container switches
(`/usr/local/share/tron-headless-extensions.py`):

- `TRON_EXTENSIONS_OFF` removes those dirs first.
- `TRON_EXTENSIONS` adds store extensions. Each slug must match
  `^[a-z0-9][a-z0-9-]{0,63}$`; at most 12 are taken; slugs already bundled or
  also listed in `TRON_EXTENSIONS_OFF` are skipped. For each,
  `GET $TRONBROWSER_STORE/api/store/extensions/<slug>`, download
  `.version.bundleUrl` (zip) or else `.installUrl` (crx, header stripped),
  20 s and 30 MB per download, 90 s for all of them, and unpack the folder
  holding `manifest.json` to `extensions/<slug>/`, owned by 1000. Every
  request and redirect must go to a public address over http(s), so a store
  record cannot reach the node's loopback, LAN or metadata endpoint.

Any failure is one `tron-headless: extensions: ...` line in the container log
and the browser starts anyway. Store fetches happen at every container start
(add a few seconds per extension) and only then: `TRONBROWSER_NO_EXT_UPDATE=1`
stays set, so the launcher's background updater does not run.

### Why Xvfb, and what the screencast shows

The browser runs headful on a virtual X display, the same browser a desktop
user runs, rather than `--headless=new`. Headless works for the extensions,
but it reports itself as `HeadlessChrome` in the user agent (which sites
block and which is not what TronBrowser sends), and it has no browser window
for the toolbar, side panel or extension popups to live in. Under Xvfb the
whole browser exists; `TRON_DISPLAY=headless` is kept as a fallback.

Either way, `Page.startScreencast` and `Page.captureScreenshot` capture **page
content only**: the tab strip, address bar, extension buttons and the AI side
panel are browser UI, not part of any page, so they never appear in the
stream. What does show is everything rendered in tabs, including TronBrowser's
own New Tab page.

### Startup and the first tab

Before CDP is published, `settle.py` waits for the extensions' service workers,
opens `chrome://newtab/` (TronBrowser's New Tab page,
`chrome-extension://<id>/newtab.html`) with `Target.createTarget`, requires it to
answer `Page.enable` and `Runtime.evaluate` (replacing it if not), and closes
every other page. So a node connecting to `:9222` finds **exactly one page
target, already proven responsive**. (The v3.21.0 image exposed Chromium's own
startup `about:blank`, which on some hosts attached but never answered
`Page.enable`.) If no responsive tab appears, the container exits non-zero.

### Lifecycle

The entrypoint starts Xvfb and TronBrowser, waits for DevTools, runs the
startup check, starts socat, then runs the CMD in the foreground. **Whichever
of the browser, socat or the CMD exits first ends the container**, with that
process's exit status; the others get SIGTERM, then SIGKILL after 5 s.
`docker stop` exits 143. So a node can bound a session with a CMD that loops
until an expiry file passes.

### Connecting

`GET http://<published host:port>/json/version` returns
`webSocketDebuggerUrl` built from the request's `Host` header, so it points at
the published address. Chromium refuses DevTools requests whose `Host` is not
an IP address or `localhost`, so connect by IP (as the published port does),
not by a container DNS name. Then over that WebSocket: `Target.getTargets`,
`Target.attachToTarget {flatten: true}`, and `Page.*` on the session.
`Target.getTargets` also lists the extensions' `service_worker` targets
(`chrome-extension://…/background.js`); MV3 workers stop when idle, so they can
come and go.

## Build and smoke test

From the repo root (the release tree is staged from this checkout):

```
docker build -f docker/tron-headless/Dockerfile --build-arg TRON_VERSION=3.23.0 -t tron-headless .
docker run -d --name th --cap-drop ALL --security-opt no-new-privileges \
  --shm-size 1g --memory 2g --cpus 1 --pids-limit 1024 -p 127.0.0.1:9222:9222 tron-headless
node docker/tron-headless/smoke.mjs http://127.0.0.1:9222 --version 3.23.0 --out shot.png   # Node 22+
```

`TRON_VERSION` must be dotted numbers (it becomes the extension's manifest
version); pull request builds use `0.0.0`. The smoke test checks the UA names
TronBrowser, attaches to the initial page and gets a `Page.enable` answer, that
it is TronBrowser's New Tab page and its extension (manifest name and version,
service worker target), that `Target.createTarget chrome://newtab/` lands there
too, that `https://example.com` renders "Example Domain", a screencast frame and
a PNG screenshot, and that a CDP mouse click and a mouse wheel each move
`scrollY` on a tall page. `--quick` stops after the first-tab check; CI runs it
on 10 fresh containers in a row.

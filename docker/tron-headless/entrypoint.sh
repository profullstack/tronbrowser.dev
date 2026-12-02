#!/bin/bash
# tron-headless entrypoint: TronBrowser (the release launcher at
# /opt/tronbrowser/tronbrowser, so its extensions and profile defaults apply)
# with CDP on 127.0.0.1:9223, a startup check that leaves one responsive tab,
# socat publishing CDP on 0.0.0.0:9222, then the container CMD in the
# foreground. Whichever of browser, socat or the CMD exits first ends the
# container (the c0mpute node's CMD loops until an expiry file passes).
#
# Env:
#   TRON_WINDOW      window size, default 1280,800
#   TRON_PROXY       passed to --proxy-server when set (e.g. socks5://10.0.0.2:1080)
#   TRON_DISPLAY     xvfb (default) or headless; see README "Why Xvfb"
#   TRON_USER_AGENT  unset: Chrome's UA plus " TronBrowser/<version>";
#                    empty: the engine's own UA; anything else: used as is
#   TRON_EXTENSIONS      comma-separated TronBrowser store slugs to add for this
#                        container (fetched from $TRONBROWSER_STORE, default
#                        https://tronbrowser.dev); failures are logged and skipped
#   TRON_EXTENSIONS_OFF  comma-separated bundled extensions to switch off
#                        (marksyncr, coinpay-wallet)
set -euo pipefail

: "${HOME:=/home/tron}"
VERSION="${TRON_VERSION:-$(cat /etc/tronbrowser-version 2>/dev/null || echo unknown)}"
ENGINE="${TRON_ENGINE_VERSION:-$(cat /opt/ungoogled-chromium/VERSION 2>/dev/null || echo 0)}"
MODE="${TRON_DISPLAY:-xvfb}"
WINDOW="${TRON_WINDOW:-1280,800}"
case "$WINDOW" in
  [0-9]*,[0-9]*) ;;
  *) echo "tron-headless: TRON_WINDOW must be W,H (got '$WINDOW')" >&2; exit 2 ;;
esac

if [ -z "${TRON_USER_AGENT+x}" ]; then
  # Chrome's reduced UA for this engine major, which is what the desktop build
  # sends, with the release appended so CDP (/json/version "User-Agent") and
  # pages can tell which TronBrowser this is.
  TRON_USER_AGENT="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ENGINE%%.*}.0.0.0 Safari/537.36 TronBrowser/${VERSION}"
fi

# The launcher's knobs (apps/desktop/launcher/tronbrowser): CDP on loopback
# 9223; GPU off (there is none); no background extension update from the store,
# so the image runs exactly the extensions of its release; Chromium's stderr to
# the container log instead of $DATA/tron.log.
export TRON_AUTOMATION_PORT=9223
export TRONBROWSER_GPU=off
export TRONBROWSER_NO_EXT_UPDATE=1
export TRONBROWSER_VERBOSE=1
if [ "$MODE" = headless ]; then export TRON_AUTOMATION_HEADLESS=1; fi

args=(
  --remote-debugging-address=127.0.0.1
  --window-size="$WINDOW"
  --window-position=0,0
  --mute-audio
  --disable-component-update
  --password-store=basic
  # The container is the sandbox: it runs as uid 1000 with --cap-drop ALL and
  # no-new-privileges, so Chromium cannot create the user namespaces its own
  # sandbox needs. Isolation comes from the container boundary instead.
  --no-sandbox
)
if [ -n "$TRON_USER_AGENT" ]; then args+=(--user-agent="$TRON_USER_AGENT"); fi
if [ -n "${TRON_PROXY:-}" ]; then args+=(--proxy-server="$TRON_PROXY"); fi

pids=()
cleanup() {
  trap - TERM INT EXIT
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  # Give them 5 s to go, then SIGKILL whatever is left.
  for _ in $(seq 1 50); do
    alive=0
    for p in "${pids[@]}"; do kill -0 "$p" 2>/dev/null && alive=1; done
    [ "$alive" -eq 0 ] && break
    sleep 0.1
  done
  for p in "${pids[@]}"; do kill -KILL "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
}
trap 'cleanup; exit 143' TERM
trap 'cleanup; exit 130' INT
trap cleanup EXIT

if [ "$MODE" = xvfb ]; then
  export DISPLAY=:99
  Xvfb :99 -screen 0 "${WINDOW%,*}x${WINDOW#*,}x24" -nolisten tcp -dpi 96 >/dev/null 2>&1 &
  xvfb_pid=$!
  pids+=("$xvfb_pid")
  for _ in $(seq 1 100); do
    [ -S /tmp/.X11-unix/X99 ] && break
    kill -0 "$xvfb_pid" 2>/dev/null || { echo "tron-headless: Xvfb failed to start" >&2; exit 1; }
    sleep 0.1
  done
elif [ "$MODE" != headless ]; then
  echo "tron-headless: TRON_DISPLAY must be xvfb or headless (got '$MODE')" >&2
  exit 2
fi

# Per-container extension switches, before the launcher builds its
# --load-extension list from /opt/tronbrowser/extensions. Never fatal: the
# helper logs one line per failure and the browser starts regardless.
if [ -n "${TRON_EXTENSIONS:-}" ] || [ -n "${TRON_EXTENSIONS_OFF:-}" ]; then
  python3 -I /usr/local/share/tron-headless-extensions.py \
    --dir /opt/tronbrowser/extensions \
    --store "${TRONBROWSER_STORE:-https://tronbrowser.dev}" \
    --add "${TRON_EXTENSIONS:-}" --off "${TRON_EXTENSIONS_OFF:-}" \
    || echo "tron-headless: extension switches failed (continuing)" >&2
fi

# The launcher seeds the profile (pit.world search, New Tab on startup) and
# execs the engine with --load-extension for the bundled extensions, so this
# pid is the browser's. Its own chatter goes to the log with Chromium's.
/opt/tronbrowser/tronbrowser "${args[@]}" &
browser_pid=$!
pids+=("$browser_pid")
echo "tron-headless: TronBrowser ${VERSION} (engine ${ENGINE}, ${MODE}) starting" >&2

# Wait for the DevTools port before anything else (up to 30 s).
for _ in $(seq 1 300); do
  if (exec 3<>/dev/tcp/127.0.0.1/9223) 2>/dev/null; then break; fi
  if ! kill -0 "$browser_pid" 2>/dev/null; then
    wait "$browser_pid" || status=$?
    echo "tron-headless: browser exited before DevTools came up (status ${status:-0})" >&2
    exit "${status:-1}"
  fi
  sleep 0.1
done

# Before CDP is published: wait for the extensions to start, open TronBrowser's
# New Tab page in a tab proven to answer Page.enable, and close every other page
# (the startup tab could come up wedged). See settle.py.
if ! python3 /usr/local/share/tron-headless-settle.py 127.0.0.1:9223; then
  echo "tron-headless: the browser never produced a responsive tab" >&2
  exit 1
fi

socat TCP-LISTEN:9222,bind=0.0.0.0,fork,reuseaddr TCP:127.0.0.1:9223 &
socat_pid=$!
pids+=("$socat_pid")
echo "tron-headless: CDP on 0.0.0.0:9222 (browser pid $browser_pid)" >&2

if [ "$#" -eq 0 ]; then set -- sleep infinity; fi
"$@" &
cmd_pid=$!
pids+=("$cmd_pid")

status=0
wait -n "$browser_pid" "$socat_pid" "$cmd_pid" || status=$?
if ! kill -0 "$browser_pid" 2>/dev/null; then
  echo "tron-headless: browser exited (status $status)" >&2
elif ! kill -0 "$cmd_pid" 2>/dev/null; then
  echo "tron-headless: command exited (status $status)" >&2
else
  echo "tron-headless: socat exited (status $status)" >&2
fi
exit "$status"

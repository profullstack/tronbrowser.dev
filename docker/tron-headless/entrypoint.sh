#!/bin/bash
# tron-headless entrypoint: headless Chromium with CDP on 127.0.0.1:9223,
# socat publishing it on 0.0.0.0:9222, then the container CMD in the
# foreground. Whichever of the three exits first ends the container (the
# c0mpute node's CMD loops until an expiry file passes).
#
# Env:
#   TRON_WINDOW  window size, default 1280,800
#   TRON_PROXY   passed to --proxy-server when set (e.g. socks5://10.0.0.2:1080)
set -euo pipefail

: "${HOME:=/home/tron}"
CHROME="${TRON_CHROME:-/opt/ungoogled-chromium/chrome}"
PROFILE="$HOME/profile"
mkdir -p "$PROFILE"

flags=(
  --headless=new
  --remote-debugging-address=127.0.0.1
  --remote-debugging-port=9223
  --user-data-dir="$PROFILE"
  --window-size="${TRON_WINDOW:-1280,800}"
  --no-first-run
  --no-default-browser-check
  --disable-background-networking
  --disable-sync
  --disable-component-update
  --disable-gpu
  --mute-audio
  # The container is the sandbox: it runs as uid 1000 with --cap-drop ALL and
  # no-new-privileges, so Chromium cannot create the user namespaces its own
  # sandbox needs. Isolation comes from the container boundary instead.
  --no-sandbox
)
if [ -n "${TRON_PROXY:-}" ]; then
  flags+=(--proxy-server="$TRON_PROXY")
fi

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

# One page target (about:blank) exists from the start.
"$CHROME" "${flags[@]}" about:blank &
chrome_pid=$!
pids+=("$chrome_pid")

# Wait for the DevTools port before publishing it (up to 30 s).
for _ in $(seq 1 300); do
  if (exec 3<>/dev/tcp/127.0.0.1/9223) 2>/dev/null; then break; fi
  if ! kill -0 "$chrome_pid" 2>/dev/null; then
    wait "$chrome_pid" || status=$?
    echo "tron-headless: chromium exited before DevTools came up (status ${status:-0})" >&2
    exit "${status:-1}"
  fi
  sleep 0.1
done

socat TCP-LISTEN:9222,bind=0.0.0.0,fork,reuseaddr TCP:127.0.0.1:9223 &
socat_pid=$!
pids+=("$socat_pid")
echo "tron-headless: CDP on 0.0.0.0:9222 (chromium pid $chrome_pid)" >&2

if [ "$#" -eq 0 ]; then set -- sleep infinity; fi
"$@" &
cmd_pid=$!
pids+=("$cmd_pid")

status=0
wait -n "$chrome_pid" "$socat_pid" "$cmd_pid" || status=$?
if ! kill -0 "$chrome_pid" 2>/dev/null; then
  echo "tron-headless: chromium exited (status $status)" >&2
elif ! kill -0 "$cmd_pid" 2>/dev/null; then
  echo "tron-headless: command exited (status $status)" >&2
else
  echo "tron-headless: socat exited (status $status)" >&2
fi
exit "$status"

#!/usr/bin/env bash
# Assemble TronBrowser release archives (launcher shim + AI sidebar + MarkSyncr
# + chromium-web-store extensions)
# for a given platform. Until the native fork binary is built, this packages the
# launcher; asset names are stable so install.sh / package managers are unchanged.
#
# Usage: build-release.sh <version> [linux|macos|windows|all]
set -euo pipefail

VERSION="${1:?usage: build-release.sh <version> [platform]}"
PLATFORM="${2:-all}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DESKTOP="$REPO_ROOT/apps/desktop"
OUT="$REPO_ROOT/dist"
mkdir -p "$OUT"

# Fetch MarkSyncr ONCE. Open source (github.com/profullstack/marksyncr.com),
# MV3 bookmark sync. Non-fatal.
#
# Their GitHub release first, the Chrome Web Store second.
#
# The store was the only source, which tied this bundle to Google's review queue:
# a MarkSyncr fix does not reach the published CRX until a reviewer approves it,
# so v3.15.0 shipped a vault import that had already been fixed upstream. Worse,
# it is silent -- the build succeeds and nobody learns the bundled copy is months
# behind until a user hits the old bug.
#
# The release ZIP is the same artifact, published by us the moment a version is
# tagged. The store fallback stays because it is what worked before, and losing
# the bundled extension entirely would be worse than bundling an older one.
MKS_ID="hjcjjcpialiakkalcgadnfnoomdaegjg"
MKS_SRC=""

# Unpack a MarkSyncr archive into MKS_SRC if it holds a manifest.
_try_marksyncr_archive() {
  local archive="$1" label="$2" d
  d="$(mktemp -d)"
  # A CRX has a header before the zip, so unzip warns and exits 1 while still
  # extracting correctly; don't gate on its exit code. A plain zip is fine too.
  unzip -q -o "$archive" -d "$d" 2>/dev/null || true
  local m; m="$(find "$d" -maxdepth 2 -name manifest.json | head -1)"
  if [ -n "$m" ]; then
    MKS_SRC="$(dirname "$m")"
    local v; v="$(grep -o '"version"[[:space:]]*:[[:space:]]*"[^"]*"' "$m" | head -1 | sed 's/.*"\([^"]*\)"$/\1/')"
    echo "  + fetched MarkSyncr ${v:-?} ($label)"
    return 0
  fi
  return 1
}

fetch_marksyncr() {
  local z; z="$(mktemp)"

  # 1) Our own release: current the moment MarkSyncr is tagged.
  local rel="https://github.com/profullstack/marksyncr.com/releases/latest/download/marksyncr-chrome.zip"
  if curl -fsSL "$rel" -o "$z" 2>/dev/null && _try_marksyncr_archive "$z" "GitHub release"; then
    rm -f "$z"
    return
  fi

  # 2) The Chrome Web Store, which lags by however long review takes.
  local cws="https://clients2.google.com/service/update2/crx?response=redirect&acceptformat=crx2,crx3&prodversion=120.0.0.0&x=id%3D${MKS_ID}%26installsource%3Dondemand%26uc"
  if curl -fsSL -A "Mozilla/5.0 Chrome/120.0.0.0" "$cws" -o "$z" 2>/dev/null; then
    _try_marksyncr_archive "$z" "CWS $MKS_ID, may lag behind the release" || true
  fi

  rm -f "$z"
  [ -n "$MKS_SRC" ] || echo "  ! MarkSyncr fetch skipped (non-fatal)"
}

# The Node automation runtime for `tron snapshot|click|fill|extract|...` (M3.2/3)
# and the `@tronbrowser/sdk` used by `tron run` (M3.4). Both packages' source has
# no runtime deps, so their compiled dist trees are self-contained; ship each with
# a {"type":"module"} marker and the shell dispatcher / tron-run.mjs run them via
# node. Best-effort like the extension fetches — a build host without node/pnpm
# simply omits them (the CLI then reports "run tron upgrade").
stage_automation() { # dest dir
  local s="$1"
  command -v node >/dev/null 2>&1 && command -v pnpm >/dev/null 2>&1 || {
    echo "  ! automation runtime skipped (needs node + pnpm)"; return; }
  # Keep the build log: a silent skip here shipped releases with no sdk/ for a
  # while (nothing installed pnpm on the release runner) and the only trace was
  # one line in the job log.
  local log="$s/../automation-build.log"
  if ( cd "$REPO_ROOT" && pnpm --filter @tronbrowser/browser-core --filter @tronbrowser/agent-runtime --filter @tronbrowser/sdk --filter @profullstack/tron-agent build >"$log" 2>&1 ); then
    rm -f "$log"
    rm -rf "$s/automate" "$s/analyze" "$s/sdk" "$s/agent"
    cp -R "$REPO_ROOT/packages/browser-core/dist" "$s/automate"
    printf '{\n  "type": "module"\n}\n' > "$s/automate/package.json"
    cp -R "$REPO_ROOT/packages/agent-runtime/dist" "$s/analyze"
    printf '{\n  "type": "module"\n}\n' > "$s/analyze/package.json"
    cp -R "$REPO_ROOT/packages/sdk/dist" "$s/sdk"
    printf '{\n  "type": "module"\n}\n' > "$s/sdk/package.json"
    # packages/tron-agent has no dependencies, so its dist runs where it lies.
    cp -R "$REPO_ROOT/packages/tron-agent/dist" "$s/agent"
    printf '{\n  "type": "module"\n}\n' > "$s/agent/package.json"
    echo "  + bundled automation + analyze + SDK (tron snapshot/extract/analyze/run)"
  else
    echo "  ! automation runtime skipped (browser-core/agent-runtime/sdk build failed):"
    tail -n 20 "$log" 2>/dev/null | sed 's/^/    /'
    rm -f "$log"
  fi
}

stage() { # dest dir
  local s="$1"
  mkdir -p "$s/extensions"
  install -m 0755 "$DESKTOP/launcher/tronbrowser" "$s/tronbrowser"
  cp "$DESKTOP/launcher/tronbrowser.cmd" "$s/tronbrowser.cmd"
  # On-demand network helper for the in-browser 🧅 Tor and 🤘 Pit toggles (the
  # launcher starts it; it starts Tor / the Moshpit resolver only when asked).
  install -m 0755 "$DESKTOP/launcher/tron-tor-helper" "$s/tron-tor-helper"
  install -m 0644 "$DESKTOP/launcher/tron-windows.py" "$s/tron-windows.py"
  # w3bs:// registration with the OS: the shim runs tron-w3bs-register in the
  # background on Linux/macOS, tronbrowser.cmd runs tron-w3bs.ps1 on Windows.
  install -m 0755 "$DESKTOP/launcher/tron-w3bs-register" "$s/tron-w3bs-register"
  install -m 0644 "$DESKTOP/launcher/tron-w3bs.ps1" "$s/tron-w3bs.ps1"
  # Repoints installed-web-app desktop icons at the launcher. The shim runs it
  # on every start (the engine rewrites those files behind us); `tron pwa` is
  # the manual handle.
  install -m 0755 "$DESKTOP/launcher/tron-pwa" "$s/tron-pwa"
  # `tron doctor` / `tron repair`: the profile-error dialog explained and, where
  # safe, fixed. Python, like tron-pwa; the CLI resolves it next to the shim.
  install -m 0755 "$DESKTOP/launcher/tron-doctor" "$s/tron-doctor"
  # Managed-session engine for `tron browser …` / `tron open` (PRD M3.1). Sits
  # next to the shim; the `tron` dispatcher resolves it relative to $CURRENT.
  install -m 0755 "$DESKTOP/launcher/tron-session" "$s/tron-session"
  # `tron run` launcher + ESM resolver hook (PRD M3.4) and the generic bin
  # launcher used by `tron analyze` (PRD M3.5).
  install -m 0644 "$DESKTOP/launcher/tron-run.mjs" "$s/tron-run.mjs"
  install -m 0644 "$DESKTOP/launcher/tron-run-hooks.mjs" "$s/tron-run-hooks.mjs"
  install -m 0644 "$DESKTOP/launcher/tron-node.mjs" "$s/tron-node.mjs"
  stage_automation "$s"
  # -L dereferences the branding symlinks (icons/logo.svg -> repo-root logo.svg)
  # so the package contains real files, not dangling links.
  cp -RL "$DESKTOP/extensions/ai-sidebar" "$s/extensions/ai-sidebar"
  # The copy is wholesale, so the vitest files sitting next to the extension
  # sources ride along. Chrome never loads them — they are not in manifest.json
  # and nothing it does load imports them — but they are dead weight in every
  # download, and they import vitest, which cannot resolve from an unbundled
  # extension.
  find "$s/extensions/ai-sidebar" -name '*.test.js' -delete
  cp "$REPO_ROOT/LICENSE" "$s/LICENSE"
  # Branding from the repo-root single source of truth. The desktop/app icon uses
  # the emblem on the dark tile (hero.svg) — favicon.svg is the transparent emblem
  # and logo.svg is the full lockup, only for big displays, not tiny app icons.
  cp -L "$REPO_ROOT/hero.svg" "$s/tronbrowser.svg"
  cp -L "$REPO_ROOT/favicon.svg" "$s/favicon.svg"
  cp -L "$REPO_ROOT/logo.svg" "$s/logo.svg"
  cp -L "$REPO_ROOT/banner.png" "$s/banner.png"
  # PNG app icon (emblem) for desktops that render SVG icons poorly (KDE).
  cp -L "$REPO_ROOT/apps/web/public/icons/icon-512x512.png" "$s/tronbrowser.png" 2>/dev/null || true
  printf '%s\n' "$VERSION" > "$s/VERSION"

  # Freedesktop .desktop entry so TronBrowser appears in app grids/menus —
  # notably the Linux-phone shells (Phosh on Librem 5, Phosh/Plasma Mobile on
  # PinePhone). The .deb installs this to /usr/share/applications; harmless in
  # the tarball. StartupWMClass matches the isolated-profile Chromium window.
  cat > "$s/tronbrowser.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=TronBrowser
GenericName=Web Browser
Comment=Privacy-first, AI-native browser (Ungoogled Chromium)
Exec=tron %U
TryExec=tron
Icon=tronbrowser
Terminal=false
Categories=Network;WebBrowser;
MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;x-scheme-handler/w3bs;
Keywords=web;browser;privacy;tor;ai;
StartupNotify=true
StartupWMClass=tronbrowser
X-Purism-FormFactor=Workstation;Mobile;
DESKTOP

  # NOTE: we no longer bundle NeverDecaf's chromium-web-store. Its manifest's
  # web_accessible_resources is rejected by some Chromium builds (macOS), which
  # aborts startup when loaded unpacked via --load-extension. Chrome Web Store
  # installs are instead handled by the AI sidebar's install-helper.js content
  # script (adds a working "Add to TronBrowser" button → CRX install prompt).

  # Bundled bookmark sync: MarkSyncr (fetched once into $MKS_SRC).
  if [ -n "$MKS_SRC" ] && [ -d "$MKS_SRC" ]; then
    mkdir -p "$s/extensions/marksyncr"
    cp -R "$MKS_SRC/." "$s/extensions/marksyncr/"
  fi
}

build_archive() { # ext-type
  local t; t="$(mktemp -d)"
  stage "$t/tronbrowser"
  case "$1" in
    linux)   ( cd "$t" && tar -czf "$OUT/tronbrowser-linux-x64.tar.gz" tronbrowser ) ;;
    macos)   ( cd "$t" && zip -qr "$OUT/tronbrowser-macos.zip" tronbrowser ) ;;
    windows) ( cd "$t" && zip -qr "$OUT/tronbrowser-win-x64.zip" tronbrowser ) ;;
  esac
  rm -rf "$t"
}

fetch_marksyncr

case "$PLATFORM" in
  linux|macos|windows) build_archive "$PLATFORM" ;;
  all) build_archive linux; build_archive macos; build_archive windows ;;
  *) echo "unknown platform: $PLATFORM (linux|macos|windows|all)" >&2; exit 1 ;;
esac

echo "built ($PLATFORM):"
ls -lh "$OUT"/tronbrowser-* 2>/dev/null | awk '{print "  "$9" ("$5")"}'

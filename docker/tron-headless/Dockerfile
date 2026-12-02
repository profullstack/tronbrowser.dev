# tron-headless: TronBrowser as users get it (the release launcher, its bundled
# extensions and profile defaults, on TronBrowser's pinned engine) running in a
# container with the Chrome DevTools Protocol on port 9222, for c0mpute browser
# nodes ("distributed browsing"). Published as ghcr.io/profullstack/tron-headless
# by .github/workflows/tron-headless.yml. Contract: docker/tron-headless/README.md.
#
# Build from the REPO ROOT (the release is staged from this checkout):
#   docker build -f docker/tron-headless/Dockerfile --build-arg TRON_VERSION=3.23.0 -t tron-headless .

# Same engine version as install.sh (ensure_engine), the root Dockerfile (the
# MCP relay) and the launcher's bundled engine. Bump them together, with the
# new sha256.
ARG UNGOOGLED_CHROMIUM_VERSION=152.0.7977.82-1
ARG UNGOOGLED_CHROMIUM_SHA256=2c6e464e030f87145e42553c5aa539f6e62163ce677d3eace3c51b4fcbd5e347
# The TronBrowser release this image is. CI passes the tag (without the v).
ARG TRON_VERSION=0.0.0-dev

# debian:bookworm-slim, pinned by its multi-arch index digest.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS engine
ARG UNGOOGLED_CHROMIUM_VERSION
ARG UNGOOGLED_CHROMIUM_SHA256
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
  && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
  url="https://github.com/ungoogled-software/ungoogled-chromium-portablelinux/releases/download/${UNGOOGLED_CHROMIUM_VERSION}/ungoogled-chromium-${UNGOOGLED_CHROMIUM_VERSION}-x86_64_linux.tar.xz"; \
  curl -fsSL -o /tmp/uc.tar.xz "$url"; \
  echo "${UNGOOGLED_CHROMIUM_SHA256}  /tmp/uc.tar.xz" | sha256sum -c -; \
  mkdir -p /opt/ungoogled-chromium; \
  tar -xJf /tmp/uc.tar.xz --strip-components=1 -C /opt/ungoogled-chromium; \
  rm /tmp/uc.tar.xz; \
  echo "${UNGOOGLED_CHROMIUM_VERSION}" > /opt/ungoogled-chromium/VERSION; \
  test -x /opt/ungoogled-chromium/chrome

# The release tree, staged by the same script and steps release.yml uses for
# tronbrowser-linux-x64.tar.gz: set-version.mjs, then build-release.sh. Not a
# hand-picked copy, so whatever the release ships (launcher, helpers, AI
# sidebar, MarkSyncr, branding) is what this image runs. The automation runtime
# (sdk/, `tron snapshot|run|mcp`) needs a pnpm workspace build and is skipped
# here: nothing in the container uses it, the browser is driven over CDP.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS release
ARG TRON_VERSION
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip nodejs \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY . .
RUN set -eu; \
  node scripts/set-version.mjs "${TRON_VERSION}" >/dev/null; \
  bash apps/desktop/scripts/build-release.sh "v${TRON_VERSION}" linux; \
  mkdir -p /out; \
  tar -xzf dist/tronbrowser-linux-x64.tar.gz -C /out; \
  chmod -R a+rX /out; \
  test -x /out/tronbrowser/tronbrowser; \
  test -f /out/tronbrowser/extensions/ai-sidebar/manifest.json; \
  grep -q "\"version\": \"${TRON_VERSION}\"" /out/tronbrowser/extensions/ai-sidebar/manifest.json

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
ARG UNGOOGLED_CHROMIUM_VERSION
ARG TRON_VERSION
LABEL org.opencontainers.image.source="https://github.com/profullstack/tronbrowser.dev" \
      org.opencontainers.image.title="tron-headless" \
      org.opencontainers.image.description="TronBrowser (launcher, extensions, profile defaults) under Xvfb, CDP on :9222, for c0mpute browser nodes" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${TRON_VERSION}" \
      dev.tronbrowser.version="${TRON_VERSION}" \
      dev.tronbrowser.engine="ungoogled-chromium ${UNGOOGLED_CHROMIUM_VERSION}"

# The lib* rows are what the portable Chromium links against (same list as the
# root Dockerfile). Fonts: Latin, emoji and CJK so pages render. python3 is the
# launcher's (profile defaults, the Tor/Pit helper) and the startup check's.
# Xvfb is the display the browser runs on. socat exposes CDP; tini reaps and
# forwards signals.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates socat tini python3 xvfb \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
    libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 \
    libcairo2 libatspi2.0-0 libxshmfence1 libx11-6 libx11-xcb1 libxcb1 libxext6 libglib2.0-0 \
    libdbus-1-3 libexpat1 \
    fonts-liberation fonts-dejavu-core fonts-noto-color-emoji fonts-noto-cjk \
  && rm -rf /var/lib/apt/lists/*

# The engine where the launcher looks for a system Ungoogled Chromium (on PATH
# as ungoogled-chromium). The release tree at /opt/tronbrowser, `tronbrowser`
# on PATH, exactly as the tarball unpacks, and owned by the browser's user as a
# user install (~/.local/lib/tronbrowser) is: Chromium writes the indexed
# declarativeNetRequest rulesets into an unpacked extension's own _metadata/.
# Root-owned, the TronBrowser extension fails to load ("w3bs-rules.json:
# Internal error while parsing rules"), and a headful browser then sits on that
# error dialog before it ever opens DevTools.
COPY --from=engine /opt/ungoogled-chromium /opt/ungoogled-chromium
COPY --from=release --chown=1000:1000 /out/tronbrowser /opt/tronbrowser
COPY --chmod=0755 docker/tron-headless/entrypoint.sh /usr/local/bin/tron-headless
COPY --chmod=0644 docker/tron-headless/settle.py /usr/local/share/tron-headless-settle.py
COPY --chmod=0644 docker/tron-headless/extensions.py /usr/local/share/tron-headless-extensions.py
RUN set -eu; \
  ln -s /opt/ungoogled-chromium/chrome /usr/local/bin/ungoogled-chromium; \
  ln -s /opt/tronbrowser/tronbrowser /usr/local/bin/tronbrowser; \
  chmod 0755 /usr/local/bin/tron-headless; \
  printf '%s\n' "${TRON_VERSION}" > /etc/tronbrowser-version; \
  mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix; \
  groupadd --gid 1000 tron; \
  useradd --uid 1000 --gid 1000 --create-home --home-dir /home/tron --shell /bin/bash tron

# CoinPay Wallet, bundled next to MarkSyncr: whatever the TronBrowser store
# (tronbrowser.dev/api/store/extensions/coinpay-wallet, .version.bundleUrl)
# serves at build time, unpacked to extensions/coinpay-wallet (the dir name is
# the store slug, which TRON_EXTENSIONS_OFF and the launcher's updater use) and
# owned by 1000 like the rest of the tree. Non-fatal, like MarkSyncr: a store
# outage ships an image without it rather than no image.
ARG TRONBROWSER_STORE=https://tronbrowser.dev
RUN python3 -I /usr/local/share/tron-headless-extensions.py --strict \
      --dir /opt/tronbrowser/extensions --store "${TRONBROWSER_STORE}" --add coinpay-wallet \
  || echo "tron-headless: CoinPay Wallet not bundled (store fetch failed, non-fatal)" >&2; \
  ls /opt/tronbrowser/extensions

USER 1000:1000
ENV HOME=/home/tron \
    TRON_VERSION=${TRON_VERSION} \
    TRON_ENGINE_VERSION=${UNGOOGLED_CHROMIUM_VERSION}
WORKDIR /home/tron
EXPOSE 9222

# tini -g: signals go to the whole process group (browser, Xvfb, socat, the CMD).
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/tron-headless"]
CMD ["sleep", "infinity"]

# tron-headless: TronBrowser's engine (portable ungoogled-chromium) running
# headless with the Chrome DevTools Protocol on port 9222, for c0mpute browser
# nodes ("distributed browsing"). Published as ghcr.io/profullstack/tron-headless
# by .github/workflows/tron-headless.yml. Contract: docker/tron-headless/README.md.
#
# Build from the repo root:
#   docker build -f docker/tron-headless/Dockerfile -t tron-headless docker/tron-headless

# Same engine version as the root Dockerfile (the MCP relay) and the launcher's
# bundled engine. Bump both together, with the new sha256.
ARG UNGOOGLED_CHROMIUM_VERSION=152.0.7977.82-1
ARG UNGOOGLED_CHROMIUM_SHA256=2c6e464e030f87145e42553c5aa539f6e62163ce677d3eace3c51b4fcbd5e347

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
  test -x /opt/ungoogled-chromium/chrome

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
ARG UNGOOGLED_CHROMIUM_VERSION
LABEL org.opencontainers.image.source="https://github.com/profullstack/tronbrowser.dev" \
      org.opencontainers.image.title="tron-headless" \
      org.opencontainers.image.description="TronBrowser engine (ungoogled-chromium) headless, CDP on :9222, for c0mpute browser nodes" \
      org.opencontainers.image.licenses="MIT" \
      dev.tronbrowser.engine="ungoogled-chromium ${UNGOOGLED_CHROMIUM_VERSION}"

# The lib* rows are what the portable Chromium links against (same list as the
# root Dockerfile). Fonts: Latin, emoji and CJK so pages render. socat exposes
# CDP; tini reaps and forwards signals.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates socat tini \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
    libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 \
    libcairo2 libatspi2.0-0 libxshmfence1 libx11-6 libx11-xcb1 libxcb1 libxext6 libglib2.0-0 \
    libdbus-1-3 libexpat1 \
    fonts-liberation fonts-dejavu-core fonts-noto-color-emoji fonts-noto-cjk \
  && rm -rf /var/lib/apt/lists/*

COPY --from=engine /opt/ungoogled-chromium /opt/ungoogled-chromium
COPY entrypoint.sh /usr/local/bin/tron-headless
RUN chmod 0755 /usr/local/bin/tron-headless \
  && groupadd --gid 1000 tron \
  && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/tron --shell /bin/bash tron

USER 1000:1000
ENV HOME=/home/tron \
    TRON_CHROME=/opt/ungoogled-chromium/chrome
WORKDIR /home/tron
EXPOSE 9222

# tini -g: signals go to the whole process group (Chromium, socat, the CMD).
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/tron-headless"]
CMD ["sleep", "infinity"]

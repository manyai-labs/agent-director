# Chief of Staff — Tier 2 Lightweight Chromium-Only CDP Container (~250–350 MB RAM)
# Zero Xvfb, Openbox, or VNC daemon. Live view & Take Control run over Chromium DevTools Protocol (CDP).
# Strict UID + namespace separation: `chromeuser` owns /data/profile (0700) & /sockets/cdp.sock (0660);
# `shelluser` runs in an isolated `--network none` ephemeral sidecar mounting only /workspace.

FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ca-certificates \
    fonts-liberation \
    fonts-noto-color-emoji \
    socat \
    curl \
    git \
    python3 \
    jq \
    && rm -rf /var/lib/apt/lists/*

RUN useradd -m -u 10001 -s /bin/bash chromeuser \
    && useradd -m -u 10002 -s /bin/bash shelluser \
    && mkdir -p /data/profile /workspace /sockets \
    && chown -R chromeuser:chromeuser /data/profile /sockets \
    && chmod 0700 /data/profile /sockets \
    && chown -R shelluser:shelluser /workspace \
    && chmod 0755 /workspace

COPY <<'EOF' /usr/local/bin/start-browser.sh
#!/usr/bin/env bash
set -euo pipefail

rm -f /sockets/cdp.sock /data/profile/SingletonLock /data/profile/SingletonSocket /data/profile/SingletonCookie

# Bridge host Unix socket (/sockets/cdp.sock, mode 0660 inside 2770 /sockets owned by host GID)
# to Chromium CDP strictly bound on container loopback 127.0.0.1:9222.
socat UNIX-LISTEN:/sockets/cdp.sock,fork,reuseaddr,mode=0660 TCP:127.0.0.1:9222 &

# Bridge container loopback proxy 127.0.0.1:3128 -> host SSRF-guarded egress proxy (/sockets/egress.sock)
PROXY_FLAGS=()
if [ -S /sockets/egress.sock ]; then
  socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/sockets/egress.sock &
  PROXY_FLAGS+=(--proxy-server=http://127.0.0.1:3128)
fi

exec chromium \
  --headless=new \
  "${PROXY_FLAGS[@]}" \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 \
  --user-data-dir=/data/profile \
  --window-size=1280,800 \
  --disable-dev-shm-usage \
  --disable-gpu \
  --no-first-run \
  --no-default-browser-check \
  about:blank
EOF

RUN chmod 0755 /usr/local/bin/start-browser.sh

USER chromeuser
WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/start-browser.sh"]

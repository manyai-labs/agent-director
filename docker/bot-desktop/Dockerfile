# Chief of Staff — Tier 3 Full X11 Desktop Container (On-Demand for Native Apps & Headed Browsing)
# Standardized on Xvfb + Openbox + Chromium + x11vnc + websockify (raw RFB on /sockets/vnc.sock)
# so Chief of Staff's hardened server/src/vnc.ts + @novnc/novnc connect with zero protocol rewrite.

FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    xvfb \
    xauth \
    openbox \
    x11vnc \
    websockify \
    socat \
    ca-certificates \
    fonts-liberation \
    fonts-noto-color-emoji \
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

COPY <<'EOF' /usr/local/bin/start-desktop.sh
#!/usr/bin/env bash
set -euo pipefail

rm -f /sockets/vnc.sock /sockets/cdp.sock /sockets/.vnc-secret /data/profile/SingletonLock /data/profile/SingletonSocket /data/profile/SingletonCookie

# Enforce X11 MIT-MAGIC-COOKIE-1 & per-launch VNC auth isolation between chromeuser (10001) and shelluser (10002)
mkdir -p /tmp/.chrome-x11
chmod 0700 /tmp/.chrome-x11

export XAUTHORITY=/tmp/.chrome-x11/Xauthority
rm -f "$XAUTHORITY"
touch "$XAUTHORITY"
chmod 0600 "$XAUTHORITY"
X11_COOKIE=$(python3 -c 'import secrets; print(secrets.token_hex(16))')
xauth -f "$XAUTHORITY" add :99 . "$X11_COOKIE"

VNC_PASS=$(python3 -c 'import secrets; print(secrets.token_hex(4))')
x11vnc -storepasswd "$VNC_PASS" /tmp/.chrome-x11/vnc.pass >/dev/null
chmod 0600 /tmp/.chrome-x11/vnc.pass
printf '%s' "$VNC_PASS" > /sockets/.vnc-secret
chmod 0660 /sockets/.vnc-secret

Xvfb :99 -screen 0 1280x800x24 -nolisten tcp -auth "$XAUTHORITY" &
sleep 0.5
openbox-session &

# x11vnc requires per-launch VNC password on loopback 5900; socat bridges raw RFB onto 0660 /sockets/vnc.sock.
x11vnc -display :99 -auth "$XAUTHORITY" -forever -shared -rfbauth /tmp/.chrome-x11/vnc.pass -localhost -rfbport 5900 -xkb &
socat UNIX-LISTEN:/sockets/vnc.sock,fork,reuseaddr,mode=0660 TCP:127.0.0.1:5900 &
socat UNIX-LISTEN:/sockets/cdp.sock,fork,reuseaddr,mode=0660 TCP:127.0.0.1:9222 &

PROXY_FLAGS=()
if [ -S /sockets/egress.sock ]; then
  socat TCP-LISTEN:3128,bind=127.0.0.1,fork,reuseaddr UNIX-CONNECT:/sockets/egress.sock &
  PROXY_FLAGS+=(--proxy-server=http://127.0.0.1:3128)
fi

exec chromium \
  "${PROXY_FLAGS[@]}" \
  --remote-debugging-address=127.0.0.1 \
  --remote-debugging-port=9222 \
  --user-data-dir=/data/profile \
  --window-size=1280,800 \
  --no-first-run \
  --no-default-browser-check \
  about:blank
EOF

RUN chmod 0755 /usr/local/bin/start-desktop.sh

USER chromeuser
WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/start-desktop.sh"]

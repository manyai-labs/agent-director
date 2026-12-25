# Chief of Staff — Production Deployment & Operations Guide

## 1. Local Daily Driver (Single-Owner Workstation)
Active via `systemd --user`:
- `bothq.service` (`http://127.0.0.1:8795`)
- `ali-memory.service` (`http://127.0.0.1:8791`)
- `ali-memory-ingest.timer` (every 30 min — run spool ingestion)
- `ali-memory-sleep.timer` (daily 03:30 — sleep consolidation & Morning Digest)
- `bothq-backup.timer` (daily 04:00 — online WAL-safe SQLite + `.vault.key` + `.vapid.json` + `data/matters/` backup with `0600` permissions and SHA-256 `manifest.json`)

Verify anytime:
```bash
npm run preflight -- --mode local --check-live
npm run backup
# Optional AES-256-GCM encrypted snapshot:
node --env-file-if-exists=.env scripts/backup-bothq.mjs --encrypt
```

## 2. Private Remote / Mobile Access (Fastest — Zero Public Exposure)
Expose your workstation privately to your phone and laptop over Tailscale HTTPS without interfering with any existing port-443 service:
```bash
# Dedicated Tailscale HTTPS port (non-destructive if port 443 is already used):
tailscale serve --bg --https=8795 http://127.0.0.1:8795
# Or root port 443 if unused:
# tailscale serve --bg 8795
```
Update `.env` (`APP_URL` and `SERVER_URL` to your `https://<host>.<tailnet>.ts.net:8795` URL), set `DEV_LOGIN=0` (or keep Google/GitHub OAuth / `scripts/sign-in-link.sh`), enable Web Push in **Settings → Notifications** on your phone for mobile approval & legal filing-gate alerts, and restart `bothq.service`.

## 3. Public VPS / Custom Domain Deployment
1. Build production assets:
   ```bash
   npm ci && npm run build
   ```
2. Configure `.env` from `.env.example`:
   - `APP_URL=https://chief-of-staff.example.com`
   - `SERVER_URL=https://chief-of-staff.example.com`
   - `HOST=127.0.0.1` (keep Node bound to loopback behind Caddy!)
   - `SESSION_SECRET=$(openssl rand -hex 32)`
   - `DEV_LOGIN=0`
   - `ALLOWED_EMAILS=you@example.com`
   - `OIDC_GOOGLE_CLIENT_ID` + `OIDC_GOOGLE_CLIENT_SECRET` (or GitHub OAuth)
   - `SUBSCRIPTION_CLI_ENABLED=0` (use API keys in Settings → Model Providers)
   - `COMPUTE_PROVIDER=e2b` (cloud sandboxes) or rootless Docker (`COMPUTE_PROVIDER=docker`, `ALLOW_ROOT_DOCKER_SOCKET=0`)
   - Optional fixed VAPID keys (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT=mailto:you@example.com`)
3. Run the strict public preflight gate before opening traffic:
   ```bash
   npm run preflight -- --mode public
   ```
4. Create a dedicated unprivileged `bothq` service user and tighten permissions:
   ```bash
   sudo useradd --system --home-dir /opt/chief-of-staff --shell /usr/sbin/nologin bothq
   sudo mkdir -p /opt/chief-of-staff/data
   sudo chown -R bothq:bothq /opt/chief-of-staff/data
   sudo chown root:bothq /opt/chief-of-staff/.env && sudo chmod 640 /opt/chief-of-staff/.env
   ```
5. Install [deploy/Caddyfile](Caddyfile) (update the upstream port if you changed `PORT` from `8787`) and [deploy/bothq.service.example](bothq.service.example) into `/etc/systemd/system/bothq.service`, then enable and verify:
   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now bothq.service
   curl -fsS https://chief-of-staff.example.com/api/ready
   ```

## 4. Restoring a Backup
Each backup snapshot under `data/backups/bothq-<timestamp>/` contains:
- `bothq.db` (verified with `PRAGMA integrity_check = ok`, or `bothq.db.enc` when `--encrypt` is enabled)
- `.vault.key` (required to decrypt `provider_credentials` and `notification_channels`)
- `.vapid.json` (preserves active browser push subscriptions)
- `matters/` (immutable `0444` legal exhibits, OCR text layers, and court filings)
- `manifest.json` (`0600` SHA-256 integrity manifest for every backed-up file)

To restore on a local workstation (`systemd --user`):
```bash
systemctl --user stop bothq.service
cp data/backups/bothq-<timestamp>/bothq.db data/bothq.db
cp data/backups/bothq-<timestamp>/.vault.key data/.vault.key
cp data/backups/bothq-<timestamp>/.vapid.json data/.vapid.json
if [ -d data/backups/bothq-<timestamp>/matters ]; then
  rsync -a data/backups/bothq-<timestamp>/matters/ data/matters/
fi
chmod 600 data/bothq.db data/.vault.key data/.vapid.json
rm -f data/bothq.db-wal data/bothq.db-shm
systemctl --user start bothq.service
```

To restore on a public VPS (system `bothq.service` running as `bothq:bothq`):
```bash
sudo systemctl stop bothq.service
sudo cp /opt/chief-of-staff/data/backups/bothq-<timestamp>/bothq.db /opt/chief-of-staff/data/bothq.db
sudo cp /opt/chief-of-staff/data/backups/bothq-<timestamp>/.vault.key /opt/chief-of-staff/data/.vault.key
sudo cp /opt/chief-of-staff/data/backups/bothq-<timestamp>/.vapid.json /opt/chief-of-staff/data/.vapid.json
sudo chown bothq:bothq /opt/chief-of-staff/data/bothq.db /opt/chief-of-staff/data/.vault.key /opt/chief-of-staff/data/.vapid.json
sudo chmod 600 /opt/chief-of-staff/data/bothq.db /opt/chief-of-staff/data/.vault.key /opt/chief-of-staff/data/.vapid.json
sudo rm -f /opt/chief-of-staff/data/bothq.db-wal /opt/chief-of-staff/data/bothq.db-shm
sudo systemctl start bothq.service
```

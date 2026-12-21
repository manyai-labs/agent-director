#!/usr/bin/env node
/**
 * Deployment & Live-Readiness Preflight Gate for Chief of Staff.
 *
 * Usage:
 *   node --env-file-if-exists=.env scripts/deploy-preflight.mjs [--mode local|public] [--allow-non-loopback-host] [--check-live]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isLoopbackHost(h) {
  const norm = String(h || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  return norm === 'localhost' || norm.endsWith('.localhost') || norm === '::1' || /^127\.\d+\.\d+\.\d+$/.test(norm);
}

function isLoopbackUrl(u) {
  try {
    return isLoopbackHost(new URL(u).hostname);
  } catch {
    return false;
  }
}

const args = process.argv.slice(2);
let explicitMode;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--mode') {
    const val = args[i + 1];
    if (!val || val.startsWith('--')) {
      console.error(JSON.stringify({ ok: false, error: "Missing value for --mode (expected 'local' or 'public')" }));
      process.exit(2);
    }
    explicitMode = val;
    i++;
  } else if (args[i].startsWith('--mode=')) {
    explicitMode = args[i].slice('--mode='.length);
  }
}
if (explicitMode !== undefined && explicitMode !== 'local' && explicitMode !== 'public') {
  console.error(JSON.stringify({ ok: false, error: `Invalid --mode "${explicitMode}" (expected 'local' or 'public')` }));
  process.exit(2);
}

const checkLive = args.includes('--check-live');
const allowNonLoopbackHost = args.includes('--allow-non-loopback-host');

const rootDir = path.resolve(new URL('..', import.meta.url).pathname);
const appUrl = (process.env.APP_URL || 'http://localhost:5173').trim();
const serverUrl = (process.env.SERVER_URL || `http://localhost:${process.env.PORT || 8787}`).trim();
const mode = explicitMode || (isLoopbackUrl(appUrl) ? 'local' : 'public');

const checks = [];
const pass = (name, detail) => checks.push({ status: 'pass', name, detail });
const warn = (name, detail) => checks.push({ status: 'warn', name, detail });
const fail = (name, detail) => checks.push({ status: 'fail', name, detail });

// 1. Build artifacts
const requiredArtifacts = [
  'server/dist/index.js',
  'web/dist/index.html',
  'web/dist/sw.js',
];
const missingArtifacts = requiredArtifacts.filter((f) => !fs.existsSync(path.join(rootDir, f)));
if (missingArtifacts.length) {
  fail('build_artifacts', `Missing built files: ${missingArtifacts.join(', ')} (run npm run build)`);
} else {
  pass('build_artifacts', 'server/dist, web/dist, and Service Worker sw.js present');
}

// 2. SESSION_SECRET strength
const secret = (process.env.SESSION_SECRET || '').trim();
if (!secret || /^change-me/i.test(secret) || secret.length < 32) {
  fail('session_secret', 'SESSION_SECRET must be a random secret >= 32 chars (openssl rand -hex 32)');
} else {
  pass('session_secret', `Configured (${secret.length} chars)`);
}

// 3. Database integrity & permissions (including WAL/SHM sidecars if present)
const dbPath = path.resolve(rootDir, expandHome(process.env.DB_PATH || 'data/bothq.db'));
const dataDir = path.resolve(rootDir, expandHome(process.env.DATA_DIR || path.dirname(dbPath)));
if (fs.existsSync(dbPath)) {
  const looseDbFiles = [];
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!fs.existsSync(candidate)) continue;
    const perms = fs.statSync(candidate).mode & 0o777;
    if (perms & 0o077) looseDbFiles.push(`${path.basename(candidate)} (0${perms.toString(8)})`);
  }
  if (looseDbFiles.length) {
    fail('db_permissions', `Loose permissions on ${looseDbFiles.join(', ')}; must be 0600`);
  } else {
    const perms = fs.statSync(dbPath).mode & 0o777;
    pass('db_permissions', `0${perms.toString(8)} (DB & WAL/SHM sidecars tight)`);
  }
  try {
    const db = new Database(dbPath, { readonly: true });
    const ic = String(db.pragma('integrity_check', { simple: true }));
    db.close();
    if (ic.toLowerCase() === 'ok') pass('db_integrity', 'PRAGMA integrity_check = ok');
    else fail('db_integrity', `PRAGMA integrity_check failed: ${ic}`);
  } catch (e) {
    fail('db_integrity', `Could not open SQLite DB: ${e.message}`);
  }
} else {
  warn('db_exists', `${dbPath} does not exist yet (will be created on first boot)`);
}

// 4. Vault master key & VAPID configuration / permissions
const vaultKeyFile = path.join(dataDir, '.vault.key');
if (process.env.VAULT_MASTER_KEY?.trim()) {
  pass('vault_key', 'VAULT_MASTER_KEY set via environment');
} else if (fs.existsSync(vaultKeyFile)) {
  const perms = fs.statSync(vaultKeyFile).mode & 0o777;
  if (perms & 0o077) fail('vault_key', `${vaultKeyFile} has loose permissions 0${perms.toString(8)} (expected 0600)`);
  else pass('vault_key', `${vaultKeyFile} (0${perms.toString(8)})`);
} else {
  warn('vault_key', 'Will auto-generate data/.vault.key on first credential write');
}

const vapidPub = (process.env.VAPID_PUBLIC_KEY || '').trim();
const vapidPriv = (process.env.VAPID_PRIVATE_KEY || '').trim();
const vapidSub = (process.env.VAPID_SUBJECT || '').trim();
const vapidFile = path.join(dataDir, '.vapid.json');
if (process.env.VAPID_DISABLED === '1') {
  pass('vapid_config', 'Explicitly disabled (VAPID_DISABLED=1)');
} else {
  let vapidOk = true;
  if (vapidSub && !/^mailto:[^\s@]+@[^\s@]+$/.test(vapidSub) && !/^https:\/\/[^\s]+$/.test(vapidSub)) {
    fail('vapid_subject', `Invalid VAPID_SUBJECT "${vapidSub}" (expected mailto:<email> or https://<origin>)`);
    vapidOk = false;
  }
  if (vapidPub || vapidPriv) {
    if (!vapidPub || !vapidPriv) {
      fail('vapid_config', 'Half-configured VAPID env: set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY together');
      vapidOk = false;
    } else {
      const b64u = /^[A-Za-z0-9_-]+$/;
      const pubBuf = b64u.test(vapidPub) ? Buffer.from(vapidPub, 'base64url') : Buffer.alloc(0);
      const privBuf = b64u.test(vapidPriv) ? Buffer.from(vapidPriv, 'base64url') : Buffer.alloc(0);
      if (pubBuf.length !== 65 || pubBuf[0] !== 0x04 || privBuf.length !== 32) {
        fail('vapid_config', 'Invalid VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY (expected 65-byte uncompressed P-256 public key + 32-byte private key)');
        vapidOk = false;
      } else if (vapidOk) {
        pass('vapid_config', 'Configured via environment');
      }
    }
  } else if (fs.existsSync(vapidFile)) {
    const perms = fs.statSync(vapidFile).mode & 0o777;
    if (perms & 0o077) {
      fail('vapid_config', `${vapidFile} has loose permissions 0${perms.toString(8)} (expected 0600)`);
    } else if (vapidOk) {
      pass('vapid_config', `${vapidFile} (0${perms.toString(8)})`);
    }
  } else if (vapidOk) {
    pass('vapid_config', 'Will auto-generate 0600 data/.vapid.json on first Web Push call');
  }
}

// 5. Public deployment security gates
if (mode === 'public') {
  if (!appUrl.startsWith('https://') || !serverUrl.startsWith('https://')) {
    fail('https_urls', `Public mode requires https:// APP_URL (${appUrl}) and SERVER_URL (${serverUrl})`);
  } else {
    pass('https_urls', `${appUrl} / ${serverUrl}`);
  }

  const bindHost = (process.env.HOST || '').trim();
  if (!bindHost || !isLoopbackHost(bindHost)) {
    const detail = bindHost
      ? `HOST=${bindHost} exposes plaintext HTTP on non-loopback interfaces; set HOST=127.0.0.1 behind a TLS reverse proxy`
      : 'HOST is unset (Node binds to 0.0.0.0/:: when APP_URL is public); set HOST=127.0.0.1 behind a TLS reverse proxy';
    if (allowNonLoopbackHost) warn('bind_host', `${detail} (--allow-non-loopback-host override active)`);
    else fail('bind_host', `${detail} (or pass --allow-non-loopback-host)`);
  } else {
    pass('bind_host', `Loopback bind (${bindHost})`);
  }

  if (process.env.DEV_LOGIN === '1') {
    fail('dev_login', 'DEV_LOGIN=1 must be disabled (0) in public deployments');
  } else {
    pass('dev_login', 'Disabled');
  }

  const allowed = (process.env.ALLOWED_EMAILS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.length) {
    fail('allowed_emails', 'ALLOWED_EMAILS is empty — nobody except owner key can sign in on a public URL');
  } else {
    pass('allowed_emails', `${allowed.length} allowed email(s) configured`);
  }

  const hasGoogle = Boolean(process.env.OIDC_GOOGLE_CLIENT_ID?.trim() && process.env.OIDC_GOOGLE_CLIENT_SECRET?.trim());
  const hasGithub = Boolean(process.env.OAUTH_GITHUB_CLIENT_ID?.trim() && process.env.OAUTH_GITHUB_CLIENT_SECRET?.trim());
  if (!hasGoogle && !hasGithub) {
    fail('oauth_provider', 'Public mode requires Google OIDC or GitHub OAuth credentials');
  } else {
    pass('oauth_provider', [hasGoogle && 'Google OIDC', hasGithub && 'GitHub OAuth'].filter(Boolean).join(', '));
  }

  if (process.env.SUBSCRIPTION_CLI_ENABLED === '1') {
    fail('subscription_cli', 'SUBSCRIPTION_CLI_ENABLED=1 is strictly for local single-owner mode; set to 0 for public deployments');
  } else {
    pass('subscription_cli', 'Disabled for public mode');
  }

  if (!(process.env.OWNER_EMAIL || '').trim()) {
    warn('owner_email', 'OWNER_EMAIL is unset; Settings -> Runtime edits will be disabled in public mode');
  } else {
    pass('owner_email', 'Configured');
  }

  if (process.env.ALLOW_LOCAL_MODEL_URLS === '1') {
    warn('allow_local_model_urls', 'ALLOW_LOCAL_MODEL_URLS=1 is enabled in public mode; disable unless intentionally connecting to local model endpoints');
  }

  if (process.env.ALLOW_ROOT_DOCKER_SOCKET === '1') {
    warn('docker_socket', 'ALLOW_ROOT_DOCKER_SOCKET=1 is enabled; prefer rootless Docker or COMPUTE_PROVIDER=e2b for public hosts');
  } else {
    pass('docker_socket', `Compute provider=${process.env.COMPUTE_PROVIDER || 'headless'}`);
  }
} else {
  pass('deployment_mode', `Local single-owner mode (${appUrl})`);
  if (process.env.ALLOW_ROOT_DOCKER_SOCKET === '1') {
    warn('docker_socket', 'Using system Docker socket with hardened container flags (prefer rootless Docker if exposed publicly)');
  } else if ((process.env.COMPUTE_PROVIDER || 'headless').trim().toLowerCase() === 'docker') {
    const dockerHost = (process.env.DOCKER_HOST || `unix:///run/user/${process.getuid?.() ?? 1000}/docker.sock`).trim();
    const sockPath = dockerHost.startsWith('unix://') ? dockerHost.slice('unix://'.length) : null;
    if (sockPath && sockPath.includes('/run/user/') && fs.existsSync(sockPath)) {
      pass('docker_socket', `Rootless Docker socket active (${dockerHost})`);
    } else if (sockPath && !fs.existsSync(sockPath)) {
      warn('docker_socket', `Configured Docker socket not found (${dockerHost})`);
    } else {
      pass('docker_socket', `Docker host configured (${dockerHost})`);
    }
  }
}

// 6. Optional live health/readiness probe
if (checkLive) {
  const base = `http://127.0.0.1:${process.env.PORT || 8787}`;
  try {
    const r = await fetch(`${base}/api/ready`, { signal: AbortSignal.timeout(5000) });
    const body = await r.json().catch(() => ({}));
    if (r.ok && body.ok) pass('live_ready', `${base}/api/ready OK (${JSON.stringify(body)})`);
    else fail('live_ready', `${base}/api/ready returned HTTP ${r.status}`);
  } catch (e) {
    fail('live_ready', `Could not reach ${base}/api/ready: ${e.message}`);
  }
}

const failed = checks.filter((c) => c.status === 'fail');
const warned = checks.filter((c) => c.status === 'warn');

console.log(JSON.stringify({ ok: failed.length === 0, mode, summary: { passed: checks.length - failed.length - warned.length, warnings: warned.length, failed: failed.length }, checks }, null, 2));
if (failed.length > 0) process.exit(1);

import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { ZodError } from 'zod';
import { compatEnv, env } from './env.js';
import { db } from './db.js';
import { api } from './routes.js';
import { attachVncRelay } from './vnc.js';
import { activeComputeProvider, attachCdpRelay } from './compute/index.js';
import { initRoutines, stopRoutines } from './routines.js';
import { initTriggers, stopTriggers } from './triggers.js';
import { initProactive } from './proactive.js';
import { initRooms } from './agent/rooms.js';
import { checkinsApi } from './routes-proactive.js';
import { roomsApi } from './routes-rooms.js';
import { providersApi } from './providers/routes.js';
import { memoryApi } from './memory/routes.js';
import { approvePublicApi, phase3Api } from './routes-phase3.js';
import { enqueue, expireStaleApprovals, isBotBusy } from './agent/loop.js';
import { recoverStaleRuns, runRetentionSweep, sweepOverdueDelegations } from './runtime/run-engine.js';
import { desSelfTest } from './lib/des.js';
import { configApi } from './routes-config.js';
import { settingsApi } from './routes-settings.js';
import { startIdleWatcher } from './idle.js';
import { mcpApi } from './mcp.js';
import { externalMcpApi } from './mcp/external.js';
import { mcpServersApi } from './mcp/routes.js';
import { closeStdioMcpServers } from './mcp/stdio-client.js';
import { legalApi } from './legal/routes.js';
import { sweepCourtDeadlineAlerts } from './legal/deadline-alerts.js';
import { sweepCrmRechecks } from './legal/crm-rechecks.js';
import { catalogApi } from './catalog/routes.js';
import { initCatalogAutoSync, stopCatalogAutoSync } from './catalog/sync.js';
import { initEngines } from './engine.js';
import { sameOriginWrites } from './lib/auth.js';
import { streamingContentLengthGuard } from './lib/stream-upload.js';

if (!desSelfTest()) throw new Error('DES self-test failed');
initRooms();
// Phase 2 crash recovery: mark in-flight non-idempotent tools indeterminate; preserve waiting_approval runs across restarts!
recoverStaleRuns();
// Expire only legacy non-durable approvals (run_id IS NULL).
expireStaleApprovals();

const app = new Hono();

app.onError((err, c) => {
  if (err instanceof ZodError) {
    const first = err.issues[0];
    return c.json({ error: first ? `${first.path.join('.') || 'input'}: ${first.message}` : 'Invalid request payload' }, 400);
  }
  if (err instanceof SyntaxError && /json/i.test(err.message)) {
    return c.json({ error: 'Malformed JSON body' }, 400);
  }
  console.error('[bothq] unhandled error:', err);
  return c.json({ error: 'Internal server error' }, 500);
});

const isHttpsDeployment = env.appUrl.startsWith('https://') || env.serverUrl.startsWith('https://');

const DEFAULT_SPA_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws: wss: https://api.openai.com wss://api.openai.com https://api.x.ai wss://api.x.ai; worker-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

// Core browser security headers on every response (clickjacking, MIME sniffing, Referer leakage, Permissions-Policy, HSTS).
// Routes that set a stricter Content-Security-Policy (e.g. per-request nonce on /api/apps/callback or /approve/:token)
// keep theirs; frame-ancestors 'none' is always guaranteed.
app.use('*', async (c, next) => {
  await next();
  const csp = c.res.headers.get('Content-Security-Policy');
  if (!csp) c.res.headers.set('Content-Security-Policy', DEFAULT_SPA_CSP);
  else if (!/(^|;)\s*frame-ancestors(\s|;|$)/i.test(csp)) c.res.headers.set('Content-Security-Policy', `${csp.replace(/[;\s]+$/, '')}; frame-ancestors 'none'`);
  if (!c.res.headers.has('X-Frame-Options')) c.res.headers.set('X-Frame-Options', 'DENY');
  if (!c.res.headers.has('X-Content-Type-Options')) c.res.headers.set('X-Content-Type-Options', 'nosniff');
  if (!c.res.headers.has('Referrer-Policy')) c.res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!c.res.headers.has('Permissions-Policy')) c.res.headers.set('Permissions-Policy', 'microphone=(self), camera=(), geolocation=(), usb=()');
  if (isHttpsDeployment && !c.res.headers.has('Strict-Transport-Security')) {
    c.res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
});

// Request payload caps (streaming up to MAX_UPLOAD_MB [default 500 MB] for workspace & legal evidence uploads;
// 25 MB for multipart voice STT uploads; 64 KB for public /approve/*; 2 MB for all other JSON API/MCP routes).
// Set Connection: close on early 413 rejections so HTTP/1.1 keep-alive clients never reuse a socket with unread body bytes.
const payloadTooLarge = (c: { json: (data: unknown, status: 413, headers: Record<string, string>) => Response }) =>
  c.json({ error: 'Payload too large' }, 413, { Connection: 'close' });
const sttBodyLimit = bodyLimit({ maxSize: 25 * 1024 * 1024, onError: payloadTooLarge });
const kycBodyLimit = bodyLimit({ maxSize: 10 * 1024 * 1024, onError: payloadTooLarge });
const largeUploadGuard = streamingContentLengthGuard(env.maxUploadBytes + 2 * 1024 * 1024);
const approveBodyLimit = bodyLimit({ maxSize: 64 * 1024, onError: payloadTooLarge });
const defaultBodyLimit = bodyLimit({ maxSize: 2 * 1024 * 1024, onError: payloadTooLarge });
app.use('/api/voice/stt', sttBodyLimit);
app.use('/api/legal/crm/engagements/:id/kyc-artifact', kycBodyLimit);
app.use('/api/legal/matters/:id/evidence', largeUploadGuard);
app.use('/api/bots/:id/files/upload', largeUploadGuard);
app.use('/api/*', async (c, next) => {
  if (
    c.req.path === '/api/voice/stt' ||
    /^\/api\/legal\/crm\/engagements\/[^/]+\/kyc-artifact$/.test(c.req.path) ||
    /^\/api\/bots\/[^/]+\/files\/upload$/.test(c.req.path) ||
    /^\/api\/legal\/matters\/[^/]+\/evidence$/.test(c.req.path)
  ) {
    return next();
  }
  return defaultBodyLimit(c, next);
});
app.use('/mcp/*', defaultBodyLimit);
app.use('/approve/*', approveBodyLimit);

// Cookie-authenticated writes must come from the app's own pages (CSRF; see sameOriginWrites).
app.use('/api/*', sameOriginWrites);
app.use('/approve/*', sameOriginWrites);
app.get('/api/health', (c) => c.json({ ok: true, engine: 'v2-runtime', computeProvider: env.computeProvider }));
app.get('/api/ready', (c) => {
  c.header('Cache-Control', 'no-store');
  try {
    const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
    if (row?.ok !== 1) throw new Error('db check failed');
    return c.json({ ok: true, db: 'ok' });
  } catch {
    return c.json({ ok: false, db: 'error' }, 503);
  }
});
// Public out-of-band signed-POST approval confirmation (GET is strictly read-only; POST enforces HMAC CSRF + single-use token).
app.route('/approve', approvePublicApi);
// Scoped Inbound External MCP Gateway for Cursor / Claude Desktop / Windsurf (revocable Bearer tokens).
app.route('/mcp/external', externalMcpApi);
// The app's tools for the agent engines (MCP, strictly loopback-only).
app.route('/mcp', mcpApi);
app.route('/api/mcp-servers', mcpServersApi);
app.route('/api/legal', legalApi);
app.route('/api/catalog', catalogApi);
app.route('/api/providers', providersApi);
app.route('/api/memory', memoryApi);
app.route('/api/checkins', checkinsApi);
app.route('/api/rooms', roomsApi);
app.route('/api', phase3Api);
app.route('/api', api);
app.route('/api', configApi);
app.route('/api', settingsApi);
// Never let unknown /api/* paths fall through to index.html.
app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

// Serve the built web app in production with proper cache headers for hashed assets, sw.js, and SPA index.html.
const webDist = path.resolve(new URL('.', import.meta.url).pathname, '../../web/dist');
if (fs.existsSync(webDist)) {
  const indexHtmlPath = path.join(webDist, 'index.html');
  const cachedIndexHtml = fs.existsSync(indexHtmlPath) ? fs.readFileSync(indexHtmlPath, 'utf8') : null;
  app.use('/assets/*', async (c, next) => {
    await next();
    const ct = c.res.headers.get('content-type') ?? '';
    if (c.res.status === 200 && !ct.includes('text/html')) {
      c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
  });
  app.use('/sw.js', async (c, next) => {
    await next();
    if (c.res.status === 200) {
      c.res.headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      c.res.headers.set('Service-Worker-Allowed', '/');
    }
  });
  app.use('/', async (c, next) => {
    await next();
    if (c.res.status === 200) c.res.headers.set('Cache-Control', 'no-cache');
  });
  app.use('/index.html', async (c, next) => {
    await next();
    if (c.res.status === 200) c.res.headers.set('Cache-Control', 'no-cache');
  });
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDist) }));
  // Never serve SPA index.html for missing hashed bundles or missing service worker.
  app.all('/assets/*', (c) => c.text('Not found', 404, { 'Cache-Control': 'no-store' }));
  app.all('/sw.js', (c) => c.text('Not found', 404, { 'Cache-Control': 'no-store' }));
  app.get('*', (c) => {
    const html = cachedIndexHtml ?? fs.readFileSync(indexHtmlPath, 'utf8');
    return c.html(html, 200, { 'Cache-Control': 'no-cache' });
  });
}

const server = serve({ fetch: app.fetch, port: env.port, hostname: env.host }, (info) => console.log(`[bothq] server on http://localhost:${info.port} (listening on ${env.host ?? 'every interface'})`));
attachVncRelay(server as unknown as Server);
attachCdpRelay(server as unknown as Server);
// BOTHQ_NO_SCHEDULER=1 for extra dev/test servers sharing a database copy, so routines and triggers don't fire twice.
if (compatEnv('NO_SCHEDULER') !== '1') {
  initRoutines(enqueue);
  void initTriggers(enqueue);
  initProactive(enqueue);
  initCatalogAutoSync();
  setInterval(() => sweepOverdueDelegations(), 60_000).unref();
  setTimeout(() => void sweepCourtDeadlineAlerts().catch(() => {}), 30_000).unref();
  setInterval(() => void sweepCourtDeadlineAlerts().catch(() => {}), 60 * 60_000).unref();
  setTimeout(() => void sweepCrmRechecks().catch(() => {}), 45_000).unref();
  setInterval(() => void sweepCrmRechecks().catch(() => {}), 15 * 60_000).unref();
} else console.log('[bothq] scheduler disabled (BOTHQ_NO_SCHEDULER=1)');
const idleHandle = startIdleWatcher({
  isBotBusy,
  sleepBot:
    env.computeProvider === 'docker' || env.computeProvider === 'e2b'
      ? (botId) => activeComputeProvider()?.sleep(botId) ?? Promise.resolve()
      : undefined,
});
setTimeout(() => runRetentionSweep(), 60_000).unref();
setInterval(() => runRetentionSweep(), 6 * 3600_000).unref();
if (env.legacyHermesEnabled) {
  initEngines();
}

let shuttingDown = false;
let dbFinalized = false;
function finalizeDb() {
  if (dbFinalized) return;
  dbFinalized = true;
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* ignore */ }
  try { db.close(); } catch { /* ignore */ }
}

function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[bothq] received ${signal}, shutting down cleanly`);
  idleHandle.stop();
  stopRoutines();
  stopTriggers();
  stopCatalogAutoSync();
  closeStdioMcpServers();
  const forceExit = setTimeout(() => {
    finalizeDb();
    process.exit(0);
  }, 3000);
  forceExit.unref();
  const srv = server as unknown as Server & { closeIdleConnections?: () => void; closeAllConnections?: () => void };
  srv.close(() => {
    finalizeDb();
    process.exit(0);
  });
  srv.closeIdleConnections?.();
  setTimeout(() => srv.closeAllConnections?.(), 1000).unref();
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

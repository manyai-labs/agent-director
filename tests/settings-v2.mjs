// Chief of Staff Settings, Runtime Configuration & R1/R2 Backend Acceptance Suite
// Run after `npm run build`: node tests/settings-v2.mjs
//
// Self-contained HTTP + DB verification against a throwaway server (no external network calls)
// covering SPEC.md §3.1, §3.2, and §7.2:
// 1. Runtime / System Settings (GET/PUT/DELETE /api/settings/runtime): .env defaults, DB overrides,
//    owner-only 403, non-owner diagnostics redaction, audit log, live effect on idleMinutes,
//    dvrKeyframesEnabled, and allowLocalModelUrls.
// 2. Integration Keys (GET/PUT /api/settings/integrations): AES-256-GCM encrypted vault storage,
//    masked keyHint (no plaintext leaks), non-owner redaction/403, live hasComposio()/hasE2b() toggle,
//    and vault delete fallback to .env.
// 3. Audit Log Viewer (GET /api/audit): filtering (botId, actor, action substring with wildcard safety),
//    composite cursor pagination (createdAt:id) across same-ms rows, and cross-user isolation.
// 4. Routine Create & Full Edit (POST /api/bots/:id/routines, PATCH /api/routines/:id): cron/timezone/
//    event:/room validations (400), full field updates, backwards-compatible { enabled } toggle, cross-user 404.
// 5. Daily Spend Telemetry & Model Providers (GET /api/providers/usage-limits, GET /api/providers,
//    PATCH /api/providers/:id, GET /api/providers/:id/models): UTC daily spend aggregation, envProviderKeys,
//    label/baseUrl/secret/status updates, and curated model metadata.
// 6. Account Profile, Linked Identities & Session Revocation (GET /api/account, PATCH /api/account/profile,
//    POST /api/account/sessions/revoke-others): active session count, auth_identities, revoking other
//    sessions while preserving caller session (including legacy cookie precedence).
// 7. R1 Backend Contracts: GET/PUT /api/checkins + POST /api/checkins/now, GET /api/memory/status +
//    GET /api/bots/:id/settings (hermesImportAvailable) + POST /api/memory/ratify, POST /api/bots/import-blueprint
//    (pausedRoutines/enabledRoutines/clampedAllowPolicies), PATCH /api/bots/:id (pinned), CDP recordings CRUD,
//    and GET /api/computer/details + POST /api/computer/suspend + POST /api/computer/ensure.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const ENTRY = path.join(ROOT, 'server/dist/index.js');
if (!fs.existsSync(ENTRY)) throw new Error('server/dist/index.js is missing: run `npm run build` first');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bothq-settings-v2-'));
const DATA_DIR = path.join(TMP, 'data');
const DB_PATH = path.join(TMP, 'settings-v2.db');
fs.mkdirSync(DATA_DIR, { recursive: true });

const SECRET = crypto.randomBytes(32).toString('hex');
const OWNER_EMAIL = 'owner@example.test';
const OTHER_EMAIL = 'other@example.test';
const ENV_XAI_KEY = 'xai-env-secret-do-not-leak-1234';
const ENV_E2B_KEY = 'e2b-env-secret-do-not-leak-5678';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: e?.stack ?? String(e) });
    console.log(`FAIL ${name}: ${e?.stack ?? e?.message ?? e}`);
  }
}

const unhandledErrors = [];
const onUnhandled = (err) => unhandledErrors.push(err);
process.on('unhandledRejection', onUnhandled);

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// Local mock OpenAI-compatible server for testing allowLocalModelUrls live toggle
const mockModelServer = http.createServer((req, res) => {
  const p = (req.url || '/').split('?')[0];
  if (p === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'local-test-model', object: 'model' }] }));
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});
await new Promise((r) => mockModelServer.listen(0, '127.0.0.1', r));
const MOCK_LOCAL_MODEL_URL = `http://127.0.0.1:${mockModelServer.address().port}/v1`;

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
const GUARD = ['--import', path.join(ROOT, 'tests/no-outbound.mjs')];

const blockedOutbound = new Set();
let serverProc = null;
let serverOut = '';
let db = null;

async function startServer() {
  serverProc = spawn(process.execPath, [...GUARD, ENTRY], {
    cwd: path.join(ROOT, 'server'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: TMP,
      NODE_ENV: 'test',
      TELEMETRY_DISABLED: 'true',
      PORT: String(PORT),
      HOST: '127.0.0.1',
      APP_URL: 'http://localhost:5173',
      SERVER_URL: BASE,
      MCP_BASE_URL: BASE,
      DB_PATH,
      DATA_DIR,
      SESSION_SECRET: SECRET,
      OWNER_EMAIL,
      DEV_LOGIN: '1',
      SUBSCRIPTION_CLI_ENABLED: '0',
      COMPUTE_PROVIDER: 'headless',
      BOTHQ_NO_SCHEDULER: '1',
      // Explicit .env defaults to test fallback + diagnostics
      IDLE_SUSPEND_MIN: '15',
      DVR_KEYFRAMES_ENABLED: '1',
      RETENTION_DAYS: '45',
      MAX_ACTIVE_CONTAINERS: '6',
      ALLOW_LOCAL_MODEL_URLS: '0',
      XAI_VOICE_MODEL: 'grok-voice-env-default',
      XAI_STT_MODEL: 'grok-stt-env-default',
      XAI_API_KEY: ENV_XAI_KEY,
      E2B_API_KEY: ENV_E2B_KEY,
      COMPOSIO_API_KEY: '',
      ALI_MEMORY_URL: '',
      ORGO_API_KEY: '',
    },
  });
  serverProc.stdout.on('data', (d) => {
    serverOut += d;
  });
  serverProc.stderr.on('data', (d) => {
    const s = String(d);
    serverOut += s;
    for (const m of s.matchAll(/\[no-outbound\] blocked a connection to (\S+)/g)) {
      blockedOutbound.add(m[1]);
    }
  });

  for (let i = 0; i < 80; i++) {
    if (serverProc.exitCode !== null) break;
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      /* waiting */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server did not start:\n${serverOut}`);
}

async function apiReq(p, { cookie, cookieHeader, method, body, headers } = {}) {
  const hdrs = {
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(cookieHeader ? { cookie: cookieHeader } : cookie ? { cookie: `bothq_session=${cookie}` } : {}),
    ...(headers ?? {}),
  };
  const res = await fetch(`${BASE}${p}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: hdrs,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON */
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function devLogin(email, name) {
  const res = await apiReq('/api/auth/dev', { body: { email, name } });
  assert.equal(res.status, 200, `dev login failed for ${email}: ${res.text}`);
  const setCookies = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? ''];
  const cookie = setCookies.join(';').match(/bothq_session=([^;]+)/)?.[1];
  assert.ok(cookie, 'session cookie must be issued');
  return cookie;
}

try {
  await startServer();
  db = new Database(DB_PATH);

  const ownerCookie = await devLogin(OWNER_EMAIL, 'Instance Owner');
  const otherCookie = await devLogin(OTHER_EMAIL, 'Secondary User');

  const ownerMe = (await apiReq('/api/auth/me', { cookie: ownerCookie })).json.user;
  const otherMe = (await apiReq('/api/auth/me', { cookie: otherCookie })).json.user;
  const ownerBots = (await apiReq('/api/bots', { cookie: ownerCookie })).json.bots;
  const otherBots = (await apiReq('/api/bots', { cookie: otherCookie })).json.bots;
  const ownerBotId = ownerBots.find((b) => b.isPrimary).id;
  const otherBotId = otherBots.find((b) => b.isPrimary).id;

  // =========================================================================
  // 1. Runtime / System Settings (GET / PUT / DELETE /api/settings/runtime)
  // =========================================================================
  await test('Runtime Settings: GET returns .env defaults, overrides=false, diagnostics without plaintext secrets', async () => {
    const r = await apiReq('/api/settings/runtime', { cookie: ownerCookie });
    assert.equal(r.status, 200);
    assert.equal(r.json.canEdit, true);
    assert.deepEqual(r.json.settings, {
      idleSuspendMin: 15,
      dvrKeyframesEnabled: true,
      retentionDays: 45,
      maxActiveContainers: 6,
      allowLocalModelUrls: false,
      voiceModel: 'grok-voice-env-default',
      sttModel: 'grok-stt-env-default',
    });
    for (const k of Object.keys(r.json.settings)) {
      assert.equal(r.json.overrides[k], false, `override.${k} should default to false`);
    }
    assert.equal(r.json.diagnostics.computeProvider, 'headless');
    assert.equal(r.json.diagnostics.e2b.keyConfigured, true);
    assert.equal(r.json.diagnostics.e2b.keySource, 'env');
    assert.equal(r.json.diagnostics.composio.keyConfigured, false);
    assert.equal(r.json.diagnostics.composio.keySource, 'none');
    assert.ok(r.json.diagnostics.envProviderKeys.includes('xai'), 'envProviderKeys must include xai');
    assert.equal(r.text.includes(ENV_XAI_KEY), false, 'Must never expose env XAI key');
    assert.equal(r.text.includes(ENV_E2B_KEY), false, 'Must never expose env E2B key');

    const comp = await apiReq('/api/computer/details', { cookie: ownerCookie });
    assert.equal(comp.status, 200);
    assert.equal(comp.json.hibernation.idleMinutes, 15);
  });

  await test('Runtime Settings: PUT validates bounds, persists overrides, records audit, and takes live runtime effect', async () => {
    const bad1 = await apiReq('/api/settings/runtime', {
      cookie: ownerCookie,
      method: 'PUT',
      body: { idleSuspendMin: 0 },
    });
    assert.equal(bad1.status, 400);

    const bad2 = await apiReq('/api/settings/runtime', {
      cookie: ownerCookie,
      method: 'PUT',
      body: { maxActiveContainers: 99 },
    });
    assert.equal(bad2.status, 400);

    const bad3 = await apiReq('/api/settings/runtime', {
      cookie: ownerCookie,
      method: 'PUT',
      body: { voiceModel: '   ' },
    });
    assert.equal(bad3.status, 400);

    // Confirm local model URL is blocked while allowLocalModelUrls=false
    const blockedProv = await apiReq('/api/providers', {
      cookie: ownerCookie,
      body: {
        providerId: 'custom',
        authMode: 'api_key',
        label: 'Local Ollama Blocked',
        baseUrl: MOCK_LOCAL_MODEL_URL,
        secret: 'sk-local-test-123456',
      },
    });
    assert.equal(blockedProv.status, 400, 'Loopback provider URL must be blocked when allowLocalModelUrls=false');

    // Update runtime settings
    const put = await apiReq('/api/settings/runtime', {
      cookie: ownerCookie,
      method: 'PUT',
      body: {
        idleSuspendMin: 27,
        dvrKeyframesEnabled: false,
        retentionDays: 90,
        maxActiveContainers: 2,
        allowLocalModelUrls: true,
        voiceModel: 'grok-voice-override',
        sttModel: 'grok-stt-override',
      },
    });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json.settings, {
      idleSuspendMin: 27,
      dvrKeyframesEnabled: false,
      retentionDays: 90,
      maxActiveContainers: 2,
      allowLocalModelUrls: true,
      voiceModel: 'grok-voice-override',
      sttModel: 'grok-stt-override',
    });
    for (const k of Object.keys(put.json.settings)) {
      assert.equal(put.json.overrides[k], true, `override.${k} should be true`);
    }

    // Live effect 1: /api/computer/details hibernation.idleMinutes reflects runtime override
    const comp = await apiReq('/api/computer/details', { cookie: ownerCookie });
    assert.equal(comp.status, 200);
    assert.equal(comp.json.hibernation.idleMinutes, 27);

    // Live effect 2: dvrKeyframesEnabled=false skips POST /api/runs/:runId/keyframes (400), true enables (201)
    const runId = `run_kf_${crypto.randomBytes(4).toString('hex')}`;
    db.prepare(
      "INSERT INTO runs(id,bot_id,user_id,trigger_kind,runtime_id,status,started_at) VALUES (?,?,?,'user','direct','running',?)",
    ).run(runId, ownerBotId, ownerMe.id, Date.now());
    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const kfDisabled = await apiReq(`/api/runs/${runId}/keyframes`, {
      cookie: ownerCookie,
      body: { stepSeq: 1, imageB64: tinyPngB64, mime: 'image/png', caption: 'disabled check' },
    });
    assert.equal(kfDisabled.status, 400, 'Keyframe should be skipped when dvrKeyframesEnabled=false');

    await apiReq('/api/settings/runtime', {
      cookie: ownerCookie,
      method: 'PUT',
      body: { dvrKeyframesEnabled: true },
    });
    const kfEnabled = await apiReq(`/api/runs/${runId}/keyframes`, {
      cookie: ownerCookie,
      body: { stepSeq: 1, imageB64: tinyPngB64, mime: 'image/png', caption: 'enabled check' },
    });
    assert.equal(kfEnabled.status, 201, 'Keyframe should persist once dvrKeyframesEnabled=true');

    // Live effect 3: allowLocalModelUrls=true allows loopback provider creation
    const allowedProv = await apiReq('/api/providers', {
      cookie: ownerCookie,
      body: {
        providerId: 'custom',
        authMode: 'api_key',
        label: 'Local Ollama Allowed',
        baseUrl: MOCK_LOCAL_MODEL_URL,
        secret: 'sk-local-test-123456',
      },
    });
    assert.equal(allowedProv.status, 201, `Loopback provider should succeed when allowLocalModelUrls=true: ${allowedProv.text}`);
    // Clean up custom credential
    await apiReq(`/api/providers/${allowedProv.json.credential.id}`, { cookie: ownerCookie, method: 'DELETE' });

    // Audit entry recorded
    const audit = await apiReq('/api/audit?action=runtime_settings', { cookie: ownerCookie });
    assert.equal(audit.status, 200);
    assert.ok(audit.json.entries.some((e) => e.action === 'runtime_settings:update'));
  });

  await test('Runtime Settings: non-owner receives redacted diagnostics & 403 on PUT/DELETE; owner DELETE restores .env defaults', async () => {
    const nonOwnerGet = await apiReq('/api/settings/runtime', { cookie: otherCookie });
    assert.equal(nonOwnerGet.status, 200);
    assert.equal(nonOwnerGet.json.canEdit, false);
    assert.equal(nonOwnerGet.json.diagnostics.docker.dockerHost, '', 'Non-owner must receive redacted dockerHost');
    assert.deepEqual(nonOwnerGet.json.diagnostics.envProviderKeys, [], 'Non-owner must receive empty envProviderKeys');

    const nonOwnerPut = await apiReq('/api/settings/runtime', {
      cookie: otherCookie,
      method: 'PUT',
      body: { idleSuspendMin: 5 },
    });
    assert.equal(nonOwnerPut.status, 403);

    const nonOwnerDel = await apiReq('/api/settings/runtime', {
      cookie: otherCookie,
      method: 'DELETE',
    });
    assert.equal(nonOwnerDel.status, 403);

    const del = await apiReq('/api/settings/runtime', { cookie: ownerCookie, method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal(del.json.settings.idleSuspendMin, 15);
    assert.equal(del.json.settings.allowLocalModelUrls, false);
    assert.equal(del.json.overrides.idleSuspendMin, false);
    assert.equal(del.json.overrides.allowLocalModelUrls, false);

    const comp = await apiReq('/api/computer/details', { cookie: ownerCookie });
    assert.equal(comp.json.hibernation.idleMinutes, 15);
  });

  // =========================================================================
  // 2. Integration Keys (GET / PUT /api/settings/integrations)
  // =========================================================================
  await test('Integration Keys: AES-256-GCM vault override, masked keyHint, non-owner redaction/403, live hasComposio() & fallback', async () => {
    const initOwner = await apiReq('/api/settings/integrations', { cookie: ownerCookie });
    assert.equal(initOwner.status, 200);
    assert.equal(initOwner.json.canEdit, true);
    assert.deepEqual(initOwner.json.integrations.composio, { configured: false, source: 'none', keyHint: null });
    assert.equal(initOwner.json.integrations.e2b.configured, true);
    assert.equal(initOwner.json.integrations.e2b.source, 'env');
    assert.ok(typeof initOwner.json.integrations.e2b.keyHint === 'string' && initOwner.json.integrations.e2b.keyHint.length > 0);
    assert.equal(initOwner.text.includes(ENV_E2B_KEY), false);

    // Composio initially unconfigured
    const appsBefore = await apiReq('/api/apps', { cookie: ownerCookie });
    assert.equal(appsBefore.status, 200);
    assert.equal(appsBefore.json.configured, false);
    const connectBefore = await apiReq('/api/apps/slack/connect', { cookie: ownerCookie, body: {} });
    assert.equal(connectBefore.status, 503);

    // Non-owner read is redacted and write is 403
    const initOther = await apiReq('/api/settings/integrations', { cookie: otherCookie });
    assert.equal(initOther.status, 200);
    assert.equal(initOther.json.canEdit, false);
    assert.equal(initOther.json.integrations.e2b.keyHint, null, 'Non-owner must not see keyHint');
    const otherPut = await apiReq('/api/settings/integrations', {
      cookie: otherCookie,
      method: 'PUT',
      body: { composioApiKey: 'cmp_hijack_123456' },
    });
    assert.equal(otherPut.status, 403);

    // Owner writes vault-encrypted integration keys
    const secretComposio = 'cmp_live_secret_9988776655';
    const secretE2b = 'e2b_vault_secret_11223344';
    const put = await apiReq('/api/settings/integrations', {
      cookie: ownerCookie,
      method: 'PUT',
      body: { composioApiKey: secretComposio, e2bApiKey: secretE2b },
    });
    assert.equal(put.status, 200);
    assert.equal(put.json.integrations.composio.configured, true);
    assert.equal(put.json.integrations.composio.source, 'vault');
    assert.ok(put.json.integrations.composio.keyHint);
    assert.equal(put.json.integrations.e2b.configured, true);
    assert.equal(put.json.integrations.e2b.source, 'vault');
    assert.equal(put.text.includes(secretComposio), false, 'Plaintext composio key must never appear in response');
    assert.equal(put.text.includes(secretE2b), false, 'Plaintext e2b key must never appear in response');

    // Verify encrypted DB row
    const row = db.prepare("SELECT key_id, secret_enc, iv, tag FROM integration_keys WHERE key_name='COMPOSIO_API_KEY'").get();
    assert.ok(row && Buffer.isBuffer(row.secret_enc) && Buffer.isBuffer(row.iv) && Buffer.isBuffer(row.tag));
    assert.equal(row.secret_enc.includes(Buffer.from(secretComposio)), false);

    // Runtime diagnostics reflect vault key immediately
    const rt = await apiReq('/api/settings/runtime', { cookie: ownerCookie });
    assert.equal(rt.json.diagnostics.composio.keyConfigured, true);
    assert.equal(rt.json.diagnostics.composio.keySource, 'vault');
    assert.equal(rt.json.diagnostics.e2b.keySource, 'vault');

    // Clear vault keys -> composio returns to none, e2b falls back to env
    const cleared = await apiReq('/api/settings/integrations', {
      cookie: ownerCookie,
      method: 'PUT',
      body: { composioApiKey: null, e2bApiKey: '' },
    });
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json.integrations.composio, { configured: false, source: 'none', keyHint: null });
    assert.equal(cleared.json.integrations.e2b.configured, true);
    assert.equal(cleared.json.integrations.e2b.source, 'env');

    const appsAfter = await apiReq('/api/apps', { cookie: ownerCookie });
    assert.equal(appsAfter.json.configured, false);
  });

  // =========================================================================
  // 3. Audit Log Viewer (GET /api/audit)
  // =========================================================================
  await test('Audit Log: filtering (botId, actor, action substring), same-ms composite cursor pagination, cross-user isolation', async () => {
    const ownerBot2Res = await apiReq('/api/bots', { cookie: ownerCookie, body: { name: 'AuditBot2' } });
    assert.equal(ownerBot2Res.status, 200);
    const ownerBot2Id = ownerBot2Res.json.bot.id;

    const sameTs = Date.now() + 50_000;
    const ins = db.prepare(
      'INSERT INTO audit_log(id,user_id,bot_id,run_id,actor,action,detail_json,created_at) VALUES (?,?,?,?,?,?,?,?)',
    );
    ins.run('aud_s1', ownerMe.id, ownerBotId, 'run_a', 'bot', 'custom_audit:alpha_1', '{"n":1}', sameTs);
    ins.run('aud_s2', ownerMe.id, ownerBotId, 'run_a', 'bot', 'custom_audit:alpha_2', '{"n":2}', sameTs);
    ins.run('aud_s3', ownerMe.id, ownerBot2Id, null, 'policy', 'custom_audit:beta_3', '{"n":3}', sameTs + 1);
    ins.run('aud_s4', ownerMe.id, ownerBotId, null, 'user', 'custom_audit:100%_exact', '{"n":4}', sameTs + 2);
    ins.run('aud_other', otherMe.id, otherBotId, null, 'user', 'other_user:secret_action', '{"secret":true}', sameTs + 3);

    // Cross-user isolation
    const otherAudit = await apiReq('/api/audit', { cookie: otherCookie });
    assert.equal(otherAudit.status, 200);
    assert.equal(otherAudit.json.entries.some((e) => e.id.startsWith('aud_s')), false, 'Other user must not see owner audit entries');
    assert.ok(otherAudit.json.entries.some((e) => e.id === 'aud_other'));

    const ownerAudit = await apiReq('/api/audit', { cookie: ownerCookie });
    assert.equal(ownerAudit.json.entries.some((e) => e.id === 'aud_other'), false, 'Owner must not see other user audit entries');

    // Filter by botId & actor
    const byBotActor = await apiReq(`/api/audit?botId=${encodeURIComponent(ownerBot2Id)}&actor=policy`, { cookie: ownerCookie });
    assert.equal(byBotActor.status, 200);
    assert.equal(byBotActor.json.entries.length, 1);
    assert.equal(byBotActor.json.entries[0].id, 'aud_s3');
    assert.equal(byBotActor.json.entries[0].botName, 'AuditBot2');

    // Filter by action substring without wildcard injection (% matches literal % only)
    const pctFilter = await apiReq(`/api/audit?action=${encodeURIComponent('100%')}`, { cookie: ownerCookie });
    assert.equal(pctFilter.status, 200);
    assert.equal(pctFilter.json.entries.length, 1);
    assert.equal(pctFilter.json.entries[0].id, 'aud_s4');

    // Composite cursor pagination across same-millisecond rows
    const page1 = await apiReq('/api/audit?action=custom_audit:&limit=2', { cookie: ownerCookie });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.entries.length, 2);
    assert.equal(page1.json.hasMore, true);
    assert.ok(page1.json.nextCursor);
    assert.deepEqual(
      page1.json.entries.map((e) => e.id),
      ['aud_s4', 'aud_s3'],
    );

    const page2 = await apiReq(`/api/audit?action=custom_audit:&limit=2&before=${encodeURIComponent(page1.json.nextCursor)}`, {
      cookie: ownerCookie,
    });
    assert.equal(page2.status, 200);
    assert.equal(page2.json.entries.length, 2);
    assert.equal(page2.json.hasMore, false);
    assert.deepEqual(
      page2.json.entries.map((e) => e.id),
      ['aud_s2', 'aud_s1'],
    );
  });

  // =========================================================================
  // 4. Routine Create & Full Edit (POST /api/bots/:id/routines, PATCH /api/routines/:id)
  // =========================================================================
  await test('Routines: POST create + PATCH full edit + validation (cron, timezone, event:, room, cross-user)', async () => {
    // Room bot rejected (createRoom requires 2 agent bots)
    const botForRoom2 = await apiReq('/api/bots', { cookie: ownerCookie, body: { name: 'RoomHelperBot' } });
    assert.equal(botForRoom2.status, 200);
    const roomRes = await apiReq('/api/rooms', {
      cookie: ownerCookie,
      body: { name: 'RoomTest', botIds: [ownerBotId, botForRoom2.json.bot.id] },
    });
    assert.equal(roomRes.status, 200);
    const roomId = roomRes.json.id;

    const roomRoutine = await apiReq(`/api/bots/${roomId}/routines`, {
      cookie: ownerCookie,
      body: { name: 'Bad', prompt: 'Hi', schedule: '0 9 * * *' },
    });
    assert.equal(roomRoutine.status, 400);

    // Cross-user bot 404
    const crossCreate = await apiReq(`/api/bots/${otherBotId}/routines`, {
      cookie: ownerCookie,
      body: { name: 'Hijack', prompt: 'Hi', schedule: '0 9 * * *' },
    });
    assert.equal(crossCreate.status, 404);

    // Validation errors: invalid cron, invalid timezone, event: prefix
    assert.equal(
      (await apiReq(`/api/bots/${ownerBotId}/routines`, {
        cookie: ownerCookie,
        body: { name: 'BadCron', prompt: 'Run', schedule: 'not a cron' },
      })).status,
      400,
    );
    assert.equal(
      (await apiReq(`/api/bots/${ownerBotId}/routines`, {
        cookie: ownerCookie,
        body: { name: 'BadTz', prompt: 'Run', schedule: '0 9 * * *', timezone: 'Mars/Olympus' },
      })).status,
      400,
    );
    assert.equal(
      (await apiReq(`/api/bots/${ownerBotId}/routines`, {
        cookie: ownerCookie,
        body: { name: 'EventPrefix', prompt: 'Run', schedule: 'event:GMAIL_NEW_GMAIL_MESSAGE' },
      })).status,
      400,
    );

    // Create routine
    const created = await apiReq(`/api/bots/${ownerBotId}/routines`, {
      cookie: ownerCookie,
      body: {
        name: 'Weekday Standup',
        prompt: 'Compile status updates',
        schedule: '0 9 * * 1-5',
        timezone: 'America/New_York',
        enabled: true,
      },
    });
    assert.equal(created.status, 201, `Create routine failed: ${created.text}`);
    const r = created.json.routine;
    assert.equal(r.name, 'Weekday Standup');
    assert.equal(r.prompt, 'Compile status updates');
    assert.equal(r.schedule, '0 9 * * 1-5');
    assert.equal(r.timezone, 'America/New_York');
    assert.equal(r.enabled, true);

    // Full PATCH edit
    const patched = await apiReq(`/api/routines/${r.id}`, {
      cookie: ownerCookie,
      method: 'PATCH',
      body: {
        name: 'Daily Digest',
        prompt: 'Compile priority digest',
        schedule: '30 8 * * *',
        timezone: 'Europe/London',
        enabled: false,
      },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.routine.name, 'Daily Digest');
    assert.equal(patched.json.routine.prompt, 'Compile priority digest');
    assert.equal(patched.json.routine.schedule, '30 8 * * *');
    assert.equal(patched.json.routine.timezone, 'Europe/London');
    assert.equal(patched.json.routine.enabled, false);

    // Backwards-compatible { enabled: true }
    const reEnabled = await apiReq(`/api/routines/${r.id}`, {
      cookie: ownerCookie,
      method: 'PATCH',
      body: { enabled: true },
    });
    assert.equal(reEnabled.status, 200);
    assert.equal(reEnabled.json.routine.enabled, true);
    assert.equal(reEnabled.json.routine.name, 'Daily Digest');

    // Invalid PATCH rejected
    assert.equal(
      (await apiReq(`/api/routines/${r.id}`, { cookie: ownerCookie, method: 'PATCH', body: { schedule: 'invalid' } })).status,
      400,
    );
    assert.equal(
      (await apiReq(`/api/routines/${r.id}`, { cookie: ownerCookie, method: 'PATCH', body: { timezone: 'Invalid/Zone' } })).status,
      400,
    );
    assert.equal(
      (await apiReq(`/api/routines/${r.id}`, { cookie: ownerCookie, method: 'PATCH', body: { schedule: 'event:FOO' } })).status,
      400,
    );

    // Cross-user PATCH 404
    assert.equal(
      (await apiReq(`/api/routines/${r.id}`, { cookie: otherCookie, method: 'PATCH', body: { enabled: false } })).status,
      404,
    );
  });

  // =========================================================================
  // 5. Daily Spend Telemetry & Model Providers
  // =========================================================================
  await test('Providers & Daily Spend: usage-limits + providers return todayUsd for current UTC day; PATCH & models work', async () => {
    const nowMs = Date.now();
    const twoDaysAgoMs = nowMs - 2 * 86_400_000;
    const insRun = db.prepare(
      "INSERT INTO runs(id,bot_id,user_id,trigger_kind,runtime_id,status,cost_usd,started_at) VALUES (?,?,?,'user','direct','completed',?,?)",
    );
    insRun.run('run_spend_1', ownerBotId, ownerMe.id, 1.25, nowMs);
    insRun.run('run_spend_2', ownerBotId, ownerMe.id, 0.5, nowMs);
    insRun.run('run_spend_old', ownerBotId, ownerMe.id, 9.99, twoDaysAgoMs);
    insRun.run('run_spend_other', otherBotId, otherMe.id, 5.0, nowMs);

    const ul = await apiReq('/api/providers/usage-limits', { cookie: ownerCookie });
    assert.equal(ul.status, 200);
    assert.ok(ul.json.limits && typeof ul.json.limits.maxUsdPerDay === 'number');
    assert.ok(Math.abs(ul.json.todayUsd - 1.75) < 1e-6, `Expected todayUsd=1.75, got ${ul.json.todayUsd}`);

    const provs = await apiReq('/api/providers', { cookie: ownerCookie });
    assert.equal(provs.status, 200);
    assert.ok(Math.abs(provs.json.todayUsd - 1.75) < 1e-6, `GET /api/providers todayUsd should be 1.75, got ${provs.json.todayUsd}`);
    assert.ok(Array.isArray(provs.json.envProviderKeys) && provs.json.envProviderKeys.includes('xai'));

    // Non-owner must NOT see host envProviderKeys on GET /api/providers
    const otherProvs = await apiReq('/api/providers', { cookie: otherCookie });
    assert.equal(otherProvs.status, 200);
    assert.deepEqual(otherProvs.json.envProviderKeys, [], 'non-owner must receive empty envProviderKeys');

    // Provider CRUD PATCH & model discovery (point baseUrl at local mock after enabling allowLocalModelUrls to stay offline)
    await apiReq('/api/settings/runtime', {
      cookie: ownerCookie,
      method: 'PUT',
      body: { allowLocalModelUrls: true },
    });
    const createdCred = await apiReq('/api/providers', {
      cookie: ownerCookie,
      body: {
        providerId: 'xai',
        authMode: 'api_key',
        label: 'Primary xAI',
        baseUrl: MOCK_LOCAL_MODEL_URL,
        secret: 'xai-test-key-11112222',
      },
    });
    assert.equal(createdCred.status, 201);
    const credId = createdCred.json.credential.id;

    const patchedCred = await apiReq(`/api/providers/${credId}`, {
      cookie: ownerCookie,
      method: 'PATCH',
      body: { label: 'Rotated xAI', secret: 'xai-test-key-33334444', status: 'disabled' },
    });
    assert.equal(patchedCred.status, 200);
    assert.equal(patchedCred.json.credential.label, 'Rotated xAI');
    assert.equal(patchedCred.json.credential.status, 'disabled');
    assert.notEqual(patchedCred.json.credential.keyHint, createdCred.json.credential.keyHint);

    const models = await apiReq(`/api/providers/${credId}/models`, { cookie: ownerCookie });
    assert.equal(models.status, 200);
    assert.ok(models.json.models.length > 0);
    const grok47 = models.json.models.find((m) => m.id === 'grok-4.7');
    assert.ok(grok47 && typeof grok47.pricingInputPerM === 'number' && typeof grok47.pricingOutputPerM === 'number');
    assert.ok(models.json.models.some((m) => m.id === 'local-test-model'), 'Live models from mock endpoint should be merged');

    await apiReq(`/api/providers/${credId}`, { cookie: ownerCookie, method: 'DELETE' });
    await apiReq('/api/settings/runtime', { cookie: ownerCookie, method: 'DELETE' });
  });

  // =========================================================================
  // 6. Account Profile, Linked Identities & Session Revocation
  // =========================================================================
  await test('Account: profile update, linked auth_identities, active sessionsCount & revoke-others (including legacy cookie precedence)', async () => {
    const sess2 = await devLogin(OWNER_EMAIL, 'Instance Owner');
    const sess3 = await devLogin(OWNER_EMAIL, 'Instance Owner');

    // Insert an expired session (must NOT count toward sessionsCount) + linked identity
    db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,owner) VALUES (?,?,?,?,0)').run(
      'expired_sess_tok',
      ownerMe.id,
      Date.now() - 100_000,
      Date.now() - 10_000,
    );
    db.prepare('INSERT OR IGNORE INTO auth_identities(provider,subject,user_id,email,created_at) VALUES (?,?,?,?,?)').run(
      'google',
      'sub-owner-123',
      ownerMe.id,
      OWNER_EMAIL,
      Date.now(),
    );

    const acc = await apiReq('/api/account', { cookie: ownerCookie });
    assert.equal(acc.status, 200);
    assert.equal(acc.json.sessionsCount, 3, 'Only active non-expired sessions should be counted');
    assert.ok(acc.json.identities.some((i) => i.provider === 'google' && i.email === OWNER_EMAIL));

    // Profile name update
    const badProf = await apiReq('/api/account/profile', {
      cookie: ownerCookie,
      method: 'PATCH',
      body: { name: '   ' },
    });
    assert.equal(badProf.status, 400);

    const prof = await apiReq('/api/account/profile', {
      cookie: ownerCookie,
      method: 'PATCH',
      body: { name: 'Alice Owner' },
    });
    assert.equal(prof.status, 200);
    assert.equal(prof.json.user.name, 'Alice Owner');
    assert.equal((await apiReq('/api/auth/me', { cookie: ownerCookie })).json.user.name, 'Alice Owner');

    // Revoke other sessions while preserving caller session
    const rev = await apiReq('/api/account/sessions/revoke-others', { cookie: ownerCookie, method: 'POST', body: {} });
    assert.equal(rev.status, 200);
    assert.equal(rev.json.ok, true);
    assert.ok(rev.json.revoked >= 2);

    assert.equal((await apiReq('/api/account', { cookie: ownerCookie })).status, 200);
    assert.equal((await apiReq('/api/account', { cookie: ownerCookie })).json.sessionsCount, 1);
    assert.equal((await apiReq('/api/account', { cookie: sess2 })).status, 401);
    assert.equal((await apiReq('/api/account', { cookie: sess3 })).status, 401);

    // Stale bothq_session + valid grokbot_session cookie precedence
    const legacyExtra = await devLogin(OWNER_EMAIL, 'Alice Owner');
    const revLegacy = await apiReq('/api/account/sessions/revoke-others', {
      cookieHeader: `bothq_session=stale_invalid_token; grokbot_session=${legacyExtra}`,
      method: 'POST',
      body: {},
    });
    assert.equal(revLegacy.status, 200, 'Valid grokbot_session fallback must succeed even when bothq_session is stale');
    assert.equal((await apiReq('/api/account', { cookie: legacyExtra })).status, 200);
    assert.equal((await apiReq('/api/account', { cookie: ownerCookie })).status, 401, 'Old session should be revoked');
  });

  // Refresh ownerCookie after legacy revoke test
  const freshOwnerCookie = await devLogin(OWNER_EMAIL, 'Alice Owner');

  // =========================================================================
  // 7. R1 Backend Contracts
  // =========================================================================
  await test('R1 Check-ins: GET/PUT/POST /api/checkins validates times & IANA timezone and returns configured flag', async () => {
    const init = await apiReq('/api/checkins', { cookie: freshOwnerCookie });
    assert.equal(init.status, 200);
    assert.equal(init.json.configured, false);

    assert.equal(
      (await apiReq('/api/checkins', { cookie: freshOwnerCookie, method: 'PUT', body: { times: ['25:00'] } })).status,
      400,
    );
    assert.equal(
      (await apiReq('/api/checkins', {
        cookie: freshOwnerCookie,
        method: 'PUT',
        body: { times: ['08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00'] },
      })).status,
      400,
    );
    assert.equal(
      (await apiReq('/api/checkins', { cookie: freshOwnerCookie, method: 'PUT', body: { timezone: 'Mars/Phobos' } })).status,
      400,
    );

    const saved = await apiReq('/api/checkins', {
      cookie: freshOwnerCookie,
      method: 'PUT',
      body: { enabled: true, times: ['09:00', '17:30'], timezone: 'America/Los_Angeles' },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.configured, true);
    assert.equal(saved.json.enabled, true);
    assert.deepEqual(saved.json.times, ['09:00', '17:30']);
    assert.equal(saved.json.timezone, 'America/Los_Angeles');

    const nowRes = await apiReq('/api/checkins/now', { cookie: freshOwnerCookie, body: {} });
    assert.equal(nowRes.status, 200);
    assert.equal(nowRes.json.ok, true);
  });

  await test('R1 Memory Status, Ratify & Bot Settings hermesImportAvailable', async () => {
    const st = await apiReq('/api/memory/status', { cookie: freshOwnerCookie });
    assert.equal(st.status, 200);
    assert.equal(st.json.provider, 'sqlite');
    assert.equal(st.json.aliMemoryEnabled, false);
    assert.equal(st.json.configured, false);
    assert.equal(st.json.healthy, true);
    assert.equal(st.json.circuitOpen, false);

    const bundle = await apiReq(`/api/bots/${ownerBotId}/settings`, { cookie: freshOwnerCookie });
    assert.equal(bundle.status, 200);
    assert.equal(bundle.json.memory.hermesImportAvailable, false);

    const rem = await apiReq('/api/memory/ratify', {
      cookie: freshOwnerCookie,
      body: { botId: ownerBotId, command: 'remember', text: 'Prefer concise bullet points.' },
    });
    assert.equal(rem.status, 200);
    assert.equal(rem.json.ok, true);
    assert.ok(rem.json.memoryId);

    for (const cmd of ['helpful', 'outdated', 'wrong', 'forget']) {
      const fb = await apiReq('/api/memory/ratify', {
        cookie: freshOwnerCookie,
        body: { botId: ownerBotId, command: cmd, memoryId: rem.json.memoryId },
      });
      assert.equal(fb.status, 200);
      assert.equal(fb.json.ok, true);
    }
  });

  await test('R1 Blueprint Import, Bot Pinning, CDP Recordings & Computer endpoints', async () => {
    const sampleYaml = `schema_version: 1
kind: bot-hq-teammate
bot:
  name: BlueprintTestBot
  role: Analyst
  instructions: Stay sharp
policies:
  - tool_pattern: save_file
    mode: allow
  - tool_pattern: sandbox_exec
    mode: ask
routines:
  - name: R1
    schedule: "0 9 * * *"
    prompt: Check status
    enabled: true
  - name: R2
    schedule: "0 18 * * *"
    prompt: Wrap up
    enabled: true
`;
    const clamped = await apiReq('/api/bots/import-blueprint', {
      cookie: freshOwnerCookie,
      body: { yaml: sampleYaml, trustAllowPolicies: false, enableRoutines: false },
    });
    assert.equal(clamped.status, 201);
    assert.equal(clamped.json.imported.clampedAllowPolicies, 1);
    assert.equal(clamped.json.imported.pausedRoutines, 2);
    assert.equal(clamped.json.imported.enabledRoutines, 0);

    const trusted = await apiReq('/api/bots/import-blueprint', {
      cookie: freshOwnerCookie,
      body: { yaml: sampleYaml, trustAllowPolicies: true, enableRoutines: true },
    });
    assert.equal(trusted.status, 201);
    assert.equal(trusted.json.imported.clampedAllowPolicies, 0);
    assert.equal(trusted.json.imported.pausedRoutines, 0);
    assert.equal(trusted.json.imported.enabledRoutines, 2);

    // Bot pinning
    const pin = await apiReq(`/api/bots/${clamped.json.bot.id}`, {
      cookie: freshOwnerCookie,
      method: 'PATCH',
      body: { pinned: true },
    });
    assert.equal(pin.status, 200);
    assert.equal(pin.json.bot.pinned, true);

    // CDP Recordings CRUD + compile
    const started = await apiReq(`/api/bots/${ownerBotId}/recordings/start`, {
      cookie: freshOwnerCookie,
      body: { title: 'Login Flow' },
    });
    assert.equal(started.status, 201);
    const recId = started.json.recording.id;
    await apiReq(`/api/recordings/${recId}/event`, {
      cookie: freshOwnerCookie,
      body: { kind: 'navigate', url: 'https://example.test' },
    });
    await apiReq(`/api/recordings/${recId}/stop`, { cookie: freshOwnerCookie, body: { narration: 'Open dashboard' } });

    const listRecs = await apiReq(`/api/bots/${ownerBotId}/recordings`, { cookie: freshOwnerCookie });
    assert.equal(listRecs.status, 200);
    assert.ok(listRecs.json.recordings.some((x) => x.id === recId));

    const getRec = await apiReq(`/api/recordings/${recId}`, { cookie: freshOwnerCookie });
    assert.equal(getRec.status, 200);
    assert.equal(getRec.json.recording.events.length, 1);

    const compiled = await apiReq(`/api/recordings/${recId}/compile`, {
      cookie: freshOwnerCookie,
      body: { skillName: 'open-dashboard', narration: 'Open dashboard skill', saveToBot: true },
    });
    assert.equal(compiled.status, 200);
    assert.equal(compiled.json.skillName, 'ali-demo-open-dashboard');

    assert.equal((await apiReq(`/api/recordings/${recId}`, { cookie: otherCookie })).status, 404);
    assert.equal((await apiReq(`/api/recordings/${recId}`, { cookie: freshOwnerCookie, method: 'DELETE' })).status, 200);

    // Computer endpoints
    const suspend = await apiReq('/api/computer/suspend', { cookie: freshOwnerCookie, body: {} });
    assert.equal(suspend.status, 200);
    const ensureHeadless = await apiReq('/api/computer/ensure', {
      cookie: freshOwnerCookie,
      body: { botId: ownerBotId, tier: 'browser' },
    });
    assert.equal(ensureHeadless.status, 503, 'Headless mode returns 503 for ensure while validating {botId, tier}');
  });

  if (blockedOutbound.size > 0) {
    throw new Error(`Unexpected outbound connections attempted: ${[...blockedOutbound].join(', ')}`);
  }
} finally {
  process.off('unhandledRejection', onUnhandled);
  if (db) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => serverProc.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
    if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
  }
  await new Promise((r) => mockModelServer.close(r));
  fs.rmSync(TMP, { recursive: true, force: true });
}

if (unhandledErrors.length) {
  console.error('Unhandled rejections:', unhandledErrors);
  process.exit(1);
}

const passed = results.filter((r) => r.ok).length;
console.log(`\nSettings v2 suite: ${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);

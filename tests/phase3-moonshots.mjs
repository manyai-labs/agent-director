// Phase 3 Moonshots unit & integration verification suite:
// 1. Migration 003 tables (run_snapshots, run_keyframes, cdp_recordings, notification_channels, signed_action_tokens)
// 2. DVR Turn Replay (keyframes + steps + cross-user isolation) & Fork-from-Step (taint preservation + parent_run_id)
// 3. CDP Demonstration-to-Skill Compiler (password field redaction, typing coalescing, SKILL.md + spool export)
// 4. Executive Voice Standup (Morning Digest + pending approvals + voice triage tools + CAS 409)
// 5. E2BDesktopProvider (acquire, execShell, screenshot, sleep, destroy against mock E2B REST server)
// 6. Out-of-Band Signed-POST Push Notifications (SSRF guard, encrypted channel, read-only GET, CSRF + replay-safe POST, HMAC webhook)
// 7. Portable .bot.yaml Teammate Blueprints (secret-free export, safe YAML round-trip, policy & routine safety clamps)
//
// Run after `npm run build`: node tests/phase3-moonshots.mjs

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bothq-phase3-'));
const DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Mock servers for Ali Memory, E2B, OpenAI-compat model, and Webhook receiver
let lastWebhookHeaders = null;
let lastWebhookBody = null;
let lastWebPushHeaders = {};
let lastWebPushBodyBytes = 0;
let webPushNextStatus = 201;
const mockAliActions = [];

const mockServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const rawBuf = Buffer.concat(chunks);
    const raw = rawBuf.toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    // Ali Memory mock
    if (p === '/api/studio/inbox') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        ok: true,
        compartment: 'engineering',
        counts: { total: 2, working_beliefs: 1, contradictions: 0, skill_drafts: 1 },
        items: [
          { item_id: 'belief:b_1', item_type: 'working_belief', id: 'b_1', kind: 'decision', statement: 'Always run migrations in a transaction.' },
          { item_id: 'skill_draft:sd_1', item_type: 'skill_draft', id: 'sd_1', skill_name: 'ali-deploy', statement: 'Add health check after deploy.' },
        ],
        morning_digest: { summary: '2 overnight runs completed smoothly.' },
      }));
    }
    if (p === '/api/studio/action') {
      mockAliActions.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, action: JSON.parse(raw).action }));
    }
    if (p === '/api/route') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, cache_prefix_sha256: 'abc', prefix: { core_profile: '', project_brief: '' }, dynamic: { skills: [], memories: [], rendered: '' } }));
    }

    // E2B mock
    if (p === '/sandboxes' && req.method === 'POST') {
      assert.equal(req.headers['x-api-key'], 'e2b-test-key');
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ sandboxID: 'sbx_e2b_001' }));
    }
    if (p === '/sandboxes/sbx_e2b_001/commands' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ exitCode: 0, stdout: 'hello from e2b\n', stderr: '' }));
    }
    if (p === '/sandboxes/sbx_e2b_001/screenshot' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ image: Buffer.from('FAKEPNGDATA').toString('base64') }));
    }
    if (p === '/sandboxes/sbx_e2b_001/pause' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (p === '/sandboxes/sbx_e2b_001' && req.method === 'DELETE') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }

    // Webhook receiver mock
    if (p === '/webhook-hook' && req.method === 'POST') {
      lastWebhookHeaders = req.headers;
      lastWebhookBody = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ received: true }));
    }

    // Web Push service mock (accepts encrypted aes128gcm binary payload + VAPID Authorization header)
    if (p === '/webpush-hook' && req.method === 'POST') {
      lastWebPushHeaders = req.headers;
      lastWebPushBodyBytes = rawBuf.length;
      const st = webPushNextStatus;
      webPushNextStatus = 201;
      res.writeHead(st);
      return res.end();
    }

    // OpenAI-compatible streaming mock for forked run
    if (p === '/v1/chat/completions' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk1 = { id: 'cmpl_1', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Forked branch succeeded cleanly.' }, finish_reason: null }] };
      const chunk2 = { id: 'cmpl_1', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } };
      res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
      res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    res.writeHead(404);
    res.end();
  });
});

await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
const MOCK_PORT = mockServer.address().port;
const MOCK_URL = `http://127.0.0.1:${MOCK_PORT}`;

process.env.SESSION_SECRET = 'phase3-test-session-secret-0123456789abcdef';
process.env.DB_PATH = path.join(DATA_DIR, 'bothq.db');
process.env.DATA_DIR = DATA_DIR;
process.env.APP_URL = 'http://localhost:5173';
process.env.SERVER_URL = 'http://localhost:8787';
process.env.OWNER_EMAIL = 'owner@example.test';
process.env.ALLOW_LOCAL_MODEL_URLS = '1';
process.env.SUBSCRIPTION_CLI_ENABLED = '0';
process.env.ALI_MEMORY_URL = MOCK_URL;
process.env.ALI_MEMORY_RO_TOKEN = 'bothq-ro-token-value-12345678901234567890';
process.env.ALI_MEMORY_RW_TOKEN = 'bothq-rw-token-value-12345678901234567890';
process.env.COMPUTE_PROVIDER = 'e2b';
process.env.E2B_API_KEY = 'e2b-test-key';
process.env.E2B_BASE_URL = MOCK_URL;

const { db, now } = await import('../server/dist/db.js');
const { newId } = await import('../server/dist/lib/ids.js');
const { createCredential } = await import('../server/dist/providers/registry.js');
const { upsertPolicy } = await import('../server/dist/policy/broker.js');
const { getRunReplay, recordRunKeyframe, reconstructForkState, saveRunSnapshot } = await import('../server/dist/runtime/dvr.js');
const { createDurableApproval, enqueueForkedRun } = await import('../server/dist/runtime/run-engine.js');
const { appendCdpEvent, compileCdpRecording, startCdpRecording } = await import('../server/dist/compute/demo-recorder.js');
const { buildMorningStandupBrief, executeStandupVoiceTool } = await import('../server/dist/voice/standup.js');
const { activeComputeProvider } = await import('../server/dist/compute/index.js');
const {
  createNotificationChannel,
  dispatchApprovalNotification,
  getVapidPublicKey,
  handleSignedApprovalPost,
  listNotificationChannels,
  mintSignedActionLink,
  renderSignedApprovalGetPage,
  testNotificationChannel,
} = await import('../server/dist/notify/out-of-band.js');
const { formatE2bShellCommand } = await import('../server/dist/compute/e2b.js');
const { exportBotBlueprintYaml, importBotBlueprintYaml } = await import('../server/dist/blueprints/yaml.js');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (e) {
    results.push({ name, ok: false, err: e });
    console.error(`FAIL ${name}: ${e?.stack || e}`);
  }
}

// Seed owner & primary bot
const userId = newId('usr');
const otherUserId = newId('usr');
const botId = newId('bot');
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'owner@example.test', 'Ali Owner', now());
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(otherUserId, 'other@example.test', 'Other User', now());
const ts = now();
db.prepare(
  "INSERT INTO bots(id,user_id,name,label,description,instructions,is_primary,avatar_color,provider,model,auth_preference,compute_tier,created_at,updated_at) VALUES (?,?,?,?,?,?,1,'blue','custom','test-model','api_key_only','browser',?,?)",
).run(botId, userId, 'Doug', 'Chief of Staff', 'Line 1 instructions\nLine 2 guardrails', 'Line 1 instructions\nLine 2 guardrails', ts, ts);

// Configure local mock custom provider for forked run execution
await createCredential(userId, {
  providerId: 'custom',
  authMode: 'api_key',
  label: 'Local Mock LLM',
  baseUrl: `${MOCK_URL}/v1`,
  secret: 'sk-mock-secret-999999999999',
});

try {
  // 1. Migration 003 tables
  await test('Migration 003: creates DVR, CDP recordings, notification_channels, and signed_action_tokens tables', async () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    for (const t of ['run_snapshots', 'run_keyframes', 'cdp_recordings', 'notification_channels', 'signed_action_tokens']) {
      assert.equal(tables.includes(t), true, `missing table ${t}`);
    }
  });

  // 2. DVR Turn Replay & Fork-from-Step
  await test('DVR Turn Replay & Fork-from-Step: keyframes, cross-user guard, taint-preserving state trim, and live branched run', async () => {
    const runId = newId('run');
    db.prepare(
      `INSERT INTO runs(id,bot_id,user_id,trigger_kind,runtime_id,status,taint_level,served_provider,served_model,steps,started_at,finished_at)
       VALUES (?,?,?,'user','direct-api','completed',3,'custom','test-model',3,?,?)`,
    ).run(runId, botId, userId, now() - 5000, now() - 1000);

    db.prepare(
      "INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,result_summary,result_output,dispatch_state,taint_level,duration_ms,created_at) VALUES (?,?,?,?,?,?,?,?,'completed',?,50,?)",
    ).run(newId('stp'), runId, 1, 'call_1', 'save_file', '{"filename":"a.txt"}', 'Saved', 'ok', 0, now() - 4000);
    db.prepare(
      "INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,result_summary,result_output,dispatch_state,taint_level,duration_ms,created_at) VALUES (?,?,?,?,?,?,?,?,'completed',?,80,?)",
    ).run(newId('stp'), runId, 2, 'call_2', 'x_search', '{"query":"news"}', 'Searched', 'untrusted external payload', 3, now() - 3000);
    db.prepare(
      "INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,result_summary,result_output,dispatch_state,taint_level,duration_ms,created_at) VALUES (?,?,?,?,?,?,?,?,'completed',?,20,?)",
    ).run(newId('stp'), runId, 3, 'call_3', 'GMAIL_SEND_EMAIL', '{"to":"a@b.com"}', 'Sent', 'sent', 3, now() - 2000);

    saveRunSnapshot(
      runId,
      [
        { role: 'user', content: 'Prepare report' },
        { role: 'assistant', content: '', toolCalls: [{ callId: 'call_1', name: 'save_file', args: { filename: 'a.txt' } }] },
        { role: 'tool', toolCallId: 'call_1', toolName: 'save_file', content: 'ok' },
        { role: 'assistant', content: '', toolCalls: [{ callId: 'call_2', name: 'x_search', args: { query: 'news' } }] },
        { role: 'tool', toolCallId: 'call_2', toolName: 'x_search', content: 'untrusted external payload' },
        { role: 'assistant', content: 'Done.' },
      ],
      3,
    );

    const kfrId = recordRunKeyframe({ runId, botId, stepSeq: 1, imageBuffer: Buffer.from('FAKEJPG'), mime: 'image/jpeg', caption: 'After step 1' });
    assert.ok(kfrId, 'keyframe recorded');

    assert.equal(getRunReplay(otherUserId, runId), null, 'cross-user replay blocked');
    const replay = getRunReplay(userId, runId);
    assert.equal(replay.steps.length, 3);
    assert.equal(replay.keyframes.length, 1);
    assert.equal(replay.canFork, true);

    // Reconstruct state at step 1 -> taint must be 0 (not 3 from dropped step 2!) and call_2 dropped!
    const forkState = reconstructForkState(userId, runId, 1, 'Skip x_search and summarize directly');
    assert.equal(forkState.taintLevel, 0, 'fork before tainted step restores clean taint level');
    assert.equal(forkState.messages.some((m) => m.toolCallId === 'call_2'), false, 'step 2 tool message dropped');
    assert.equal(forkState.messages.some((m) => m.toolCallId === 'call_1'), true, 'step 1 tool message kept');

    // Execute live fork and verify child run links via parent_run_id
    const forked = await enqueueForkedRun(userId, runId, 1, 'Summarize directly');
    assert.ok(forked?.runId);
    await new Promise((r) => setTimeout(r, 350));
    const childRow = db.prepare('SELECT parent_run_id, status FROM runs WHERE id=?').get(forked.runId);
    assert.equal(childRow.parent_run_id, runId);
    assert.equal(childRow.status, 'completed');
    const updatedReplay = getRunReplay(userId, runId);
    assert.equal(updatedReplay.childRunIds.includes(forked.runId), true);
  });

  // 3. CDP Demonstration-to-Skill Compiler
  await test('CDP Demo-to-Skill Compiler: coalesces typing, redacts password inputs, compiles SKILL.md, and exports to Ali Memory spool', async () => {
    const rec = startCdpRecording(userId, botId, { title: 'Weekly Invoice Export' });
    appendCdpEvent(userId, rec.id, { kind: 'navigate', url: 'https://billing.example.com/invoices' });
    appendCdpEvent(userId, rec.id, { kind: 'type', selector: 'input[name=password]', text: 'UltraSecretPass!999' });
    appendCdpEvent(userId, rec.id, { kind: 'type', selector: 'input[name=filter]', text: 'Q4 ' });
    appendCdpEvent(userId, rec.id, { kind: 'type', selector: 'input[name=filter]', text: '2026' });
    appendCdpEvent(userId, rec.id, { kind: 'click', selector: 'button.export-csv', label: 'Export CSV' });
    appendCdpEvent(userId, rec.id, { kind: 'assert', label: 'CSV download started' });

    const compiled = compileCdpRecording(userId, rec.id, {
      narration: 'Always filter to Q4 2026 before clicking Export CSV.',
      saveToBot: true,
      exportToSpool: true,
    });
    assert.ok(compiled);
    assert.equal(compiled.skillName, 'ali-demo-weekly-invoice-export');
    assert.equal(compiled.markdown.includes('UltraSecretPass!999'), false, 'password must never appear in compiled skill');
    assert.equal(compiled.markdown.includes('never hardcode'), true, 'credential safety guidance included');
    assert.equal(compiled.markdown.includes('`Q4 2026`'), true, 'consecutive typing coalesced cleanly');
    assert.equal(compiled.markdown.includes('Export CSV'), true);
    assert.ok(compiled.savedSkillId, 'skill saved into bot skills table');
    assert.ok(compiled.spoolPath && fs.existsSync(compiled.spoolPath), 'demonstration exported to Ali Memory spool');
  });

  // 4. Executive Voice Standup + Voice Triage
  await test('Executive Voice Standup: builds brief from Morning Digest + approvals + routines and triages via CAS & Ali Memory RW', async () => {
    const { approvalId } = await createDurableApproval({
      userId,
      botId,
      runId: null,
      stepId: null,
      callId: 'call_standup_1',
      toolName: 'SLACK_SEND_MESSAGE',
      args: { channel: '#ops', text: 'Standup update' },
      rowSeq: null,
      taintLevel: 0,
    });

    const brief = await buildMorningStandupBrief(userId, false);
    assert.equal(brief.chiefBotId, botId);
    assert.equal(brief.pendingApprovals.some((a) => a.id === approvalId), true);
    assert.equal(brief.memoryInbox.pendingBeliefs, 1);
    assert.equal(brief.memoryInbox.pendingSkillDrafts, 1);
    assert.equal(brief.spokenScript.includes('Good morning'), true);

    const triaged1 = JSON.parse(await executeStandupVoiceTool(userId, 'triage_approval', { approval_id: approvalId, decision: 'allow' }, false));
    assert.equal(triaged1.ok, true);
    const triaged2 = JSON.parse(await executeStandupVoiceTool(userId, 'triage_approval', { approval_id: approvalId, decision: 'allow' }, false));
    assert.equal(triaged2.ok, false);
    assert.equal(triaged2.status, 409, 'duplicate voice triage rejected with CAS 409');

    const memTriage = JSON.parse(await executeStandupVoiceTool(userId, 'triage_memory_item', { action: 'approve_belief', id: 'b_1' }, false));
    assert.equal(memTriage.ok, true);
    assert.equal(mockAliActions.length, 1);
    assert.equal(mockAliActions[0].body.confirmed_by_user, true);
    assert.equal(mockAliActions[0].auth, `Bearer ${process.env.ALI_MEMORY_RW_TOKEN}`);
  });

  // 5. E2B Cloud Sandbox Driver
  await test('E2BDesktopProvider: acquire, execShell, screenshot, sleep, status, and destroy over mock REST API', async () => {
    const provider = activeComputeProvider();
    assert.equal(provider?.id, 'e2b');
    const handle = await provider.acquire(botId, userId, 'desktop');
    assert.equal(handle.externalId, 'sbx_e2b_001');
    assert.equal(await provider.status(botId), 'running');
    const execRes = await provider.execShell(botId, ['echo', 'hi'], { timeoutMs: 5000 });
    assert.equal(execRes.exitCode, 0);
    assert.equal(execRes.stdout.trim(), 'hello from e2b');
    // Verify safe shell quoting for multi-word args and bash -lc unwrapping
    assert.equal(formatE2bShellCommand(['bash', '-lc', 'echo "a b" | wc -c']), 'echo "a b" | wc -c');
    assert.equal(formatE2bShellCommand(['printf', '%s\n', "it's a test"]), `printf '%s\n' 'it'\\''s a test'`);
    const shot = await provider.screenshot(botId);
    assert.equal(shot.toString('utf8'), 'FAKEPNGDATA');
    await provider.sleep(botId);
    assert.equal(await provider.status(botId), 'sleeping');
    await provider.destroy(botId);
    assert.equal(await provider.status(botId), 'absent');
  });

  // 6. Out-of-Band Signed-POST Push Notifications
  await test('Out-of-Band Push Notifications: SSRF block, encrypted channel, read-only GET, CSRF + single-use POST, HMAC webhook', async () => {
    // Reject IMDS SSRF webhook
    await assert.rejects(
      () => createNotificationChannel(userId, { kind: 'webhook', label: 'IMDS', target: 'http://169.254.169.254/latest/meta-data/' }),
      /blocked|private|loopback|HTTPS/i,
    );

    // Loopback notification URLs MUST be blocked by default even when ALLOW_LOCAL_MODEL_URLS=1 (SSRF hardening)
    await assert.rejects(
      () => createNotificationChannel(userId, { kind: 'webhook', label: 'Blocked Loopback', target: `${MOCK_URL}/webhook-hook` }),
      /local|loopback|private|blocked|https/i,
    );
    const ecdhBlocked = crypto.createECDH('prime256v1');
    ecdhBlocked.generateKeys();
    await assert.rejects(
      () => createNotificationChannel(userId, {
        kind: 'webpush',
        label: 'Blocked WebPush',
        target: JSON.stringify({
          endpoint: `${MOCK_URL}/webpush-hook`,
          keys: { p256dh: ecdhBlocked.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') },
        }),
      }),
      /local|loopback|private|blocked|https/i,
    );

    const ch = await createNotificationChannel(userId, {
      kind: 'webhook',
      label: 'Test Receiver',
      target: `${MOCK_URL}/webhook-hook`,
    }, { allowLocal: true });
    const list = listNotificationChannels(userId);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, ch.id);
    assert.equal(JSON.stringify(list).includes('/webhook-hook'), false, 'raw webhook URL never returned in list');

    const { approvalId } = await createDurableApproval({
      userId,
      botId,
      runId: null,
      stepId: null,
      callId: 'call_oob_1',
      toolName: 'GMAIL_SEND_EMAIL',
      args: { to: 'ceo@example.com', subject: 'Report', body: 'Ready' },
      rowSeq: null,
      taintLevel: 0,
    });

    await dispatchApprovalNotification({ userId, botName: 'Doug', approvalId, tool: 'GMAIL_SEND_EMAIL', detail: 'to: ceo@example.com' }, { allowLocal: true });
    assert.ok(lastWebhookBody, 'webhook delivered');
    assert.ok(String(lastWebhookHeaders['x-bothq-signature'] ?? '').startsWith('sha256='), 'HMAC signature header present');

    const { token } = mintSignedActionLink(userId, approvalId);

    // Unauthenticated & wrong-user GET must fail closed without revealing approval payload
    const unauthGet = renderSignedApprovalGetPage(token);
    assert.equal(unauthGet.status, 401, 'unauthenticated GET must return 401');
    assert.equal(unauthGet.html.includes('ceo@example.com'), false, 'unauthenticated GET must not leak args');
    const wrongUserGet = renderSignedApprovalGetPage(token, otherUserId);
    assert.equal(wrongUserGet.status, 403, 'wrong-user GET must return 403');
    assert.equal(wrongUserGet.html.includes('ceo@example.com'), false, 'wrong-user GET must not leak args');

    const getPage = renderSignedApprovalGetPage(token, userId);
    assert.equal(getPage.status, 200);
    assert.equal(getPage.csp.includes("frame-ancestors 'none'"), true);
    assert.equal(getPage.html.includes('method="POST"'), true);
    assert.equal(getPage.html.includes('ceo@example.com'), true, 'untruncated args displayed on confirmation page');

    // Verify GET did NOT approve or consume the token!
    const stillPending = db.prepare('SELECT status FROM approvals WHERE id=?').get(approvalId);
    assert.equal(stillPending.status, 'pending', 'GET must NEVER mutate approval state');

    // Wrong CSRF -> 403
    const badCsrf = await handleSignedApprovalPost(token, 'wrong-csrf', 'allow', userId);
    assert.equal(badCsrf.status, 403);

    // Extract real CSRF from rendered form
    const csrfMatch = getPage.html.match(/name="csrf"\s+value="([a-f0-9]+)"/);
    assert.ok(csrfMatch, 'CSRF hidden input rendered');

    // Unauthenticated & wrong-user POST must return 401/403 WITHOUT burning the owner's token!
    const unauthPost = await handleSignedApprovalPost(token, csrfMatch[1], 'allow');
    assert.equal(unauthPost.status, 401, 'unauthenticated POST must return 401');
    const wrongUserPost = await handleSignedApprovalPost(token, csrfMatch[1], 'allow', otherUserId);
    assert.equal(wrongUserPost.status, 403, 'wrong-user POST must return 403');
    assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(approvalId).status, 'pending', 'wrong-user POST must not mutate approval');

    // Real owner POST still succeeds because wrong-user attempt did not burn token!
    const postOk = await handleSignedApprovalPost(token, csrfMatch[1], 'allow', userId);
    assert.equal(postOk.status, 200);
    assert.equal(postOk.ok, true);
    assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(approvalId).status, 'allowed');

    // Replay POST with same token -> 410 Gone
    const replayPost = await handleSignedApprovalPost(token, csrfMatch[1], 'allow', userId);
    assert.equal(replayPost.status, 410, 'replayed signed link rejected with 410');

    // Web Push: real RFC 8291 (aes128gcm) + RFC 8292 (VAPID) delivery over ssrfSafeFetch, 410 expiry auto-disable, and VAPID_DISABLED=1 fail-closed
    const vapidPub = getVapidPublicKey();
    assert.equal(vapidPub.enabled, true, 'VAPID should auto-generate by default');
    assert.ok(vapidPub.publicKey && vapidPub.publicKey.length > 40);
    const vapidFileMode = fs.statSync(path.join(DATA_DIR, '.vapid.json')).mode & 0o777;
    assert.equal(vapidFileMode, 0o600, '.vapid.json must have 0600 permissions');

    const ecdh = crypto.createECDH('prime256v1');
    ecdh.generateKeys();
    const wpCh = await createNotificationChannel(userId, {
      kind: 'webpush',
      label: 'Browser Push',
      target: JSON.stringify({
        endpoint: `${MOCK_URL}/webpush-hook`,
        keys: {
          p256dh: ecdh.getPublicKey().toString('base64url'),
          auth: crypto.randomBytes(16).toString('base64url'),
        },
      }),
    }, { allowLocal: true });
    // Default (without allowLocal) still refuses to dispatch to loopback endpoint
    const wpBlockedDefault = await testNotificationChannel(userId, wpCh.id);
    assert.equal(wpBlockedDefault.ok, false, 'default webpush dispatch must block loopback even with ALLOW_LOCAL_MODEL_URLS=1');

    const wpTest = await testNotificationChannel(userId, wpCh.id, { allowLocal: true });
    assert.equal(wpTest.ok, true, `webpush test must succeed with real VAPID signing: ${wpTest.error}`);
    assert.match(String(lastWebPushHeaders['authorization'] ?? ''), /^vapid /i, 'VAPID Authorization header must be sent');
    assert.equal(lastWebPushHeaders['content-encoding'], 'aes128gcm', 'Web Push payload must be aes128gcm encrypted');
    assert.ok(lastWebPushBodyBytes > 32, 'Encrypted Web Push body must be non-empty');

    // 410 Gone auto-disables expired browser subscription
    webPushNextStatus = 410;
    const wpExpired = await testNotificationChannel(userId, wpCh.id, { allowLocal: true });
    assert.equal(wpExpired.ok, false);
    assert.equal(db.prepare('SELECT enabled FROM notification_channels WHERE id=?').get(wpCh.id).enabled, 0, '410 Gone must auto-disable expired push channel');

    // Explicit VAPID_DISABLED=1 fails closed honestly
    process.env.VAPID_DISABLED = '1';
    try {
      const wpOff = await testNotificationChannel(userId, wpCh.id, { allowLocal: true });
      assert.equal(wpOff.ok, false);
      assert.match(String(wpOff.error ?? ''), /VAPID/i);
    } finally {
      delete process.env.VAPID_DISABLED;
    }
  });

  // 7. Portable .bot.yaml Teammate Blueprints
  await test('Portable .bot.yaml Blueprints: secret-free export, safe YAML round-trip, and policy/routine supply-chain clamps', async () => {
    upsertPolicy(userId, 'GMAIL_FETCH_EMAILS', 'allow', { botId, requireMaxTaint: 2 });
    upsertPolicy(userId, 'GMAIL_DELETE_MESSAGE', 'block', { botId, requireMaxTaint: 0 });
    db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,created_at) VALUES (?,?,?,?,?,1,?)')
      .run(newId('rtn'), botId, 'Morning Check', 'Check inbox\nReport blockers', '0 8 * * 1-5', now());
    db.prepare("INSERT INTO memories(id,bot_id,text,source,created_at) VALUES (?,?,?,'chat',?)")
      .run(newId('mem'), botId, 'Prefer concise executive bullet points', now());

    const exported = exportBotBlueprintYaml(userId, botId);
    assert.ok(exported);
    assert.equal(exported.filename, 'doug.bot.yaml');
    assert.equal(exported.yaml.includes('sk-mock-secret'), false, 'zero API secrets in exported YAML');
    assert.equal(exported.yaml.includes(userId), false, 'zero internal user IDs in exported YAML');
    assert.equal(exported.yaml.includes('Line 1 instructions'), true);

    const imported = importBotBlueprintYaml(otherUserId, exported.yaml);
    assert.equal(imported.bot.name, 'Doug');
    assert.equal(imported.bot.description, 'Line 1 instructions\nLine 2 guardrails');
    assert.equal(imported.imported.policies, 2);
    assert.equal(imported.imported.clampedAllowPolicies, 1, 'allow policy clamped to ask by default');
    assert.equal(imported.imported.routines, 1);
    assert.equal(imported.imported.skills >= 1, true);
    assert.equal(imported.imported.memories >= 1, true);

    const importedPols = db.prepare('SELECT tool_pattern, mode FROM policies WHERE bot_id=?').all(imported.bot.id);
    const byTool = Object.fromEntries(importedPols.map((p) => [p.tool_pattern, p.mode]));
    assert.equal(byTool.GMAIL_FETCH_EMAILS, 'ask', 'imported allow clamped to ask');
    assert.equal(byTool.GMAIL_DELETE_MESSAGE, 'block', 'imported block preserved');
    const importedRoutine = db.prepare('SELECT enabled, prompt FROM routines WHERE bot_id=?').get(imported.bot.id);
    assert.equal(importedRoutine.enabled, 0, 'imported routine starts disabled for safety');
    assert.equal(importedRoutine.prompt, 'Check inbox\nReport blockers');
  });
} finally {
  mockServer.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\nPhase 3 suite: ${results.length - failed.length}/${results.length} passed${failed.length ? `, ${failed.length} failed` : ''}`);
process.exit(failed.length ? 1 : 0);

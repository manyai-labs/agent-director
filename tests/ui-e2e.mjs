// Chief of Staff Playwright Functional & Visual UI E2E Suite (SPEC.md §7.3)
// Run after full `npm run build` (both `web` and `server`): node tests/ui-e2e.mjs
//
// Self-contained browser verification using Playwright + Google Chrome against a built
// server (`DEV_LOGIN=1`, isolated temp DB_PATH & DATA_DIR, local mock Ali Memory HTTP server):
// 1. CSS Cascade & Responsive Layout: Tailwind utilities (.cfg-card.p-4 -> 16px, .panel-card.p-3 -> 12px)
//    override legacy @layer components rules; .cfg-row__title and .tasks-view__header wrap cleanly at 1024px & 768px.
// 2. AppSettings (R1 + R2): Model Providers (daily spend progress bar, add/edit/disable/models drawer/ConfirmButton delete),
//    Notifications (check-ins enable/times/timezone/Check in now; Telegram Bot Token+Chat ID, Web Push placeholder, ConfirmButton),
//    Computer (hibernation info, sleeping sandbox inactive status + per-sandbox Start), Memory status, Runtime settings + diagnostics,
//    Connected apps unconfigured diagnostic, Audit Log filtering, Account profile edit + Sign out other sessions.
// 3. BotSettingsModal, EngineSettings & DetailsPanel (R1 + R2 + R3): 7 tabs (General/Model/Voice/Permissions/Skills/Memories/Routines),
//    character limits (60/80/1000/20000), searchable model/fallback combobox, hidden CLI options when subscriptionCliAllowed=false,
//    missing key warning, conditional Hermes notes import, Memories add + Helpful/Outdated/Wrong, Skills CDP recordings list/inspect/compile/delete,
//    Routines create + edit, DetailsPanel conditional "Add to Slack" hiding.
// 4. TasksView, CreateBotModal, Sidebar, LibraryTab, SearchModal, Transcript, SSE & Client Security:
//    CreateBotModal .bot.yaml upload + trustAllowPolicies/enableRoutines + clamped/paused summary;
//    Sidebar pinning, no nested <button>, New group chat button, collapsed Settings icon;
//    LibraryTab file upload; TasksView Always allow + botScoped, Mark verified/Retry, edit_belief/supersede_belief/lock_brief_section;
//    SearchModal jump to hit.seq & .is-search-hit highlight; SSE reconnecting indicator; cross-origin postMessage rejection.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../web/package.json', import.meta.url));
const { chromium } = require('playwright');

const ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const ENTRY = path.join(ROOT, 'server/dist/index.js');
const WEB_INDEX = path.join(ROOT, 'web/dist/index.html');
if (!fs.existsSync(ENTRY)) throw new Error('server/dist/index.js is missing: run `npm run build` first');
if (!fs.existsSync(WEB_INDEX)) throw new Error('web/dist/index.html is missing: run `npm run build` first');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bothq-ui-e2e-'));
const DATA_DIR = path.join(TMP, 'data');
const DB_PATH = path.join(TMP, 'ui-e2e.db');
fs.mkdirSync(DATA_DIR, { recursive: true });

const SECRET = crypto.randomBytes(32).toString('hex');
const OWNER_EMAIL = 'ui-owner@example.test';
const RO_TOKEN = 'ui-e2e-ro-token-123456';
const RW_TOKEN = 'ui-e2e-rw-token-123456';

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`PASS ${name} (${Date.now() - t0}ms)`);
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: e?.stack ?? String(e) });
    console.log(`FAIL ${name}: ${e?.stack ?? e?.message ?? e}`);
  }
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// Local mock Ali Memory HTTP server for R1.4 memory status & TasksView Studio actions
const aliActions = [];
let mockBeliefStatement = 'Prefer TypeScript strict mode.';
const aliServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const p = url.pathname;
    const send = (status, json) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (p === '/health') return send(200, { ok: true });
    if (p === '/api/studio/inbox') {
      return send(200, {
        available: true,
        beliefs: [
          {
            id: 'bel_1',
            project: 'bothq:bot:primary',
            compartment: 'engineering',
            statement: mockBeliefStatement,
            confidence: 0.92,
          },
        ],
        contradictions: [],
        skillDrafts: [],
        morningDigest: { summary: 'All systems nominal.' },
      });
    }
    if (p === '/api/studio/action' && req.method === 'POST') {
      const body = raw ? JSON.parse(raw) : {};
      aliActions.push(body);
      if (body.action === 'edit_belief' || body.action === 'supersede_belief') {
        if (body.statement) mockBeliefStatement = body.statement;
      }
      return send(200, { ok: true, action: body.action });
    }
    if (p === '/api/command' && req.method === 'POST') {
      const body = raw ? JSON.parse(raw) : {};
      if (body.command === 'remember') {
        const docId = `doc_${crypto.randomBytes(16).toString('hex')}`;
        return send(200, { ok: true, document_id: docId, id: docId });
      }
      if (['helpful', 'wrong', 'outdated', 'forget'].includes(String(body.command || ''))) {
        if (!/^doc_[0-9a-f]{32}$/.test(String(body.id || ''))) {
          return send(400, { ok: false, error: `Invalid Ali Memory document id: ${body.id}` });
        }
      }
      return send(200, { ok: true });
    }
    if (p === '/api/session-start' || p === '/api/route' || p === '/api/recall') {
      return send(200, { results: [], prefix: {}, dynamic: {} });
    }
    return send(404, { error: 'not found' });
  });
});
await new Promise((r) => aliServer.listen(0, '127.0.0.1', r));
const ALI_URL = `http://127.0.0.1:${aliServer.address().port}`;

const PORT = await freePort();
const BASE = `http://127.0.0.1:${PORT}`;
let serverProc = null;
let serverOut = '';
let browser = null;
let db = null;

async function startServer() {
  serverProc = spawn(process.execPath, [ENTRY], {
    cwd: path.join(ROOT, 'server'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH ?? '',
      HOME: TMP,
      NODE_ENV: 'production',
      TELEMETRY_DISABLED: 'true',
      PORT: String(PORT),
      HOST: '127.0.0.1',
      APP_URL: BASE,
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
      ALI_MEMORY_URL: ALI_URL,
      ALI_MEMORY_RO_TOKEN: RO_TOKEN,
      ALI_MEMORY_RW_TOKEN: RW_TOKEN,
      COMPOSIO_API_KEY: '',
      XAI_API_KEY: '',
      ORGO_API_KEY: '',
    },
  });
  serverProc.stdout.on('data', (d) => {
    serverOut += d;
  });
  serverProc.stderr.on('data', (d) => {
    serverOut += d;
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

const pageErrors = [];
const consoleErrors = [];

try {
  await startServer();
  db = new Database(DB_PATH);

  const executablePath = fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined;
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      // Ignore expected aborted SSE route test error when intentionally triggered
      if (!txt.includes('net::ERR_FAILED')) consoleErrors.push(txt);
    }
  });

  // Sign in via DEV_LOGIN form or API so browser cookie is set
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.evaluate(async (email) => {
    const res = await fetch('/api/auth/dev', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, name: 'UI Owner' }),
    });
    if (!res.ok) throw new Error(`dev login ${res.status}`);
  }, OWNER_EMAIL);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.composer__input', { timeout: 15_000 });

  // Identify owner & primary bot from DB
  const ownerRow = db.prepare('SELECT id, email FROM users WHERE lower(email)=lower(?)').get(OWNER_EMAIL);
  assert.ok(ownerRow);
  const primaryBotRow = db
    .prepare("SELECT id, name FROM bots WHERE user_id=? AND is_primary=1 AND COALESCE(kind,'agent')<>'room'")
    .get(ownerRow.id);
  assert.ok(primaryBotRow);

  // Seed daily spend run ($2.50), sleeping sandbox, CDP recording, pending approval, indeterminate run, and transcript hits
  const nowMs = Date.now();
  db.prepare(
    "INSERT INTO runs(id,bot_id,user_id,trigger_kind,runtime_id,status,cost_usd,started_at) VALUES ('run_ui_spend',?,?,'user','direct','completed',2.50,?)",
  ).run(primaryBotRow.id, ownerRow.id, nowMs);

  db.prepare(
    "INSERT INTO sandboxes(bot_id,user_id,provider,tier,external_id,status,last_used_at) VALUES (?,?, 'docker', 'browser', 'sb_ui_sleep', 'sleeping', ?)",
  ).run(primaryBotRow.id, ownerRow.id, nowMs);

  db.prepare(
    "INSERT INTO skills(id,bot_id,name,description,body,version,source,created_at,updated_at) VALUES ('skl_ui_evolved',?,'Auto Triage','Self-evolved inbox triage','1. Check priority',2,'agent',?,?)",
  ).run(primaryBotRow.id, nowMs - 10_000, nowMs - 5_000);

  db.prepare(
    "INSERT INTO cdp_recordings(id,bot_id,user_id,title,status,events_json,narration,started_at,finished_at) VALUES ('rec_ui_1',?,?,'Checkout Flow','stopped',?,?,?,?)",
  ).run(
    primaryBotRow.id,
    ownerRow.id,
    JSON.stringify([{ at: nowMs, kind: 'navigate', url: 'https://shop.example.test' }]),
    'Verify cart summary',
    nowMs - 5000,
    nowMs,
  );

  // Indeterminate run for TasksView recovery test
  db.prepare(
    "INSERT INTO runs(id,bot_id,user_id,trigger_kind,runtime_id,status,started_at) VALUES ('run_ui_indet',?,?,'user','direct','indeterminate',?)",
  ).run(primaryBotRow.id, ownerRow.id, nowMs - 2000);
  db.prepare(
    "INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,created_at) VALUES ('step_indet_1','run_ui_indet',1,'c1','sandbox_exec','{}','indeterminate_after_crash',?)",
  ).run(nowMs - 1500);

  // Durable waiting_approval run + >200 transcript rows (seq=1 search needle, seq=2..3 collapsed tool-calls, seq=4..209 filler, seq=210 approval card)
  const insRow = db.prepare(
    'INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,1,?,?,?,?,?)',
  );
  insRow.run(
    primaryBotRow.id,
    1,
    1,
    'message',
    JSON.stringify({ type: 'message', role: 'user', text: 'Find the unicorn-search-needle message from earlier.' }),
    nowMs - 300_000,
  );
  insRow.run(
    primaryBotRow.id,
    2,
    2,
    'tool-call',
    JSON.stringify({ type: 'tool-call', callId: 'tc_ui_1', name: 'sandbox_exec', label: 'Run collapsed step check', status: 'done', summary: 'ok' }),
    nowMs - 299_000,
  );
  insRow.run(
    primaryBotRow.id,
    3,
    3,
    'tool-call',
    JSON.stringify({ type: 'tool-call', callId: 'tc_ui_2', name: 'read_file', label: 'Verify output', status: 'done', summary: 'done' }),
    nowMs - 298_000,
  );
  db.transaction(() => {
    for (let s = 4; s <= 209; s++) {
      insRow.run(
        primaryBotRow.id,
        s,
        s,
        'message',
        JSON.stringify({ type: 'message', role: s % 2 === 0 ? 'user' : 'assistant', text: `Filler history message #${s}` }),
        nowMs - (250_000 - s * 1000),
      );
    }
  })();

  db.prepare(
    "INSERT INTO runs(id,bot_id,user_id,trigger_kind,runtime_id,status,started_at) VALUES ('run_ui_apr',?,?,'user','direct','waiting_approval',?)",
  ).run(primaryBotRow.id, ownerRow.id, nowMs - 1000);
  db.prepare(
    "INSERT INTO run_checkpoints(run_id,schema_version,runtime_id,messages_json,pending_calls_json,taint_level,step_count,cost_usd,updated_at) VALUES ('run_ui_apr',1,'direct','[]','[]',0,1,0,?)",
  ).run(nowMs - 1000);
  db.prepare(
    "INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,created_at) VALUES ('step_apr_1','run_ui_apr',1,'call_ui_1','sandbox_exec','{}','awaiting_approval',?)",
  ).run(nowMs - 1000);
  insRow.run(
    primaryBotRow.id,
    210,
    210,
    'card',
    JSON.stringify({
      type: 'card',
      card: 'approval',
      approvalId: 'apr_ui_1',
      tool: 'sandbox_exec',
      tools: ['sandbox_exec'],
      status: 'pending',
      title: 'Allow Doug to run a shell command?',
    }),
    nowMs - 1000,
  );
  db.prepare(
    "INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,tools,status,created_at,run_id) VALUES ('apr_ui_1',?,210,'call_ui_1','sandbox_exec','[\"sandbox_exec\"]','pending',?,'run_ui_apr')",
  ).run(primaryBotRow.id, nowMs - 1000);
  db.prepare('UPDATE bots SET next_seq=211, rev=210 WHERE id=?').run(primaryBotRow.id);

  // Reload to reflect seeded rows
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.composer__input', { timeout: 15_000 });

  // =========================================================================
  // 1. CSS Cascade & Responsive Layout (R3.1)
  // =========================================================================
  await test('R3.1 CSS: Tailwind p-4 / p-3 utilities win over @layer components and headers wrap cleanly', async () => {
    const paddings = await page.evaluate(() => {
      const a = document.createElement('div');
      a.className = 'cfg-card p-4';
      const b = document.createElement('div');
      b.className = 'panel-card p-3';
      document.body.append(a, b);
      const pa = getComputedStyle(a).paddingTop;
      const pb = getComputedStyle(b).paddingTop;
      a.remove();
      b.remove();
      return { cfgCardP4: pa, panelCardP3: pb };
    });
    assert.equal(paddings.cfgCardP4, '16px', 'Tailwind p-4 on .cfg-card must resolve to 16px (not 4px)');
    assert.equal(paddings.panelCardP3, '12px', 'Tailwind p-3 on .panel-card must resolve to 12px (not 4px)');

    // Check TasksView header wrapping at 768px with BOTH Ali Memory Studio link and Tasks filter rendered
    await page.setViewportSize({ width: 768, height: 900 });
    await page.locator('.sidebar-island').click();
    await page.waitForSelector('.tasks-view__header', { timeout: 5000 });
    await page.locator('.tasks-view').getByRole('tab', { name: /^Tasks/i }).click();
    await page.locator('.tasks-view__header').getByRole('link', { name: /Open Ali Memory Studio/i }).waitFor({ timeout: 5000 });
    await page.locator('.tasks-view__header [aria-label="Filter tasks"]').waitFor({ timeout: 5000 });
    const headerWrap = await page.evaluate(() => {
      const hdr = document.querySelector('.tasks-view__header');
      const studio = hdr?.querySelector('a');
      const filter = hdr?.querySelector('[aria-label="Filter tasks"]');
      if (!hdr || !studio || !filter) return null;
      const cs = getComputedStyle(hdr);
      const r1 = studio.getBoundingClientRect();
      const r2 = filter.getBoundingClientRect();
      const overlaps = !(r1.right <= r2.left + 1 || r2.right <= r1.left + 1 || r1.bottom <= r2.top + 1 || r2.bottom <= r1.top + 1);
      return {
        flexWrap: cs.flexWrap,
        scrollWidth: hdr.scrollWidth,
        clientWidth: hdr.clientWidth,
        height: hdr.getBoundingClientRect().height,
        overlaps,
      };
    });
    assert.ok(headerWrap, 'Tasks header with Studio link and Filter tasks must render');
    assert.equal(headerWrap.flexWrap, 'wrap', 'Tasks header must allow flex-wrap');
    assert.ok(headerWrap.scrollWidth <= headerWrap.clientWidth + 2, `Tasks header clipped horizontally: ${JSON.stringify(headerWrap)}`);
    assert.equal(headerWrap.overlaps, false, 'Ali Memory Studio link and Filter tasks must not overlap at 768px');
    assert.ok(headerWrap.height >= 58, 'Tasks header should fit without vertical clipping');
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  // =========================================================================
  // 2. TasksView (R1.4 + R1.7)
  // =========================================================================
  await test('R1.4 & R1.7 TasksView: Always allow (+ botScoped), Mark verified, and Ali Memory belief/brief actions', async () => {
    // Switch to Attention tab inside TasksView if not already active
    const attnBtn = page.locator('.tasks-view').getByRole('tab', { name: /^Attention/i }).first();
    if (await attnBtn.isVisible().catch(() => false)) await attnBtn.click();

    // Always allow with botScoped checkbox
    const scopeBox = page.getByLabel(/Scope Always allow to this Bot only/i);
    assert.equal(await scopeBox.isChecked(), true, 'botScoped should default to checked');
    const approveResp = page.waitForResponse((res) => res.url().includes('/api/approvals/apr_ui_1') && res.request().method() === 'POST');
    await page.getByRole('button', { name: 'Always allow' }).first().click();
    const apRes = await approveResp;
    assert.equal(apRes.status(), 200, `Always allow failed with ${apRes.status()}`);

    // Verify policy created with bot_id scoped to primary bot
    const polRow = db.prepare("SELECT bot_id, mode FROM policies WHERE tool_pattern='sandbox_exec'").get();
    assert.ok(polRow && polRow.bot_id === primaryBotRow.id && polRow.mode === 'allow');

    // Indeterminate run: Mark verified
    const verifyResp = page.waitForResponse((res) => res.url().includes('/api/runs/run_ui_indet/recover') && res.request().method() === 'POST');
    await page.getByRole('button', { name: 'Mark verified' }).first().click();
    assert.equal((await verifyResp).status(), 200);
    const runRow = db.prepare("SELECT status FROM runs WHERE id='run_ui_indet'").get();
    assert.equal(runRow.status, 'completed', 'Mark verified should transition indeterminate run to completed');

    // Ali Memory beliefs: edit_belief, supersede_belief, lock_brief_section
    await page.getByText('Prefer TypeScript strict mode.').waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: /^Edit$/i }).first().click();
    const editInput = page.locator('.tasks-view textarea').first();
    await editInput.fill('Prefer strict TS with explicit return types.');
    const editRespP = page.waitForResponse((r) => r.url().includes('/api/memory/action') && r.request().method() === 'POST');
    await page.getByRole('button', { name: /Save edit/i }).click();
    assert.equal((await editRespP).status(), 200);
    await page.getByText('Prefer strict TS with explicit return types.').waitFor({ timeout: 5000 });
    assert.ok(aliActions.some((a) => a.action === 'edit_belief'));

    await page.getByRole('button', { name: /^Supersede$/i }).first().click();
    await page.locator('.tasks-view textarea').first().fill('Use TS 7+ project references.');
    await page.getByPlaceholder(/Why this belief is being superseded/i).fill('Modernized toolchain');
    const supRespP = page.waitForResponse((r) => r.url().includes('/api/memory/action') && r.request().method() === 'POST');
    await page.getByRole('button', { name: /Confirm supersede/i }).click();
    assert.equal((await supRespP).status(), 200);
    await page.getByText('Use TS 7+ project references.').waitFor({ timeout: 5000 });
    assert.ok(aliActions.some((a) => a.action === 'supersede_belief'));

    // Lock brief section
    await page.getByLabel('Brief section').selectOption('decisions');
    await page.getByLabel('Brief statement').fill('Use SQLite WAL mode.');
    const lockRespP = page.waitForResponse((r) => r.url().includes('/api/memory/action') && r.request().method() === 'POST');
    await page.getByRole('button', { name: 'Lock Brief Section' }).click();
    assert.equal((await lockRespP).status(), 200);
    const lockAct = aliActions.find((a) => a.action === 'lock_brief_section');
    assert.ok(lockAct, 'lock_brief_section action recorded');
    assert.equal(lockAct.section, 'decisions');
    assert.deepEqual(lockAct.lines, ['Use SQLite WAL mode.']);
    assert.equal(lockAct.locked, true);
  });

  // =========================================================================
  // 3. AppSettings (R1 + R2 + R3.4)
  // =========================================================================
  await test('AppSettings: Providers (spend bar, edit, disable, models, ConfirmButton), Check-ins & Channels, Computer, Memory, Runtime, Apps, Audit, Account', async () => {
    // Open AppSettings via Settings button in sidebar footer (or account menu)
    const footerSettings = page.getByRole('button', { name: 'Settings' }).first();
    if (await footerSettings.isVisible().catch(() => false)) {
      await footerSettings.click();
    } else {
      await page.locator('.account-btn').click();
      await page.getByRole('menuitem', { name: /Settings/i }).click();
    }
    await page.waitForSelector('.app-settings', { timeout: 5000 });

    const appSet = page.locator('.app-settings');
    try {
      // --- Model Providers ---
      await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Model Providers' }).click();
      await appSet.getByText(/\$2\.50\s*\/\s*\$20\.00/).waitFor({ timeout: 5000 });

      // Add xAI credential (label + secret)
      await appSet.locator('select').first().selectOption('xai');
      await appSet.getByLabel('Label').first().fill('UI Test xAI');
      await appSet.getByPlaceholder('Paste API key…').fill('xai-ui-secret-12345678');
      await appSet.getByRole('button', { name: 'Save encrypted key' }).click();
      await appSet.getByText('UI Test xAI', { exact: true }).waitFor({ timeout: 5000 });

      // Inline Edit / Rotate Key
      await appSet.getByRole('button', { name: /^Edit$/i }).first().click();
      await appSet.getByLabel('Label').last().fill('UI Test xAI Renamed');
      await appSet.getByRole('button', { name: 'Save changes' }).click();
      await appSet.getByText('UI Test xAI Renamed', { exact: true }).waitFor({ timeout: 5000 });

      // Disable / Enable toggle
      await appSet.getByRole('button', { name: 'Disable' }).first().click();
      await appSet.getByRole('button', { name: 'Enable' }).first().waitFor({ timeout: 5000 });

      // Models drawer/panel (live provider fetch falls back to curated catalog after HTTP timeout)
      await appSet.getByRole('button', { name: 'Models' }).first().click();
      await appSet.getByText(/grok-4\.7/i).waitFor({ timeout: 12000 });
      await appSet.getByRole('button', { name: 'Hide models' }).click();

      // Remove via ConfirmButton (first click arms, second click deletes)
      await appSet.getByRole('button', { name: 'Remove' }).first().click();
      await appSet.getByRole('button', { name: 'Remove' }).first().click();
      await appSet.getByText('UI Test xAI Renamed', { exact: true }).waitFor({ state: 'detached', timeout: 5000 });

      // --- Notifications ---
      await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Notifications' }).click();
      await appSet.getByText('Proactive Check-Ins', { exact: true }).waitFor({ timeout: 5000 });
      const checkInSwitch = appSet.getByRole('switch', { name: 'Enable proactive check-ins' });
      await checkInSwitch.click();
      await appSet.getByRole('button', { name: 'Save check-ins' }).click();
      await appSet.getByText('Proactive check-in schedule saved.').waitFor({ timeout: 5000 });
      await appSet.getByRole('button', { name: 'Check in now' }).click();
      await appSet.getByText('Check-in triggered').waitFor({ timeout: 5000 });

      // Telegram dedicated Bot Token + Chat ID fields & Web Push placeholder check
      const kindSelect = appSet.getByLabel('Channel kind');
      await kindSelect.selectOption('telegram');
      await appSet.getByPlaceholder(/123456789:ABC/i).waitFor({ timeout: 3000 });
      await appSet.getByPlaceholder(/-1001234567890/i).waitFor({ timeout: 3000 });
      await kindSelect.selectOption('webpush');
      const wpPlaceholder = await appSet.locator('input[placeholder*="fcm"]').first().getAttribute('placeholder');
      assert.ok(wpPlaceholder && !wpPlaceholder.includes('hooks.slack.com'), `Web Push placeholder must not use Slack URL: ${wpPlaceholder}`);
      await appSet.getByText(/VAPID signing ready/i).waitFor({ timeout: 3000 });
      assert.ok(await appSet.getByRole('button', { name: /Enable Browser Push on this device/i }).isVisible(), 'One-click Browser Push button must be visible');
      assert.equal(await appSet.getByRole('button', { name: 'Add Channel' }).isDisabled(), true, 'Add Channel stays disabled until subscription JSON is entered');

      // --- Computer ---
      await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Computer' }).click();
      await appSet.getByText(/Auto-sleep after/i).first().waitFor({ timeout: 5000 });
      // Sleeping sandbox must NOT show running/active, and must offer Start button
      await appSet.getByText('sleeping').first().waitFor({ timeout: 5000 });
      assert.ok(await appSet.getByRole('button', { name: /^Start$/i }).first().isVisible());

      // --- Memory ---
      await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Memory' }).click();
      await appSet.getByText(/Ali Memory/i).first().waitFor({ timeout: 5000 });

      // --- Runtime ---
      await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Runtime' }).click();
      await appSet.getByText(/Compute Provider: Headless/i).first().waitFor({ timeout: 5000 });
      const idleInput = appSet.getByLabel(/Idle suspend/i).first();
      await idleInput.fill('22');
      await appSet.getByRole('button', { name: 'Save runtime settings' }).click();
      await appSet.getByText('DB override').first().waitFor({ timeout: 5000 });

      // --- Permissions (Default Approval Mode presets + quick safeguards) ---
      await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Permissions' }).click();
      await appSet.getByRole('button', { name: /Full Auto/i }).click();
      await appSet.getByText(/Full Auto enabled/i).waitFor({ timeout: 5000 });
      await appSet.getByRole('button', { name: /Ask before any delete/i }).click();
      await appSet.getByText(/\*_DELETE_\*/i).first().waitFor({ timeout: 5000 });
      await appSet.getByRole('button', { name: /Ask first/i }).first().click();
      await appSet.getByText(/Switched to Ask first/i).waitFor({ timeout: 5000 });

      // --- Connected apps ---
      await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Connected apps' }).click();
      await appSet.getByText(/Composio is not configured/i).first().waitFor({ timeout: 5000 });

      // --- Audit Log ---
      await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Audit Log' }).click();
      await appSet.getByText(/runtime_settings:update/i).first().waitFor({ timeout: 5000 });

      // --- Account ---
      await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Account' }).click();
      await appSet.getByText(/^\d+ active sessions?$/i).waitFor({ timeout: 5000 });
      const profInput = appSet.getByLabel('Profile display name');
      await profInput.fill('UI Owner Updated');
      await appSet.getByRole('button', { name: 'Save' }).click();
      await appSet.getByText('Profile name updated.').waitFor({ timeout: 5000 });
      assert.equal(db.prepare('SELECT name FROM users WHERE id=?').get(ownerRow.id).name, 'UI Owner Updated');
    } finally {
      const closeBtn = appSet.getByRole('button', { name: 'Close settings' });
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click();
        await page.waitForSelector('.app-settings', { state: 'detached', timeout: 5000 }).catch(() => {});
      }
    }
  });

  // =========================================================================
  // 4. BotSettingsModal (7 tabs, EngineSettings, CDP Recordings, Memories, Routines) & DetailsPanel
  // =========================================================================
  await test('R1 & R2 & R3.2/3.3 BotSettingsModal + EngineSettings + DetailsPanel', async () => {
    // Navigate back to primary bot chat
    await page.locator('.pinned__tile').click();
    await page.waitForSelector('.composer__input', { timeout: 5000 });

    // DetailsPanel should NOT show hardcoded "Add to Slack" when Composio unconfigured
    assert.equal(await page.getByText('Add to Slack').count(), 0, 'Add to Slack must be hidden when Composio is unconfigured');

    // Open BotSettingsModal from chat header menu
    await page.locator('.chat__pill').click();
    await page.getByRole('menuitem', { name: 'Bot settings' }).click();
    const botModal = page.locator('.bot-settings');
    await botModal.waitFor({ timeout: 5000 });

    try {
      // Verify all 7 tabs
      const nav = botModal.locator('.cfg-nav');
      for (const tabLabel of ['General', 'Model & Compute', 'Voice', 'Permissions', 'Skills', 'Memories', 'Routines']) {
        await nav.getByRole('button', { name: new RegExp(`^${tabLabel}`, 'i') }).waitFor({ timeout: 3000 });
      }

      // General tab maxLength checks
      const maxLengths = await page.evaluate(() => {
        const inputs = [...document.querySelectorAll('.bot-settings input, .bot-settings textarea')];
        return inputs.map((el) => Number(el.getAttribute('maxlength') || 0));
      });
      assert.ok(maxLengths.includes(80), `label maxLength=80 missing: ${maxLengths}`);
      assert.ok(maxLengths.includes(1000), `description maxLength=1000 missing: ${maxLengths}`);
      assert.ok(maxLengths.includes(20000), `instructions maxLength=20000 missing: ${maxLengths}`);

      // Model & Compute tab (EngineSettings)
      await nav.getByRole('button', { name: /Model & Compute/i }).click();
      assert.equal(await botModal.locator('datalist').count(), 0, 'datalist must be replaced with searchable combobox');
      // subscriptionCliAllowed=0 -> subscription_first / subscription_only hidden
      assert.equal(await botModal.locator('option[value="subscription_first"]').count(), 0);
      assert.equal(await botModal.locator('option[value="subscription_only"]').count(), 0);
      // Select xai provider -> missing key warning appears + searchable Model combobox shows context & pricing
      await botModal.getByLabel('Provider', { exact: true }).selectOption('xai');
      await botModal.getByText(/No active API key or CLI subscription found/i).waitFor({ timeout: 3000 });
      const modelCombo = botModal.getByRole('combobox', { name: 'Model' });
      await modelCombo.click();
      await botModal.getByRole('option', { name: /Grok 4\.7/i }).click();
      // Fallback provider -> Fallback model combobox
      await botModal.getByLabel('Fallback provider').selectOption('anthropic');
      const fbCombo = botModal.getByRole('combobox', { name: 'Fallback model' });
      await fbCombo.click();
      await botModal.getByRole('option', { name: /Claude/i }).first().click();

      // Voice & Permissions tabs
      await nav.getByRole('button', { name: /^Voice/i }).click();
      await botModal.getByText(/Voice/i).first().waitFor({ timeout: 3000 });
      await nav.getByRole('button', { name: /^Permissions/i }).click();
      await botModal.getByText(/sandbox_exec/i).first().waitFor({ timeout: 3000 });

      // Skills tab (self-evolved badges + CDP recordings inspect, compile, delete)
      await nav.getByRole('button', { name: /^Skills/i }).click();
      await botModal.getByText('Auto Triage').waitFor({ timeout: 5000 });
      await botModal.getByText('v2').first().waitFor({ timeout: 3000 });
      await botModal.getByText('Self-evolved').first().waitFor({ timeout: 3000 });
      await botModal.getByText('Checkout Flow').waitFor({ timeout: 5000 });
      await botModal.getByRole('button', { name: 'Inspect' }).first().click();
      await botModal.getByText(/shop\.example\.test/i).waitFor({ timeout: 3000 });
      await botModal.getByRole('button', { name: 'Compile' }).first().click();
      await botModal.getByRole('button', { name: 'Compile to skill' }).click();
      await botModal.getByText(/Compiled skill/i).waitFor({ timeout: 5000 });
      await botModal.getByText('CDP Demo').first().waitFor({ timeout: 3000 });
      // Delete recording via ConfirmButton inside the CDP recordings section (verify accessible name, no empty-name button)
      const cdpSection = botModal.locator('section.cfg-section', { hasText: 'CDP Demo Recordings' });
      const recCard = cdpSection.locator('.cfg-item', { hasText: 'Checkout Flow' }).first();
      const emptyNamedBtns = await recCard.evaluate((el) =>
        [...el.querySelectorAll('button')].filter((b) => !(b.textContent?.trim() || b.getAttribute('aria-label')?.trim())).length,
      );
      assert.equal(emptyNamedBtns, 0, 'All buttons in CDP Demo Recordings row must have accessible names');
      await recCard.getByRole('button', { name: 'Delete' }).click();
      await recCard.getByRole('button', { name: 'Delete' }).click();
      await cdpSection.getByText('Checkout Flow').waitFor({ state: 'detached', timeout: 5000 });

      // Memories tab (no Import Hermes notes; Add memory + Helpful/Outdated/Wrong)
      await nav.getByRole('button', { name: /^Memories/i }).click();
      assert.equal(await botModal.getByRole('button', { name: /Import Hermes notes/i }).count(), 0);
      await botModal.locator('#cfg-add-memory').fill('Always format SQL in uppercase.');
      await botModal.getByRole('button', { name: 'Remember' }).click();
      await botModal.getByText('Always format SQL in uppercase.').waitFor({ timeout: 5000 });
      await botModal.getByRole('button', { name: 'Helpful' }).first().click();
      await botModal.getByRole('button', { name: 'Outdated' }).first().click();
      await botModal.getByRole('button', { name: 'Wrong' }).first().click();

      // Routines tab (+ New routine + Edit)
      await nav.getByRole('button', { name: /^Routines/i }).click();
      await botModal.getByRole('button', { name: /New routine/i }).click();
      await botModal.locator('#cfg-rtn-name').fill('E2E Routine');
      await botModal.locator('#cfg-rtn-cron').fill('0 10 * * *');
      await botModal.locator('#cfg-rtn-prompt').fill('Check open PRs');
      await botModal.getByRole('button', { name: 'Create routine' }).click();
      await botModal.getByText('E2E Routine').waitFor({ timeout: 5000 });
      await botModal.getByRole('button', { name: 'Edit E2E Routine' }).click();
      await botModal.locator('#cfg-rtn-name').fill('E2E Routine Edited');
      await botModal.getByRole('button', { name: 'Save routine' }).click();
      await botModal.getByText('E2E Routine Edited').waitFor({ timeout: 5000 });
    } finally {
      const closeModalBtn = botModal.locator('.modal__close');
      if (await closeModalBtn.isVisible().catch(() => false)) {
        await closeModalBtn.click();
        await page.waitForSelector('.bot-settings', { state: 'detached', timeout: 5000 }).catch(() => {});
      }
    }
  });

  // =========================================================================
  // 5. CreateBotModal (.bot.yaml upload + clamps summary), Sidebar, LibraryTab, SearchModal, SSE & Client Security
  // =========================================================================
  await test('R1.6, R1.7, R3.5: CreateBotModal .bot.yaml, Sidebar pin/group/collapsed Settings, LibraryTab upload, SearchModal jump, SSE pill, Cross-origin guard', async () => {
    // New group chat surfaced directly in Sidebar
    assert.ok(await page.getByRole('button', { name: /New group chat/i }).first().isVisible());

    // CreateBotModal -> Import .bot.yaml
    await page.getByRole('button', { name: 'New Bot' }).click();
    await page.getByRole('tab', { name: 'Import .bot.yaml' }).click();
    const yamlContent = `schema_version: 1
kind: bot-hq-teammate
bot:
  name: PinnedYamlBot
  role: QA
policies:
  - tool_pattern: save_file
    mode: allow
routines:
  - name: Check
    schedule: "0 9 * * *"
    prompt: Check
    enabled: true
`;
    const fileInput = page.locator('.create-modal input[type="file"]');
    await fileInput.setInputFiles({
      name: 'qa.bot.yaml',
      mimeType: 'text/yaml',
      buffer: Buffer.from(yamlContent, 'utf8'),
    });
    assert.equal(await page.getByLabel(/Trust allow policies/i).isChecked(), false);
    assert.equal(await page.getByLabel(/Enable imported routines/i).isChecked(), false);
    await page.locator('.create-modal').getByRole('button', { name: 'Create', exact: true }).click();
    // Summary showing clamped/paused counts
    await page.getByText(/Clamped allow policies:/i).waitFor({ timeout: 5000 });
    await page.getByRole('button', { name: 'Done / Open Bot' }).click();
    await page.waitForSelector('.create-modal', { state: 'detached', timeout: 5000 });

    // Sidebar: no nested button inside button in .bot-row
    const nestedButtons = await page.evaluate(() => document.querySelectorAll('.bot-row button button').length);
    assert.equal(nestedButtons, 0, 'BotRow must never nest <button> inside <button>');

    // Pin PinnedYamlBot
    await page.getByRole('button', { name: 'Pin PinnedYamlBot' }).click();
    await new Promise((r) => setTimeout(r, 300));
    const pinnedRow = db.prepare("SELECT pinned FROM bots WHERE name='PinnedYamlBot'").get();
    assert.equal(pinnedRow.pinned, 1);

    // Collapsed Sidebar keeps New Bot, New group chat, and Settings icons accessible
    await page.getByRole('button', { name: 'Collapse sidebar' }).click();
    const collapsedSidebar = page.locator('.sidebar.is-collapsed');
    assert.ok(await collapsedSidebar.getByRole('button', { name: 'Settings' }).isVisible());
    assert.ok(await collapsedSidebar.getByRole('button', { name: 'New Bot' }).isVisible());
    await collapsedSidebar.getByRole('button', { name: 'New Bot' }).click();
    await page.waitForSelector('.create-modal', { timeout: 5000 });
    await page.locator('.create-modal .modal__close').click();
    await page.waitForSelector('.create-modal', { state: 'detached', timeout: 5000 });
    await page.getByRole('button', { name: 'Expand sidebar' }).click();

    // LibraryTab file upload (DetailsPanel -> Artifacts tab)
    if (!(await page.locator('.details').isVisible().catch(() => false))) {
      await page.getByRole('button', { name: 'Show details' }).click();
    }
    await page.locator('.details').getByRole('tab', { name: 'Artifacts' }).click();
    const libUpload = page.locator('.details input[type="file"]');
    await libUpload.setInputFiles({
      name: 'hello-ui.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Hello from UI E2E', 'utf8'),
    });
    await page.getByText('hello-ui.txt').waitFor({ timeout: 5000 });

    // SearchModal multi-page hit jump (>200 rows) & highlight
    await page.getByRole('button', { name: 'Search' }).click();
    await page.getByPlaceholder(/Search Bots/i).fill('unicorn-search-needle');
    const searchHit = page.locator('.search-modal__results button.search-row', { hasText: 'unicorn-search-needle' }).first();
    await searchHit.waitFor({ timeout: 5000 });
    const olderRowsResp = page.waitForResponse((r) => r.url().includes(`/api/bots/${primaryBotRow.id}/rows`) && r.url().includes('beforeSeq='));
    await searchHit.click();
    assert.equal((await olderRowsResp).status(), 200, 'Multi-page jump across >200 rows must fetch older rows');
    await page.waitForSelector('[data-seq="1"].is-search-hit', { timeout: 8000 });

    // SearchModal jump to a tool-call row inside a collapsed <Steps> group auto-expands <Steps> and highlights it
    assert.equal(await page.locator('li.step[data-seq="2"]').count(), 0, 'Tool-call step #2 should start collapsed inside <Steps>');
    await page.route('**/api/search*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          hits: [
            {
              botId: primaryBotRow.id,
              botName: primaryBotRow.name,
              generation: 1,
              seq: 2,
              kind: 'tool-call',
              snippet: 'Run collapsed step check',
              createdAt: nowMs - 299_000,
            },
          ],
        }),
      }),
    );
    await page.getByRole('button', { name: 'Search' }).click();
    await page.getByPlaceholder(/Search Bots/i).fill('collapsed-step-needle');
    const stepHit = page.locator('.search-modal__results button.search-row', { hasText: 'Run collapsed step check' }).first();
    await stepHit.waitFor({ timeout: 5000 });
    await stepHit.click();
    await page.waitForSelector('li.step[data-seq="2"].is-search-hit', { timeout: 5000 });
    assert.equal(await page.locator('li.step[data-seq="2"].is-search-hit').isVisible(), true);
    await page.unroute('**/api/search*');

    // Cross-origin postMessage rejection check (dispatch synthetic MessageEvent with evil origin)
    let appsCallsAfterEvil = 0;
    await page.route('**/api/apps*', (route) => {
      appsCallsAfterEvil++;
      return route.continue();
    });
    await page.evaluate(() => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://evil.attacker.test',
          data: { type: 'bothq-connected', slug: 'slack', ok: true },
        }),
      );
    });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(appsCallsAfterEvil, 0, 'Cross-origin bothq-connected postMessage must be ignored');

    // SSE reconnecting indicator when /api/events disconnects
    await page.route('**/api/events', (route) => route.abort());
    await page.evaluate(() => {
      // Trigger EventSource reconnect by reloading page with blocked /api/events or dispatching error
      window.dispatchEvent(new Event('offline'));
    });
    // Wait up to 3s for SSE reconnecting pill after reload with aborted /api/events
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.sse-pill, :text("Reconnecting")', { timeout: 6000 });
    await page.unroute('**/api/events');
  });

  await test('Sprint 2 Mobile PWA, cold-load #/attention deep-link & manifest.webmanifest', async () => {
    // 1. PWA manifest served cleanly
    const mf = await page.evaluate(async () => {
      const r = await fetch('/manifest.webmanifest');
      return { status: r.status, body: await r.json() };
    });
    assert.equal(mf.status, 200, 'manifest.webmanifest must return 200');
    assert.equal(mf.body.name, 'Chief of Staff');

    // 2. Cold-load /#/attention with fresh localStorage must NOT get clobbered back to chat by loadBots()
    await page.evaluate(() => localStorage.removeItem('bothq.selectedBot'));
    await page.goto(`${BASE}/#/attention`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.tasks-view', { timeout: 6000 });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await page.locator('.tasks-view').isVisible(), true, 'Cold-load #/attention must stay on TasksView after loadBots()');

    // 3. Mobile 390x844 layout: main pane takes full width, drawer opens & dismisses cleanly
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector('main.chat', { timeout: 6000 });
    const chatWidth = await page.locator('main.chat').evaluate((el) => el.getBoundingClientRect().width);
    assert.ok(chatWidth >= 350, `Mobile chat should take full width, got ${chatWidth}px`);
    const menuBtn = page.locator('button[aria-label="Open navigation"]').first();
    assert.equal(await menuBtn.isVisible(), true, 'Mobile navigation button visible at 390px');
    await menuBtn.click();
    await page.waitForSelector('.app.is-mobile-sidebar-open', { timeout: 3000 });
    await page.locator('.mobile-scrim--sidebar').click({ position: { x: 350, y: 400 } });
    await page.waitForSelector('.app:not(.is-mobile-sidebar-open)', { timeout: 3000 });
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await test('Sprint 3 Accessibility: focus traps, keyboard resize handle, ARIA tablist & decomposed settings', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector('main.chat', { timeout: 6000 });

    // 1. CreateBotModal initial focus lands on name input (NOT .modal__close) and Shift+Tab wraps inside dialog
    await page.getByRole('button', { name: 'New Bot' }).click();
    await page.waitForSelector('.create-modal', { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 80));
    const focusedAria = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || '');
    assert.equal(focusedAria, 'Bot name', `Initial focus in CreateBotModal must be Bot name input, got "${focusedAria}"`);
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      const inDialog = await page.evaluate(() => Boolean(document.activeElement?.closest('.create-modal')));
      assert.equal(inDialog, true, 'Tab navigation must remain trapped inside CreateBotModal');
    }
    await page.keyboard.press('Escape');
    await page.waitForSelector('.create-modal', { state: 'detached', timeout: 5000 });

    // 2. DetailsPanel has ARIA tablist/tab and keyboard-operable resize handle
    if (!(await page.locator('.details').isVisible().catch(() => false))) {
      await page.getByRole('button', { name: 'Show details' }).click();
    }
    const tablist = page.locator('.details [role="tablist"]');
    assert.equal(await tablist.count(), 1, 'DetailsPanel must expose role="tablist"');
    const handle = page.locator('.wb-resize-handle');
    const beforeW = Number(await handle.getAttribute('aria-valuenow'));
    await handle.focus();
    await page.keyboard.press('ArrowLeft');
    const afterW = Number(await handle.getAttribute('aria-valuenow'));
    assert.ok(afterW > beforeW, `ArrowLeft on resize handle must widen panel (${beforeW} -> ${afterW})`);

    // 3. Lazy-loaded & decomposed AppSettings sections open cleanly with focus trapped inside dialog
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.waitForSelector('.app-settings', { timeout: 5000 });
    for (const sec of ['Notifications', 'Runtime', 'Permissions', 'Audit Log', 'Account']) {
      await page.locator('.app-settings__nav').getByRole('button', { name: sec }).click();
      await page.locator('.app-settings__head h1', { hasText: sec }).waitFor({ timeout: 5000 });
    }
    await page.keyboard.press('Escape');
    await page.waitForSelector('.app-settings', { state: 'detached', timeout: 5000 });
  });

  await test('Phase 4 (100x) UI: Directory 1-click hire, External MCP Servers, Per-Bot Governance, Dry-Run Routines & Fleet Health', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector('main.chat', { timeout: 6000 });

    // 1. CreateBotModal -> Directory tab -> search & 1-click Hire starter bot
    await page.getByRole('button', { name: 'New Bot' }).click();
    await page.waitForSelector('.create-modal', { timeout: 5000 });
    await page.locator('.create-modal').getByRole('tab', { name: 'Directory' }).click();
    await page.locator('.create-modal').getByText('Inbox Triage Chief').waitFor({ timeout: 5000 });
    await page.locator('.create-modal input[aria-label="Search bot directory"]').fill('PR & Release');
    await page.locator('.create-modal').getByText('Inbox Triage Chief').waitFor({ state: 'detached', timeout: 5000 });
    await page.locator('.create-modal').getByText('PR & Release Scout').waitFor({ timeout: 5000 });
    await page.locator('.create-modal').getByRole('button', { name: 'Hire' }).first().click();
    await page.locator('.create-modal').getByText('Blueprint Imported').waitFor({ timeout: 5000 });
    await page.locator('.create-modal').getByText(/Dry-run required:/i).waitFor({ timeout: 3000 });
    await page.locator('.create-modal').getByRole('button', { name: 'Done / Open Bot' }).click();
    await page.waitForSelector('.create-modal', { state: 'detached', timeout: 5000 });

    // 2. Hired bot -> Bot Settings -> General (Publish to Directory + Upstream Template Update), Routines & Permissions
    await page.locator('.chat__pill').click();
    await page.getByRole('menuitem', { name: 'Bot settings' }).click();
    const botModal = page.locator('.bot-settings');
    await botModal.waitFor({ timeout: 5000 });
    const nav = botModal.locator('.cfg-nav');

    // 2a. General tab -> Publish to Directory panel & Worked for me feedback panel
    await botModal.getByRole('button', { name: 'Publish to Directory' }).click();
    const pubPanel = botModal.locator('[data-testid="publish-directory-panel"]');
    await pubPanel.waitFor({ timeout: 3000 });
    await pubPanel.getByRole('button', { name: /Copy Git-ready bots\/\*\.md/i }).click();
    await pubPanel.getByText(/Verified Run Receipt/i).waitFor({ timeout: 5000 });
    await botModal.getByRole('button', { name: 'Close Publish' }).click();

    await botModal.getByRole('button', { name: /^Worked for me/i }).click();
    const fbkPanel = botModal.locator('[data-testid="catalog-feedback-panel"]');
    await fbkPanel.waitFor({ timeout: 3000 });
    await fbkPanel.locator('input[aria-label="Feedback note"]').fill('Super reliable PR triage');
    await fbkPanel.getByRole('button', { name: 'Send Feedback' }).click();
    await fbkPanel.getByText(/Latest: Worked/i).waitFor({ timeout: 5000 });
    await botModal.getByRole('button', { name: 'Close Rating' }).click();

    // 2b. Upstream template update checker -> simulate upstream template change -> Check updates -> Apply upgrade
    const updateRow = botModal.locator('[data-testid="catalog-update-row"]');
    await updateRow.waitFor({ timeout: 5000 });
    await updateRow.getByText('Up to date').waitFor({ timeout: 5000 });
    db.prepare("UPDATE catalog_bots SET body = body || '\n\n## Release Gate\nConfirm npm audit reports zero vulnerabilities before tagging.\n', updated_at = ? WHERE slug = 'github-pr-release-scout'")
      .run(Date.now() + 5000);
    await updateRow.getByRole('button', { name: 'Check updates' }).click();
    await updateRow.getByText('Update available').waitFor({ timeout: 5000 });
    await updateRow.getByRole('button', { name: 'Apply upgrade' }).click();
    await updateRow.getByText('Up to date').waitFor({ timeout: 5000 });

    await nav.getByRole('button', { name: /^Routines/i }).click();
    await botModal.getByText('Dry-Run Required').first().waitFor({ timeout: 5000 });
    await botModal.getByRole('button', { name: 'Run Dry-Run' }).first().waitFor({ timeout: 3000 });

    await nav.getByRole('button', { name: /^Permissions/i }).click();
    await botModal.locator('#cfg-bot-daily-cap').fill('3.50');
    await botModal.locator('#cfg-bot-toolkits').fill('github, slack');
    await botModal.locator('#cfg-bot-egress').fill('api.github.com');
    await botModal.getByRole('button', { name: 'Save governance' }).click();
    await botModal.getByText(/Saved per-bot budget/i).waitFor({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await botModal.waitFor({ state: 'detached', timeout: 5000 });

    // 3. App Settings -> Connected apps -> External MCP Servers + Inbound MCP Gateway token mint & revoke
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.waitForSelector('.app-settings', { timeout: 5000 });
    await page.locator('.app-settings__nav').getByRole('button', { name: 'Connected apps' }).click();
    await page.locator('.app-settings').getByText(/External MCP Servers/i).waitFor({ timeout: 5000 });
    await page.locator('.app-settings').getByRole('button', { name: /\+ Add BotDirectory MCP/i }).waitFor({ timeout: 3000 });
    const gw = page.locator('[data-testid="inbound-mcp-gateway"]');
    await gw.waitFor({ timeout: 5000 });
    await gw.locator('input[aria-label="MCP token name"]').fill('Cursor Local E2E');
    await gw.getByRole('button', { name: 'Create Scoped Token' }).click();
    await gw.locator('[data-testid="mcp-token-created"]').waitFor({ timeout: 5000 });
    await gw.locator('[data-testid="mcp-token-created"]').getByText('/mcp/external').waitFor({ timeout: 3000 });
    await gw.getByRole('button', { name: 'Revoke' }).first().click();
    await gw.getByText('revoked').first().waitFor({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await page.waitForSelector('.app-settings', { state: 'detached', timeout: 5000 });

    // 4. Tasks & Attention -> Fleet tab renders auto-sync bar, update badge + 1-click Apply Update, scorecards & delegations
    db.prepare("UPDATE catalog_bots SET body = body || '\n\n## Fleet Sync Check\nVerify release checklist.\n', updated_at = ? WHERE slug = 'github-pr-release-scout'")
      .run(Date.now() + 10000);
    await page.goto(`${BASE}/#/attention`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.tasks-view', { timeout: 5000 });
    await page.locator('.tasks-view').getByRole('tab', { name: /^Fleet/i }).click();
    await page.locator('[data-testid="fleet-catalog-bar"]').waitFor({ timeout: 5000 });
    await page.locator('.tasks-view').getByText(/template update/i).waitFor({ timeout: 5000 });
    await page.locator('.tasks-view').getByRole('button', { name: 'Apply Update' }).first().click();
    await page.locator('.tasks-view').getByText(/Upgraded PR & Release Scout/i).waitFor({ timeout: 5000 });
    await page.locator('.tasks-view').getByText('Teammate Reliability Scorecards (7d)').waitFor({ timeout: 5000 });
    await page.locator('.tasks-view').getByText(/Structured Delegations/i).first().waitFor({ timeout: 3000 });
  });

  await test('Legal AI Workbench UI: 1-Click Legal Team Deploy, 7-Jurisdiction Matter & Conflict Wizard, FilingBuilder + PDF Page Viewer, Schedules A & B, SRL Clickwrap, CanLaw & ZDR', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector('main.chat', { timeout: 6000 });

    // 0. CreateBotModal -> Directory tab -> 1-click Deploy 5-Bot Legal Team + War Room
    await page.getByRole('button', { name: 'New Bot' }).click();
    await page.waitForSelector('.create-modal', { timeout: 5000 });
    await page.locator('.create-modal').getByRole('tab', { name: 'Directory' }).click();
    const deployBtn = page.locator('[data-testid="deploy-legal-team-btn"]');
    await deployBtn.waitFor({ timeout: 5000 });
    const deployRespP = page.waitForResponse(
      (r) => r.url().endsWith('/api/legal/deploy-team') && r.request().method() === 'POST',
      { timeout: 25_000 },
    );
    await deployBtn.click();
    const deployResp = await deployRespP;
    assert.equal(deployResp.status(), 200, `Deploy Legal Team failed with ${deployResp.status()}`);
    await page.locator('.create-modal').getByText(/5-Bot Legal Team deployed/i).waitFor({ timeout: 10_000 });
    await page.locator('.create-modal .modal__close').click();
    await page.waitForSelector('.create-modal', { state: 'detached', timeout: 5000 });
    // Verify deployed legal specialist bots & War Room appear in the sidebar roster
    await page.locator('.sidebar').getByText('Legal Director').first().waitFor({ timeout: 5000 });
    await page.locator('.sidebar').getByText('Legal War Room').first().waitFor({ timeout: 5000 });

    // 1. Open New Matter modal from Sidebar, verify all 7 jurisdictions (incl. ca-qc-cs & us-fed-frcp), select ca-on-scj-civil + strict_local, add parties, run Conflict Check & create
    await page.getByRole('button', { name: 'New Matter', exact: true }).click();
    const matterDialog = page.getByRole('dialog', { name: 'Create New Matter' });
    await matterDialog.waitFor({ timeout: 5000 });
    const jurOptionValues = await matterDialog
      .locator('#matter-jurisdiction option')
      .evaluateAll((opts) => opts.map((o) => o.value));
    for (const expectedJur of [
      'ca-on-scj-civil',
      'ca-on-scj-family',
      'ca-fc',
      'ca-bc-sc',
      'ca-ab-kb',
      'ca-qc-cs',
      'us-fed-frcp',
    ]) {
      assert.ok(
        jurOptionValues.includes(expectedJur),
        `CreateMatterModal jurisdiction dropdown missing ${expectedJur}: ${jurOptionValues.join(', ')}`,
      );
    }
    await matterDialog.locator('#matter-title').fill('Smith v. Acme — Motion for Summary Judgment');
    await matterDialog.locator('#matter-jurisdiction').selectOption('ca-on-scj-civil');
    await matterDialog.getByRole('radio', { name: /Strict Local/i }).click();
    await matterDialog.getByLabel('Party 1 full name').fill('Jane Smith');
    await matterDialog.getByLabel('Party 2 full name').fill('Acme Holdings Ltd.');

    const conflictResp = page.waitForResponse(
      (r) => r.url().includes('/api/legal/') && r.url().includes('conflict') && r.request().method() === 'POST',
    );
    await matterDialog.getByRole('button', { name: 'Run Conflict Check' }).click();
    assert.equal((await conflictResp).status(), 200, 'Conflict check endpoint must return 200');
    await matterDialog.getByText(/Conflict check clear/i).waitFor({ timeout: 5000 });

    const createMatterResp = page.waitForResponse(
      (r) => r.url().endsWith('/api/legal/matters') && r.request().method() === 'POST',
    );
    await matterDialog.getByRole('button', { name: 'Create Matter', exact: true }).click();
    const cmStatus = (await createMatterResp).status();
    assert.ok(cmStatus === 200 || cmStatus === 201, `Create matter must succeed, got ${cmStatus}`);
    await matterDialog.waitFor({ state: 'detached', timeout: 5000 });

    // 2. Verify <MatterBanner /> renders and DetailsPanel exposes Legal tab while keeping role="tablist" count === 1
    await page.locator('main.chat').getByText('Smith v. Acme — Motion for Summary Judgment').waitFor({ timeout: 5000 });
    await page.locator('main.chat').getByText('Strict Local').waitFor({ timeout: 3000 });

    if (!(await page.locator('.details').isVisible().catch(() => false))) {
      await page.getByRole('button', { name: 'Show details' }).click();
    }
    const legalTab = page.locator('.details').getByRole('tab', { name: 'Legal' });
    await legalTab.waitFor({ timeout: 5000 });
    await legalTab.click();
    assert.equal(
      await page.locator('.details [role="tablist"]').count(),
      1,
      'DetailsPanel must preserve role="tablist" count === 1 even when Legal tab is active',
    );

    // 2a. Open FilingBuilderModal -> assemble Form 37A Notice of Motion -> verify inline <PdfPageViewer /> + <FilingCheckCard />
    await page.locator('[data-testid="open-filing-builder-btn"]').click();
    const builderModal = page.locator('[data-testid="filing-builder-modal"]');
    await builderModal.waitFor({ timeout: 5000 });
    await builderModal.getByText(/Loading matter parties/i).waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});

    const form37Val = await builderModal.locator('#fb-form-code option').evaluateAll((opts) => {
      const m = opts.find((o) => o.value.startsWith('37A::') || /37A/i.test(o.textContent || ''));
      return m ? m.value : '';
    });
    assert.ok(form37Val, 'Form 37A Notice of Motion must be available in Ontario Civil rulepack');
    await builderModal.locator('#fb-form-code').selectOption(form37Val);
    await builderModal.locator('#fb-court-file').fill('CV-26-00099999-0000');
    await builderModal
      .getByLabel('Paragraph 1 text')
      .fill('The moving party requests an order scheduling a case conference and setting a timetable for documentary production.');

    const assembleRespP = page.waitForResponse(
      (r) => r.url().includes('/api/legal/matters/') && r.url().endsWith('/assemble') && r.request().method() === 'POST',
      { timeout: 25_000 },
    );
    await builderModal.locator('[data-testid="assemble-single-doc-btn"]').click();
    const assembleStatus = (await assembleRespP).status();
    assert.ok(assembleStatus === 200 || assembleStatus === 201, `Assemble Form 37A failed with ${assembleStatus}`);

    const pdfViewer = builderModal.locator('[data-testid="pdf-page-viewer"]');
    await pdfViewer.waitFor({ timeout: 10_000 });
    await pdfViewer.getByText(/Page 1 \/ \d+/).waitFor({ timeout: 15_000 });
    const pdfImg = pdfViewer.locator('img').first();
    await pdfImg.waitFor({ state: 'visible', timeout: 15_000 });
    const pdfImgStats = await pdfImg.evaluate((el) => ({
      complete: el.complete,
      naturalWidth: el.naturalWidth,
      naturalHeight: el.naturalHeight,
    }));
    assert.ok(
      pdfImgStats.complete && pdfImgStats.naturalWidth > 0 && pdfImgStats.naturalHeight > 0,
      `Inline PdfPageViewer <img> must render valid PNG bytes, got ${JSON.stringify(pdfImgStats)}`,
    );

    await builderModal.getByText(/Layer 3 · Mandatory Human Review/i).waitFor({ timeout: 5000 });
    await builderModal.getByText(/I have personally reviewed this document/i).waitFor({ timeout: 5000 });
    await builderModal.locator('input[type="checkbox"]').first().waitFor({ timeout: 5000 });
    await builderModal.getByRole('button', { name: 'Done', exact: true }).click();
    await builderModal.waitFor({ state: 'detached', timeout: 5000 });

    // 2b. Legal sub-tabs: Evidence (incl. upload PDF, Visual Redactor mouse-drag + Bates Drawer), Citations + Schedules A & B, Deadlines, Timeline, Time Log (incl. Form 57B Costs + Trust Ledger + Invoice)
    const legalSections = page.locator('.details [aria-label="Matter legal sections"]');
    await legalSections.getByRole('button', { name: /^Evidence/i }).click();
    await page.locator('[data-testid="evidence-portal-zip-btn"]').waitFor({ timeout: 3000 });

    const psFile = path.join(TMP, 'e2e-exhibit.ps');
    const pdfFile = path.join(TMP, 'e2e-exhibit.pdf');
    fs.writeFileSync(
      psFile,
      '%!PS-Adobe-3.0\n/Helvetica findfont 14 scalefont setfont\n72 720 moveto (E2E Synthetic Exhibit - Confidential SIN 046-454-286) show\nshowpage\n',
    );
    const { execFileSync } = await import('node:child_process');
    execFileSync('gs', ['-dSAFER', '-P-', '-dBATCH', '-dNOPAUSE', '-sDEVICE=pdfwrite', `-sOutputFile=${pdfFile}`, '-f', psFile], { stdio: 'pipe' });

    await page.locator('.details').getByRole('button', { name: 'Upload Exhibit' }).click();
    await page.locator('.details input[type="file"]').setInputFiles(pdfFile);
    const uploadEvRespP = page.waitForResponse(
      (r) => r.url().includes('/api/legal/matters/') && r.url().endsWith('/evidence') && r.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await page.locator('.details').getByRole('button', { name: /Store .*Immutable Exhibit/i }).click();
    const uploadEvRes = await uploadEvRespP;
    assert.ok(uploadEvRes.status() === 200 || uploadEvRes.status() === 201, `Evidence upload failed with ${uploadEvRes.status()}`);

    const redactOpenBtn = page.locator('[data-testid^="redact-exhibit-btn-"]').first();
    await redactOpenBtn.waitFor({ timeout: 10_000 });
    const redactTestId = await redactOpenBtn.getAttribute('data-testid');
    const uploadedEvId = redactTestId?.replace('redact-exhibit-btn-', '') ?? '';
    assert.ok(uploadedEvId, 'Uploaded exhibit must render a redact-exhibit-btn-<id> control');

    await redactOpenBtn.click();
    await page.locator(`[data-testid="toggle-visual-redactor-btn-${uploadedEvId}"]`).click();
    const redactCanvas = page.locator('[data-testid="pdf-redaction-canvas"]');
    await redactCanvas.waitFor({ timeout: 15_000 });
    await redactCanvas.locator('img').waitFor({ state: 'visible', timeout: 15_000 });
    await redactCanvas.scrollIntoViewIfNeeded();
    const boxBounds = await redactCanvas.boundingBox();
    assert.ok(boxBounds && boxBounds.width > 40 && boxBounds.height > 40, 'Visual redaction canvas must have measurable bounds');
    await page.mouse.move(boxBounds.x + boxBounds.width * 0.15, boxBounds.y + boxBounds.height * 0.12);
    await page.mouse.down();
    await page.mouse.move(boxBounds.x + boxBounds.width * 0.65, boxBounds.y + boxBounds.height * 0.24, { steps: 6 });
    await page.mouse.up();
    assert.equal(await page.locator('[data-testid="pdf-redaction-box"]').count(), 1, 'Mouse drag must create 1 visual blackout box');

    const redactRespP = page.waitForResponse(
      (r) => r.url().includes(`/evidence/${uploadedEvId}/redact`) && r.request().method() === 'POST',
      { timeout: 30_000 },
    );
    await page.locator(`[data-testid="run-redact-exhibit-btn-${uploadedEvId}"]`).click();
    assert.equal((await redactRespP).status(), 201, 'Burn-in redaction must succeed with 201');
    await page.locator('.details').getByText(/Zero-Leak Verified/i).waitFor({ timeout: 10_000 });

    await page.locator('[data-testid="evidence-bates-btn"]').click();
    await page.locator('[data-testid="bates-stamp-drawer"]').waitFor({ timeout: 3000 });
    const batesRespP = page.waitForResponse(
      (r) => r.url().endsWith('/evidence/bates-stamp') && r.request().method() === 'POST',
      { timeout: 25_000 },
    );
    await page.locator('[data-testid="run-bates-stamp-btn"]').click();
    assert.equal((await batesRespP).status(), 201, 'Bates stamping must return 201');
    await page.locator('[data-testid="bates-stamp-result"]').waitFor({ timeout: 5000 });
    await page.locator('[data-testid="evidence-bates-btn"]').click();

    await legalSections.getByRole('button', { name: /^Citations/i }).click();
    await page.locator('.details').getByText('Verified Authorities').waitFor({ timeout: 3000 });

    const schedulesRespP = page.waitForResponse(
      (r) => r.url().includes('/api/legal/matters/') && r.url().endsWith('/schedules') && r.request().method() === 'GET',
    );
    await page.locator('[data-testid="preview-schedules-btn"]').click();
    assert.equal((await schedulesRespP).status(), 200, 'Schedules A & B endpoint must return 200');
    const schedPanel = page.locator('[data-testid="schedules-preview-panel"]');
    await schedPanel.waitFor({ timeout: 5000 });
    await schedPanel.getByText(/Schedule A — List of Authorities/i).waitFor({ timeout: 3000 });
    await schedPanel.getByText(/Schedule B — Statutes, Regulations & Rules/i).waitFor({ timeout: 3000 });

    await legalSections.getByRole('button', { name: /^Deadlines/i }).click();
    await page.locator('.details').getByText('Deterministic Deadline Calculator').waitFor({ timeout: 3000 });
    await legalSections.getByRole('button', { name: /^Timeline/i }).click();
    await page.locator('.details').getByText('Chronological Evidence Timeline').waitFor({ timeout: 3000 });
    await page.locator('[data-testid="contradictions-matrix-section"]').waitFor({ timeout: 3000 });
    await page.locator('[data-testid="hearing-prep-section"]').waitFor({ timeout: 3000 });
    await page.locator('[data-testid="hearing-prep-docx-link"]').waitFor({ timeout: 3000 });
    await page.locator('[data-testid="hearing-prep-pdf-link"]').waitFor({ timeout: 3000 });
    await page.locator('.details').getByText(/Firm Precedent Library/i).waitFor({ timeout: 3000 });
    await legalSections.getByRole('button', { name: /^Time Log/i }).click();
    await page.locator('.details').getByText('Log Time Entry').waitFor({ timeout: 3000 });

    const trustSec = page.locator('[data-testid="trust-billing-section"]');
    await trustSec.waitFor({ timeout: 3000 });
    await trustSec.getByPlaceholder(/Trust ledger memo/i).fill('Initial E2E client retainer');
    const trustRespP = page.waitForResponse(
      (r) => r.url().endsWith('/trust-ledger') && r.request().method() === 'POST',
    );
    await trustSec.locator('[data-testid="record-trust-entry-btn"]').click();
    assert.equal((await trustRespP).status(), 201, 'Trust retainer deposit must succeed');
    await trustSec.locator('[data-testid="trust-balance-pill"]').getByText(/\$2500\.00/).waitFor({ timeout: 3000 });

    const invRespP = page.waitForResponse(
      (r) => r.url().endsWith('/invoices') && r.request().method() === 'POST',
    );
    await trustSec.locator('[data-testid="generate-invoice-btn"]').click();
    assert.equal((await invRespP).status(), 201, 'Legal invoice issuance must succeed');
    await trustSec.getByText(/INV-/).first().waitFor({ timeout: 3000 });

    // Phase 6: By-Law 9 3-Way Trust Reconciliation
    const reconRespP = page.waitForResponse(
      (r) => r.url().endsWith('/trust-reconciliation') && r.request().method() === 'POST',
    );
    await trustSec.locator('[data-testid="trust-reconcile-btn"]').click();
    assert.equal((await reconRespP).status(), 200, '3-Way Trust Reconciliation must return 200');
    await trustSec.locator('[data-testid="trust-reconcile-result"]').getByText(/BALANCED/i).waitFor({ timeout: 3000 });

    // Phase 1B: Shared Calculators & Costs Outline Tab (accessible in both Lawyer and SRL modes)
    await legalSections.getByRole('button', { name: /^Calculators/i }).click();
    await page.locator('[data-testid="costs-outline-section"]').waitFor({ timeout: 3000 });
    const calcSec = page.locator('[data-testid="legal-calculators-section"]');
    await calcSec.waitFor({ timeout: 3000 });
    const calcRespP = page.waitForResponse(
      (r) => r.url().endsWith('/calculators/interest') && r.request().method() === 'POST',
    );
    await calcSec.locator('[data-testid="calc-interest-btn"]').click();
    assert.equal((await calcRespP).status(), 200, 'Statutory CJA interest calculator must return 200');
    await calcSec.locator('[data-testid="calc-interest-result"]').getByText(/Interest: \$/).waitFor({ timeout: 3000 });
    await page.locator('[data-testid="edit-matter-btn"]').waitFor({ timeout: 3000 });

    await legalSections.getByRole('button', { name: /^Guide/i }).click();
    // Phase 6: Live Legal MCP Health Strip & Draft Redline Diff Engine
    await page.locator('[data-testid="mcp-health-strip"]').waitFor({ timeout: 5000 });
    const redlineSec = page.locator('[data-testid="redline-diff-section"]');
    await redlineSec.waitFor({ timeout: 3000 });
    await redlineSec.locator('[data-testid="toggle-redline-btn"]').click();
    await redlineSec.locator('[data-testid="redline-original-input"]').fill('Defendant shall pay $50,000 in 30 days.');
    await redlineSec.locator('[data-testid="redline-revised-input"]').fill('Defendant shall pay $65,000 in 14 days.');
    const redlineRespP = page.waitForResponse(
      (r) => r.url().endsWith('/redline') && r.request().method() === 'POST',
    );
    await redlineSec.locator('[data-testid="run-redline-btn"]').click();
    assert.equal((await redlineRespP).status(), 200, 'Redline diff endpoint must return 200');
    await redlineSec.locator('[data-testid="redline-diff-result"]').getByText(/\+\d+ words/).waitFor({ timeout: 3000 });

    // Mobile 390x844 Legal Workbench Responsive Check (zero horizontal overflow)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForSelector('main.chat', { timeout: 5000 });
    const overflowPx = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflowPx <= 4, `Mobile 390x844 Legal Workbench must not overflow horizontally, got +${overflowPx}px`);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('.details').waitFor({ state: 'visible', timeout: 5000 }).catch(async () => {
      await page.getByRole('button', { name: 'Show details' }).click();
      await page.locator('.details').waitFor({ state: 'visible', timeout: 5000 });
    });
    await page.locator('.details').getByRole('tab', { name: 'Legal' }).click();
    await legalSections.getByRole('button', { name: /^Guide/i }).click();

    const accessSec = page.locator('[data-testid="matter-access-section"]');
    await accessSec.waitFor({ timeout: 5000 });
    await accessSec.locator('[data-testid="matter-member-email-input"]').fill('associate@firm.test');
    const memberRespP = page.waitForResponse(
      (r) => r.url().endsWith('/members') && r.request().method() === 'POST',
    );
    await accessSec.locator('[data-testid="matter-member-add-btn"]').click();
    assert.equal((await memberRespP).status(), 201, 'Granting associate seat must return 201');
    await accessSec.getByText('associate@firm.test').waitFor({ timeout: 3000 });

    // 3. Switch to Self-Rep (SRL) Mode -> SrlOnboardingModal clickwrap -> persistent non-privilege banner
    await page.locator('main.chat').getByRole('radio', { name: /Self-Rep Mode/i }).click();
    const srlDialog = page.getByRole('dialog', { name: /Self-Represented Litigant Mode Notice/i });
    await srlDialog.waitFor({ timeout: 5000 });
    const srlSubmit = srlDialog.getByRole('button', { name: /I Acknowledge & Enter Self-Rep Mode/i });
    assert.equal(await srlSubmit.isDisabled(), true, 'SRL submit must remain disabled until all 4 checkboxes are checked');
    const srlCheckboxes = srlDialog.locator('input[type="checkbox"]');
    assert.equal(await srlCheckboxes.count(), 4, 'SRL onboarding modal must render 4 required checkboxes');
    for (let i = 0; i < 4; i++) {
      await srlCheckboxes.nth(i).check();
    }
    assert.equal(await srlSubmit.isDisabled(), false, 'SRL submit must enable once all 4 checkboxes are checked');
    await srlSubmit.click();
    await srlDialog.waitFor({ state: 'detached', timeout: 5000 });

    await page.locator('main.chat').getByText(/Self-Rep Mode — Legal Information Only/i).waitFor({ timeout: 5000 });
    await page.locator('main.chat').getByText(/zero solicitor-client privilege/i).waitFor({ timeout: 3000 });
    await legalSections.getByRole('button', { name: /^Guide/i }).click();
    await page.locator('[data-testid="case-coach-panel"]').waitFor({ timeout: 5000 });
    await page.locator('[data-testid="case-coach-panel"]').getByText('Step-by-Step Case Coach').waitFor({ timeout: 3000 });
    await page.locator('[data-testid="case-coach-panel"]').getByText(/Plain-English Court Terms Glossary/i).waitFor({ timeout: 3000 });
    await page.locator('[data-testid="matter-archive-section"]').waitFor({ timeout: 3000 });
    await page.locator('[data-testid="open-srl-intake-wizard-btn"]').click();
    const srlWizard = page.locator('[data-testid="srl-intake-wizard-modal"]');
    await srlWizard.waitFor({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await srlWizard.waitFor({ state: 'detached', timeout: 5000 });

    // Switch back to Lawyer Mode cleanly
    await page.locator('main.chat').getByRole('radio', { name: /Lawyer Mode/i }).click();
    await page.locator('main.chat').getByText(/Self-Rep Mode — Legal Information Only/i).waitFor({ state: 'detached', timeout: 5000 });

    // 4. App Settings -> Connected apps shows CanLaw & Graphiti Legal Graph (either installed by deployLegalTeam or + Add preset button); Model Providers shows ZDR Verified & Disable Prompt Cache
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const appSet = page.locator('.app-settings');
    await appSet.waitFor({ timeout: 5000 });
    await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Connected apps' }).click();
    await appSet.getByText(/Add CanLaw MCP|CanLaw/i).first().waitFor({ timeout: 5000 });
    await appSet.getByText(/Add Graphiti Legal Graph|Graphiti Legal Graph/i).first().waitFor({ timeout: 5000 });
    await appSet.locator('[data-testid="crm-external-presets"]').waitFor({ timeout: 5000 });
    await appSet.getByRole('button', { name: /\+ Add Relaticle BD CRM/i }).waitFor({ timeout: 3000 });
    await appSet.getByRole('button', { name: /\+ Add Twenty BD CRM/i }).waitFor({ timeout: 3000 });
    await appSet.locator('.app-settings__nav').getByRole('button', { name: 'Model Providers' }).click();
    await appSet.getByLabel(/ZDR Verified/i).first().waitFor({ timeout: 5000 });
    await appSet.getByLabel(/Disable Prompt Cache/i).first().waitFor({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await appSet.waitFor({ state: 'detached', timeout: 5000 });

    // 5. Selecting None (General) cleanly clears the active matter
    await page.getByLabel('Active legal matter').selectOption('');
    await page.locator('.details').getByRole('tab', { name: 'Legal' }).waitFor({ state: 'detached', timeout: 5000 });
    assert.equal(await page.locator('main.chat').getByText('Strict Local').count(), 0, 'MatterBanner must hide when active matter is cleared in Lawyer mode');
  });

  // ---------------------------------------------------------------------------
  // 14. PHASE 7: NATIVE LEGAL CRM (#/crm), 2-STAGE CONFLICTS, ENCRYPTED KYC & MOBILE 390x844
  // ---------------------------------------------------------------------------
  await test('Legal CRM (#/crm): Org + Contact + 2-stage conflict check, Convert to Matter, encrypted KYC upload, recheck sweep & mobile 390x844', async () => {
    await page.locator('[data-testid="sidebar-crm-btn"]').click();
    const crmView = page.locator('[data-testid="legal-crm-view"]');
    await crmView.waitFor({ timeout: 5000 });
    assert.equal(await page.evaluate(() => window.location.hash), '#/crm');

    // Contacts & Orgs tab
    await crmView.locator('[data-testid="crm-tab-contacts"]').click();
    const orgForm = crmView.locator('[data-testid="crm-create-org-form"]');
    await orgForm.getByLabel('Organization name').fill('Northstar Holdings Inc.');
    const orgRespP = page.waitForResponse((r) => r.url().endsWith('/api/legal/crm/organizations') && r.request().method() === 'POST');
    await orgForm.getByRole('button', { name: /Add Org/i }).click();
    assert.equal((await orgRespP).status(), 201);

    const contactForm = crmView.locator('[data-testid="crm-create-contact-form"]');
    await contactForm.getByLabel('Contact full name').fill('Claire Dubois');
    await contactForm.getByLabel('Contact email').fill('claire.dubois@example.test');
    await contactForm.getByLabel('Preferred language').selectOption('fr');
    const ctRespP = page.waitForResponse((r) => r.url().endsWith('/api/legal/crm/contacts') && r.request().method() === 'POST');
    await contactForm.getByRole('button', { name: /Save Contact/i }).click();
    assert.equal((await ctRespP).status(), 201);
    await crmView.getByText('Claire Dubois').waitFor({ timeout: 3000 });
    await crmView.getByText('VERIFIED').first().waitFor({ timeout: 3000 });

    // Intake Pipeline tab -> Stage 1 lead -> Conflict Check -> unlocks Stage 2 -> Convert to Matter
    await crmView.locator('[data-testid="crm-tab-pipeline"]').click();
    const leadForm = crmView.locator('[data-testid="crm-create-lead-form"]');
    await leadForm.getByLabel('Lead title').fill('Commercial Lease Claim — Northstar');
    await leadForm.getByLabel('Adverse party names').fill('Apex Landlord Corp.');
    await leadForm.locator('#crm-incident-date').fill('2025-06-01');
    const leadRespP = page.waitForResponse((r) => r.url().endsWith('/api/legal/crm/leads') && r.request().method() === 'POST');
    await leadForm.getByRole('button', { name: /Open Stage 1 Lead/i }).click();
    assert.equal((await leadRespP).status(), 201);

    const leadCard = crmView.locator('[data-testid="crm-lead-card"]').first();
    await leadCard.waitFor({ timeout: 5000 });
    await leadCard.getByText(/Stage 2 confidential notes are locked/i).waitFor({ timeout: 3000 });

    const confRespP = page.waitForResponse((r) => r.url().endsWith('/conflict-check') && r.request().method() === 'POST');
    await leadCard.locator('[data-testid="crm-run-conflict-btn"]').click();
    assert.equal((await confRespP).status(), 200);
    await leadCard.getByText('Conflict Clear').waitFor({ timeout: 3000 });

    const convRespP = page.waitForResponse((r) => r.url().endsWith('/convert') && r.request().method() === 'POST');
    await leadCard.locator('[data-testid="crm-convert-lead-btn"]').click();
    assert.equal((await convRespP).status(), 201);
    await leadCard.getByText(/Converted \(mat_/i).waitFor({ timeout: 5000 });

    // Engagements & KYC tab -> Generate Letter + Mark Verified + Upload Encrypted ID Scan
    await crmView.locator('[data-testid="crm-tab-engagements"]').click();
    const engForm = crmView.locator('[data-testid="crm-create-engagement-form"]');
    await engForm.getByLabel('Scope summary').fill('Commercial lease dispute litigation representation.');
    const engRespP = page.waitForResponse((r) => r.url().endsWith('/api/legal/crm/engagements') && r.request().method() === 'POST');
    await engForm.getByRole('button', { name: /Create Letter & KYC/i }).click();
    assert.equal((await engRespP).status(), 201);

    const kycUploadP = page.waitForResponse((r) => r.url().endsWith('/kyc-artifact') && r.request().method() === 'POST');
    await crmView.locator('[data-testid="crm-upload-kyc-input"]').first().setInputFiles({
      name: 'synthetic_id_scan.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4\nSYNTHETIC_E2E_KYC_SCAN\n%%EOF'),
    });
    assert.equal((await kycUploadP).status(), 201);
    await crmView.getByText(/Vault-Encrypted: synthetic_id_scan\.pdf/i).waitFor({ timeout: 5000 });

    // Agent Rechecks tab -> Sweep Now
    await crmView.locator('[data-testid="crm-tab-rechecks"]').click();
    const sweepP = page.waitForResponse((r) => r.url().endsWith('/api/legal/crm/rechecks/sweep') && r.request().method() === 'POST');
    await crmView.locator('[data-testid="crm-sweep-rechecks-btn"]').click();
    assert.equal((await sweepP).status(), 200);

    // Mobile 390x844 Legal CRM Responsive Check (zero horizontal overflow)
    await page.setViewportSize({ width: 390, height: 844 });
    await crmView.waitFor({ timeout: 3000 });
    const crmOverflowPx = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(crmOverflowPx <= 4, `Mobile 390x844 Legal CRM must not overflow horizontally, got +${crmOverflowPx}px`);
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  if (pageErrors.length > 0) {
    throw new Error(`Uncaught page errors:\n${pageErrors.join('\n')}`);
  }
  if (consoleErrors.length > 0) {
    throw new Error(`Console errors:\n${consoleErrors.join('\n')}`);
  }
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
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
  await new Promise((r) => aliServer.close(r));
  fs.rmSync(TMP, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
console.log(`\nUI E2E suite: ${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);

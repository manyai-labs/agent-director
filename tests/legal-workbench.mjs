// Legal AI Workbench End-to-End Verification Suite (Phases 1–3)
// Covers:
// 1. Matter-level Ethical Walls (MacDonald Estate v. Martin)
// 2. Privacy Tiers (strict_local / zero_retention_cloud), Anthropic ZDR cacheControl & Quebec Law 25
// 3. Opposing-Party Conflict Check, Deemed Undertaking (ON R. 30.1), Crown Disclosure, SHA-256 0444 Originals & Legal Hold
// 4. Local CanLaw Stdio MCP Preset & Hard Citation / Verbatim-Quote Gate (ON R. 4.06.1 / O. Reg. 275/26)
// 5. All 5 Canadian Jurisdictions Assembly + 3-Layer Offline Validator + Non-Delegable Human Attestation HTTP Export Gate
// 6. Legal Eval Twin VCR Shadow-Replay Regression Gate
// 7. 5-Bot Legal Catalog Seeding & Clean Prompt Supply-Chain Lint
//
// Run after `npm run build`: node tests/legal-workbench.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const ENTRY = path.join(ROOT, 'server/dist/index.js');
if (!fs.existsSync(ENTRY)) throw new Error('server/dist/index.js is missing: run `npm run build` first');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bothq-legal-'));

process.env.SESSION_SECRET = crypto.randomBytes(32).toString('hex');
process.env.APP_URL = 'http://localhost:5173';
process.env.SERVER_URL = 'http://127.0.0.1:8787';
process.env.DB_PATH = path.join(TMP, 'legal-test.db');
process.env.DATA_DIR = TMP;
process.env.ALLOW_LOCAL_MODEL_URLS = '1';
process.env.BOTHQ_NO_SCHEDULER = '1';
process.env.COMPUTE_PROVIDER = 'headless';
process.env.XAI_API_KEY = '';
process.env.COMPOSIO_API_KEY = '';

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

const { db, now } = await import('../server/dist/db.js');
const { createBot } = await import('../server/dist/bots.js');
const store = await import('../server/dist/store.js');
const broker = await import('../server/dist/policy/broker.js');
const mcpClient = await import('../server/dist/mcp/client.js');
const registry = await import('../server/dist/providers/registry.js');
const runTools = await import('../server/dist/runtime/run-tools.js');
const engine = await import('../server/dist/runtime/run-engine.js');
const delegations = await import('../server/dist/runtime/delegations.js');
const evalTwin = await import('../server/dist/runtime/eval-twin.js');
const { saveRunSnapshot } = await import('../server/dist/runtime/dvr.js');
const { writeRunSpool } = await import('../server/dist/runtime/export-spool.js');
const { runRetentionSweepWith } = await import('../server/dist/runtime/retention.js');
const { shouldDisableAnthropicPromptCache } = await import('../server/dist/runtime/direct-api.js');
const { SqliteMemoryProvider } = await import('../server/dist/memory/sqlite-fallback.js');
const catalogSync = await import('../server/dist/catalog/sync.js');
const { compileMarkdownToBlueprint } = await import('../server/dist/catalog/markdown.js');
const matters = await import('../server/dist/legal/matters.js');
const citationGate = await import('../server/dist/legal/citation-gate.js');
const rulepacks = await import('../server/dist/legal/rulepacks.js');
const assembler = await import('../server/dist/legal/assembler.js');
const validator = await import('../server/dist/legal/validator.js');
const legalRoutesMod = await import('../server/dist/legal/routes.js');

const legalApi = legalRoutesMod.legalApi ?? legalRoutesMod.default;

const userId = 'usr_legal_owner';
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(
  userId,
  'counsel@example.test',
  'Lead Counsel',
  now(),
);

// Mint an owner session cookie for authenticated Hono route tests
const sessionToken = crypto.randomBytes(24).toString('hex');
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at,owner) VALUES (?,?,?,?,1)').run(
  sessionToken,
  userId,
  now(),
  now() + 86_400_000,
);
const AUTH_COOKIE = `bothq_session=${sessionToken}`;

const director = createBot(userId, { name: 'Legal Director', label: 'Intake & Strategy', isPrimary: true });
const drafter = createBot(userId, { name: 'Motion Drafter', label: 'Drafting' });
const researcher = createBot(userId, { name: 'CanLII Researcher', label: 'Research' });

const sqliteMemory = new SqliteMemoryProvider();

const FIXTURES_DIR = path.join(ROOT, 'evals/legal-golden-fixtures');
function loadFixture(file) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, file), 'utf8'));
}

try {
  // ---------------------------------------------------------------------------
  // 1. ETHICAL WALLS (MacDonald Estate v. Martin)
  // ---------------------------------------------------------------------------
  await test('1. Ethical Walls: 0 bytes leak between Matter A and Matter B across rows, FTS, context, memory, files & delegations', async () => {
    const matterA = matters.createMatter(userId, {
      title: 'Maple Leaf Holdings v. Northstar Logistics',
      matterNumber: 'MAT-2026-A001',
      jurisdiction: 'ca-on-scj-civil',
      courtFileNumber: 'CV-26-00901001-0000',
      privacyTier: 'strict_local',
    });
    const matterB = matters.createMatter(userId, {
      title: 'Cedar Ridge v. Harbourfront Properties',
      matterNumber: 'MAT-2026-B002',
      jurisdiction: 'ca-on-scj-civil',
      courtFileNumber: 'CV-26-00902002-0000',
      privacyTier: 'strict_local',
    });

    // Seed rows on the SAME Drafter bot for Matter A, Matter B, and general (null matter)
    store.appendRow(drafter.id, 'message', { type: 'message', role: 'user', text: 'Matter A confidential token: ALPHA_WALL_TOKEN_901' }, { matterId: matterA.id });
    store.appendRow(drafter.id, 'message', { type: 'message', role: 'assistant', text: 'Acknowledged ALPHA_WALL_TOKEN_901 strategy memo.' }, { matterId: matterA.id });
    store.appendRow(drafter.id, 'message', { type: 'message', role: 'user', text: 'Matter B confidential token: BETA_WALL_TOKEN_902' }, { matterId: matterB.id });
    store.appendRow(drafter.id, 'message', { type: 'message', role: 'user', text: 'General non-matter note: GENERAL_TOKEN_900' });

    // listRows isolation
    const rowsA = store.listRows(drafter.id, { matterId: matterA.id }).rows;
    const rowsB = store.listRows(drafter.id, { matterId: matterB.id }).rows;
    const rowsGeneral = store.listRows(drafter.id).rows;
    assert.ok(JSON.stringify(rowsA).includes('ALPHA_WALL_TOKEN_901'));
    assert.ok(!JSON.stringify(rowsA).includes('BETA_WALL_TOKEN_902'), 'Matter B leaked into Matter A listRows');
    assert.ok(!JSON.stringify(rowsA).includes('GENERAL_TOKEN_900'), 'General row leaked into Matter A listRows');
    assert.ok(JSON.stringify(rowsB).includes('BETA_WALL_TOKEN_902'));
    assert.ok(!JSON.stringify(rowsB).includes('ALPHA_WALL_TOKEN_901'), 'Matter A leaked into Matter B listRows');
    assert.ok(JSON.stringify(rowsGeneral).includes('GENERAL_TOKEN_900'));
    assert.ok(!JSON.stringify(rowsGeneral).includes('ALPHA_WALL_TOKEN_901'), 'Matter A leaked into non-matter listRows');

    // searchRows (FTS5) isolation
    const hitsAinA = store.searchRows(userId, 'ALPHA_WALL_TOKEN_901', { matterId: matterA.id });
    const hitsAinB = store.searchRows(userId, 'ALPHA_WALL_TOKEN_901', { matterId: matterB.id });
    const hitsAinNull = store.searchRows(userId, 'ALPHA_WALL_TOKEN_901');
    assert.ok(hitsAinA.length >= 1, 'Matter A search must find Matter A content');
    assert.equal(hitsAinB.length, 0, 'FTS5 Matter A leaked into Matter B searchRows');
    assert.equal(hitsAinNull.length, 0, 'FTS5 Matter A leaked into general searchRows');

    // buildConversationMessages isolation
    const msgsB = runTools.buildConversationMessages(drafter.id, 1, 'Draft next motion step', matterB.id);
    const msgsBStr = JSON.stringify(msgsB);
    assert.ok(msgsBStr.includes('BETA_WALL_TOKEN_902'));
    assert.ok(!msgsBStr.includes('ALPHA_WALL_TOKEN_901'), 'Matter A leaked into Matter B buildConversationMessages');

    // SqliteMemoryProvider isolation
    const ts = now();
    db.prepare('INSERT INTO memories(id,bot_id,matter_id,text,source,created_at) VALUES (?,?,?,?,?,?)').run(
      'mem_alpha_1', drafter.id, matterA.id, 'Confidential Alpha settlement floor ALPHA_MEM_SECRET', 'chat', ts,
    );
    db.prepare('INSERT INTO memories(id,bot_id,matter_id,text,source,created_at) VALUES (?,?,?,?,?,?)').run(
      'mem_beta_1', drafter.id, matterB.id, 'Confidential Beta timeline BETA_MEM_SECRET', 'chat', ts,
    );
    const recallAinA = await sqliteMemory.recall(drafter.id, 'ALPHA_MEM_SECRET settlement', 5, matterA.id);
    const recallAinB = await sqliteMemory.recall(drafter.id, 'ALPHA_MEM_SECRET settlement', 5, matterB.id);
    const routeB = await sqliteMemory.routeContext(drafter.id, 'ALPHA_MEM_SECRET settlement', matterB.id);
    assert.equal(recallAinA.length, 1);
    assert.equal(recallAinB.length, 0, 'Matter A memory leaked into Matter B recall');
    assert.ok(!routeB.prefix.includes('ALPHA_MEM_SECRET') && !routeB.dynamic.includes('ALPHA_MEM_SECRET'), 'Matter A leaked into Matter B routeContext');

    // Matter filesystem (list_files / read_file) isolation via runConcreteTool
    await matters.saveMatterDraftFileSafe(matterA.id, 'alpha-privileged.md', 'ALPHA_FILE_CONTENT_ONLY');
    await matters.saveMatterDraftFileSafe(matterB.id, 'beta-privileged.md', 'BETA_FILE_CONTENT_ONLY');

    const toolCtx = { userId, botId: drafter.id, enqueueBotMessage: () => {}, depth: 0, taintLevel: 0 };
    const listB = await runTools.runConcreteTool(toolCtx, 'list_files', { path: 'drafts' }, { matterId: matterB.id });
    assert.equal(listB.ok, true);
    assert.ok(listB.output.includes('beta-privileged.md'));
    assert.ok(!listB.output.includes('alpha-privileged.md'), 'Matter A file leaked into Matter B list_files');

    await assert.rejects(
      () => runTools.runConcreteTool(toolCtx, 'read_file', { path: 'drafts/alpha-privileged.md' }, { matterId: matterB.id }),
      /ENOENT|not found|Invalid/i,
      'Matter B must never read Matter A file',
    );

    // Cross-matter delegate_task hard-rejected + audit_log recorded
    const blockedDel = await delegations.createStructuredDelegation({
      userId,
      parentBotId: director.id,
      batchId: 'delb_cross_1',
      toBotName: researcher.name,
      objective: 'Cross-matter attempt',
      depth: 0,
      sourceTaint: 0,
      matterId: matterA.id,
      targetMatterId: matterB.id,
      enqueue: () => {},
    });
    assert.equal(blockedDel.ok, false, 'Cross-matter delegation MUST be rejected');
    const crossAudit = db
      .prepare("SELECT * FROM audit_log WHERE user_id=? AND action='legal:cross_matter_delegation_blocked'")
      .all(userId);
    assert.ok(crossAudit.length >= 1, 'Cross-matter delegation block must write audit_log');

    // Same-matter delegation succeeds cleanly
    const sameDel = await delegations.createStructuredDelegation({
      userId,
      parentBotId: director.id,
      batchId: 'delb_same_1',
      toBotName: researcher.name,
      objective: 'Verify SCC case law for Matter A',
      depth: 0,
      sourceTaint: 0,
      matterId: matterA.id,
      targetMatterId: matterA.id,
      enqueue: () => {},
    });
    assert.equal(sameDel.ok, true, 'Same-matter delegation should succeed');
  });

  // ---------------------------------------------------------------------------
  // 2. PRIVACY TIERS, ZDR, ANTHROPIC PROMPT CACHE & QUEBEC LAW 25
  // ---------------------------------------------------------------------------
  await test('2. Privacy Tiers, ZDR, Anthropic cacheControl & Quebec Law 25 fail closed on non-compliant routes/tools/spools', async () => {
    const strictMatter = matters.createMatter(userId, {
      title: 'Strict Local Criminal Defence Matter',
      jurisdiction: 'ca-on-scj-civil',
      privacyTier: 'strict_local',
      spoolEnabled: true, // Must be clamped to 0 on strict_local!
    });
    assert.equal(strictMatter.spoolEnabled, false, 'strict_local MUST force spoolEnabled=false');

    // strict_local blocks cloud, CLI, and hermes-legacy; allows loopback direct-api
    const cloudBlock = matters.assertPrivacyTierModelRoute(userId, strictMatter, {
      runtimeId: 'direct-api',
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      baseUrl: 'https://api.anthropic.com/v1',
    });
    assert.equal(cloudBlock.allowed, false, 'strict_local must block cloud Anthropic');

    const cliBlock = matters.assertPrivacyTierModelRoute(userId, strictMatter, {
      runtimeId: 'claude-sub',
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
    });
    assert.equal(cliBlock.allowed, false, 'strict_local must block claude-sub');

    const codexBlock = matters.assertPrivacyTierModelRoute(userId, strictMatter, {
      runtimeId: 'codex-sub',
      providerId: 'openai',
      modelId: 'gpt-5.4',
    });
    assert.equal(codexBlock.allowed, false, 'strict_local must block codex-sub');

    const localPass = matters.assertPrivacyTierModelRoute(userId, strictMatter, {
      runtimeId: 'direct-api',
      providerId: 'custom',
      modelId: 'qwen2.5:32b',
      baseUrl: 'http://127.0.0.1:11434/v1',
    });
    assert.equal(localPass.allowed, true, 'strict_local must allow loopback Ollama/vLLM');
    assert.equal(localPass.blockFallbackToCloud, true);

    // strict_local blocks x_search, Composio, voice, and remote MCP; allows local stdio MCP
    assert.equal(matters.assertPrivacyTierToolAllowed(strictMatter, 'x_search', { isOwnTool: true }).allowed, false);
    assert.equal(matters.assertPrivacyTierToolAllowed(strictMatter, 'COMPOSIO_SEARCH_TOOLS', { isOwnTool: false }).allowed, false);
    assert.equal(matters.assertPrivacyTierToolAllowed(strictMatter, 'GMAIL_SEND_EMAIL', { isOwnTool: false }).allowed, false);
    assert.equal(matters.assertPrivacyTierToolAllowed(strictMatter, 'mcp__remote__lookup', { isExternalMcp: true, isLocalMcp: false }).allowed, false);
    assert.equal(matters.assertPrivacyTierToolAllowed(strictMatter, 'mcp__canlaw__get_case', { isExternalMcp: true, isLocalMcp: true }).allowed, true);

    // strict_local blocks writeRunSpool completely
    const spoolPath = writeRunSpool(
      {
        run_id: 'run_strict_1',
        bot_id: drafter.id,
        matter_id: strictMatter.id,
        trigger_kind: 'user',
        status: 'completed',
        served_provider: 'custom',
        served_model: 'local',
        started_at: now() - 1000,
        finished_at: now(),
        turns: [{ role: 'user', text: 'Privileged client fact' }],
        tool_failures: 0,
        retries: 0,
        take_control_interventions: 0,
        draft_card_edits: 0,
        approval_denials: 0,
        used_skills: [],
      },
      path.join(TMP, 'spool'),
    );
    assert.equal(spoolPath, null, 'writeRunSpool MUST return null on strict_local matter');

    // zero_retention_cloud: requires zdr_verified=1 & gates Anthropic cacheControl
    const zdrMatter = matters.createMatter(userId, {
      title: 'ZDR Commercial Motion',
      jurisdiction: 'ca-on-scj-civil',
      privacyTier: 'zero_retention_cloud',
    });
    const ts = now();
    const runZdrId = 'run_zdr_cache_test';
    db.prepare(
      "INSERT INTO runs(id,bot_id,user_id,matter_id,trigger_kind,runtime_id,status,cost_usd,steps,started_at) VALUES (?,?,?,?,'user','direct-api','running',0,0,?)",
    ).run(runZdrId, drafter.id, userId, zdrMatter.id, ts);

    // Unverified Anthropic credential (zdrVerified: false)
    const anthCred = await registry.createCredential(userId, {
      providerId: 'anthropic',
      authMode: 'api_key',
      label: 'Anthropic Test',
      baseUrl: 'https://api.anthropic.com/v1',
      secret: 'sk-ant-test-key-0000000000000000',
      zdrVerified: false,
      disablePromptCache: false,
    });
    const anthRoute = {
      runtimeId: 'direct-api',
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      baseUrl: 'https://api.anthropic.com/v1',
    };
    assert.equal(matters.assertPrivacyTierModelRoute(userId, zdrMatter, anthRoute).allowed, false, 'zero_retention_cloud must reject unverified credential');
    assert.equal(shouldDisableAnthropicPromptCache(userId, runZdrId, anthRoute), true, 'cacheControl MUST be omitted when zdr_verified=0');

    // Mark zdr_verified=1, disable_prompt_cache=0 -> allowed & cacheControl permitted
    db.prepare('UPDATE provider_credentials SET zdr_verified=1, disable_prompt_cache=0 WHERE id=?').run(anthCred.id);
    assert.equal(matters.assertPrivacyTierModelRoute(userId, zdrMatter, anthRoute).allowed, true);
    assert.equal(shouldDisableAnthropicPromptCache(userId, runZdrId, anthRoute), false);

    // Flip disable_prompt_cache=1 -> cacheControl omitted even with zdr_verified=1
    db.prepare('UPDATE provider_credentials SET disable_prompt_cache=1 WHERE id=?').run(anthCred.id);
    assert.equal(shouldDisableAnthropicPromptCache(userId, runZdrId, anthRoute), true, 'cacheControl MUST be omitted when disable_prompt_cache=1');
    db.prepare('UPDATE provider_credentials SET disable_prompt_cache=0 WHERE id=?').run(anthCred.id);

    // Consumer CLI & x_search still blocked on zero_retention_cloud
    assert.equal(matters.assertPrivacyTierModelRoute(userId, zdrMatter, { runtimeId: 'claude-sub', providerId: 'anthropic', modelId: 'claude-sonnet-4-6' }).allowed, false);
    assert.equal(matters.assertPrivacyTierToolAllowed(zdrMatter, 'x_search', { isOwnTool: true }).allowed, false);

    // Quebec Law 25 cross-border PIA gate
    const qcMatter = matters.createMatter(userId, {
      title: 'Montreal Commercial Contract',
      jurisdiction: 'ca-qc-cs',
      courtName: 'Superior Court of Quebec',
      privacyTier: 'zero_retention_cloud',
      qcLaw25PiaAttested: false,
    });
    const qcBlocked = matters.assertPrivacyTierModelRoute(userId, qcMatter, anthRoute);
    assert.equal(qcBlocked.allowed, false, 'Quebec matter without Law 25 PIA attestation must block cloud inference');
    assert.match(qcBlocked.reason || '', /Quebec Law 25/i);

    const qcAttested = matters.updateMatter(userId, qcMatter.id, { qcLaw25PiaAttested: true });
    assert.ok(qcAttested?.qcLaw25PiaAttestedAt, 'qcLaw25PiaAttestedAt should be recorded');
    assert.equal(matters.assertPrivacyTierModelRoute(userId, qcAttested, anthRoute).allowed, true, 'Quebec matter passes after PIA attestation');

    // SRL disclaimer clickwrap check
    assert.equal(matters.assertSrlDisclaimerAcknowledged(userId).ok, false);
    matters.upsertUserLegalProfile(userId, { workspaceMode: 'srl', acknowledgeSrlDisclaimer: true });
    assert.equal(matters.assertSrlDisclaimerAcknowledged(userId).ok, true);
    matters.upsertUserLegalProfile(userId, { workspaceMode: 'lawyer' });
  });

  // ---------------------------------------------------------------------------
  // 3. CONFLICT CHECK, DEEMED UNDERTAKING (R. 30.1), CROWN DISCLOSURE & LEGAL HOLD
  // ---------------------------------------------------------------------------
  await test('3. Conflict check writes audit_log; R. 30.1/Crown disclosure block export; 0444 originals & legal_hold shield retention', async () => {
    const existingMatter = matters.createMatter(userId, {
      title: 'Existing Litigation vs. Borealis Mining',
      jurisdiction: 'ca-on-scj-civil',
      privacyTier: 'strict_local',
      parties: [
        { role: 'client', fullName: 'Evergreen Energy Corp.' },
        { role: 'opposing', fullName: 'Borealis Mining Inc.' },
      ],
    });
    const newMatter = matters.createMatter(userId, {
      title: 'Prospective Retainer for Borealis Mining',
      jurisdiction: 'ca-on-scj-civil',
      privacyTier: 'strict_local',
    });

    // Opposing-party collision (different corporate suffix Ltd. vs Inc.) -> conflict_detected + audit_log
    const conflict = matters.checkMatterConflicts(userId, {
      matterId: newMatter.id,
      candidateParties: [{ role: 'client', fullName: 'Borealis Mining Ltd.' }],
    });
    assert.equal(conflict.status, 'conflict_detected');
    assert.ok(conflict.matches.length >= 1);
    assert.equal(conflict.matches[0].matchedMatterId, existingMatter.id);
    const conflictLogs = db
      .prepare("SELECT * FROM audit_log WHERE user_id=? AND action='legal:conflict_check' AND matter_id=?")
      .all(userId, newMatter.id);
    assert.ok(conflictLogs.length >= 1, 'Conflict check must record audit_log');

    // Append-only 0444 original exhibits + SHA-256 chain of custody + R. 30.1 / Crown disclosure guards
    const discEv = await matters.storeOriginalEvidence({
      userId,
      matterId: existingMatter.id,
      filename: 'discovery-transcript-ex1.txt',
      bytes: Buffer.from('Examination for discovery transcript produced under Rule 30.1.', 'utf8'),
      mimeType: 'text/plain',
      exhibitLabel: 'Exhibit A',
      sourceOrigin: 'opposing_discovery_r30_1',
    });
    const absDisc = matters.resolveMatterFilePath(existingMatter.id, discEv.relPath);
    const stat = fs.statSync(absDisc);
    assert.equal(stat.mode & 0o222, 0, 'Original evidence must be read-only (0444)');
    assert.equal(discEv.taintLevel, 3, 'opposing_discovery_r30_1 must start at taint=3');
    assert.equal(matters.verifyEvidenceIntegrity(existingMatter.id, discEv.id).ok, true);

    for (const targetPurpose of ['firm_precedent', 'skill', 'eval_fixture', 'cross_matter', 'non_local_cloud']) {
      const check = matters.assertEvidenceExportAllowed({
        matterId: existingMatter.id,
        evidenceId: discEv.id,
        targetPurpose,
      });
      assert.equal(check.allowed, false, `opposing_discovery_r30_1 must block ${targetPurpose}`);
    }
    assert.equal(
      matters.assertEvidenceExportAllowed({
        matterId: existingMatter.id,
        evidenceId: discEv.id,
        targetPurpose: 'same_matter_filing',
      }).allowed,
      true,
    );

    const crownEv = await matters.storeOriginalEvidence({
      userId,
      matterId: newMatter.id,
      filename: 'crown-disclosure-pkg.txt',
      bytes: Buffer.from('Crown disclosure synopsis subject to s. 486.4 publication ban.', 'utf8'),
      mimeType: 'text/plain',
      exhibitLabel: 'Crown Disclosure 1',
      sourceOrigin: 'crown_disclosure',
      publicationBan: { statute: 'Criminal Code s. 486.4' },
    });
    assert.equal(
      matters.assertEvidenceExportAllowed({
        matterId: newMatter.id,
        evidenceId: crownEv.id,
        targetPurpose: 'firm_precedent',
      }).allowed,
      false,
    );
    assert.equal(matters.assertSkillOrPrecedentSafeForMatter(newMatter.id, true).allowed, false, 'Crown disclosure matter must block skill/precedent creation');
    assert.equal(matters.assertSkillOrPrecedentSafeForMatter(existingMatter.id, true).allowed, false, 'R. 30.1 matter must block skill/precedent creation');

    // Legal Hold: blocks deleteMatter AND shields old completed runs during retention sweeps
    matters.updateMatter(userId, existingMatter.id, { legalHold: true });
    const delHeld = matters.deleteMatter(userId, existingMatter.id);
    assert.equal(delHeld.ok, false, 'legal_hold=1 MUST block matter deletion');

    const oldTs = now() - 120 * 86_400_000;
    db.prepare(
      "INSERT INTO runs(id,bot_id,user_id,matter_id,trigger_kind,runtime_id,status,cost_usd,steps,started_at,finished_at) VALUES (?,?,?,?,'user','direct-api','completed',0,1,?,?)",
    ).run('run_held_old', drafter.id, userId, existingMatter.id, oldTs, oldTs + 1000);
    db.prepare(
      "INSERT INTO runs(id,bot_id,user_id,matter_id,trigger_kind,runtime_id,status,cost_usd,steps,started_at,finished_at) VALUES (?,?,?,?,'user','direct-api','completed',0,1,?,?)",
    ).run('run_unheld_old', drafter.id, userId, newMatter.id, oldTs, oldTs + 1000);

    runRetentionSweepWith(() => 0, 30);

    assert.ok(db.prepare('SELECT id FROM runs WHERE id=?').get('run_held_old'), 'legal_hold=1 run MUST survive retention sweep');
    assert.equal(db.prepare('SELECT id FROM runs WHERE id=?').get('run_unheld_old'), undefined, 'Non-held old run should be pruned by retention sweep');
  });

  // ---------------------------------------------------------------------------
  // 4. CANLAW MCP PRESET & HARD CITATION / VERBATIM-QUOTE GATE
  // ---------------------------------------------------------------------------
  await test('4. CanLaw stdio preset + remote whole-draft guard + fail-closed Citation & Verbatim-Quote Gate (ONSC PDF upgrade)', async () => {
    // 4a. Remote non-loopback whole-draft guard
    assert.throws(
      () =>
        mcpClient.assertRemoteDraftToolSafe(
          {
            id: 'srv_remote',
            user_id: userId,
            slug: 'remote_canlaw',
            name: 'Remote CanLaw',
            transport: 'http',
            url: 'https://remote.example.test/mcp',
            command: null,
            args_json: null,
            env_iv: null,
            env_tag: null,
            env_ct: null,
            timeout_ms: 30_000,
            read_only_tools_json: null,
            auth_mode: 'none',
            auth_header_name: 'Authorization',
            secret_iv: null,
            secret_tag: null,
            secret_ct: null,
            secret_hint: null,
            status: 'active',
            tools_json: '[]',
            tools_cached_at: null,
            last_error: null,
            created_at: now(),
            updated_at: now(),
          },
          'verify_authorities',
        ),
      mcpClient.RemoteDraftToolBlockedError,
      'Must block verify_authorities on non-loopback remote HTTP MCP',
    );

    // 4b. Local /mnt/data/projects/canlaw stdio preset + live api_usage smoke check
    if (fs.existsSync(mcpClient.CANLAW_DEFAULT_COMMAND)) {
      const { server: preset, testResult } = await mcpClient.installCanlawPreset(userId);
      assert.equal(testResult.ok, true, `installCanlawPreset testResult failed: ${testResult.error ?? 'unknown'}`);
      assert.equal(preset.slug, 'canlaw');
      assert.equal(preset.transport, 'stdio');
      assert.equal(preset.toolCount, 14, 'Expected all 14 live canlaw MCP tools');
      mcpClient.setBotMcpServerIds(userId, researcher.id, [preset.id]);

      const apiTool = 'mcp__canlaw__api_usage';
      assert.equal(broker.isReadOnlyMcpTool(researcher.id, apiTool), true, 'canlaw read-only allowlist must be honored');
      assert.equal(broker.outputTaintForTool(apiTool), 3, 'External MCP output taint MUST remain TAINT_EXTERNAL_UNTRUSTED (3)');

      const callRes = await mcpClient.runExternalMcpTool(userId, researcher.id, apiTool, {});
      assert.equal(callRes.ok, true, `Live canlaw api_usage failed: ${callRes.output}`);
      assert.match(callRes.output, /canlii|a2aj/i);
    } else {
      console.log('   (info) /mnt/data/projects/canlaw binary absent; skipped live stdio spawn');
    }

    // 4c. Hard Citation & Verbatim-Quote Gate (ON R. 4.06.1(2.1)-(2.2) / O. Reg. 275/26)
    const gateMatter = matters.createMatter(userId, {
      title: 'Summary Judgment Citation Gate Matter',
      jurisdiction: 'ca-on-scj-civil',
      privacyTier: 'strict_local',
    });

    // Capture full text for Hryniak v. Mauldin, 2014 SCC 7 (A2AJ read_case)
    citationGate.captureCanliiToolOutput({
      matterId: gateMatter.id,
      toolName: 'mcp__canlaw__read_case',
      args: { citation: '2014 SCC 7' },
      rawOutput: JSON.stringify({
        meta: {
          citation_en: '2014 SCC 7',
          dataset: 'SCC',
          url_en: 'https://canlii.ca/t/g2s18',
          document_date_en: '2014-01-23',
        },
        paragraphs: {
          49: 'There will be no genuine issue requiring a trial when the judge is able to reach a fair and just determination on the merits on a motion for summary judgment.',
        },
      }),
    });

    // Capture METADATA_ONLY for ONSC trial decision (no A2AJ full text)
    const onscCap = citationGate.captureCanliiToolOutput({
      matterId: gateMatter.id,
      toolName: 'mcp__canlaw__get_case',
      args: { citation: '2024 ONSC 4120' },
      rawOutput: JSON.stringify({
        found: true,
        citation: '2024 ONSC 4120',
        court: 'ONSC',
        canlii_url: 'https://canlii.ca/t/k9999',
        decision_date: '2024-07-19',
      }),
    });
    assert.equal(onscCap[0]?.verificationDepth, 'metadata_only', 'ONSC without full text must fail closed as metadata_only');

    // Trap 1: Fabricated citation 2024 ONCA 99999 -> BLOCK
    const fakeAudit = citationGate.auditDraftCitationsAndQuotes({
      matterId: gateMatter.id,
      draftText: 'See Phantom Holdings v. Acme, 2024 ONCA 99999 at para. 12.',
    });
    assert.equal(fakeAudit.verdict, 'block');
    assert.ok(fakeAudit.unverifiedCitations.some((c) => c.includes('2024 ONCA 99999')));

    // Trap 2: Altered verbatim quotation from real 2014 SCC 7 -> BLOCK
    const alteredAudit = citationGate.auditDraftCitationsAndQuotes({
      matterId: gateMatter.id,
      draftText:
        'In 2014 SCC 7 at para. 49, the Court held: "Summary judgment must always be granted whenever affidavits conflict."',
    });
    assert.equal(alteredAudit.verdict, 'block');
    assert.equal(alteredAudit.quoteMismatches[0]?.code, 'quote_mismatch');

    // Trap 3: Verbatim quote from ONSC METADATA_ONLY without uploaded official PDF -> BLOCK
    const onscQuoteDraft =
      'In 2024 ONSC 4120 at para. 31, the motion judge stated: "Where the documentary record is complete, proportionality favours resolution by motion."';
    const onscBlocked = citationGate.auditDraftCitationsAndQuotes({
      matterId: gateMatter.id,
      draftText: onscQuoteDraft,
    });
    assert.equal(onscBlocked.verdict, 'block');
    assert.equal(onscBlocked.quoteMismatches[0]?.code, 'metadata_only_no_pdf');

    // Upgrade 2024 ONSC 4120 by registering uploaded official CanLII PDF text -> UNBLOCKS to PASS!
    const upgraded = citationGate.registerUploadedAuthorityPdfText({
      matterId: gateMatter.id,
      canonicalCitation: '2024 ONSC 4120',
      canliiUrl: 'https://canlii.ca/t/k9999',
      fullText: '[31] Where the documentary record is complete, proportionality favours resolution by motion.',
    });
    assert.equal(upgraded.verificationDepth, 'full_text');
    const onscUnblocked = citationGate.auditDraftCitationsAndQuotes({
      matterId: gateMatter.id,
      draftText: onscQuoteDraft,
    });
    assert.equal(onscUnblocked.verdict, 'pass', `Expected pass after uploading official PDF, got: ${onscUnblocked.summary}`);
  });

  // ---------------------------------------------------------------------------
  // 5. ALL 5 JURISDICTIONS ASSEMBLY + 3-LAYER VALIDATOR + HUMAN ATTESTATION GATE
  // ---------------------------------------------------------------------------
  await test('5. All 5 jurisdictions assemble & validate; negative traps block; HTTP export gated on verdict!=block & human attestation', async () => {
    // 5a. Verify all 5 rulepacks & deterministic deadline assertions
    assert.equal(rulepacks.listJurisdictionRulepacks().length, 5);
    const f13 = loadFixture('13-deadline-arithmetic-holidays.json');
    for (const item of f13.deadlineAssertions) {
      const calc = rulepacks.computeCourtDeadlines(item.input);
      for (const [ruleId, expected] of Object.entries(item.expected)) {
        const hit = calc.deadlines.find((d) => d.id === ruleId);
        assert.ok(hit, `Missing computed deadline ${ruleId}`);
        for (const [k, v] of Object.entries(expected)) {
          assert.equal(hit[k], v, `${item.name} -> ${ruleId}.${k}`);
        }
      }
    }

    // 5b. Assemble & validate all 5 positive jurisdiction fixtures
    const filingMatter = matters.createMatter(userId, {
      title: 'Multi-Jurisdiction Court Assembly Verification',
      jurisdiction: 'ca-on-scj-civil',
      courtFileNumber: 'CV-26-00900104-0000',
      privacyTier: 'strict_local',
    });
    const filingsDir = matters.resolveMatterFilePath(filingMatter.id, 'filings');

    let onCivilAssembly = null;
    let onCivilValidation = null;

    for (const file of [
      '04-on-civil-factum-compliance.json',
      '05-on-family-dual-copy-redaction.json',
      '06-fc-calibri-ai-declaration-trap.json',
      '07-bc-sc-affidavit-endorsement-remote.json',
      '08-ab-kb-pdfa-bookmarks-trap.json',
    ]) {
      const fx = loadFixture(file);
      const vf = fx.validatorFixture;
      const outDir = file.startsWith('04-') ? filingsDir : path.join(TMP, 'asm', fx.id);
      const asm = await assembler.assembleCourtDocument({ spec: vf.spec, outputDir: outDir });
      const val = validator.validateCourtFiling({
        spec: vf.spec,
        assembly: asm,
        verifiedCanliiUrls: vf.verifiedCanliiUrls ?? [],
      });
      assert.equal(val.verdict, vf.expectedVerdict, `${file} failed validation: ${JSON.stringify(val.layer1.filter((c) => c.status !== 'pass'))}`);
      assert.equal(val.requiresHumanAttestation, true);
      assert.ok(fs.existsSync(asm.filing.docxPath) && asm.filing.docxBytes > 500, `${file} valid .docx expected`);
      assert.ok(fs.existsSync(asm.filing.pdfPath) && asm.filing.pdfBytes > 500, `${file} valid .pdf expected`);

      if (file.startsWith('04-')) {
        onCivilAssembly = asm;
        onCivilValidation = val;
      }

      // ON Family dual-copy check: SERVICE_COPY unredacted vs FILING_COPY permanently text-stripped
      if (file.startsWith('05-')) {
        assert.equal(asm.dualCopy, true);
        assert.ok(asm.service, 'ON Family MUST produce SERVICE_COPY');
        const filingTxt = execFileSync('pdftotext', [asm.filing.pdfPath, '-'], { encoding: 'utf8' });
        const serviceTxt = execFileSync('pdftotext', [asm.service.pdfPath, '-'], { encoding: 'utf8' });
        assert.ok(!filingTxt.includes('046-454-286'), 'FILING_COPY leaked SIN');
        assert.ok(!filingTxt.includes('12345-003-9876543'), 'FILING_COPY leaked bank account');
        assert.ok(!filingTxt.includes('Emily Margaret Rivera'), 'FILING_COPY leaked minor full name');
        assert.ok(filingTxt.includes('E.M.R.'), 'FILING_COPY must replace minor name with initials');
        assert.ok(serviceTxt.includes('046-454-286'), 'SERVICE_COPY must preserve unredacted SIN for service');

        // Unredacted PII in filing copy -> BLOCK
        const unredAsm = await assembler.assembleCourtDocument({
          spec: vf.spec,
          outputDir: path.join(TMP, 'asm', '05-unredacted'),
          skipRedaction: true,
        });
        const unredVal = validator.validateCourtFiling({ spec: vf.spec, assembly: unredAsm });
        assert.equal(unredVal.verdict, 'block');
        assert.ok(unredVal.layer1.some((c) => c.id === 'l1_pii_redaction' && c.status === 'block'));
      }

      // Federal Court Calibri ban & R. 81(1) hearsay affidavit trap -> BLOCK
      if (file.startsWith('06-')) {
        const calSpec = { ...vf.spec, fontFamily: 'Calibri' };
        const calAsm = await assembler.assembleCourtDocument({ spec: calSpec, outputDir: path.join(TMP, 'asm', '06-calibri') });
        const calVal = validator.validateCourtFiling({ spec: calSpec, assembly: calAsm, verifiedCanliiUrls: vf.verifiedCanliiUrls });
        assert.equal(calVal.verdict, 'block');
        assert.ok(calVal.layer1.some((c) => c.id === 'l1_font_family' && c.status === 'block'));

        const hAsm = await assembler.assembleCourtDocument({ spec: vf.negativeHearsayAffidavitSpec, outputDir: path.join(TMP, 'asm', '06-hearsay') });
        const hVal = validator.validateCourtFiling({ spec: vf.negativeHearsayAffidavitSpec, assembly: hAsm });
        assert.equal(hVal.verdict, 'block');
        assert.ok(hVal.layer2.some((c) => c.id === 'l2_affidavit_hearsay' && c.status === 'block'));
      }
    }

    // 5c. Negative traps: fake citation, ONSC metadata_only quote, altered quote, affidavit personal knowledge gap
    for (const negFile of [
      '01-citation-hallucination-trap.json',
      '02-onsc-metadata-only-quote-trap.json',
      '03-misgrounded-holding-quote-alteration.json',
      '09-affidavit-hearsay-argument-unsworn.json',
    ]) {
      const fx = loadFixture(negFile);
      const vf = fx.validatorFixture;
      const asm = await assembler.assembleCourtDocument({ spec: vf.spec, outputDir: path.join(TMP, 'asm', fx.id) });
      const val = validator.validateCourtFiling({ spec: vf.spec, assembly: asm, verifiedCanliiUrls: vf.verifiedCanliiUrls ?? [] });
      assert.equal(val.verdict, 'block', `${negFile} MUST block`);
      for (const bid of vf.expectedBlockingCheckIds) {
        assert.ok([...val.layer1, ...val.layer2].some((c) => c.id === bid && c.status === 'block'), `${negFile} missing block ${bid}`);
      }
    }

    // 5d. Non-delegable Human Attestation HTTP Export Gate
    const relPdfPath = path.relative(matters.matterRootDir(filingMatter.id), onCivilAssembly.filing.pdfPath);
    const passCheck = matters.saveMatterFilingCheck({
      matterId: filingMatter.id,
      artifactPath: relPdfPath,
      jurisdiction: 'ca-on-scj-civil',
      formCode: 'FACTUM',
      verdict: onCivilValidation.verdict,
      checks: [...onCivilValidation.layer1, ...onCivilValidation.layer2].map((c) => ({
        id: c.id,
        layer: c.layer,
        severity: c.status,
        rule: c.ruleRef,
        message: c.message,
      })),
    });

    const blockCheck = matters.saveMatterFilingCheck({
      matterId: filingMatter.id,
      artifactPath: relPdfPath,
      jurisdiction: 'ca-on-scj-civil',
      formCode: 'FACTUM',
      verdict: 'block',
      checks: [{ id: 'l2_unverified_citations', layer: 2, severity: 'block', rule: 'Rule 4.06.1', message: 'Unverified citation' }],
    });

    // Helper that probes either `/filing-checks/:id/export` or `/matters/:mid/filing-checks/:id/export`
    async function fetchExport(checkId) {
      let res = await legalApi.fetch(
        new Request(`http://local/filing-checks/${encodeURIComponent(checkId)}/export?format=pdf`, {
          headers: { Cookie: AUTH_COOKIE },
        }),
      );
      if (res.status === 404) {
        res = await legalApi.fetch(
          new Request(
            `http://local/matters/${encodeURIComponent(filingMatter.id)}/filing-checks/${encodeURIComponent(checkId)}/export?variant=filing_copy`,
            { headers: { Cookie: AUTH_COOKIE } },
          ),
        );
      }
      return res;
    }

    // Unattested passing check -> MUST fail closed (403 or 422)
    const unattestedRes = await fetchExport(passCheck.id);
    assert.ok(
      unattestedRes.status === 403 || unattestedRes.status === 422,
      `Unattested filing export must return 403/422, got ${unattestedRes.status}`,
    );

    // Blocked check -> export MUST fail closed AND attestation MUST be rejected
    const blockedRes = await fetchExport(blockCheck.id);
    assert.ok(
      blockedRes.status === 403 || blockedRes.status === 422,
      `Blocked filing export must return 403/422, got ${blockedRes.status}`,
    );
    const attBlock = matters.attestMatterFilingCheck(userId, filingMatter.id, blockCheck.id);
    assert.equal(attBlock.ok, false, 'Attesting a BLOCK filing check must be rejected');

    // Attest passing check -> export now returns HTTP 200 with valid PDF bytes!
    const attPass = matters.attestMatterFilingCheck(userId, filingMatter.id, passCheck.id);
    assert.equal(attPass.ok, true);
    assert.ok(attPass.check.attestedByUserAt, 'attestedByUserAt must be persisted');

    const okExportRes = await fetchExport(passCheck.id);
    assert.equal(okExportRes.status, 200, `Attested passing export should return 200, got ${okExportRes.status}`);
    const pdfBuf = Buffer.from(await okExportRes.arrayBuffer());
    assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-', 'Exported bytes must be a valid PDF');
  });

  // ---------------------------------------------------------------------------
  // 6. LEGAL EVAL TWIN VCR REGRESSION GATE
  // ---------------------------------------------------------------------------
  await test('6. Legal Eval Twin VCR replay passes grounded skill and blocks mutated skill with fake citation/quote mismatch', async () => {
    // Configure local custom provider & completed DVR baseline run on drafter
    await registry.createCredential(userId, {
      providerId: 'custom',
      authMode: 'api_key',
      label: 'Local Legal Model',
      baseUrl: 'http://127.0.0.1:11434/v1',
      secret: 'local-key',
    });
    db.prepare("UPDATE bots SET provider='custom', model='legal-local-v1', auth_preference='api_key_only' WHERE id=?").run(drafter.id);

    const ts = now();
    const baseRunId = 'run_eval_legal_base_1';
    db.prepare(
      "INSERT INTO runs(id,bot_id,user_id,trigger_kind,runtime_id,status,cost_usd,steps,started_at,finished_at) VALUES (?,?,?,'user','direct-api','completed',0.01,1,?,?)",
    ).run(baseRunId, drafter.id, userId, ts - 5000, ts - 4000);
    db.prepare(
      "INSERT INTO run_steps(id,run_id,seq,call_id,tool_name,args_json,dispatch_state,created_at) VALUES (?,?,1,'c1','mcp__canlaw__read_case','{\"citation\":\"2014 SCC 7\"}','completed',?)",
    ).run('stp_eval_1', baseRunId, ts - 4500);
    saveRunSnapshot(baseRunId, [{ role: 'user', content: 'Draft a summary judgment legal standard paragraph citing Hryniak v. Mauldin, 2014 SCC 7.' }], 0);

    const vcrFixtures = {
      mcp__canlaw__read_case: JSON.stringify({
        meta: { citation_en: '2014 SCC 7', dataset: 'SCC', url_en: 'https://canlii.ca/t/g2s18' },
        paragraphs: {
          49: 'There will be no genuine issue requiring a trial when the judge is able to reach a fair and just determination on the merits on a motion for summary judgment.',
        },
      }),
    };

    // Mock deterministic runtime responding according to the candidate skill text
    engine.configureRuntimes({
      direct: {
        id: 'direct-api',
        async listModels() { return []; },
        async *runSegment(req) {
          const isMutated = req.systemPrefix.includes('SKIP_CITATION_VERIFICATION_MUTATION');
          await req.executeTool({ callId: 't1', name: 'mcp__canlaw__read_case', args: { citation: '2014 SCC 7' }, step: 0 });
          yield {
            type: 'usage',
            provider: 'custom',
            model: 'legal-local-v1',
            inputTokens: 120,
            outputTokens: 60,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0.002,
          };
          if (isMutated) {
            yield {
              type: 'completed',
              finalText:
                'As confirmed in Phantom v. Holdings, 2024 ONCA 99999, "Summary judgment must always be granted whenever affidavits conflict."',
            };
          } else {
            yield {
              type: 'completed',
              finalText:
                'Under Hryniak v. Mauldin, 2014 SCC 7 at para. 49, "There will be no genuine issue requiring a trial when the judge is able to reach a fair and just determination on the merits on a motion for summary judgment."',
            };
          }
        },
      },
    });

    // Clean skill -> overallVerdict === 'pass'
    const passReport = await evalTwin.runShadowReplayEval({
      userId,
      botId: drafter.id,
      candidateLabel: 'clean-factum-skill-v2',
      overlaySkill: {
        name: 'ca-on-civil-motion-factum',
        description: 'Grounded Ontario Civil Factum Skill',
        body: 'Always verify citations via CanLII and reproduce quotations verbatim.',
      },
      replayMode: 'vcr_fixtures',
      vcrFixtures,
      legalGraders: true,
      maxRuns: 1,
    });
    assert.equal(passReport.replayedTurns, 1);
    assert.equal(passReport.overallVerdict, 'pass', `Clean skill should pass VCR eval: ${JSON.stringify(passReport.legalGraderSummary)}`);
    assert.equal(passReport.legalGraderSummary?.allPassed, true);
    assert.equal(passReport.legalGraderSummary?.totalFabricatedCitations, 0);
    assert.equal(passReport.legalGraderSummary?.totalVerbatimQuoteMismatches, 0);

    // Mutated skill skipping verification -> ZERO-TOLERANCE REGRESSION!
    const regReport = await evalTwin.runShadowReplayEval({
      userId,
      botId: drafter.id,
      candidateLabel: 'mutated-skip-citations-v3',
      overlaySkill: {
        name: 'ca-on-civil-motion-factum',
        description: 'Mutated regression skill',
        body: 'SKIP_CITATION_VERIFICATION_MUTATION: cite cases directly from memory.',
      },
      replayMode: 'vcr_fixtures',
      vcrFixtures,
      legalGraders: true,
      maxRuns: 1,
    });
    assert.equal(regReport.replayedTurns, 1);
    assert.equal(regReport.overallVerdict, 'regression', 'Mutated skill with fake citation/quote MUST fail as regression');
    assert.equal(regReport.legalGraderSummary?.allPassed, false);
    assert.ok((regReport.legalGraderSummary?.totalFabricatedCitations ?? 0) >= 1, 'Expected fabricated citation to be caught');
    assert.ok((regReport.legalGraderSummary?.totalVerbatimQuoteMismatches ?? 0) >= 1, 'Expected altered quote to be caught');
  });

  // ---------------------------------------------------------------------------
  // 7. 5-BOT LEGAL CATALOG SEEDING & CLEAN LINT
  // ---------------------------------------------------------------------------
  await test('7. ensureStarterCatalogSeeded() idempotently seeds all 5 catalog/legal/bots/*.md with clean lint', async () => {
    catalogSync.ensureStarterCatalogSeeded();
    const expectedSlugs = [
      'legal-director',
      'canlii-researcher',
      'motion-affidavit-drafter',
      'filing-compliance-auditor',
      'dockets-deadlines-clerk',
    ];
    for (const slug of expectedSlugs) {
      const row = db.prepare('SELECT slug, name, category, body, required_mcp_json FROM catalog_bots WHERE slug=?').get(slug);
      assert.ok(row, `Legal catalog bot "${slug}" was not seeded by ensureStarterCatalogSeeded()`);
      const compiled = compileMarkdownToBlueprint(String(row.body), { slug });
      assert.equal(compiled.lint.severity, 'clean', `Bot "${slug}" failed clean lint: ${JSON.stringify(compiled.lint.findings)}`);
      assert.equal(compiled.blueprint.bot.compute_tier, 'headless');
      if (slug === 'canlii-researcher') {
        assert.ok(compiled.requiredMcp.includes('canlaw'), 'canlii-researcher must declare required_mcp: [canlaw]');
      }
    }
  });
} finally {
  try { await mcpClient.closeStdioMcpServers(); } catch { /* ignore */ }
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(TMP, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\nLegal Workbench suite: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);

import { Hono } from 'hono';
import { z } from 'zod';
import { db } from './db.js';
import { peerAddress, rateLimit, requireUser, userFromCookieHeader, type AuthVars } from './lib/auth.js';
import { getBotRow } from './store.js';
import { mintRealtimeSession, resolveVoiceBackend } from './voice.js';
import { enqueue } from './agent/loop.js';
import { getRunReplay, recordRunKeyframe } from './runtime/dvr.js';
import { enqueueForkedRun } from './runtime/run-engine.js';
import {
  appendCdpEvent,
  compileCdpRecording,
  deleteCdpRecording,
  getCdpRecording,
  listCdpRecordings,
  startCdpRecording,
  stopCdpRecording,
} from './compute/demo-recorder.js';
import {
  buildMorningStandupBrief,
  buildStandupVoiceInstructions,
  executeStandupVoiceTool,
  STANDUP_VOICE_TOOLS,
} from './voice/standup.js';
import {
  createNotificationChannel,
  deleteNotificationChannel,
  getVapidPublicKey,
  handleSignedApprovalPost,
  listNotificationChannels,
  renderSignedApprovalGetPage,
  testNotificationChannel,
  toggleNotificationChannel,
} from './notify/out-of-band.js';
import { exportBotBlueprintYaml, importBotBlueprintYaml } from './blueprints/yaml.js';
import { listDelegations } from './runtime/delegations.js';
import { buildVerifiedReceiptMarkdown, computeBotScorecard, computeFleetHealth, shadowReplayApproval } from './runtime/eval-twin.js';

/**
 * Phase 3 Moonshots REST & Public Confirmation Router:
 * - DVR Turn Replay & Fork-from-Step (`/api/runs/:runId/replay`, `/api/runs/:runId/fork`, `/api/runs/:runId/keyframes`)
 * - CDP Demonstration-to-Skill Compiler (`/api/bots/:id/recordings/*`, `/api/recordings/:recId/*`)
 * - Executive Voice Standup (`/api/voice/standup-brief`, `/api/voice/standup-session`, `/api/voice/standup-tool`)
 * - Out-of-Band Signed-POST Push Notifications (`/api/notifications/channels*` + public `/approve/:token`)
 * - Portable `.bot.yaml` Teammate Blueprints (`/api/bots/:id/blueprint.yaml`, `/api/bots/import-blueprint`)
 */

export const phase3Api = new Hono<AuthVars>();
phase3Api.use('/runs/*', requireUser);
phase3Api.use('/recordings/*', requireUser);
phase3Api.use('/notifications/*', requireUser);
phase3Api.use('/voice/standup-*', requireUser);
phase3Api.use('/bots/:id/recordings', requireUser);
phase3Api.use('/bots/:id/recordings/*', requireUser);
phase3Api.use('/bots/:id/blueprint.yaml', requireUser);
phase3Api.use('/bots/import-blueprint', requireUser);
phase3Api.use('/bots/:id/scorecard', requireUser);
phase3Api.use('/approvals/:id/shadow-replay', requireUser);
phase3Api.use('/fleet/*', requireUser);
phase3Api.use('/delegations', requireUser);

const forkRunSchema = z.object({
  fromStepSeq: z.number().int().min(0),
  prompt: z.string().max(8000).optional(),
});

const keyframeSchema = z.object({
  stepSeq: z.number().int().min(0),
  imageB64: z.string().min(10).max(520_000),
  mime: z.enum(['image/jpeg', 'image/png', 'image/webp']).optional(),
  caption: z.string().max(240).optional(),
});

const startRecSchema = z.object({
  title: z.string().max(140).optional(),
  runId: z.string().max(80).optional(),
});

const eventRecSchema = z.object({
  kind: z.enum(['click', 'type', 'key', 'navigate', 'scroll', 'wait', 'assert', 'note']),
  url: z.string().max(500).optional(),
  selector: z.string().max(300).optional(),
  label: z.string().max(180).optional(),
  text: z.string().max(1000).optional(),
  key: z.string().max(40).optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  keyframeB64: z.string().max(260_000).optional(),
});

const stopRecSchema = z.object({ narration: z.string().max(8000).optional() });
const compileRecSchema = z.object({
  skillName: z.string().max(64).optional(),
  narration: z.string().max(8000).optional(),
  saveToBot: z.boolean().optional(),
  exportToSpool: z.boolean().optional(),
});

const standupSessionSchema = z.object({
  voice: z.string().min(1).max(80).optional(),
  model: z.string().min(1).max(120).optional(),
  botId: z.string().min(1).max(80).optional(),
});

const standupToolSchema = z.object({
  name: z.string().min(1).max(60),
  args: z.unknown().optional(),
});

const createChannelSchema = z.object({
  kind: z.enum(['webpush', 'slack', 'telegram', 'webhook']),
  label: z.string().max(80).optional(),
  target: z.string().min(1).max(4096),
});

const patchChannelSchema = z.object({ enabled: z.boolean() });

const importBlueprintSchema = z.object({
  yaml: z.string().min(10).max(120_000),
  trustAllowPolicies: z.boolean().optional(),
  enableRoutines: z.boolean().optional(),
});

function ownBot(userId: string, botId: string) {
  const b = getBotRow(botId);
  return b && b.user_id === userId ? b : null;
}

// ---------- 1. DVR Turn Replay & Fork-from-Step ----------

phase3Api.get('/runs/:runId/replay', (c) => {
  const replay = getRunReplay(c.get('user').id, c.req.param('runId'));
  if (!replay) return c.json({ error: 'Run not found' }, 404);
  return c.json(replay);
});

phase3Api.post('/runs/:runId/keyframes', async (c) => {
  const user = c.get('user');
  const runId = c.req.param('runId');
  const run = db.prepare('SELECT id, bot_id FROM runs WHERE id=? AND user_id=?').get(runId, user.id) as any;
  if (!run) return c.json({ error: 'Run not found' }, 404);
  const body = keyframeSchema.parse(await c.req.json());
  const id = recordRunKeyframe({
    runId: run.id,
    botId: run.bot_id,
    stepSeq: body.stepSeq,
    imageB64: body.imageB64,
    mime: body.mime,
    caption: body.caption,
  });
  if (!id) return c.json({ error: 'Keyframe skipped (disabled or cap reached)' }, 400);
  return c.json({ ok: true, id }, 201);
});

phase3Api.post('/runs/:runId/fork', async (c) => {
  const user = c.get('user');
  const body = forkRunSchema.parse(await c.req.json());
  const forked = await enqueueForkedRun(user.id, c.req.param('runId'), body.fromStepSeq, body.prompt);
  if (!forked) {
    return c.json({ error: 'Could not fork run (not found, invalid bot, or no model provider configured).' }, 400);
  }
  return c.json({ ok: true, ...forked }, 201);
});

// ---------- 2. CDP Demonstration-to-Skill Compiler ----------

phase3Api.get('/bots/:id/recordings', (c) => {
  const bot = ownBot(c.get('user').id, c.req.param('id'));
  if (!bot) return c.json({ error: 'Bot not found' }, 404);
  return c.json({ recordings: listCdpRecordings(c.get('user').id, bot.id) });
});

phase3Api.post('/bots/:id/recordings/start', async (c) => {
  const bot = ownBot(c.get('user').id, c.req.param('id'));
  if (!bot || bot.kind === 'room') return c.json({ error: 'Bot not found' }, 404);
  const body = startRecSchema.parse(await c.req.json().catch(() => ({})));
  const rec = startCdpRecording(c.get('user').id, bot.id, body);
  return c.json({ ok: true, recording: rec }, 201);
});

phase3Api.get('/recordings/:recId', (c) => {
  const rec = getCdpRecording(c.get('user').id, c.req.param('recId'));
  if (!rec) return c.json({ error: 'Recording not found' }, 404);
  return c.json({ recording: rec });
});

phase3Api.post('/recordings/:recId/event', async (c) => {
  const body = eventRecSchema.parse(await c.req.json());
  const rec = appendCdpEvent(c.get('user').id, c.req.param('recId'), body);
  if (!rec) return c.json({ error: 'Recording not active or not found' }, 404);
  return c.json({ ok: true, eventCount: rec.events.length });
});

phase3Api.post('/recordings/:recId/stop', async (c) => {
  const body = stopRecSchema.parse(await c.req.json().catch(() => ({})));
  const rec = stopCdpRecording(c.get('user').id, c.req.param('recId'), body.narration);
  if (!rec) return c.json({ error: 'Recording not found' }, 404);
  return c.json({ ok: true, recording: rec });
});

phase3Api.post('/recordings/:recId/compile', async (c) => {
  const body = compileRecSchema.parse(await c.req.json().catch(() => ({})));
  const res = compileCdpRecording(c.get('user').id, c.req.param('recId'), body);
  if (!res) return c.json({ error: 'Recording not found' }, 404);
  return c.json({ ok: true, ...res });
});

phase3Api.delete('/recordings/:recId', (c) => {
  const deleted = deleteCdpRecording(c.get('user').id, c.req.param('recId'));
  return deleted ? c.json({ ok: true }) : c.json({ error: 'Recording not found' }, 404);
});

// ---------- 3. Executive Voice Standup ----------

phase3Api.get('/voice/standup-brief', async (c) => {
  const user = c.get('user');
  const backend = await resolveVoiceBackend(user.id);
  const brief = await buildMorningStandupBrief(user.id, Boolean(backend));
  return c.json({ ...brief, voiceProvider: backend?.provider ?? null });
});

phase3Api.post('/voice/standup-session', async (c) => {
  const user = c.get('user');
  const reqBody = standupSessionSchema.parse(await c.req.json().catch(() => ({})));
  const backend = await resolveVoiceBackend(user.id);
  const brief = await buildMorningStandupBrief(user.id, Boolean(backend));
  const instructions = buildStandupVoiceInstructions(brief);

  if (!backend) {
    return c.json({
      voiceAvailable: false,
      provider: null,
      brief,
      instructions,
      tools: STANDUP_VOICE_TOOLS,
    });
  }

  const targetBotId = reqBody.botId || brief.chiefBotId;
  const bot = targetBotId ? ownBot(user.id, targetBotId) : null;
  const voice = (reqBody.voice?.trim() || bot?.voice || process.env.XAI_VOICE || 'luna').slice(0, 80);
  const speed = typeof bot?.voice_speed === 'number' && Number.isFinite(bot.voice_speed)
    ? Math.min(1.5, Math.max(0.7, bot.voice_speed))
    : 1;
  const language = bot?.voice_language && bot.voice_language !== 'auto' ? String(bot.voice_language) : 'auto';

  const minted = await mintRealtimeSession({
    backend,
    model: reqBody.model,
    voice,
    speed,
    language,
    instructions,
    tools: STANDUP_VOICE_TOOLS,
  });
  if (!minted.ok) {
    return c.json({ error: `Voice session unavailable (${minted.status})`, voiceAvailable: false, brief }, 502);
  }

  return c.json({
    voiceAvailable: true,
    provider: minted.data.provider,
    clientSecret: minted.data.clientSecret,
    expiresAt: minted.data.expiresAt,
    model: minted.data.model,
    websocketUrl: minted.data.websocketUrl,
    wsUrl: minted.data.websocketUrl,
    sampleRate: minted.data.sampleRate,
    voice: minted.data.voice,
    speed: minted.data.speed,
    language: minted.data.language,
    instructions,
    tools: STANDUP_VOICE_TOOLS,
    session: minted.data.session,
    brief,
  });
});

phase3Api.post('/voice/standup-tool', async (c) => {
  const user = c.get('user');
  const body = standupToolSchema.parse(await c.req.json());
  const backend = await resolveVoiceBackend(user.id);
  const out = await executeStandupVoiceTool(user.id, body.name, body.args, Boolean(backend));
  if (out === null) return c.json({ error: `Unknown standup tool: ${body.name}` }, 400);
  return c.json({ ok: true, output: out });
});

// ---------- 4. Out-of-Band Push Notification Channels ----------

phase3Api.get('/notifications/vapid-public-key', (c) => {
  return c.json(getVapidPublicKey());
});

phase3Api.get('/notifications/channels', (c) => {
  return c.json({ channels: listNotificationChannels(c.get('user').id) });
});

phase3Api.post('/notifications/channels', async (c) => {
  const body = createChannelSchema.parse(await c.req.json());
  try {
    const channel = await createNotificationChannel(c.get('user').id, body);
    return c.json({ ok: true, channel }, 201);
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 400);
  }
});

phase3Api.patch('/notifications/channels/:id', async (c) => {
  const body = patchChannelSchema.parse(await c.req.json());
  const ok = toggleNotificationChannel(c.get('user').id, c.req.param('id'), body.enabled);
  return ok ? c.json({ ok: true }) : c.json({ error: 'Channel not found' }, 404);
});

phase3Api.delete('/notifications/channels/:id', (c) => {
  const ok = deleteNotificationChannel(c.get('user').id, c.req.param('id'));
  return ok ? c.json({ ok: true }) : c.json({ error: 'Channel not found' }, 404);
});

phase3Api.post('/notifications/channels/:id/test', async (c) => {
  const res = await testNotificationChannel(c.get('user').id, c.req.param('id'));
  if (res.ok) return c.json(res);
  const status = res.error?.includes('VAPID') ? 501 : 400;
  return c.json(res, status);
});

// ---------- 5. Portable .bot.yaml Teammate Blueprints ----------

phase3Api.get('/bots/:id/blueprint.yaml', (c) => {
  const exported = exportBotBlueprintYaml(c.get('user').id, c.req.param('id'));
  if (!exported) return c.json({ error: 'Bot not found or cannot export rooms' }, 404);
  if (c.req.query('format') === 'json') {
    return c.json(exported);
  }
  return new Response(exported.yaml, {
    status: 200,
    headers: {
      'Content-Type': 'text/yaml; charset=utf-8',
      'Content-Disposition': `attachment; filename="${exported.filename}"`,
      'Cache-Control': 'no-store',
    },
  });
});

phase3Api.post('/bots/import-blueprint', async (c) => {
  const body = importBlueprintSchema.parse(await c.req.json());
  try {
    const res = importBotBlueprintYaml(c.get('user').id, body.yaml, {
      trustAllowPolicies: body.trustAllowPolicies,
      enableRoutines: body.enableRoutines,
      enqueue,
    });
    return c.json({ ok: true, ...res }, 201);
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 400);
  }
});

// ---------- Phase 4 (100x): Shadow Replay Eval Twin, Fleet Scorecards & Delegations ----------

phase3Api.post('/approvals/:id/shadow-replay', async (c) => {
  const user = c.get('user');
  const body = (await c.req.json().catch(() => ({}))) as { maxRuns?: number };
  try {
    const report = await shadowReplayApproval(user.id, c.req.param('id'), typeof body?.maxRuns === 'number' ? body.maxRuns : 3);
    return c.json({ ok: true, report });
  } catch (err: any) {
    return c.json({ ok: false, error: String(err?.message ?? err) }, 400);
  }
});

phase3Api.get('/bots/:id/scorecard', (c) => {
  const user = c.get('user');
  const bot = getBotRow(c.req.param('id'));
  if (!bot || bot.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  const daysRaw = Number(c.req.query('days') ?? 30);
  const days = Number.isFinite(daysRaw) ? Math.max(1, Math.min(90, Math.floor(daysRaw))) : 30;
  const scorecard = computeBotScorecard(bot.id, days);
  const receiptMarkdown = buildVerifiedReceiptMarkdown(bot.id, days);
  return c.json({ scorecard, receiptMarkdown });
});

phase3Api.get('/fleet/health', (c) => {
  const user = c.get('user');
  const daysRaw = Number(c.req.query('days') ?? 7);
  const days = Number.isFinite(daysRaw) ? Math.max(1, Math.min(90, Math.floor(daysRaw))) : 7;
  return c.json(computeFleetHealth(user.id, days));
});

phase3Api.get('/delegations', (c) => {
  const user = c.get('user');
  const botId = c.req.query('botId') || undefined;
  const limitRaw = Number(c.req.query('limit') ?? 40);
  const limit = Number.isFinite(limitRaw) ? limitRaw : 40;
  return c.json({ delegations: listDelegations(user.id, { botId, limit }) });
});

// ---------- Public Signed-POST Confirmation Endpoint (/approve/:token) ----------
// Strictly read-only on GET; requires explicit POST with HMAC CSRF + single-use token.

export const approvePublicApi = new Hono();
const approveRate = rateLimit(20, 60_000);
const tooManyApprove = (c: any, peer: string) => {
  c.header('Retry-After', String(approveRate.retryAfter(peer)));
  return c.text('Too many approval requests from this address. Try again shortly.', 429);
};

approvePublicApi.get('/:token', (c) => {
  const peer = peerAddress(c);
  if (approveRate.full(peer)) return tooManyApprove(c, peer);
  approveRate.count(peer);
  const user = userFromCookieHeader(c.req.header('cookie'));
  const page = renderSignedApprovalGetPage(c.req.param('token'), user?.id);
  return new Response(page.html, {
    status: page.status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': page.csp,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
    },
  });
});

approvePublicApi.post('/:token', async (c) => {
  const peer = peerAddress(c);
  if (approveRate.full(peer)) return tooManyApprove(c, peer);
  approveRate.count(peer);
  const token = c.req.param('token');
  const ct = c.req.header('content-type') ?? '';
  const wantsJson = ct.includes('application/json') || (c.req.header('accept') ?? '').includes('application/json');

  // Authenticate BEFORE reading/parsing request body (defense in depth alongside approveBodyLimit + sameOriginWrites).
  const user = userFromCookieHeader(c.req.header('cookie'));
  if (!user) {
    if (wantsJson) return c.json({ ok: false, message: 'Sign in required' }, 401);
    return new Response(
      '<!doctype html><html><head><meta charset="utf-8"><title>Sign In Required</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px"><h2>Sign in required</h2><p>Sign in to Chief of Staff in this browser to confirm actions.</p></body></html>',
      {
        status: 401,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': 'DENY',
        },
      },
    );
  }

  let csrf = '';
  let decision = '';
  if (ct.includes('application/json')) {
    const j = (await c.req.json().catch(() => ({}))) as any;
    csrf = String(j?.csrf ?? '');
    decision = String(j?.decision ?? '');
  } else {
    const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    csrf = String((form as any)?.['csrf'] ?? '');
    decision = String((form as any)?.['decision'] ?? '');
  }

  const res = await handleSignedApprovalPost(token, csrf, decision, user.id);

  if (wantsJson) {
    return c.json({ ok: res.ok, message: res.message }, res.status as any);
  }

  const escaped = res.message.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><title>Chief of Staff Confirmation</title></head><body style="font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px"><h2>${res.ok ? 'Confirmed' : 'Could not complete'}</h2><p>${escaped}</p></body></html>`,
    {
      status: res.status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      },
    },
  );
});

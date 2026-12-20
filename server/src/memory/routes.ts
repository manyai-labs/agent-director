import { Hono } from 'hono';
import { z } from 'zod';
import { env } from '../env.js';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { getBotRow, getRow, updateRow } from '../store.js';
import { hub } from '../lib/hub.js';
import { syncAliMemorySkillDraft } from '../agent/skills.js';
import { recordAudit } from '../policy/broker.js';
import { aliMemory, isAliMemoryEligible, memoryProviderFor } from './ali-memory.js';
import { importHermesMemoriesToSqlite } from './sqlite-fallback.js';
import { STUDIO_ACTIONS, type StudioActionType } from './types.js';

const studioActionSchema = z
  .object({
    action: z.enum(STUDIO_ACTIONS),
    confirmedByUser: z.boolean().optional(),
    confirmed_by_user: z.boolean().optional(),
    id: z.string().max(120).optional(),
    project: z.string().max(160).optional(),
    compartment: z.string().max(80).optional(),
    title: z.string().max(160).optional(),
    name: z.string().max(160).optional(),
    skill_name: z.string().max(160).optional(),
    description: z.string().max(400).optional(),
    statement: z.string().max(1200).optional(),
    body: z.string().max(20_000).optional(),
    content: z.string().max(20_000).optional(),
    diff_text: z.string().max(20_000).optional(),
    diff: z.string().max(20_000).optional(),
    botId: z.string().max(80).optional(),
    section: z.string().max(120).optional(),
    lines: z.array(z.string().max(1200)).max(20).optional(),
    locked: z.boolean().optional(),
    resolution: z.string().max(500).optional(),
    reason: z.string().max(500).optional(),
  })
  .refine((v) => v.confirmedByUser === true || v.confirmed_by_user === true, {
    message: 'Human confirmation (confirmedByUser: true) is required.',
  })
  .refine(
    (v) => v.action !== 'lock_brief_section' || !v.section || ['overview', 'decisions', 'active_work'].includes(v.section),
    { message: 'Brief section must be one of overview, decisions, or active_work.' },
  );

const ratifySchema = z.object({
  botId: z.string().min(1).max(80),
  command: z.enum(['remember', 'forget', 'helpful', 'wrong', 'outdated']),
  text: z.string().max(4000).optional(),
  memoryId: z.string().max(160).optional(),
  rowSeq: z.number().int().positive().optional(),
});

export const memoryApi = new Hono<AuthVars>();
memoryApi.use('*', requireUser);

memoryApi.get('/status', async (c) => {
  const user = c.get('user');
  const eligible = isAliMemoryEligible(user);
  const configured = Boolean(env.aliMemoryUrl);
  const circuitOpen = aliMemory.isCircuitOpen();
  const provider = memoryProviderFor(user);
  const healthy = provider.id === 'ali-memory' ? (!circuitOpen && (await aliMemory.probeHealth())) : true;
  let fallbackReason: string | null = null;
  if (provider.id !== 'ali-memory') {
    if (!configured) fallbackReason = 'ALI_MEMORY_URL is not configured';
    else if (!eligible) fallbackReason = 'Ali Memory is only available to the owner in local mode with a loopback URL';
    else fallbackReason = 'Ali Memory is unavailable';
  } else if (circuitOpen) {
    fallbackReason = 'Circuit breaker open; temporarily falling back to SQLite';
  } else if (!healthy) {
    fallbackReason = 'Ali Memory health probe failed; using SQLite fallback';
  }
  return c.json({
    provider: provider.id,
    aliMemoryEnabled: provider.id === 'ali-memory',
    dashboardUrl: provider.dashboardUrl(),
    eligible,
    configured,
    healthy,
    circuitOpen,
    fallbackReason,
  });
});

memoryApi.get('/inbox', async (c) => {
  const user = c.get('user');
  const botId = c.req.query('botId') || undefined;
  const limit = Math.max(1, Math.min(100, Number(c.req.query('limit') ?? 25) || 25));
  if (botId) {
    const bot = getBotRow(botId);
    if (!bot || bot.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  }
  const provider = memoryProviderFor(user);
  const inbox = await provider.studioInbox(botId, limit);
  return c.json(inbox);
});

memoryApi.post('/action', async (c) => {
  const user = c.get('user');
  if (!isAliMemoryEligible(user) || !aliMemory.isAvailable()) {
    return c.json({ error: 'Ali Memory Studio is only available to the owner when configured.' }, 403);
  }
  const body = studioActionSchema.parse(await c.req.json());
  const { action, confirmedByUser: _confirmed, confirmed_by_user: _confirmedSnake, ...rest } = body;
  try {
    const result = await aliMemory.studioAction(action as StudioActionType, {
      ...rest,
      confirmed_by_user: true,
    });
    const syncedSkill = action === 'apply_skill_draft'
      ? syncAliMemorySkillDraft(user.id, rest as Record<string, unknown>, result)
      : { synced: false };
    recordAudit({
      userId: user.id,
      ...(syncedSkill.botId ? { botId: syncedSkill.botId } : {}),
      actor: 'user',
      action: `memory_studio:${action}`,
      detail: {
        id: rest.id,
        project: rest.project,
        compartment: rest.compartment,
        resolution: rest.resolution,
        ...(syncedSkill.synced && syncedSkill.skill ? { syncedSkillId: syncedSkill.skill.id, syncedSkillVersion: syncedSkill.skill.version } : {}),
      },
    });
    hub.emit(user.id, { type: 'tasks', botId: '' });
    return c.json({ ok: true, result, ...(syncedSkill.synced ? { syncedSkill: syncedSkill.skill } : {}) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

memoryApi.post('/ratify', async (c) => {
  const user = c.get('user');
  const body = ratifySchema.parse(await c.req.json());
  const bot = getBotRow(body.botId);
  if (!bot || bot.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  const provider = memoryProviderFor(user);
  if (body.command === 'remember') {
    const trimmed = body.text?.trim() ?? '';
    if (!trimmed) return c.json({ error: 'text is required' }, 400);
    if (provider.id === 'ali-memory' && trimmed.length > 2000) {
      return c.json({ error: 'Ali Memory entries cannot exceed 2000 characters.' }, 400);
    }
    const r = await provider.saveRatified(bot.id, trimmed, { source: 'chat' });
    if (!r.ok) return c.json({ ok: false, error: r.error || 'Could not save memory.' }, 502);
    if (r.ok && body.rowSeq !== undefined) {
      const row = getRow(bot.id, body.rowSeq);
      if (row?.body?.type === 'card' && row.body.card === 'memory') {
        updateRow(bot.id, row.seq, {
          ...row.body,
          status: 'saved',
          ...(r.memoryId ? { memoryId: r.memoryId } : {}),
        });
      }
    }
    recordAudit({ userId: user.id, botId: bot.id, actor: 'user', action: 'memory_ratify:remember', detail: { memoryId: r.memoryId } });
    hub.emit(user.id, { type: 'memories', botId: bot.id });
    return c.json(r);
  }
  if (!body.memoryId?.trim()) return c.json({ error: 'memoryId is required' }, 400);
  if (body.command === 'forget') {
    const r = await provider.forgetRatified(bot.id, body.memoryId);
    recordAudit({ userId: user.id, botId: bot.id, actor: 'user', action: 'memory_ratify:forget', detail: { memoryId: body.memoryId, ok: r.ok } });
    if (!r.ok) return c.json({ ok: false, error: r.error || 'Could not forget memory.' }, 502);
    hub.emit(user.id, { type: 'memories', botId: bot.id });
    return c.json(r);
  }
  const r = await provider.feedback(bot.id, body.memoryId, body.command);
  recordAudit({ userId: user.id, botId: bot.id, actor: 'user', action: `memory_ratify:${body.command}`, detail: { memoryId: body.memoryId, ok: r.ok } });
  if (!r.ok) return c.json({ ok: false, error: r.error || 'Could not record memory feedback.' }, 400);
  return c.json(r);
});

memoryApi.post('/bots/:id/import-hermes', (c) => {
  const user = c.get('user');
  const bot = getBotRow(c.req.param('id'));
  if (!bot || bot.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  const result = importHermesMemoriesToSqlite(bot.id);
  hub.emit(user.id, { type: 'memories', botId: bot.id });
  return c.json(result);
});

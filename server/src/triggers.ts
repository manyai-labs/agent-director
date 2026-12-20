import { db, now } from './db.js';
import { getComposio, hasComposio } from './composio.js';
import { allowEventRoutineTrigger, isSelfEcho, recordAudit } from './policy/broker.js';
import { getBotRow } from './store.js';

/**
 * Event routines: Composio triggers (e.g. GMAIL_NEW_GMAIL_MESSAGE, SLACK_RECEIVE_MESSAGE,
 * GITHUB_PULL_REQUEST_EVENT) that wake a bot with a prompt. Stored in the `routines` table
 * with schedule `event:<TRIGGER_SLUG>` so they show up alongside cron routines.
 * Delivery uses Composio's realtime subscription with capped exponential-backoff reconnect.
 */

let enqueueFn: ((botId: string, t: any) => void) | null = null;
let subscribed = false;
let stopped = false;
let retryAttempt = 0;
let retryTimer: NodeJS.Timeout | null = null;

export const isEventSchedule = (schedule: string) => schedule.startsWith('event:');

export async function initTriggers(enqueue: (botId: string, t: any) => void) {
  stopped = false;
  enqueueFn = enqueue;
  const count = (db.prepare("SELECT COUNT(*) n FROM routines WHERE schedule LIKE 'event:%'").get() as any).n;
  if (count > 0 && hasComposio()) await ensureSubscribed();
  console.log(`[triggers] ${count} event routine(s)`);
}

export function stopTriggers() {
  stopped = true;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  subscribed = false;
}

/** Re-initialize trigger subscription after runtime Composio API key updates. */
export async function reinitTriggers() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  subscribed = false;
  retryAttempt = 0;
  if (stopped || !enqueueFn || !hasComposio()) return;
  const count = (db.prepare("SELECT COUNT(*) n FROM routines WHERE enabled=1 AND schedule LIKE 'event:%'").get() as any).n;
  if (count > 0) await ensureSubscribed();
}

function scheduleReconnect(reason: string) {
  if (stopped || !hasComposio()) return;
  subscribed = false;
  if (retryTimer) return;
  const delayMs = Math.min(60_000, 2000 * Math.pow(2, retryAttempt));
  retryAttempt = Math.min(retryAttempt + 1, 6);
  console.warn(`[triggers] subscription interrupted (${reason}); reconnecting in ${Math.round(delayMs / 1000)}s`);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void ensureSubscribed();
  }, delayMs);
  retryTimer.unref();
}

async function ensureSubscribed() {
  if (stopped || subscribed || !hasComposio()) return;
  subscribed = true;
  try {
    await getComposio().triggers.subscribe(
      (data: any) => onTrigger(data),
      undefined,
      (err) => scheduleReconnect(JSON.stringify(err).slice(0, 200)),
    );
    retryAttempt = 0;
    console.log('[triggers] realtime subscription active');
  } catch (e) {
    scheduleReconnect((e as Error).message);
  }
}

function extractTriggerCandidateText(rawPayload: any, fallback: string): string {
  if (!rawPayload || typeof rawPayload !== 'object') return fallback;
  const direct =
    rawPayload.text ??
    rawPayload.body ??
    rawPayload.message?.text ??
    rawPayload.message ??
    rawPayload.comment?.body ??
    rawPayload.email?.body ??
    rawPayload.payload?.text ??
    rawPayload.payload?.body;
  return typeof direct === 'string' && direct.trim() ? direct : fallback;
}

async function dispatchEventRoutine(r: any, triggerSlug: string, rawPayload: unknown) {
  const bot = getBotRow(r.bot_id);
  if (!bot) return;
  const { runQuarantinedReaderPrePass } = await import('./runtime/run-engine.js');
  const qr = await runQuarantinedReaderPrePass({
    userId: bot.user_id,
    botId: r.bot_id,
    triggerSlug,
    rawPayload,
  });
  if (qr.summary && (!qr.summary.shouldAct || qr.summary.category === 'spam')) {
    recordAudit({
      userId: bot.user_id,
      botId: r.bot_id,
      actor: 'policy',
      action: 'quarantined_reader:filtered',
      detail: {
        routineId: r.id,
        triggerSlug,
        category: qr.summary.category,
        shouldAct: qr.summary.shouldAct,
        sender: qr.summary.sender,
      },
    });
    return;
  }
  enqueueFn?.(r.bot_id, {
    type: 'routine',
    routineId: r.id,
    name: r.name,
    isEvent: true,
    triggerSlug,
    triggerPayload: rawPayload,
    quarantinedReader: true,
    ...(qr.summary ? { quarantinedSummary: qr.summary } : {}),
    prompt: `${r.prompt}\n\n[Event: ${triggerSlug}]\n${qr.sanitizedText}`,
  });
}

export function onTrigger(data: any) {
  const ids = [data?.id, data?.metadata?.id, data?.metadata?.nanoId].filter(Boolean);
  if (!ids.length) return;
  const rows = db.prepare(`SELECT * FROM routines WHERE trigger_id IN (${ids.map(() => '?').join(',')}) AND enabled=1`).all(...ids) as any[];
  for (const r of rows) {
    const rawPayload = data.payload ?? data.originalPayload ?? {};
    const payloadStr = JSON.stringify(rawPayload, null, 1).slice(0, 8000);
    const candidateText = extractTriggerCandidateText(rawPayload, payloadStr);
    if (isSelfEcho(r.bot_id, candidateText)) {
      console.log(`[triggers] skipped self-echo on routine=${r.id} bot=${r.bot_id}`);
      continue;
    }
    const rate = allowEventRoutineTrigger(r.id);
    if (!rate.allowed) {
      console.warn(`[triggers] rate-limited routine=${r.id}: ${rate.reason}`);
      continue;
    }
    const triggerSlug = String(data.triggerSlug ?? r.schedule.slice(6));
    db.prepare('UPDATE routines SET last_run_at=? WHERE id=?').run(now(), r.id);
    dispatchEventRoutine(r, triggerSlug, rawPayload).catch((e) =>
      console.error('[triggers] dispatch failed', r.id, (e as Error)?.message ?? e),
    );
  }
}

export async function listTriggerTypes(toolkit: string) {
  if (!hasComposio()) return [];
  const r: any = await getComposio().triggers.listTypes({ toolkits: [toolkit] } as any);
  const items: any[] = r?.items ?? r ?? [];
  return items.slice(0, 40).map((t) => ({
    slug: t.slug,
    name: t.name,
    description: String(t.description ?? '').slice(0, 300),
    config: t.config?.properties ? { properties: t.config.properties, required: t.config.required ?? [] } : t.config ?? {},
  }));
}

export async function createEventRoutine(userId: string, botId: string, a: { name: string; prompt: string; trigger_slug: string; config?: Record<string, unknown> }) {
  const slug = a.trigger_slug.toUpperCase();
  const res: any = await getComposio().triggers.create(userId, slug, { triggerConfig: a.config ?? {} } as any);
  const triggerId = res?.triggerId ?? res?.trigger_id ?? res?.id;
  if (!triggerId) throw new Error(`Composio did not return a trigger id: ${JSON.stringify(res).slice(0, 200)}`);
  const id = `rt_${Math.random().toString(36).slice(2, 12)}`;
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at,trigger_id,trigger_config) VALUES (?,?,?,?,?,?,1,?,?,?)')
    .run(id, botId, a.name, a.prompt, `event:${slug}`, 'UTC', now(), triggerId, JSON.stringify(a.config ?? {}));
  await ensureSubscribed();
  return { id, triggerId };
}

/** Called by the routine scheduler when an event routine is enabled/disabled/deleted. */
export async function setEventRoutineEnabled(routineId: string, enabled: boolean) {
  if (!hasComposio()) return;
  const r = db.prepare('SELECT trigger_id FROM routines WHERE id=?').get(routineId) as any;
  if (!r?.trigger_id) return;
  try {
    if (enabled) { await getComposio().triggers.enable(r.trigger_id); await ensureSubscribed(); }
    else await getComposio().triggers.disable(r.trigger_id);
  } catch (e) {
    console.warn('[triggers] toggle failed', routineId, (e as Error).message);
  }
}

export function describeEvent(schedule: string) {
  const slug = schedule.slice(6);
  const words = slug.split('_');
  const app = words.shift() ?? '';
  return `When ${app.charAt(0) + app.slice(1).toLowerCase()}: ${words.join(' ').toLowerCase()}`;
}

/** Remove the Composio trigger behind an event routine (call before deleting the routine row). */
export async function deleteEventTrigger(routineId: string) {
  if (!hasComposio()) return;
  const r = db.prepare('SELECT trigger_id FROM routines WHERE id=?').get(routineId) as any;
  if (!r?.trigger_id) return;
  try { await getComposio().triggers.delete(r.trigger_id); } catch (e) { console.warn('[triggers] delete failed', routineId, (e as Error).message); }
}

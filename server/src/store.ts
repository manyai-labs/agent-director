import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import type { Bot, LiveState, Row, RowBody, RowKind, Routine, Task } from './types.js';
import { Cron } from 'croner';

// ---------- bots ----------

export function toBot(r: any): Bot {
  const last = db
    .prepare("SELECT body, created_at FROM rows WHERE bot_id=? AND generation=? AND kind IN ('message','card','event') ORDER BY seq DESC LIMIT 1")
    .get(r.id, r.generation) as any;
  let lastPreview: string | null = null;
  if (last) {
    const b = JSON.parse(last.body) as RowBody;
    lastPreview =
      b.type === 'message'
        ? b.text
        : b.type === 'card'
          ? (b.card === 'approval'
              ? `Waiting for you: ${b.title}`
              : b.card === 'question'
                ? b.question
                : b.card === 'connect'
                  ? `Connect ${b.toolkitName}`
                  : b.card === 'dry_run'
                    ? `Dry-run: ${b.routineName ?? 'Routine'} (${b.simulatedActions.length} simulated)`
                    : b.card === 'filing_check'
                      ? `Filing check: ${b.formCode || b.jurisdiction} (${b.verdict.toUpperCase()})`
                      : 'Draft')
          : b.type === 'event'
            ? b.text
            : null;
  }
  return {
    id: r.id,
    name: r.name,
    label: r.label,
    description: r.description,
    instructions: r.instructions,
    avatarShape: r.avatar_shape,
    avatarColor: r.avatar_color,
    isPrimary: !!r.is_primary,
    kind: r.kind === 'room' ? 'room' : 'agent',
    pinned: !!r.pinned,
    effort: r.effort,
    voice: r.voice ?? 'luna',
    voiceSpeed: r.voice_speed ?? 1,
    voiceLanguage: r.voice_language ?? 'auto',
    model: r.model ?? null,
    provider: r.provider ?? null,
    authPreference: (r.auth_preference ?? 'subscription_first') as Bot['authPreference'],
    fallbackProviderId: r.fallback_provider_id ?? null,
    fallbackModelId: r.fallback_model_id ?? null,
    computeTier: (r.compute_tier ?? 'headless') as Bot['computeTier'],
    allowedToolkits: (() => {
      if (!r.allowed_toolkits_json) return null;
      try { const p = JSON.parse(r.allowed_toolkits_json); return Array.isArray(p) ? p : null; } catch { return null; }
    })(),
    maxDailySpendUsd: typeof r.max_daily_spend_usd === 'number' ? r.max_daily_spend_usd : null,
    maxMonthlySpendUsd: typeof r.max_monthly_spend_usd === 'number' ? r.max_monthly_spend_usd : null,
    egressAllowlist: (() => {
      if (!r.egress_allowlist_json) return null;
      try { const p = JSON.parse(r.egress_allowlist_json); return Array.isArray(p) ? p : null; } catch { return null; }
    })(),
    sourceCatalogSlug: r.source_catalog_slug ?? null,
    sourceCatalogVersion: r.source_catalog_version ?? null,
    contextUsedTokens: typeof r.context_used_tokens === 'number' ? r.context_used_tokens : 0,
    contextWindow: typeof r.context_window === 'number' ? r.context_window : 0,
    generation: r.generation,
    unread: r.unread,
    lastPreview: lastPreview ? lastPreview.slice(0, 140) : null,
    lastActivityAt: last?.created_at ?? r.updated_at,
    createdAt: r.created_at,
  };
}

export const getBotRow = (id: string) => db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any;
export const getBot = (id: string) => {
  const r = getBotRow(id);
  return r ? toBot(r) : null;
};
export const listBots = (userId: string) =>
  (db.prepare('SELECT * FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at ASC').all(userId) as any[]).map(toBot);

export function emitBot(botId: string) {
  const r = getBotRow(botId);
  if (r) hub.emit(r.user_id, { type: 'bot', bot: toBot(r) });
}

// ---------- rows ----------

function toRow(r: any): Row {
  return {
    botId: r.bot_id,
    generation: r.generation,
    seq: r.seq,
    updatedSeq: r.updated_seq,
    kind: r.kind,
    body: JSON.parse(r.body),
    createdAt: r.created_at,
    ...(r.matter_id ? { matterId: String(r.matter_id) } : {}),
  };
}

function bumpRev(botId: string): number {
  db.prepare('UPDATE bots SET rev = rev + 1, updated_at=? WHERE id=?').run(now(), botId);
  return (db.prepare('SELECT rev FROM bots WHERE id=?').get(botId) as any).rev;
}

/** Append a new row. Returns its seq. Supports optional matter ethical-wall scoping (`opts.matterId`). */
export function appendRow(botId: string, kind: RowKind, body: RowBody, opts?: { matterId?: string | null }): Row {
  const matterId = opts?.matterId?.trim() || null;
  const tx = db.transaction(() => {
    const b = db.prepare('SELECT user_id, generation, next_seq FROM bots WHERE id=?').get(botId) as any;
    const seq = b.next_seq;
    db.prepare('UPDATE bots SET next_seq = next_seq + 1 WHERE id=?').run(botId);
    const rev = bumpRev(botId);
    const t = now();
    db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at,matter_id) VALUES (?,?,?,?,?,?,?,?)').run(
      botId,
      b.generation,
      seq,
      rev,
      kind,
      JSON.stringify(body),
      t,
      matterId,
    );
    return {
      userId: b.user_id as string,
      row: {
        botId,
        generation: b.generation,
        seq,
        updatedSeq: rev,
        kind,
        body,
        createdAt: t,
        ...(matterId ? { matterId } : {}),
      } as Row,
    };
  });
  const { userId, row } = tx();
  hub.emit(userId, { type: 'rows', botId, generation: row.generation, rows: [row] });
  return row;
}

/** Rewrite an existing row's body (e.g. streaming text, card status). */
export function updateRow(botId: string, seq: number, body: RowBody): Row | null {
  const tx = db.transaction(() => {
    const b = db.prepare('SELECT user_id, generation FROM bots WHERE id=?').get(botId) as any;
    if (!b) return null;
    const existing = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, b.generation, seq) as any;
    if (!existing) return null;
    const rev = bumpRev(botId);
    db.prepare('UPDATE rows SET body=?, updated_seq=? WHERE bot_id=? AND generation=? AND seq=?').run(JSON.stringify(body), rev, botId, b.generation, seq);
    return { userId: b.user_id as string, row: { ...toRow(existing), body, updatedSeq: rev } as Row };
  });
  const res = tx();
  if (!res) return null;
  hub.emit(res.userId, { type: 'rows', botId, generation: res.row.generation, rows: [res.row] });
  return res.row;
}

export function getRow(botId: string, seq: number): Row | null {
  const b = getBotRow(botId);
  if (!b) return null;
  const r = db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, b.generation, seq);
  return r ? toRow(r) : null;
}

export function listRows(
  botId: string,
  opts: {
    beforeSeq?: number;
    limit?: number;
    afterRev?: number;
    generation?: number;
    matterId?: string | null;
    includeAllMatters?: boolean;
  } = {},
): { rows: Row[]; generation: number; rev: number; reset: boolean } {
  const b = getBotRow(botId);
  if (!b) return { rows: [], generation: 1, rev: 0, reset: false };
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 200)), 500);
  const scopedMatterId = typeof opts.matterId === 'string' && opts.matterId.trim() ? opts.matterId.trim() : null;
  const matterClause = opts.includeAllMatters ? '' : scopedMatterId ? ' AND matter_id=?' : ' AND matter_id IS NULL';
  const matterArgs = !opts.includeAllMatters && scopedMatterId ? [scopedMatterId] : [];

  if (opts.afterRev !== undefined) {
    if (opts.generation !== undefined && opts.generation !== b.generation) {
      const full = (
        db
          .prepare(`SELECT * FROM rows WHERE bot_id=? AND generation=?${matterClause} ORDER BY seq DESC LIMIT ?`)
          .all(botId, b.generation, ...matterArgs, limit) as any[]
      )
        .reverse()
        .map(toRow);
      return { rows: full, generation: b.generation, rev: b.rev, reset: true };
    }
    const delta = (
      db
        .prepare(`SELECT * FROM rows WHERE bot_id=? AND generation=? AND updated_seq>?${matterClause} ORDER BY seq ASC LIMIT ?`)
        .all(botId, b.generation, opts.afterRev, ...matterArgs, limit) as any[]
    ).map(toRow);
    return { rows: delta, generation: b.generation, rev: b.rev, reset: false };
  }
  const rows = (
    opts.beforeSeq
      ? db
          .prepare(`SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq<?${matterClause} ORDER BY seq DESC LIMIT ?`)
          .all(botId, b.generation, opts.beforeSeq, ...matterArgs, limit)
      : db
          .prepare(`SELECT * FROM rows WHERE bot_id=? AND generation=?${matterClause} ORDER BY seq DESC LIMIT ?`)
          .all(botId, b.generation, ...matterArgs, limit)
  ) as any[];
  return { rows: rows.reverse().map(toRow), generation: b.generation, rev: b.rev, reset: false };
}

export function clearConversation(botId: string) {
  const b = getBotRow(botId);
  if (!b) return;
  db.prepare('UPDATE bots SET generation = generation + 1, next_seq = 1, rev = rev + 1, updated_at=? WHERE id=?').run(now(), botId);
  hub.emit(b.user_id, { type: 'cleared', botId, generation: b.generation + 1 });
}

export interface SearchHit {
  botId: string;
  botName: string;
  generation: number;
  seq: number;
  kind: RowKind;
  snippet: string;
  createdAt: number;
}

/** Escape arbitrary user text into a safe FTS5 prefix/phrase query. */
export function toFtsQuery(raw: string): string | null {
  const terms = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["*^():]/g, '').trim())
    .filter(Boolean)
    .slice(0, 8);
  if (!terms.length) return null;
  return terms.map((t) => `"${t}"*`).join(' AND ');
}

export function searchRows(
  userId: string,
  query: string,
  opts: { botId?: string; limit?: number; matterId?: string | null; includeAllMatters?: boolean } = {},
): SearchHit[] {
  const match = toFtsQuery(query);
  if (!match) return [];
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 30)), 100);
  const scopedMatterId = typeof opts.matterId === 'string' && opts.matterId.trim() ? opts.matterId.trim() : null;
  const matterClause = opts.includeAllMatters ? '' : scopedMatterId ? ' AND r.matter_id = ?' : ' AND r.matter_id IS NULL';
  const botClause = opts.botId ? ' AND r.bot_id = ?' : '';
  const sql = `SELECT r.bot_id, b.name AS bot_name, r.generation, r.seq, r.kind, r.created_at,
                      snippet(rows_fts, 3, '', '', '…', 24) AS snippet
               FROM rows_fts
               JOIN rows r ON r.rowid = rows_fts.rowid
               JOIN bots b ON b.id = r.bot_id
               WHERE rows_fts MATCH ? AND b.user_id = ?${botClause}${matterClause}
               ORDER BY bm25(rows_fts), r.created_at DESC
               LIMIT ?`;
  const params: unknown[] = [match, userId];
  if (opts.botId) params.push(opts.botId);
  if (!opts.includeAllMatters && scopedMatterId) params.push(scopedMatterId);
  params.push(limit);
  const rows = db.prepare(sql).all(...params) as any[];
  return rows.map((r) => ({
    botId: r.bot_id,
    botName: r.bot_name,
    generation: r.generation,
    seq: r.seq,
    kind: r.kind,
    snippet: String(r.snippet ?? '').trim(),
    createdAt: r.created_at,
  }));
}

// ---------- live state ----------

const live = new Map<string, LiveState>();

export function getLive(botId: string): LiveState {
  return live.get(botId) ?? { botId, isRunning: false, activity: null, awaiting: null, startedAt: null };
}

export function setLive(botId: string, patch: Partial<LiveState>) {
  const next = { ...getLive(botId), ...patch, botId };
  live.set(botId, next);
  const b = getBotRow(botId);
  if (b) hub.emit(b.user_id, { type: 'live', state: next });
}

export function deleteLive(botId: string) {
  live.delete(botId);
}

export const allLive = (userId: string) => listBots(userId).map((b) => getLive(b.id));

// ---------- routines / tasks ----------

export function describeCron(expr: string): string {
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [m, h, dom, mon, dow] = p;
  const time = /^\d+$/.test(m) && /^\d+$/.test(h) ? new Date(2000, 0, 1, +h, +m).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : null;
  if (time && dom === '*' && mon === '*' && dow === '*') return `Every day at ${time}`;
  if (time && dom === '*' && mon === '*' && dow === '1-5') return `Weekdays at ${time}`;
  if (time && dom === '*' && mon === '*' && /^[0-6]$/.test(dow)) return `Every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][+dow]} at ${time}`;
  if (m === '0' && h === '*') return 'Every hour';
  if (/^\*\/\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${m.slice(2)} minutes`;
  if (m === '0' && /^\*\/\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') return `Every ${h.slice(2)} hours`;
  return expr;
}

function describeEventSlug(schedule: string) {
  const words = schedule.slice(6).split('_');
  const app = words.shift() ?? '';
  return `When ${app.charAt(0) + app.slice(1).toLowerCase()}: ${words.join(' ').toLowerCase()}`;
}

export function toRoutine(r: any): Routine {
  let nextRunAt: number | null = null;
  try {
    nextRunAt = r.enabled ? new Cron(r.schedule, { timezone: r.timezone, paused: true }).nextRun()?.getTime() ?? null : null;
  } catch { /* invalid cron */ }
  const lifecycleState = (r.lifecycle_state || (r.enabled ? 'active' : 'paused')) as Routine['lifecycleState'];
  return {
    id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone,
    enabled: !!r.enabled, nextRunAt, lastRunAt: r.last_run_at, description: r.schedule.startsWith('event:') ? describeEventSlug(r.schedule) : describeCron(r.schedule),
    lifecycleState,
    dryRunVerifiedAt: typeof r.dry_run_verified_at === 'number' ? r.dry_run_verified_at : null,
    consecutiveFailures: Number(r.consecutive_failures ?? 0) || 0,
    lastError: r.last_error ?? null,
  };
}

export const listRoutines = (botId: string) => (db.prepare('SELECT * FROM routines WHERE bot_id=? ORDER BY created_at').all(botId) as any[]).map(toRoutine);

export const toTask = (r: any): Task => ({
  id: r.id,
  botId: r.bot_id,
  title: r.title,
  state: r.state,
  note: r.note,
  updatedAt: r.updated_at,
  ...(r.matter_id ? { matterId: String(r.matter_id) } : {}),
});
export const listTasks = (
  botId: string,
  opts: { matterId?: string | null; includeAllMatters?: boolean } = {},
) => {
  const scopedMatterId = typeof opts.matterId === 'string' && opts.matterId.trim() ? opts.matterId.trim() : null;
  if (opts.includeAllMatters) {
    return (db.prepare('SELECT * FROM tasks WHERE bot_id=? ORDER BY updated_at DESC').all(botId) as any[]).map(toTask);
  }
  if (scopedMatterId) {
    return (db.prepare('SELECT * FROM tasks WHERE bot_id=? AND matter_id=? ORDER BY updated_at DESC').all(botId, scopedMatterId) as any[]).map(toTask);
  }
  return (db.prepare('SELECT * FROM tasks WHERE bot_id=? AND matter_id IS NULL ORDER BY updated_at DESC').all(botId) as any[]).map(toTask);
};

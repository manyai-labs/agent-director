import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId } from '../lib/ids.js';
import { fenceUntrustedMemory } from '../policy/broker.js';
import type { Memory } from '../types.js';
import type {
  MemoryProvider,
  MemoryRecallHit,
  RoutedMemoryContext,
  SessionStartResult,
  StudioActionType,
  StudioInboxPayload,
} from './types.js';

/**
 * Embedded SQLite MemoryProvider fallback reusing Chief of Staff's canonical `memories` table.
 * Active whenever Ali Memory is unconfigured, warming (503), timed out, or for non-owner users.
 */

function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3);
}

export class SqliteMemoryProvider implements MemoryProvider {
  readonly id = 'sqlite' as const;

  isAvailable(): boolean {
    return true;
  }

  dashboardUrl(): string | null {
    return null;
  }

  async sessionStart(botId: string, matterId?: string | null): Promise<SessionStartResult | null> {
    const cleanMatter = matterId?.trim() || null;
    const recent = (
      cleanMatter
        ? (db.prepare('SELECT text FROM memories WHERE bot_id=? AND matter_id=? ORDER BY created_at DESC LIMIT 6').all(botId, cleanMatter) as { text: string }[])
        : (db.prepare('SELECT text FROM memories WHERE bot_id=? AND matter_id IS NULL ORDER BY created_at DESC LIMIT 6').all(botId) as { text: string }[])
    ).map((r) => `- ${r.text}`);
    if (!recent.length) return null;
    return { projectBrief: recent.join('\n') };
  }

  async routeContext(botId: string, query: string, matterId?: string | null): Promise<RoutedMemoryContext> {
    const cleanMatter = matterId?.trim() || null;
    const all = (
      cleanMatter
        ? db
            .prepare('SELECT id, text, source, created_at FROM memories WHERE bot_id=? AND matter_id=? ORDER BY created_at DESC LIMIT 100')
            .all(botId, cleanMatter)
        : db
            .prepare('SELECT id, text, source, created_at FROM memories WHERE bot_id=? AND matter_id IS NULL ORDER BY created_at DESC LIMIT 100')
            .all(botId)
    ) as { id: string; text: string; source: string; created_at: number }[];

    // Only user-ratified 'chat' memories form the trusted, cacheable prefix.
    // Imported 'blueprint' and auto-'learned' memories stay in fenced untrusted dynamic recall.
    const ratified = all.filter((m) => m.source === 'chat').slice(0, 12);
    const prefix = ratified.length
      ? `## Ratified Memories\n${ratified.map((m) => `- ${m.text}`).join('\n')}`
      : '';
    const cachePrefixSha256 = prefix ? crypto.createHash('sha256').update(prefix).digest('hex') : null;

    // Score remaining memories against query for dynamic tail (strictly within the same matter ethical wall).
    const hits = await this.recall(botId, query, 5, cleanMatter);
    const ratifiedIds = new Set(ratified.map((m) => m.id));
    const extra = hits.filter((h) => !ratifiedIds.has(h.id));
    const dynamic = extra.length
      ? fenceUntrustedMemory(extra.map((h) => `- [${h.id}] ${h.text}`).join('\n'))
      : '';

    return {
      prefix,
      cachePrefixSha256,
      dynamic,
      routedSkills: [],
      usedFallback: true,
      providerId: 'sqlite',
    };
  }

  async recall(botId: string, query: string, limit = 6, matterId?: string | null): Promise<MemoryRecallHit[]> {
    const cleanMatter = matterId?.trim() || null;
    const rows = (
      cleanMatter
        ? db
            .prepare('SELECT id, text, source, created_at FROM memories WHERE bot_id=? AND matter_id=? ORDER BY created_at DESC LIMIT 200')
            .all(botId, cleanMatter)
        : db
            .prepare('SELECT id, text, source, created_at FROM memories WHERE bot_id=? AND matter_id IS NULL ORDER BY created_at DESC LIMIT 200')
            .all(botId)
    ) as { id: string; text: string; source: string; created_at: number }[];
    if (!rows.length) return [];

    const qTokens = new Set(tokenize(query));
    if (!qTokens.size) {
      return rows.slice(0, limit).map((r) => ({ id: r.id, text: r.text, source: r.source, createdAt: r.created_at, score: 0.5 }));
    }

    const scored = rows
      .map((r) => {
        const tokens = tokenize(r.text);
        let overlap = 0;
        for (const t of tokens) if (qTokens.has(t)) overlap++;
        const score = overlap / Math.max(1, qTokens.size);
        return { r, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.r.created_at - a.r.created_at)
      .slice(0, limit);

    return scored.map(({ r, score }) => ({
      id: r.id,
      text: r.text,
      score: Math.round(score * 1000) / 1000,
      source: r.source,
      createdAt: r.created_at,
    }));
  }

  async saveRatified(
    botId: string,
    text: string,
    opts: { source?: 'chat' | 'learned'; id?: string; matterId?: string | null } = {},
  ): Promise<{ ok: boolean; memoryId?: string; error?: string }> {
    const clean = text.trim().slice(0, 4000);
    if (!clean) return { ok: false, error: 'Memory text is empty.' };
    const id = opts.id?.trim() || newId('mem');
    const cleanMatter = opts.matterId?.trim() || null;
    db.prepare('INSERT OR REPLACE INTO memories(id,bot_id,text,created_at,source,matter_id) VALUES (?,?,?,?,?,?)')
      .run(id, botId, clean, now(), opts.source ?? 'chat', cleanMatter);
    return { ok: true, memoryId: id };
  }

  async forgetRatified(botId: string, memoryId: string, matterId?: string | null): Promise<{ ok: boolean; error?: string }> {
    const res =
      matterId !== undefined
        ? matterId
          ? db.prepare('DELETE FROM memories WHERE id=? AND bot_id=? AND matter_id=?').run(memoryId, botId, matterId)
          : db.prepare('DELETE FROM memories WHERE id=? AND bot_id=? AND matter_id IS NULL').run(memoryId, botId)
        : db.prepare('DELETE FROM memories WHERE id=? AND bot_id=?').run(memoryId, botId);
    return { ok: res.changes > 0 };
  }

  async feedback(_botId: string, _memoryId: string, _kind: 'helpful' | 'wrong' | 'outdated'): Promise<{ ok: boolean; error?: string }> {
    return { ok: true };
  }

  async listMemories(botId: string, matterId?: string | null): Promise<Memory[]> {
    const cleanMatter = matterId?.trim() || null;
    const rows = (
      cleanMatter
        ? db
            .prepare('SELECT id, bot_id, text, created_at, source, matter_id FROM memories WHERE bot_id=? AND matter_id=? ORDER BY created_at DESC LIMIT 200')
            .all(botId, cleanMatter)
        : db
            .prepare('SELECT id, bot_id, text, created_at, source, matter_id FROM memories WHERE bot_id=? AND matter_id IS NULL ORDER BY created_at DESC LIMIT 200')
            .all(botId)
    ) as any[];
    return rows.map((r) => ({
      id: r.id,
      botId: r.bot_id,
      text: r.text,
      createdAt: r.created_at,
      source: r.source === 'learned' ? 'learned' : 'chat',
      ...(r.matter_id ? { matterId: String(r.matter_id) } : {}),
    }));
  }

  async studioInbox(): Promise<StudioInboxPayload> {
    return {
      available: false,
      dashboardUrl: null,
      beliefs: [],
      contradictions: [],
      skillDrafts: [],
      morningDigest: null,
      counts: { total: 0, beliefs: 0, contradictions: 0, skillDrafts: 0 },
    };
  }

  async studioAction(action: StudioActionType, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (action === 'resolve_contradiction') {
      const compartment = typeof payload.compartment === 'string' && payload.compartment.trim() ? payload.compartment.trim() : 'engineering';
      const resolution = typeof payload.resolution === 'string' && payload.resolution.trim() ? payload.resolution.trim() : 'resolved';
      void compartment;
      void resolution;
    }
    throw new Error('Ali Memory Studio is not configured.');
  }
}

function readLegacyHermesMemories(botId: string): { text: string; createdAt: number; source: 'chat' | 'learned' }[] {
  const bot = db.prepare('SELECT engine FROM bots WHERE id=?').get(botId) as { engine?: string } | undefined;
  const home =
    bot?.engine === 'primary'
      ? env.hermesHome
      : bot?.engine === 'managed'
        ? path.join(env.enginesDir, botId)
        : null;
  if (!home) return [];

  const files = [
    { file: 'MEMORY.md', source: 'learned' as const },
    { file: 'USER.md', source: 'chat' as const },
  ];
  const out: { text: string; createdAt: number; source: 'chat' | 'learned' }[] = [];
  for (const f of files) {
    try {
      const full = path.join(home, 'memories', f.file);
      const raw = fs.readFileSync(full, 'utf8');
      const mtime = Math.round(fs.statSync(full).mtimeMs);
      for (const entry of raw.split('\n§\n').map((e) => e.trim()).filter(Boolean)) {
        out.push({ text: entry, createdAt: mtime, source: f.source });
      }
    } catch {
      // ignore missing legacy Hermes files
    }
  }
  return out;
}

export function hasLegacyHermesMemories(botId: string): boolean {
  return readLegacyHermesMemories(botId).length > 0;
}

/**
 * One-time helper migrating legacy Hermes `MEMORY.md` / `USER.md` entries into SQLite `memories`,
 * deduplicating by exact text so repeated runs are idempotent.
 */
export function importHermesMemoriesToSqlite(botId: string): { imported: number; skipped: number } {
  const legacy = readLegacyHermesMemories(botId);
  if (!legacy.length) return { imported: 0, skipped: 0 };
  const existing = new Set(
    (db.prepare('SELECT text FROM memories WHERE bot_id=?').all(botId) as { text: string }[]).map((r) => r.text.trim()),
  );
  let imported = 0;
  let skipped = 0;
  const insert = db.prepare('INSERT INTO memories(id,bot_id,text,created_at,source) VALUES (?,?,?,?,?)');
  db.transaction(() => {
    for (const m of legacy) {
      const clean = m.text.trim();
      if (!clean || existing.has(clean)) { skipped++; continue; }
      existing.add(clean);
      insert.run(newId('mem'), botId, clean.slice(0, 4000), m.createdAt || now(), m.source ?? 'learned');
      imported++;
    }
  })();
  return { imported, skipped };
}

export const sqliteMemory = new SqliteMemoryProvider();

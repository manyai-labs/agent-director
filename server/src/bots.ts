import { db, now } from './db.js';
import { env } from './env.js';
import { assignEngine, provisionEngine } from './engine.js';
import { hub } from './lib/hub.js';
import { newId } from './lib/ids.js';
import { getBot } from './store.js';
import type { AvatarColor, AvatarShape, Bot } from './types.js';

export const SHAPES: AvatarShape[] = [
  'blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder',
  'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop',
  'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star',
];

export const COLORS: AvatarColor[] = [
  'black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray',
];

export function hashPick<T>(id: string, list: T[]): T {
  let h = 0x811c9dc5;
  for (const ch of id) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return list[h % list.length];
}

/** Thrown for things the user can fix; the message is shown to them. */
export class UserError extends Error {}

export const agentCount = (userId?: string) =>
  userId
    ? ((db.prepare("SELECT COUNT(*) n FROM bots WHERE user_id=? AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0").get(userId) as any).n as number)
    : ((db.prepare("SELECT COUNT(*) n FROM bots WHERE COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0").get() as any).n as number);

export interface CreateBotInput {
  name: string;
  label?: string;
  description?: string;
  instructions?: string;
  avatarShape?: string;
  avatarColor?: string;
  computeTier?: 'headless' | 'browser' | 'desktop';
  isPrimary?: boolean;
  allowedToolkits?: string[] | null;
  maxDailySpendUsd?: number | null;
  maxMonthlySpendUsd?: number | null;
  egressAllowlist?: string[] | null;
  sourceCatalogSlug?: string | null;
  sourceCatalogVersion?: string | null;
}

export function insertBotRow(userId: string, b: CreateBotInput) {
  if (agentCount() >= env.maxBots) {
    throw new UserError(`The team is full: the computer has room for ${env.maxBots} bots. Remove one to add another.`);
  }
  const id = newId('bot');
  const shape = SHAPES.includes(b.avatarShape as AvatarShape) ? b.avatarShape : hashPick(id, SHAPES.slice(0, 13));
  const color = COLORS.includes(b.avatarColor as AvatarColor)
    ? b.avatarColor
    : hashPick(id, COLORS.filter((c) => c !== 'black'));
  const tier = b.computeTier ?? 'headless';
  db.prepare(
    `INSERT INTO bots(
       id,user_id,name,label,description,instructions,avatar_shape,avatar_color,is_primary,compute_tier,
       allowed_toolkits_json,max_daily_spend_usd,max_monthly_spend_usd,egress_allowlist_json,
       source_catalog_slug,source_catalog_version,created_at,updated_at
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    userId,
    b.name.trim().slice(0, 60) || 'New Bot',
    (b.label ?? '').trim().slice(0, 80),
    (b.description ?? '').trim().slice(0, 1000),
    (b.instructions ?? '').slice(0, 20_000),
    shape,
    color,
    b.isPrimary ? 1 : 0,
    tier,
    b.allowedToolkits ? JSON.stringify(b.allowedToolkits) : null,
    b.maxDailySpendUsd ?? null,
    b.maxMonthlySpendUsd ?? null,
    b.egressAllowlist ? JSON.stringify(b.egressAllowlist) : null,
    b.sourceCatalogSlug ?? null,
    b.sourceCatalogVersion ?? null,
    now(),
    now(),
  );
  const kind = assignEngine(id);
  return { id, kind };
}

export function createBot(userId: string, b: CreateBotInput): Bot {
  const { id, kind } = db.transaction(() => insertBotRow(userId, b))();
  if (kind === 'managed') provisionEngine(id);
  hub.emit(userId, { type: 'roster' });
  return getBot(id)!;
}

/**
 * Generalized per-bot & per-user viewer tracking and container idle hibernation watcher.
 * Automatically sleeps idle Tier 2 (browser) and Tier 3 (desktop) Docker containers after IDLE_SUSPEND_MIN
 * when no turn is running and no viewer is attached.
 */

import { db } from './db.js';
import { compatEnv, env } from './env.js';
import { getRuntimeSettings } from './runtime-settings.js';

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export const idleConfig = {
  idleMin: num(process.env.IDLE_SUSPEND_MIN ?? compatEnv('IDLE_SUSPEND_MIN'), 20),
  sweepSec: num(compatEnv('IDLE_SWEEP_SEC'), 60),
  dryRun: compatEnv('IDLE_DRY_RUN') === '1',
};

// ---------- viewer tracking (called from vnc.ts and compute/docker.ts) ----------

const userViewers = new Map<string, number>();
const botViewers = new Map<string, number>();
const lastBusy = new Map<string, number>();

export function viewerOpened(userId: string, botId?: string) {
  userViewers.set(userId, (userViewers.get(userId) ?? 0) + 1);
  lastBusy.set(userId, Date.now());
  if (botId) {
    botViewers.set(botId, (botViewers.get(botId) ?? 0) + 1);
    lastBusy.set(botId, Date.now());
  }
}

export function viewerClosed(userId: string, botId?: string) {
  const n = Math.max(0, (userViewers.get(userId) ?? 1) - 1);
  if (n) userViewers.set(userId, n); else userViewers.delete(userId);
  lastBusy.set(userId, Date.now());
  if (botId) {
    const bn = Math.max(0, (botViewers.get(botId) ?? 1) - 1);
    if (bn) botViewers.set(botId, bn); else botViewers.delete(botId);
    lastBusy.set(botId, Date.now());
  }
}

export const viewerCount = (userId: string) => userViewers.get(userId) ?? 0;
export const botViewerCount = (botId: string) => botViewers.get(botId) ?? 0;

// ---------- decision logic (pure, unit-testable, generalized by targetId = botId | userId) ----------

export interface IdleDeps {
  now(): number;
  /** Sandboxes / computers we might suspend (targetId = botId for Docker, userId for legacy). */
  targets(): { targetId: string; status: string }[];
  anyTurnRunning(targetId: string): boolean;
  viewers(targetId: string): number;
  lastActivity(targetId: string): number;
  suspend(targetId: string): Promise<void>;
  log(msg: string): void;
}

export type IdleDecision =
  | { action: 'busy'; reason: string }
  | { action: 'wait'; idleMs: number }
  | { action: 'suspend'; idleMs: number };

export function createIdleWatcher(deps: IdleDeps, opts: { idleMs: number | (() => number); dryRun?: boolean }) {
  const startedAt = deps.now();
  const busyAt = new Map<string, number>();
  const announced = new Set<string>();
  const inFlight = new Set<string>();

  function decide(targetId: string): IdleDecision {
    const turns = deps.anyTurnRunning(targetId);
    const v = deps.viewers(targetId);
    if (turns || v > 0) {
      busyAt.set(targetId, deps.now());
      announced.delete(targetId);
      return { action: 'busy', reason: turns ? 'turn running' : `${v} viewer(s)` };
    }
    const last = Math.max(busyAt.get(targetId) ?? startedAt, lastBusy.get(targetId) ?? 0, deps.lastActivity(targetId));
    const idleMs = deps.now() - last;
    const thresholdMs = typeof opts.idleMs === 'function' ? opts.idleMs() : opts.idleMs;
    return idleMs >= thresholdMs ? { action: 'suspend', idleMs } : { action: 'wait', idleMs };
  }

  async function sweep(): Promise<Record<string, IdleDecision>> {
    const out: Record<string, IdleDecision> = {};
    for (const c of deps.targets()) {
      if (c.status !== 'running' || inFlight.has(c.targetId)) continue;
      const d = decide(c.targetId);
      out[c.targetId] = d;
      if (d.action !== 'suspend') continue;
      const mins = Math.round(d.idleMs / 6000) / 10;
      if (opts.dryRun) {
        if (!announced.has(c.targetId)) deps.log(`[idle] (dry run) would sleep sandbox=${c.targetId} after ${mins} min idle`);
        announced.add(c.targetId);
        continue;
      }
      inFlight.add(c.targetId);
      deps.log(`[idle] sleeping sandbox=${c.targetId}: no turns or viewers for ${mins} min`);
      try {
        await deps.suspend(c.targetId);
      } catch (e: any) {
        deps.log(`[idle] sleep failed for sandbox=${c.targetId}: ${e?.message ?? e}`);
        busyAt.set(c.targetId, deps.now());
      } finally {
        inFlight.delete(c.targetId);
      }
    }
    return out;
  }

  return { decide, sweep };
}

// ---------- production wiring ----------

export function startIdleWatcher(opts?: {
  isBotBusy?: (botId: string) => boolean;
  sleepBot?: (botId: string) => Promise<void>;
}) {
  if ((env.computeProvider !== 'docker' && env.computeProvider !== 'e2b') || !opts?.sleepBot) {
    console.log(`[idle] idle container hibernation inactive (computeProvider=${env.computeProvider})`);
    return { watcher: null, stop: () => {} };
  }
  const watcher = createIdleWatcher(
    {
      now: () => Date.now(),
      targets: () =>
        (db.prepare("SELECT bot_id, status FROM sandboxes WHERE provider IN ('docker','e2b') AND status='running'").all() as any[]).map((r) => ({
          targetId: r.bot_id as string,
          status: r.status as string,
        })),
      anyTurnRunning: (botId) => opts.isBotBusy?.(botId) ?? false,
      viewers: (botId) => botViewerCount(botId),
      lastActivity: (botId) => {
        const s = db.prepare('SELECT last_used_at FROM sandboxes WHERE bot_id=?').get(botId) as any;
        const r = db.prepare('SELECT MAX(created_at) t FROM rows WHERE bot_id=?').get(botId) as any;
        return Math.max(Number(s?.last_used_at ?? 0), Number(r?.t ?? 0));
      },
      suspend: opts.sleepBot,
      log: (m) => console.log(m),
    },
    { idleMs: () => getRuntimeSettings().idleSuspendMin * 60_000, dryRun: idleConfig.dryRun },
  );

  const timer = setInterval(() => {
    void watcher.sweep().catch((e) => console.warn('[idle] sweep error:', (e as Error).message));
  }, Math.max(10, idleConfig.sweepSec) * 1000);
  timer.unref();
  console.log(`[idle] Docker container hibernation active (${getRuntimeSettings().idleSuspendMin} min idle window)`);
  return { watcher, stop: () => clearInterval(timer) };
}

import fs from 'node:fs/promises';
import { db } from './db.js';
import { env } from './env.js';
import { getRuntimeSettings } from './runtime-settings.js';
import { hub } from './lib/hub.js';
import { workspaceDirFor } from './compute/docker.js';
import type { ComputerState } from './types.js';

/**
 * Compute/Screen state manager for v2 `docker` and `e2b` sandboxes.
 * Legacy Orgo shared-computer leasing has been retired.
 */

export const MAX_SCREENS = 4;

export interface BotScreen { computerId: string; screenId: string; width?: number; height?: number }

export function cdpPortFor(screenId?: string | null): number {
  if (!screenId || screenId === 'default') return 9222;
  const n = Number(screenId.replace(/^screen-/, ''));
  return Number.isFinite(n) && n >= 100 ? 9223 + (n - 100) : 9223;
}

export function computerState(userId: string): ComputerState {
  if (env.computeProvider === 'docker' || env.computeProvider === 'e2b') {
    const sandboxes = db
      .prepare('SELECT bot_id, external_id, tier, status, width, height FROM sandboxes WHERE user_id=?')
      .all(userId) as any[];
    const anyRunning = sandboxes.some((s) => s.status === 'running');
    return {
      status: anyRunning ? 'running' : 'stopped',
      orgoId: null,
      error: null,
      provider: env.computeProvider,
      screens: sandboxes.map((s) => ({
        botId: s.bot_id as string,
        screenId: String(s.external_id ?? s.bot_id),
        tier: s.tier as 'browser' | 'desktop',
        status: s.status as string,
        ...(s.width && s.height ? { width: s.width as number, height: s.height as number } : { width: 1280, height: 800 }),
      })),
      maxScreens: getRuntimeSettings().maxActiveContainers,
    };
  }

  return {
    status: 'absent',
    orgoId: null,
    error: null,
    provider: 'headless',
    screens: [],
    maxScreens: 0,
  };
}

/** @deprecated Legacy Orgo computer wake has been retired; use Docker/E2B via `activeComputeProvider()`. */
export async function ensureComputer(_userId: string): Promise<string> {
  throw new Error('Legacy Orgo computer adapter has been retired. Use COMPUTE_PROVIDER=docker or e2b.');
}

/** @deprecated Legacy Orgo screen leasing has been retired. */
export async function screenFor(_userId: string, _botId: string): Promise<BotScreen> {
  throw new Error('Legacy Orgo computer adapter has been retired. Use COMPUTE_PROVIDER=docker or e2b.');
}

/** @deprecated Legacy Orgo screen leasing has been retired. */
export async function readyScreen(userId: string, botId: string): Promise<BotScreen> {
  return screenFor(userId, botId);
}

export function cdpUrlFor(_botId: string, screenId: string): string {
  if (env.primaryCdpUrl) return env.primaryCdpUrl;
  return `http://127.0.0.1:${cdpPortFor(screenId)}`;
}

/** @deprecated No-op in v2; retained for legacy `agent/loop.ts` gated path. */
export async function screenForWork(_userId: string, _botId: string): Promise<void> {}

/** @deprecated No-op in v2; retained for compatibility. */
export async function resetBotScreen(_userId: string, _botId: string): Promise<void> {}

export async function releaseScreen(botId: string): Promise<void> {
  const mine = db.prepare('SELECT user_id FROM screens WHERE bot_id=?').get(botId) as any;
  if (mine) {
    db.prepare('DELETE FROM screens WHERE bot_id=?').run(botId);
    hub.emit(mine.user_id, { type: 'computer', state: computerState(mine.user_id) });
  }
  const sbx = db.prepare('SELECT user_id FROM sandboxes WHERE bot_id=?').get(botId) as any;
  if (sbx) {
    db.prepare('DELETE FROM sandboxes WHERE bot_id=?').run(botId);
    hub.emit(sbx.user_id, { type: 'computer', state: computerState(sbx.user_id) });
  }
}

export async function forgetBotFiles(botId: string): Promise<void> {
  if (!/^bot_[\w-]+$/.test(botId)) return;
  try { await fs.rm(workspaceDirFor(botId), { recursive: true, force: true }); } catch { /* ignore */ }
}

export async function suspendComputer(_userId: string, _reason = 'manual'): Promise<void> {}

export async function refreshComputer(userId: string): Promise<ComputerState> {
  return computerState(userId);
}

import { db, now } from '../db.js';
import { env } from '../env.js';
import { getE2bApiKey, getRuntimeSettings } from '../runtime-settings.js';
import { ssrfSafeFetch } from '../lib/vault.js';
import { workspaceDirFor } from './docker.js';
import type { ComputeProvider, ComputeTier, SandboxHandle } from './types.js';

export { getE2bApiKey };

/**
 * Phase 3 Moonshot — Optional Cloud Sandbox Driver (`E2BDesktopProvider`):
 * Implements `ComputeProvider` over E2B's REST API (`env.e2bBaseUrl` + `E2B_API_KEY`)
 * with zero extra npm dependencies and SSRF-validated outbound calls.
 */

export function hasE2b(): boolean {
  return Boolean(getE2bApiKey());
}

/**
 * Safely encode an argv array for E2B's shell command endpoint:
 * - Unwraps `['bash', '-lc', script]` / `['sh', '-c', script]` directly so multi-word quoted scripts
 *   are not double-wrapped or word-split.
 * - POSIX single-quotes every element of any other argv vector.
 */
export function formatE2bShellCommand(cmd: string[]): string {
  if (
    cmd.length === 3 &&
    (cmd[0] === 'bash' || cmd[0] === 'sh' || cmd[0] === '/bin/bash' || cmd[0] === '/bin/sh') &&
    (cmd[1] === '-c' || cmd[1] === '-lc')
  ) {
    return cmd[2];
  }
  return cmd
    .map((arg) => (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`))
    .join(' ');
}

const E2B_SANDBOX_TTL_MS = 1800 * 1000;
const E2B_TTL_MARGIN_MS = 60_000;

export class E2BDesktopProvider implements ComputeProvider {
  readonly id = 'e2b' as const;

  private headers(): Record<string, string> {
    const key = getE2bApiKey();
    if (!key) throw new Error('E2B_API_KEY is not configured.');
    return {
      'Content-Type': 'application/json',
      'X-API-Key': key,
    };
  }

  private async request<T>(method: string, routePath: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    const url = `${env.e2bBaseUrl}${routePath}`;
    const res = await ssrfSafeFetch(url, {
      method,
      headers: this.headers(),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`E2B ${method} ${routePath} failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  async acquire(botId: string, userId: string, tier: Exclude<ComputeTier, 'headless'>): Promise<SandboxHandle> {
    const workspaceDir = workspaceDirFor(botId);
    const existing = db.prepare("SELECT * FROM sandboxes WHERE bot_id=? AND provider='e2b'").get(botId) as any;
    const stillFresh = existing?.last_used_at && (now() - Number(existing.last_used_at) < E2B_SANDBOX_TTL_MS - E2B_TTL_MARGIN_MS);
    if (existing?.external_id && existing.status === 'running' && existing.tier === tier && stillFresh) {
      db.prepare('UPDATE sandboxes SET last_used_at=? WHERE bot_id=?').run(now(), botId);
      return {
        botId,
        tier,
        externalId: existing.external_id,
        workspaceDir,
      };
    }
    if (existing?.external_id && existing.status === 'running') {
      await this.request('DELETE', `/sandboxes/${encodeURIComponent(existing.external_id)}`).catch(() => {});
      db.prepare("UPDATE sandboxes SET status='sleeping' WHERE bot_id=?").run(botId);
    }

    const maxContainers = getRuntimeSettings().maxActiveContainers;
    const activeCount = (db
      .prepare("SELECT COUNT(*) AS n FROM sandboxes WHERE provider='e2b' AND status='running' AND bot_id<>?")
      .get(botId) as { n: number })?.n ?? 0;
    if (activeCount >= maxContainers) {
      throw new Error(`Maximum active cloud sandboxes reached (${maxContainers}). Sleep another bot's sandbox first.`);
    }

    const templateID = tier === 'browser' ? (process.env.E2B_BROWSER_TEMPLATE || env.e2bTemplate) : env.e2bTemplate;
    const created = await this.request<{ sandboxID?: string; sandboxId?: string; id?: string }>('POST', '/sandboxes', {
      templateID,
      metadata: { botId, tier },
      timeout: 1800,
    });
    const sandboxId = created.sandboxID ?? created.sandboxId ?? created.id;
    if (!sandboxId) throw new Error('E2B create sandbox response missing sandboxID');

    db.prepare(
      `INSERT INTO sandboxes(bot_id,user_id,provider,tier,external_id,status,width,height,last_used_at)
       VALUES (?,?,'e2b',?,?,'running',1280,800,?)
       ON CONFLICT(bot_id) DO UPDATE SET
         provider='e2b', tier=excluded.tier, external_id=excluded.external_id,
         status='running', last_used_at=excluded.last_used_at`,
    ).run(botId, userId, tier, sandboxId, now());

    return {
      botId,
      tier,
      externalId: sandboxId,
      workspaceDir,
    };
  }

  async execShell(
    botId: string,
    cmd: string[],
    opts: { timeoutMs: number; cwd?: string },
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const row = db.prepare("SELECT external_id, user_id, tier FROM sandboxes WHERE bot_id=? AND provider='e2b'").get(botId) as any;
    if (!row?.external_id) throw new Error('No running E2B sandbox for this bot.');
    const runCmd = (externalId: string) =>
      this.request<{ exitCode?: number; stdout?: string; stderr?: string }>(
        'POST',
        `/sandboxes/${encodeURIComponent(externalId)}/commands`,
        { cmd: formatE2bShellCommand(cmd), cwd: opts.cwd ?? '/workspace', timeoutMs: opts.timeoutMs },
        opts.timeoutMs + 5000,
      );
    let res: { exitCode?: number; stdout?: string; stderr?: string };
    try {
      res = await runCmd(row.external_id);
    } catch (e: any) {
      if (String(e?.message ?? '').includes('(404)')) {
        db.prepare("UPDATE sandboxes SET status='sleeping' WHERE bot_id=?").run(botId);
        const recreated = await this.acquire(botId, row.user_id, (row.tier === 'desktop' ? 'desktop' : 'browser'));
        res = await runCmd(recreated.externalId);
      } else {
        throw e;
      }
    }
    db.prepare('UPDATE sandboxes SET last_used_at=? WHERE bot_id=?').run(now(), botId);
    return {
      exitCode: Number(res.exitCode ?? 0),
      stdout: String(res.stdout ?? ''),
      stderr: String(res.stderr ?? ''),
    };
  }

  async screenshot(botId: string): Promise<Buffer> {
    const row = db.prepare("SELECT external_id FROM sandboxes WHERE bot_id=? AND provider='e2b'").get(botId) as any;
    if (!row?.external_id) throw new Error('No running E2B sandbox for this bot.');
    const res = await this.request<{ image?: string; data?: string }>(
      'GET',
      `/sandboxes/${encodeURIComponent(row.external_id)}/screenshot`,
    );
    const b64 = res.image ?? res.data ?? '';
    return Buffer.from(b64, 'base64');
  }

  async sleep(botId: string): Promise<void> {
    const row = db.prepare("SELECT external_id FROM sandboxes WHERE bot_id=? AND provider='e2b'").get(botId) as any;
    if (!row?.external_id) return;
    await this.request('POST', `/sandboxes/${encodeURIComponent(row.external_id)}/pause`).catch(() =>
      this.request('DELETE', `/sandboxes/${encodeURIComponent(row.external_id)}`).catch(() => {}),
    );
    db.prepare("UPDATE sandboxes SET status='sleeping' WHERE bot_id=?").run(botId);
  }

  async destroy(botId: string): Promise<void> {
    const row = db.prepare("SELECT external_id FROM sandboxes WHERE bot_id=? AND provider='e2b'").get(botId) as any;
    if (row?.external_id) {
      await this.request('DELETE', `/sandboxes/${encodeURIComponent(row.external_id)}`).catch(() => {});
    }
    db.prepare('DELETE FROM sandboxes WHERE bot_id=?').run(botId);
  }

  async status(botId: string): Promise<'absent' | 'sleeping' | 'running'> {
    const row = db.prepare("SELECT status, last_used_at FROM sandboxes WHERE bot_id=? AND provider='e2b'").get(botId) as any;
    if (!row) return 'absent';
    if (row.status === 'running' && row.last_used_at && now() - Number(row.last_used_at) >= E2B_SANDBOX_TTL_MS) {
      db.prepare("UPDATE sandboxes SET status='sleeping' WHERE bot_id=?").run(botId);
      return 'sleeping';
    }
    return row.status === 'running' ? 'running' : 'sleeping';
  }
}

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { getRuntimeSettings } from '../runtime-settings.js';
import { isSameOriginRequest, userFromCookieHeader } from '../lib/auth.js';
import { getBotRow } from '../store.js';
import { viewerClosed, viewerOpened } from '../idle.js';
import { noteControlHandback, noteControlTaken } from '../runtime/run-engine.js';
import {
  appendCdpEvent,
  getActiveCdpRecordingForBot,
  getCdpRecording,
  startCdpRecording,
  stopCdpRecording,
} from './demo-recorder.js';
import { closeEgressProxy, ensureEgressProxy } from './egress-proxy.js';
import type { ComputeProvider, ComputeTier, SandboxHandle } from './types.js';

/**
 * 3-Tier Rootless Docker ComputeProvider (`docker/bot-browser` Tier 2 CDP + `docker/bot-desktop` Tier 3 X11).
 *
 * Security Invariants:
 * - Refuses to run against root `/var/run/docker.sock` unless explicit `ALLOW_ROOT_DOCKER_SOCKET=1`.
 * - Enforces `--shm-size=512m`, `--memory=768m|1.5g`, `--cpus=1`, `--pids-limit=1024`,
 *   `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--security-opt=seccomp=docker/chromium-seccomp.json`.
 * - Dedicated Docker bridge network `bothq-isolated` with `com.docker.network.bridge.enable_icc=false`
 *   and egress firewall blocking RFC1918, cloud IMDS (`169.254.169.254`), and host gateway.
 * - `execShell` ALWAYS runs as `shelluser` (10002), isolated from `chromeuser` (10001)'s `/data/profile`,
 *   `/sockets` (`02770` + host GID), Xvfb MIT-MAGIC-COOKIE-1, and VNC auth.
 * - Tier 2 -> Tier 3 escalation stops Tier 2 cleanly first (releasing Chromium `SingletonLock`).
 * - Prunes Chromium `Cache/` and `Code Cache/` and cleans stale sockets on `sleep()`.
 */

export const ISOLATED_NETWORK = 'bothq-isolated';
export const ISOLATED_BRIDGE = 'br-bothq';
export const IMAGE_BROWSER = process.env.BOTHQ_BROWSER_IMAGE ?? 'bothq-bot-browser:latest';
export const IMAGE_DESKTOP = process.env.BOTHQ_DESKTOP_IMAGE ?? 'bothq-bot-desktop:latest';

export const EGRESS_BLOCKED_CIDRS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '100.64.0.0/10',
  '127.0.0.0/8',
] as const;

export const EGRESS_BLOCKED_CIDRS_V6 = [
  '::1/128',
  'fc00::/7',
  'fe80::/10',
  '::ffff:0:0/96',
] as const;

const REPO_ROOT = path.resolve(new URL('.', import.meta.url).pathname, '../../..');
const SECCOMP_PATH = path.join(REPO_ROOT, 'docker', 'chromium-seccomp.json');

export function resolveDockerHost(): string {
  if (env.dockerHost) return env.dockerHost;
  const uid = process.getuid?.() ?? 1000;
  return `unix:///run/user/${uid}/docker.sock`;
}

export function isRootlessDockerHost(dockerHost = resolveDockerHost()): boolean {
  const normalized = dockerHost.trim().toLowerCase();
  return normalized.includes('/run/user/');
}

export function assertRootlessDockerAllowed(dockerHost = resolveDockerHost(), allowRoot = env.allowRootDockerSocket) {
  const normalized = dockerHost.trim().toLowerCase();
  const isRootSock = normalized === 'unix:///var/run/docker.sock' || normalized === '/var/run/docker.sock';
  if (isRootSock && !allowRoot) {
    throw new Error(
      'Refusing to connect DockerComputeProvider to root /var/run/docker.sock. Configure rootless Docker (DOCKER_HOST=unix:///run/user/$UID/docker.sock) or set ALLOW_ROOT_DOCKER_SOCKET=1 explicitly.',
    );
  }
  if (isRootSock && allowRoot) {
    console.warn('[compute:docker] WARNING: running with ALLOW_ROOT_DOCKER_SOCKET=1 against /var/run/docker.sock.');
  }
}

export function containerNameFor(botId: string): string {
  const safe = botId.replace(/[^a-zA-Z0-9_.-]/g, '_');
  return `bothq-sbx-${safe}`;
}

export function workspaceDirFor(botId: string): string {
  const safe = botId.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const filesRoot = path.join(env.dataDir, 'files');
  fs.mkdirSync(filesRoot, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(filesRoot, 0o700); } catch { /* ignore */ }
  const dir = path.join(filesRoot, safe);
  fs.mkdirSync(dir, { recursive: true, mode: 0o777 });
  // Ensure shelluser (10002) can write /workspace inside container while host filesRoot remains 0700.
  try { fs.chmodSync(dir, 0o777); } catch { /* ignore */ }
  return dir;
}

export function socketDirFor(botId: string): string {
  const safe = botId.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const socketRoot = path.join(env.dataDir, 'sockets');
  fs.mkdirSync(socketRoot, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(socketRoot, 0o700); } catch { /* ignore */ }
  const dir = path.join(socketRoot, safe);
  fs.mkdirSync(dir, { recursive: true, mode: 0o2770 });
  // Setgid 2770 lets chromeuser (via --user 10001:<hostGid>) + host Node share 0660 sockets while excluding shelluser (10002).
  try { fs.chmodSync(dir, 0o2770); } catch { /* ignore */ }
  return dir;
}

export function buildDockerRunArgs(opts: {
  botId: string;
  tier: Exclude<ComputeTier, 'headless'>;
  workspaceDir: string;
  socketDir: string;
  seccompPath?: string;
  dockerHost?: string;
}): string[] {
  const name = containerNameFor(opts.botId);
  const profileVol = `bothq-profile-${opts.botId.replace(/[^a-zA-Z0-9_.-]/g, '_')}`;
  const mem = opts.tier === 'desktop' ? '1.5g' : '768m';
  const image = opts.tier === 'desktop' ? IMAGE_DESKTOP : IMAGE_BROWSER;
  const seccomp = opts.seccompPath ?? SECCOMP_PATH;
  const dockerHost = opts.dockerHost ?? resolveDockerHost();
  const hostGidInContainer = isRootlessDockerHost(dockerHost) ? 0 : (process.getgid?.() ?? 1000);

  const args = [
    'run',
    '-d',
    '--rm',
    '--name', name,
    '--network', ISOLATED_NETWORK,
    '--shm-size=512m',
    `--memory=${mem}`,
    '--cpus=1',
    '--pids-limit=1024',
    '--cap-drop=ALL',
    '--user', `10001:${hostGidInContainer}`,
    '--security-opt=no-new-privileges',
  ];
  if (fs.existsSync(seccomp)) {
    args.push(`--security-opt=seccomp=${seccomp}`);
  }
  args.push(
    '-v', `${opts.workspaceDir}:/workspace:rw`,
    '-v', `${profileVol}:/data/profile:rw`,
    '-v', `${opts.socketDir}:/sockets:rw`,
    '--label', `bothq.bot=${opts.botId}`,
    '--label', `bothq.tier=${opts.tier}`,
    image,
  );
  return args;
}

export function buildShellRunArgs(opts: {
  botId: string;
  workspaceDir: string;
  cwd: string;
  cmd: string[];
  containerName?: string;
  seccompPath?: string;
}): string[] {
  const [entry, ...rest] = opts.cmd.length ? opts.cmd : ['sh'];
  // Shell sidecars do not run Chromium and must NOT inherit chromium-seccomp.json's unshare/setns/chroot allowances.
  // Use Docker's default strict seccomp profile unless an explicit custom seccompPath is provided.
  const seccomp = opts.seccompPath;
  const args = [
    'run',
    '--rm',
  ];
  if (opts.containerName) {
    args.push('--name', opts.containerName);
  }
  args.push(
    '--user', 'shelluser',
    '--network', 'none',
    '--memory=512m',
    '--cpus=1',
    '--pids-limit=256',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
  );
  if (seccomp && fs.existsSync(seccomp)) {
    args.push(`--security-opt=seccomp=${seccomp}`);
  }
  args.push(
    '-v', `${opts.workspaceDir}:/workspace:rw`,
    '-w', opts.cwd || '/workspace',
    '--label', `bothq.shell=${opts.botId}`,
    '--entrypoint', entry,
    IMAGE_BROWSER,
    ...rest,
  );
  return args;
}

export function buildEgressFirewallRules(
  bridgeName: string,
  gatewayIp?: string,
): { chain: 'DOCKER-USER' | 'INPUT'; family: 4 | 6; rule: string[] }[] {
  const rules: { chain: 'DOCKER-USER' | 'INPUT'; family: 4 | 6; rule: string[] }[] = [
    ...EGRESS_BLOCKED_CIDRS.map((cidr) => ({
      chain: 'DOCKER-USER' as const,
      family: 4 as const,
      rule: ['-i', bridgeName, '-d', cidr, '-j', 'DROP'],
    })),
    ...EGRESS_BLOCKED_CIDRS_V6.map((cidr) => ({
      chain: 'DOCKER-USER' as const,
      family: 6 as const,
      rule: ['-i', bridgeName, '-d', cidr, '-j', 'DROP'],
    })),
  ];
  if (gatewayIp && /^\d{1,3}(\.\d{1,3}){3}$/.test(gatewayIp)) {
    rules.push({
      chain: 'INPUT',
      family: 4,
      rule: ['-i', bridgeName, '-d', gatewayIp, '-j', 'DROP'],
    });
  }
  return rules;
}

function runIptables(args: string[]): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile('iptables', args, { timeout: 5000 }, (err, _stdout, stderr) => {
      const exitCode = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
      resolve({ exitCode, stderr: String(stderr ?? '') });
    });
  });
}

export type DockerExecFn = (args: string[], timeoutMs: number, dockerHost: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

function defaultDockerExec(args: string[], timeoutMs: number, dockerHost: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'docker',
      args,
      {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: process.env.HOME ?? '',
          DOCKER_HOST: dockerHost,
        },
      },
      (err, stdout, stderr) => {
        const exitCode = err ? (typeof (err as any).code === 'number' ? (err as any).code : 1) : 0;
        resolve({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

/** Query Chromium CDP `/json/list` over a host Unix socket. */
export function cdpHttpRequest(socketPath: string, reqPath: string, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: reqPath, method: 'GET', timeout: timeoutMs }, (res) => {
      let raw = '';
      res.on('data', (d) => { raw += d; });
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); } catch { reject(new Error(`Invalid CDP JSON from ${reqPath}`)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('CDP request timed out')); });
    req.end();
  });
}

export class DockerComputeProvider implements ComputeProvider {
  readonly id = 'docker' as const;
  private readonly dockerHost: string;
  private readonly allowRoot: boolean;
  private readonly execDocker: DockerExecFn;
  private readonly hasCustomExec: boolean;
  private networkReady = false;
  private firewallWarned = false;
  private botLocks = new Map<string, Promise<unknown>>();
  private limitLock: Promise<unknown> = Promise.resolve();

  private withBotLock<T>(botId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.botLocks.get(botId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(() => {}, () => {});
    this.botLocks.set(botId, tail);
    tail.finally(() => {
      if (this.botLocks.get(botId) === tail) this.botLocks.delete(botId);
    });
    return run;
  }

  private withLimitLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.limitLock;
    const run = prev.catch(() => {}).then(fn);
    this.limitLock = run.then(() => {}, () => {});
    return run;
  }

  constructor(opts: { dockerHost?: string; allowRoot?: boolean; execDocker?: DockerExecFn } = {}) {
    this.dockerHost = opts.dockerHost ?? resolveDockerHost();
    this.allowRoot = opts.allowRoot ?? env.allowRootDockerSocket;
    this.hasCustomExec = Boolean(opts.execDocker);
    this.execDocker = opts.execDocker ?? defaultDockerExec;
  }

  private async ensureEgressFirewall() {
    if (this.hasCustomExec) return;
    const inspect = await this.execDocker(['network', 'inspect', ISOLATED_NETWORK], 5_000, this.dockerHost);
    let bridgeName = ISOLATED_BRIDGE;
    let gatewayIp: string | undefined;
    if (inspect.exitCode === 0 && inspect.stdout.trim()) {
      try {
        const parsed = JSON.parse(inspect.stdout);
        const netObj = Array.isArray(parsed) ? parsed[0] : parsed;
        const optBridge = netObj?.Options?.['com.docker.network.bridge.name'];
        if (typeof optBridge === 'string' && optBridge) bridgeName = optBridge;
        else if (typeof netObj?.Id === 'string' && netObj.Id.length >= 12) bridgeName = `br-${netObj.Id.slice(0, 12)}`;
        const gw = netObj?.IPAM?.Config?.[0]?.Gateway;
        if (typeof gw === 'string' && gw) gatewayIp = gw;
      } catch { /* fallback to ISOLATED_BRIDGE */ }
    }

    for (const { chain, family, rule } of buildEgressFirewallRules(bridgeName, gatewayIp)) {
      if (family !== 4) continue;
      const check = await runIptables(['-C', chain, ...rule]);
      if (check.exitCode === 0) continue;
      const add = await runIptables(['-I', chain, '1', ...rule]);
      if (add.exitCode !== 0) {
        if (!this.firewallWarned) {
          this.firewallWarned = true;
          console.warn(`[compute:docker] Could not install ${chain} egress firewall rule (${add.stderr.trim() || 'no CAP_NET_ADMIN'}).`);
        }
        break;
      }
    }
  }

  private async ensureIsolatedNetwork() {
    if (this.networkReady) return;
    assertRootlessDockerAllowed(this.dockerHost, this.allowRoot);
    const check = await this.execDocker(['network', 'inspect', ISOLATED_NETWORK], 10_000, this.dockerHost);
    let needCreate = check.exitCode !== 0;
    if (!needCreate && !this.hasCustomExec && check.stdout.trim()) {
      try {
        const parsed = JSON.parse(check.stdout);
        const netObj = Array.isArray(parsed) ? parsed[0] : parsed;
        if (netObj?.Internal !== true) {
          // Upgrade legacy non-internal bridge to kernel-enforced `--internal` (works in rootless Docker with zero CAP_NET_ADMIN).
          await this.execDocker(['network', 'rm', ISOLATED_NETWORK], 10_000, this.dockerHost).catch(() => {});
          needCreate = true;
        }
      } catch { /* keep existing */ }
    }
    if (needCreate) {
      const created = await this.execDocker(
        [
          'network',
          'create',
          '--driver',
          'bridge',
          '--internal',
          '--opt',
          'com.docker.network.bridge.enable_icc=false',
          '--opt',
          `com.docker.network.bridge.name=${ISOLATED_BRIDGE}`,
          ISOLATED_NETWORK,
        ],
        15_000,
        this.dockerHost,
      );
      if (created.exitCode !== 0) throw new Error(`Failed to create isolated Docker network: ${created.stderr}`);
    }
    await this.ensureEgressFirewall();
    this.networkReady = true;
  }

  private async waitForSocketsReady(
    socketDir: string,
    tier: Exclude<ComputeTier, 'headless'>,
    timeoutMs = 15_000,
  ): Promise<void> {
    if (this.hasCustomExec) return; // Bypass socket readiness polling when mock execDocker is injected
    const cdpSock = path.join(socketDir, 'cdp.sock');
    const vncSock = path.join(socketDir, 'vnc.sock');
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      let cdpReady = false;
      if (fs.existsSync(cdpSock)) {
        try {
          const list = await cdpHttpRequest(cdpSock, '/json/list', 1500);
          cdpReady = Array.isArray(list);
        } catch {
          cdpReady = false;
        }
      }
      let vncReady = tier !== 'desktop';
      if (cdpReady && tier === 'desktop' && fs.existsSync(vncSock)) {
        vncReady = await new Promise<boolean>((resolve) => {
          const s = net.createConnection({ path: vncSock });
          const t = setTimeout(() => { s.destroy(); resolve(false); }, 1000);
          s.once('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
          s.once('error', () => { clearTimeout(t); resolve(false); });
        });
      }
      if (cdpReady && vncReady) return;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Timed out waiting for ${tier} sandbox sockets in ${socketDir}`);
  }

  async acquire(botId: string, userId: string, tier: Exclude<ComputeTier, 'headless'>): Promise<SandboxHandle> {
    return this.withBotLock(botId, () => this.acquireInner(botId, userId, tier));
  }

  private async acquireInner(botId: string, userId: string, tier: Exclude<ComputeTier, 'headless'>): Promise<SandboxHandle> {
    assertRootlessDockerAllowed(this.dockerHost, this.allowRoot);
    await this.ensureIsolatedNetwork();

    const name = containerNameFor(botId);
    const workspaceDir = workspaceDirFor(botId);
    const socketDir = socketDirFor(botId);
    const existing = db.prepare('SELECT * FROM sandboxes WHERE bot_id=?').get(botId) as any;
    const botRow = getBotRow(botId);
    const botAllowlist: string[] | null = (() => {
      if (!botRow?.egress_allowlist_json) return null;
      try { const p = JSON.parse(botRow.egress_allowlist_json); return Array.isArray(p) ? p : null; } catch { return null; }
    })();
    const curStatus = await this.status(botId);

    if (curStatus === 'running' && existing?.tier === tier) {
      if (!this.hasCustomExec) {
        await ensureEgressProxy(botId, path.join(socketDir, 'egress.sock'), botAllowlist);
      }
      await this.waitForSocketsReady(socketDir, tier, 8_000);
      db.prepare('UPDATE sandboxes SET last_used_at=? WHERE bot_id=?').run(now(), botId);
      return {
        botId,
        tier,
        externalId: name,
        cdpSocketPath: path.join(socketDir, 'cdp.sock'),
        vncSocketPath: tier === 'desktop' ? path.join(socketDir, 'vnc.sock') : undefined,
        workspaceDir,
      };
    }

    // Tier 2 -> Tier 3 escalation (or vice versa): stop existing container first to release Chromium SingletonLock!
    if (curStatus === 'running') {
      await this.sleepInner(botId);
    }

    // Serialize active container slot allocation across concurrent bots so maxActiveContainers cannot be raced.
    return this.withLimitLock(async () => {
      const maxContainers = getRuntimeSettings().maxActiveContainers;
      const active = db
        .prepare("SELECT bot_id FROM sandboxes WHERE provider='docker' AND status='running' AND bot_id<>? ORDER BY last_used_at ASC")
        .all(botId) as { bot_id: string }[];
      if (active.length >= maxContainers) {
        throw new Error(`Maximum active containers reached (${maxContainers}). Sleep or stop another bot's computer first.`);
      }

      if (!this.hasCustomExec) {
        // Start host-side DNS-pinned SSRF-guarded egress proxy over `/sockets/egress.sock`
        // so Chromium on the `--internal` bridge can reach the public web while all IPv4/IPv6
        // loopback, RFC1918, IMDS, ULA, and Tailscale destinations remain kernel-blocked.
        await ensureEgressProxy(botId, path.join(socketDir, 'egress.sock'), botAllowlist);
      }

      const args = buildDockerRunArgs({ botId, tier, workspaceDir, socketDir, dockerHost: this.dockerHost });
      const run = await this.execDocker(args, 30_000, this.dockerHost);
      if (run.exitCode !== 0) {
        await closeEgressProxy(botId);
        throw new Error(`Failed to start ${tier} container: ${run.stderr.slice(0, 300)}`);
      }

      try {
        await this.waitForSocketsReady(socketDir, tier, 15_000);
      } catch (err) {
        await closeEgressProxy(botId);
        await this.execDocker(['rm', '-f', name], 10_000, this.dockerHost).catch(() => {});
        throw err;
      }

      const profileVol = `bothq-profile-${botId.replace(/[^a-zA-Z0-9_.-]/g, '_')}`;
      db.prepare(
        `INSERT INTO sandboxes(bot_id,user_id,provider,tier,external_id,status,profile_volume,width,height,last_used_at)
         VALUES (?,?,'docker',?,?,'running',?,1280,800,?)
         ON CONFLICT(bot_id) DO UPDATE SET
           tier=excluded.tier, external_id=excluded.external_id, status='running',
           profile_volume=excluded.profile_volume, last_used_at=excluded.last_used_at`,
      ).run(botId, userId, tier, name, profileVol, now());

      return {
        botId,
        tier,
        externalId: name,
        cdpSocketPath: path.join(socketDir, 'cdp.sock'),
        vncSocketPath: tier === 'desktop' ? path.join(socketDir, 'vnc.sock') : undefined,
        workspaceDir,
      };
    });
  }

  async execShell(
    botId: string,
    cmd: string[],
    opts: { timeoutMs?: number; cwd?: string } = {},
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    assertRootlessDockerAllowed(this.dockerHost, this.allowRoot);
    const workspaceDir = workspaceDirFor(botId);
    const cwd = opts.cwd || '/workspace';
    const timeoutMs = opts.timeoutMs ?? 60_000;
    // Run `shelluser` inside an isolated ephemeral container (`--network none`, separate netns & pidns,
    // NO `/data/profile`, NO `/sockets`) so shell commands can NEVER reach Chromium CDP `127.0.0.1:9222`,
    // VNC `127.0.0.1:5900`, profile cookies, or any private/LAN network.
    const shellName = `bothq-sh-${botId.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 32)}-${crypto.randomBytes(4).toString('hex')}`;
    const args = buildShellRunArgs({ botId, workspaceDir, cwd, cmd, containerName: shellName });
    const r = await this.execDocker(args, timeoutMs, this.dockerHost);
    if (!this.hasCustomExec && r.exitCode !== 0) {
      // Ensure a timed-out or killed `docker run` CLI never leaves an orphaned sidecar container running in dockerd.
      await this.execDocker(['rm', '-f', shellName], 5_000, this.dockerHost).catch(() => {});
    }
    db.prepare('UPDATE sandboxes SET last_used_at=? WHERE bot_id=?').run(now(), botId);
    return r;
  }

  async screenshot(botId: string): Promise<Buffer> {
    const cdpSock = path.join(socketDirFor(botId), 'cdp.sock');
    if (!fs.existsSync(cdpSock)) throw new Error('Container browser socket not ready');
    const targets: any[] = await cdpHttpRequest(cdpSock, '/json/list');
    const page =
      targets.find((t) => t.type === 'page' && t.id && !String(t.url ?? '').startsWith('devtools://')) ??
      targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ??
      targets[0];
    if (!page?.id) throw new Error('No open browser tab in sandbox');

    // Open single-shot CDP WebSocket over Unix socket to capture PNG screenshot
    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const ws = new WebSocket(`ws+unix://${cdpSock}:/devtools/page/${page.id}`);
      const timer = setTimeout(() => {
        try { ws.terminate(); } catch { /* ignore */ }
        done(() => reject(new Error('CDP screenshot timed out')));
      }, 8000);
      ws.on('open', () => {
        ws.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params: { format: 'png', fromSurface: true } }));
      });
      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(String(data));
          if (msg.id === 1) {
            try { ws.close(); } catch { /* ignore */ }
            if (msg.error) done(() => reject(new Error(msg.error.message || 'CDP screenshot failed')));
            else if (msg.result?.data) done(() => resolve(Buffer.from(msg.result.data, 'base64')));
            else done(() => reject(new Error('CDP screenshot returned empty data')));
          }
        } catch { /* ignore */ }
      });
      ws.on('error', (err) => done(() => reject(err)));
      ws.on('close', () => done(() => reject(new Error('CDP screenshot socket closed before reply'))));
    });
  }

  async sleep(botId: string): Promise<void> {
    return this.withBotLock(botId, () => this.sleepInner(botId));
  }

  private async sleepInner(botId: string): Promise<void> {
    assertRootlessDockerAllowed(this.dockerHost, this.allowRoot);
    const name = containerNameFor(botId);
    // Prune Chrome caches inside /data/profile before stopping to prevent unbounded disk growth
    await this.execDocker(
      ['exec', '--user', 'chromeuser', name, 'rm', '-rf', '/data/profile/Default/Cache', '/data/profile/Default/Code Cache'],
      10_000,
      this.dockerHost,
    ).catch(() => {});
    await this.execDocker(['stop', '-t', '5', name], 15_000, this.dockerHost);
    // Wait for Docker's async --rm teardown to release the container name (prevents Tier 2 <-> Tier 3 escalation conflicts).
    if (!this.hasCustomExec) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const check = await this.execDocker(['inspect', name], 3_000, this.dockerHost);
        if (check.exitCode !== 0) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      await this.execDocker(['rm', '-f', name], 5_000, this.dockerHost).catch(() => {});
    }
    await closeEgressProxy(botId);
    // Clean up stale Unix sockets and VNC secret left in host socketDir
    const sockDir = socketDirFor(botId);
    for (const f of ['cdp.sock', 'vnc.sock', 'egress.sock', '.vnc-secret']) {
      try { fs.rmSync(path.join(sockDir, f), { force: true }); } catch { /* ignore */ }
    }
    db.prepare("UPDATE sandboxes SET status='sleeping', last_used_at=? WHERE bot_id=?").run(now(), botId);
  }

  async destroy(botId: string): Promise<void> {
    return this.withBotLock(botId, async () => {
      assertRootlessDockerAllowed(this.dockerHost, this.allowRoot);
      const name = containerNameFor(botId);
      const profileVol = `bothq-profile-${botId.replace(/[^a-zA-Z0-9_.-]/g, '_')}`;
      await this.execDocker(['rm', '-f', name], 15_000, this.dockerHost);
      await closeEgressProxy(botId);
      await this.execDocker(['volume', 'rm', '-f', profileVol], 15_000, this.dockerHost).catch(() => {});
      db.prepare('DELETE FROM sandboxes WHERE bot_id=?').run(botId);
      try { fs.rmSync(socketDirFor(botId), { recursive: true, force: true }); } catch { /* ignore */ }
    });
  }

  async status(botId: string): Promise<'absent' | 'sleeping' | 'running'> {
    const name = containerNameFor(botId);
    const r = await this.execDocker(['inspect', '-f', '{{.State.Running}}', name], 5_000, this.dockerHost);
    if (r.exitCode === 0 && r.stdout.trim() === 'true') return 'running';
    const row = db.prepare('SELECT status FROM sandboxes WHERE bot_id=?').get(botId) as any;
    return row ? 'sleeping' : 'absent';
  }
}

// ---------- Tier 2 Lightweight CDP Screencast & Co-Driving WebSocket Relay ----------

const activeCdpControllers = new Map<string, WebSocket>();
const activeCdpWatchers = new Map<string, number>();
const MAX_CDP_WATCHERS_PER_BOT = 6;

/**
 * Authenticated WebSocket relay at `GET /api/bots/:id/cdp?mode=watch|control` for Tier 2 Chromium containers.
 * Streams CDP `Page.screencastFrame` JPEG frames to the browser and forwards mouse/keyboard/paste events
 * ONLY when `mode=control` (enforcing same-origin check, single-controller 409 lock arbitration, and CDP Demo Recorder hooks).
 */
export function attachCdpRelay(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 262_144 });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const m = url.pathname.match(/^\/api\/bots\/([^/]+)\/cdp$/);
    if (!m) return;

    const reject = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    const header = (h: string | string[] | undefined) => (Array.isArray(h) ? h[0] : h);
    if (!isSameOriginRequest(header(req.headers.origin), header(req.headers['sec-fetch-site']))) {
      return reject(403, 'Forbidden');
    }

    const user = userFromCookieHeader(req.headers.cookie);
    if (!user) return reject(401, 'Unauthorized');
    const bot = getBotRow(m[1]);
    if (!bot || bot.user_id !== user.id) return reject(404, 'Not Found');
    if (bot.kind === 'room') return reject(400, 'Group chats have no browser');

    const mode = url.searchParams.get('mode') === 'control' ? 'control' : 'watch';
    if (mode === 'control') {
      const existing = activeCdpControllers.get(bot.id);
      if (existing && existing.readyState === WebSocket.OPEN) {
        return reject(409, 'Another tab currently controls this browser');
      }
    } else if ((activeCdpWatchers.get(bot.id) ?? 0) >= MAX_CDP_WATCHERS_PER_BOT) {
      return reject(429, 'Too many concurrent viewers for this browser');
    }

    const cdpSock = path.join(socketDirFor(bot.id), 'cdp.sock');
    if (!fs.existsSync(cdpSock)) return reject(503, 'Browser sandbox not running');

    wss.handleUpgrade(req, socket, head, (client) => {
      void bridgeCdpClient(client, bot.id, user.id, mode, cdpSock);
    });
  });
}

async function bridgeCdpClient(
  client: WebSocket,
  botId: string,
  userId: string,
  mode: 'watch' | 'control',
  cdpSock: string,
) {
  if (mode === 'control') {
    activeCdpControllers.set(botId, client);
    noteControlTaken(botId);
  } else {
    activeCdpWatchers.set(botId, (activeCdpWatchers.get(botId) ?? 0) + 1);
  }
  viewerOpened(userId, botId);

  let upstream: WebSocket | null = null;
  let cleaned = false;
  let nextId = 10;
  let currentUrl = '';
  let lastFrameB64: string | undefined;
  let lastScrollAt = 0;
  let activeRecordingId: string | null = getActiveCdpRecordingForBot(userId, botId)?.id ?? null;
  const pendingEvals = new Map<number, (val: any) => void>();

  const sendToClient = (payload: unknown) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(payload));
    }
  };

  const evalDomInfo = (expr: string): Promise<any> => {
    if (!upstream || upstream.readyState !== WebSocket.OPEN) return Promise.resolve(null);
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingEvals.delete(id);
        resolve(null);
      }, 200);
      pendingEvals.set(id, (val) => {
        clearTimeout(timer);
        resolve(val);
      });
      upstream!.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
    });
  };

  const recordDemoStep = (ev: Parameters<typeof appendCdpEvent>[2]) => {
    if (!activeRecordingId) return;
    const updated = appendCdpEvent(userId, activeRecordingId, ev);
    if (updated) {
      sendToClient({ type: 'recording_event', recordingId: activeRecordingId, eventCount: updated.events.length });
    } else {
      activeRecordingId = null;
    }
  };

  const inspectActiveElement = () =>
    evalDomInfo(`(() => {
      const el = document.activeElement;
      if (!el) return null;
      const tag = (el.tagName || '').toLowerCase();
      const id = el.id ? '#' + el.id : '';
      const name = el.getAttribute && el.getAttribute('name') ? '[name=' + el.getAttribute('name') + ']' : '';
      const type = (el.getAttribute && el.getAttribute('type') || '').toLowerCase();
      const label = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('placeholder')) || '').trim().slice(0, 80);
      return {
        selector: (tag + id + name) || tag,
        label,
        isPassword: type === 'password'
      };
    })()`);

  const inspectPointElement = (x: number, y: number) =>
    evalDomInfo(`(() => {
      const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
      if (!el) return null;
      const tag = (el.tagName || '').toLowerCase();
      const id = el.id ? '#' + el.id : '';
      const name = el.getAttribute && el.getAttribute('name') ? '[name=' + el.getAttribute('name') + ']' : '';
      const cls = typeof el.className === 'string' && el.className.trim()
        ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
        : '';
      const label = (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title')) || el.innerText || '').trim().slice(0, 80);
      return {
        selector: (id ? tag + id : name ? tag + name : tag + cls) || tag,
        label
      };
    })()`);

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const [, resolve] of pendingEvals) resolve(null);
    pendingEvals.clear();
    if (mode === 'control') {
      if (activeCdpControllers.get(botId) === client) {
        activeCdpControllers.delete(botId);
        noteControlHandback(botId);
      }
    } else {
      const rem = (activeCdpWatchers.get(botId) ?? 1) - 1;
      if (rem <= 0) activeCdpWatchers.delete(botId);
      else activeCdpWatchers.set(botId, rem);
    }
    viewerClosed(userId, botId);
    try { upstream?.close(); } catch { /* ignore */ }
  };

  // Register lifecycle handlers BEFORE any await so early disconnects never leak viewerOpened().
  client.on('close', cleanup);
  client.on('error', cleanup);

  try {
    const targets: any[] = await cdpHttpRequest(cdpSock, '/json/list');
    if (cleaned || client.readyState !== WebSocket.OPEN) {
      cleanup();
      return;
    }
    const page = targets.find((t) => t.type === 'page' && t.id) ?? targets[0];
    if (!page?.id) throw new Error('No open browser page');
    currentUrl = String(page.url ?? '');

    upstream = new WebSocket(`ws+unix://${cdpSock}:/devtools/page/${page.id}`);
    upstream.on('open', () => {
      upstream?.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
      upstream?.send(JSON.stringify({ id: 3, method: 'Runtime.enable' }));
      upstream?.send(
        JSON.stringify({
          id: 2,
          method: 'Page.startScreencast',
          params: { format: 'jpeg', quality: 72, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 },
        }),
      );
      sendToClient({ type: 'ready', mode, title: page.title ?? '', url: currentUrl });
      if (activeRecordingId) {
        const activeRec = getCdpRecording(userId, activeRecordingId);
        if (activeRec && activeRec.status === 'recording') {
          sendToClient({ type: 'recording_status', recordingId: activeRec.id, eventCount: activeRec.events.length });
        } else {
          activeRecordingId = null;
        }
      }
    });

    upstream.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (typeof msg.id === 'number' && pendingEvals.has(msg.id)) {
          const resolve = pendingEvals.get(msg.id)!;
          pendingEvals.delete(msg.id);
          resolve(msg.result?.result?.value ?? null);
          return;
        }
        if (msg.method === 'Page.frameNavigated' && msg.params?.frame && !msg.params.frame.parentId && typeof msg.params.frame.url === 'string') {
          currentUrl = msg.params.frame.url;
          sendToClient({ type: 'url', url: currentUrl });
        } else if (msg.method === 'Page.screencastFrame' && msg.params) {
          upstream?.send(JSON.stringify({ id: nextId++, method: 'Page.screencastFrameAck', params: { sessionId: msg.params.sessionId } }));
          if (typeof msg.params.data === 'string' && msg.params.data.length <= 240_000) {
            lastFrameB64 = msg.params.data;
          }
          sendToClient({ type: 'frame', data: msg.params.data, metadata: msg.params.metadata });
        }
      } catch { /* ignore */ }
    });

    client.on('message', (raw) => {
      if (mode !== 'control' || !upstream || upstream.readyState !== WebSocket.OPEN) return;
      try {
        const cmd = JSON.parse(String(raw));
        if (cmd.type === 'record_bind' && typeof cmd.recordingId === 'string') {
          const rec = getCdpRecording(userId, cmd.recordingId);
          if (rec && rec.botId === botId && rec.status === 'recording') {
            activeRecordingId = rec.id;
            sendToClient({ type: 'recording_status', recordingId: rec.id, eventCount: rec.events.length });
          }
          return;
        }
        if (cmd.type === 'record_start') {
          const rec = startCdpRecording(userId, botId, { title: typeof cmd.title === 'string' ? cmd.title : undefined });
          activeRecordingId = rec.id;
          sendToClient({ type: 'recording_status', recordingId: rec.id, eventCount: 0 });
          return;
        }
        if (cmd.type === 'record_stop') {
          if (activeRecordingId) {
            const stopped = stopCdpRecording(userId, activeRecordingId, typeof cmd.narration === 'string' ? cmd.narration : undefined);
            activeRecordingId = null;
            sendToClient({ type: 'recording_stopped', recordingId: stopped?.id ?? null });
          }
          return;
        }
        if (cmd.type === 'record_note' && typeof cmd.text === 'string' && cmd.text.trim()) {
          recordDemoStep({ kind: 'note', url: currentUrl || undefined, text: cmd.text.trim() });
          return;
        }

        if (cmd.type === 'mouse') {
          const x = Number(cmd.x) || 0;
          const y = Number(cmd.y) || 0;
          upstream.send(JSON.stringify({
            id: nextId++,
            method: 'Input.dispatchMouseEvent',
            params: {
              type: cmd.action, // mousePressed | mouseReleased | mouseMoved | mouseWheel
              x,
              y,
              button: cmd.button || 'left',
              clickCount: Number(cmd.clickCount) || 1,
              deltaX: Number(cmd.deltaX) || 0,
              deltaY: Number(cmd.deltaY) || 0,
            },
          }));
          if (activeRecordingId && cmd.action === 'mousePressed') {
            const snapFrame = lastFrameB64;
            void inspectPointElement(x, y).then((info) => {
              recordDemoStep({
                kind: 'click',
                url: currentUrl || undefined,
                selector: info?.selector || undefined,
                label: info?.label || undefined,
                x,
                y,
                keyframeB64: snapFrame,
              });
            });
          } else if (activeRecordingId && cmd.action === 'mouseWheel' && Date.now() - lastScrollAt > 800) {
            lastScrollAt = Date.now();
            recordDemoStep({ kind: 'scroll', url: currentUrl || undefined, x, y });
          }
        } else if (cmd.type === 'key') {
          upstream.send(JSON.stringify({
            id: nextId++,
            method: 'Input.dispatchKeyEvent',
            params: {
              type: cmd.action, // keyDown | keyUp | char
              key: String(cmd.key ?? ''),
              code: String(cmd.code ?? ''),
              text: cmd.text ? String(cmd.text) : undefined,
              modifiers: Number(cmd.modifiers) || 0,
            },
          }));
          if (activeRecordingId && cmd.action === 'keyDown') {
            const keyName = String(cmd.key ?? '');
            const textChar = typeof cmd.text === 'string' ? cmd.text : undefined;
            if (textChar) {
              void inspectActiveElement().then((info) => {
                const selector = info?.isPassword ? 'input[type=password]' : (info?.selector || undefined);
                recordDemoStep({
                  kind: 'type',
                  url: currentUrl || undefined,
                  selector,
                  label: info?.label || undefined,
                  text: info?.isPassword ? '<USER_SECRET_INPUT>' : textChar,
                });
              });
            } else if (keyName && !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(keyName)) {
              recordDemoStep({ kind: 'key', url: currentUrl || undefined, key: keyName });
            }
          }
        } else if (cmd.type === 'paste' && typeof cmd.text === 'string') {
          const text = cmd.text.slice(0, 16_000);
          upstream.send(JSON.stringify({ id: nextId++, method: 'Input.insertText', params: { text } }));
          if (activeRecordingId) {
            void inspectActiveElement().then((info) => {
              const selector = info?.isPassword ? 'input[type=password]' : (info?.selector || undefined);
              recordDemoStep({
                kind: 'type',
                url: currentUrl || undefined,
                selector,
                label: info?.label || undefined,
                text: info?.isPassword ? '<USER_SECRET_INPUT>' : text,
              });
            });
          }
        } else if (cmd.type === 'navigate' && typeof cmd.url === 'string' && /^https?:\/\//i.test(cmd.url)) {
          currentUrl = cmd.url;
          upstream.send(JSON.stringify({ id: nextId++, method: 'Page.navigate', params: { url: cmd.url } }));
          if (activeRecordingId) {
            recordDemoStep({ kind: 'navigate', url: cmd.url, keyframeB64: lastFrameB64 });
          }
        }
      } catch { /* ignore malformed input */ }
    });

    upstream.on('close', () => { if (client.readyState === WebSocket.OPEN) client.close(); });
    upstream.on('error', () => { if (client.readyState === WebSocket.OPEN) client.close(1011, 'CDP error'); });
  } catch (e: any) {
    cleanup();
    if (client.readyState === WebSocket.OPEN) client.close(1011, String(e?.message ?? 'CDP unavailable').slice(0, 120));
  }
}

/** Check if a Tier 3 Docker VNC Unix socket exists for `botId` (used by `vnc.ts`). */
export function dockerVncSocketFor(botId: string): string | null {
  const sock = path.join(socketDirFor(botId), 'vnc.sock');
  return fs.existsSync(sock) ? sock : null;
}

/** Open a raw net.Socket stream to a Tier 3 Docker VNC Unix socket. */
export function connectDockerVncSocket(sockPath: string): net.Socket {
  return net.createConnection({ path: sockPath });
}

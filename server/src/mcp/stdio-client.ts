import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { env } from '../env.js';

/**
 * Strictly local single-owner (`env.localOnly`) Stdio JSON-RPC 2.0 MCP Client Pool.
 *
 * Security & Reliability Invariants:
 * - Only permitted when `env.localOnly` is true (never spawns local binaries on public multi-user deployments).
 * - `child_process.spawn` with `shell: false` and verified absolute executable path (`fs.existsSync` + regular file).
 * - Scrubbed base environment: ONLY `PATH`, `HOME`, `LANG`, `TZ` + explicitly configured per-server `envVars`
 *   (parent server secrets like `SESSION_SECRET`, `VAULT_MASTER_KEY`, or cloud API keys are NEVER inherited).
 * - Supports both newline-delimited JSON and `Content-Length` framing on stdout (UTF-8 byte-accurate).
 * - Configurable per-request timeout (`5_000..120_000ms`), pooled warm processes with idle reaper, and clean shutdown.
 */

export const MIN_MCP_TIMEOUT_MS = 5_000;
export const MAX_MCP_TIMEOUT_MS = 120_000;
export const DEFAULT_MCP_TIMEOUT_MS = 20_000;

const MCP_PROTOCOL_VERSION = '2025-03-26';
const IDLE_TTL_MS = 5 * 60_000;
const REAPER_INTERVAL_MS = 60_000;
const MAX_STDOUT_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 100_000;

const BLOCKED_ENV_KEYS = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'BASH_ENV',
  'ENV',
  'NODE_OPTIONS',
  'PYTHONSTARTUP',
]);

export interface StdioMcpConfig {
  serverId: string;
  command: string;
  args?: string[];
  envVars?: Record<string, string>;
  timeoutMs?: number | null;
}

export interface StdioMcpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint?: boolean;
}

interface PendingRpc {
  resolve: (msg: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export function clampMcpTimeoutMs(ms?: number | null): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return DEFAULT_MCP_TIMEOUT_MS;
  return Math.max(MIN_MCP_TIMEOUT_MS, Math.min(MAX_MCP_TIMEOUT_MS, Math.round(ms)));
}

export function assertStdioAllowed(): void {
  if (!env.localOnly) {
    throw new Error('Local stdio MCP servers are only permitted in single-owner local mode (loopback APP_URL).');
  }
}

export function validateStdioCommand(rawCommand: string): string {
  const cmd = rawCommand.trim();
  if (!cmd) throw new Error('Stdio MCP command path is required.');
  if (cmd.includes('\0') || cmd.includes('\n') || cmd.includes('\r')) {
    throw new Error('Stdio MCP command path contains invalid control characters.');
  }
  if (!path.isAbsolute(cmd)) {
    throw new Error(`Stdio MCP command must be an absolute path: ${cmd}`);
  }
  if (!fs.existsSync(cmd)) {
    throw new Error(`Stdio MCP executable does not exist: ${cmd}`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cmd);
  } catch (err: any) {
    throw new Error(`Cannot inspect stdio MCP executable "${cmd}": ${String(err?.message ?? err)}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Stdio MCP command must point to an executable file: ${cmd}`);
  }
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(cmd, fs.constants.X_OK);
    } catch {
      throw new Error(`Stdio MCP executable is not executable: ${cmd}`);
    }
  }
  return cmd;
}

export function sanitizeStdioArgs(rawArgs?: string[] | null): string[] {
  if (!Array.isArray(rawArgs)) return [];
  const out: string[] = [];
  for (const a of rawArgs.slice(0, 64)) {
    const s = String(a);
    if (s.includes('\0')) throw new Error('Stdio MCP argument contains NUL byte.');
    out.push(s);
  }
  return out;
}

export function sanitizeStdioEnvVars(raw?: Record<string, string> | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const entries = Object.entries(raw);
  if (entries.length > 64) throw new Error('Too many stdio MCP environment variables (max 64).');
  for (const [k, v] of entries) {
    const key = k.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`);
    }
    if (BLOCKED_ENV_KEYS.has(key.toUpperCase())) {
      throw new Error(`Environment variable "${key}" is blocked for stdio MCP processes.`);
    }
    const val = String(v ?? '');
    if (val.includes('\0')) {
      throw new Error(`Environment variable "${key}" contains a NUL byte.`);
    }
    out[key] = val;
  }
  return out;
}

/** Build a strictly scrubbed child environment containing only PATH, HOME, LANG, TZ + decrypted server envVars. */
export function buildScrubbedStdioEnv(extraEnv?: Record<string, string> | null): NodeJS.ProcessEnv {
  const cleanExtra = sanitizeStdioEnvVars(extraEnv);
  const scrubbed: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
  };
  if (process.env.HOME) scrubbed.HOME = process.env.HOME;
  if (process.env.TZ) scrubbed.TZ = process.env.TZ;
  for (const [k, v] of Object.entries(cleanExtra)) {
    scrubbed[k] = v;
  }
  return scrubbed;
}

/**
 * Parse buffered stdout bytes supporting BOTH:
 * 1. `Content-Length: <bytes>\r\n...\r\n\r\n<UTF-8 JSON payload>` (LSP / MCP header framing)
 * 2. Newline-delimited JSON (`{...}\n`, standard MCP stdio transport)
 */
export function parseStdioBufferFrames(buf: Buffer): { messages: any[]; rest: Buffer } {
  const messages: any[] = [];
  let offset = 0;

  while (offset < buf.length) {
    // Skip leading CR/LF between messages
    while (offset < buf.length && (buf[offset] === 0x0a || buf[offset] === 0x0d)) {
      offset++;
    }
    if (offset >= buf.length) break;

    // Peek prefix to detect Content-Length header framing
    const probeLen = Math.min(32, buf.length - offset);
    const probe = buf.subarray(offset, offset + probeLen).toString('ascii');
    const lowerProbe = probe.toLowerCase();
    const looksLikeHeader =
      lowerProbe.startsWith('content-length:') ||
      lowerProbe.startsWith('content-type:') ||
      ('content-length:'.startsWith(lowerProbe) && buf.length - offset < 15);

    if (looksLikeHeader) {
      const crlfSep = buf.indexOf('\r\n\r\n', offset, 'ascii');
      const lfSep = buf.indexOf('\n\n', offset, 'ascii');
      let sepIdx = -1;
      let sepLen = 0;
      if (crlfSep !== -1 && (lfSep === -1 || crlfSep < lfSep)) {
        sepIdx = crlfSep;
        sepLen = 4;
      } else if (lfSep !== -1) {
        sepIdx = lfSep;
        sepLen = 2;
      }

      if (sepIdx === -1) {
        // Wait for complete header block unless malformed header exceeds 16 KB
        if (buf.length - offset > 16 * 1024) {
          offset = buf.length;
        }
        break;
      }

      const headerBlock = buf.subarray(offset, sepIdx).toString('ascii');
      const m = headerBlock.match(/content-length\s*:\s*(\d+)/i);
      if (!m) {
        // Malformed header without Content-Length; discard header block
        offset = sepIdx + sepLen;
        continue;
      }
      const contentLen = Number.parseInt(m[1], 10);
      if (!Number.isFinite(contentLen) || contentLen < 0 || contentLen > MAX_STDOUT_BUFFER_BYTES) {
        offset = sepIdx + sepLen;
        continue;
      }
      const bodyStart = sepIdx + sepLen;
      const bodyEnd = bodyStart + contentLen;
      if (bodyEnd > buf.length) {
        // Wait for full Content-Length payload
        break;
      }
      const bodyText = buf.subarray(bodyStart, bodyEnd).toString('utf8').trim();
      offset = bodyEnd;
      if (bodyText) {
        try {
          messages.push(JSON.parse(bodyText));
        } catch {
          /* ignore malformed JSON frame */
        }
      }
      continue;
    }

    // Newline-delimited JSON
    const nlIdx = buf.indexOf(0x0a, offset);
    if (nlIdx === -1) {
      break;
    }
    const line = buf.subarray(offset, nlIdx).toString('utf8').trim();
    offset = nlIdx + 1;
    if (!line) continue;
    if (line.startsWith('{') || line.startsWith('[')) {
      try {
        messages.push(JSON.parse(line));
      } catch {
        /* ignore non-JSON line on stdout */
      }
    }
  }

  return {
    messages,
    rest: offset === 0 ? buf : buf.subarray(offset),
  };
}

function configFingerprint(command: string, args: string[], envVars: Record<string, string>): string {
  const sortedEnv = Object.keys(envVars)
    .sort()
    .map((k) => [k, envVars[k]]);
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ command, args, env: sortedEnv }))
    .digest('hex');
}

class StdioMcpConnection {
  readonly serverId: string;
  readonly fingerprint: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stdoutBuf: Buffer = Buffer.alloc(0);
  private stderrTail = '';
  private initPromise: Promise<void> | null = null;
  lastUsedAt = Date.now();
  closed = false;

  constructor(
    serverId: string,
    fingerprint: string,
    command: string,
    args: string[],
    envVars: Record<string, string>,
  ) {
    this.serverId = serverId;
    this.fingerprint = fingerprint;
    this.child = spawn(command, args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildScrubbedStdioEnv(envVars),
    });

    this.child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
    this.child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk));
    this.child.on('error', (err) => this.failAll(new Error(`Stdio MCP process error: ${err.message}`)));
    this.child.on('exit', (code, signal) => {
      const detail = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(-300)})` : '';
      this.failAll(new Error(`Stdio MCP process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${detail}`));
    });
  }

  get inFlightCount(): number {
    return this.pending.size;
  }

  private onStderr(chunk: Buffer) {
    const text = chunk.toString('utf8');
    if (!text) return;
    this.stderrTail += text;
    if (this.stderrTail.length > MAX_STDERR_BYTES) {
      this.stderrTail = this.stderrTail.slice(-MAX_STDERR_BYTES);
    }
  }

  private onStdout(chunk: Buffer) {
    if (this.closed) return;
    this.stdoutBuf = this.stdoutBuf.length ? Buffer.concat([this.stdoutBuf, chunk]) : chunk;
    if (this.stdoutBuf.length > MAX_STDOUT_BUFFER_BYTES) {
      this.failAll(new Error('Stdio MCP server exceeded maximum stdout buffer size (16 MB).'));
      this.close();
      return;
    }

    const { messages, rest } = parseStdioBufferFrames(this.stdoutBuf);
    this.stdoutBuf = rest;
    for (const msg of messages) {
      this.dispatchMessage(msg);
    }
  }

  private dispatchMessage(msg: any) {
    if (!msg || typeof msg !== 'object') return;
    if (Array.isArray(msg)) {
      for (const item of msg) this.dispatchMessage(item);
      return;
    }
    if (typeof msg.id === 'number' || typeof msg.id === 'string') {
      const idNum = Number(msg.id);
      const entry = this.pending.get(idNum);
      if (!entry) return;
      this.pending.delete(idNum);
      clearTimeout(entry.timer);
      this.lastUsedAt = Date.now();
      entry.resolve(msg);
    }
  }

  private failAll(err: Error) {
    this.closed = true;
    if (pool.get(this.serverId) === this) {
      pool.delete(this.serverId);
    }
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private writeJsonLine(payload: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin.writable) {
      throw new Error('Stdio MCP stdin is closed.');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
  }

  async ensureInitialized(timeoutMs: number): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      await this.request(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'chief-of-staff', version: '2.1.0' },
        },
        Math.min(timeoutMs, 30_000),
      );
      try {
        this.writeJsonLine({ jsonrpc: '2.0', method: 'notifications/initialized' });
      } catch {
        /* best effort */
      }
    })();
    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      this.close();
      throw err;
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<any> {
    if (this.closed) {
      return Promise.reject(new Error('Stdio MCP connection is closed.'));
    }
    const id = this.nextId++;
    this.lastUsedAt = Date.now();
    const effectiveTimeout = clampMcpTimeoutMs(timeoutMs);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const detail = this.stderrTail.trim() ? ` (${this.stderrTail.trim().slice(-240)})` : '';
        reject(new Error(`Stdio MCP request "${method}" timed out after ${effectiveTimeout}ms${detail}`));
      }, effectiveTimeout);

      this.pending.set(id, { resolve, reject, timer });

      try {
        this.writeJsonLine({ jsonrpc: '2.0', id, method, params });
      } catch (err: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Failed to write stdio MCP request "${method}": ${String(err?.message ?? err)}`));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (pool.get(this.serverId) === this) {
      pool.delete(this.serverId);
    }
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error('Stdio MCP server connection closed.'));
    }
    try {
      this.child.stdin.end();
    } catch {
      /* ignore */
    }
    if (this.child.exitCode === null && !this.child.killed) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      const killer = setTimeout(() => {
        if (this.child.exitCode === null) {
          try {
            this.child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        }
      }, 2_000);
      killer.unref();
    }
  }
}

const pool = new Map<string, StdioMcpConnection>();
let reaperTimer: NodeJS.Timeout | null = null;
let exitHookRegistered = false;

function ensureReaper(): void {
  if (!reaperTimer) {
    reaperTimer = setInterval(() => {
      const cutoff = Date.now() - IDLE_TTL_MS;
      for (const conn of pool.values()) {
        if (conn.inFlightCount === 0 && conn.lastUsedAt < cutoff) {
          conn.close();
        }
      }
      if (pool.size === 0 && reaperTimer) {
        clearInterval(reaperTimer);
        reaperTimer = null;
      }
    }, REAPER_INTERVAL_MS);
    reaperTimer.unref();
  }
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', () => {
      closeStdioMcpServers();
    });
  }
}

async function acquireConnection(cfg: StdioMcpConfig): Promise<StdioMcpConnection> {
  assertStdioAllowed();
  const command = validateStdioCommand(cfg.command);
  const args = sanitizeStdioArgs(cfg.args);
  const envVars = sanitizeStdioEnvVars(cfg.envVars);
  const timeoutMs = clampMcpTimeoutMs(cfg.timeoutMs);
  const fp = configFingerprint(command, args, envVars);

  const existing = pool.get(cfg.serverId);
  if (existing && !existing.closed && existing.fingerprint === fp) {
    existing.lastUsedAt = Date.now();
    await existing.ensureInitialized(timeoutMs);
    return existing;
  }
  if (existing) {
    existing.close();
  }

  ensureReaper();
  const conn = new StdioMcpConnection(cfg.serverId, fp, command, args, envVars);
  pool.set(cfg.serverId, conn);
  await conn.ensureInitialized(timeoutMs);
  return conn;
}

export async function listStdioMcpTools(cfg: StdioMcpConfig): Promise<StdioMcpToolDescriptor[]> {
  const timeoutMs = clampMcpTimeoutMs(cfg.timeoutMs);
  const conn = await acquireConnection(cfg);
  const msg = await conn.request('tools/list', {}, timeoutMs);
  if (msg?.error) {
    throw new Error(`MCP error (${msg.error.code ?? 'unknown'}): ${msg.error.message ?? JSON.stringify(msg.error)}`);
  }
  const rawTools: any[] = Array.isArray(msg?.result?.tools) ? msg.result.tools : [];
  return rawTools
    .filter((t) => t && typeof t.name === 'string' && t.name.trim())
    .slice(0, 100)
    .map((t) => ({
      name: String(t.name).trim(),
      description: String(t.description ?? '').slice(0, 1200),
      inputSchema:
        t.inputSchema && typeof t.inputSchema === 'object'
          ? (t.inputSchema as Record<string, unknown>)
          : { type: 'object', properties: {} },
      readOnlyHint: typeof t.annotations?.readOnlyHint === 'boolean' ? t.annotations.readOnlyHint : undefined,
    }));
}

export async function callStdioMcpTool(
  cfg: StdioMcpConfig,
  remoteToolName: string,
  args: Record<string, unknown>,
): Promise<{ output: string; ok: boolean }> {
  const timeoutMs = clampMcpTimeoutMs(cfg.timeoutMs);
  const conn = await acquireConnection(cfg);
  const msg = await conn.request(
    'tools/call',
    { name: remoteToolName, arguments: args ?? {} },
    timeoutMs,
  );
  if (msg?.error) {
    throw new Error(`MCP error (${msg.error.code ?? 'unknown'}): ${msg.error.message ?? JSON.stringify(msg.error)}`);
  }
  const result = msg?.result ?? {};
  const isError = Boolean(result.isError);
  let text = '';
  if (Array.isArray(result.content)) {
    text = result.content
      .map((part: any) => {
        if (typeof part?.text === 'string') return part.text;
        return JSON.stringify(part);
      })
      .join('\n');
  } else if (typeof result === 'string') {
    text = result;
  } else {
    text = JSON.stringify(result);
  }
  if (text.length > MAX_TOOL_OUTPUT_CHARS) {
    text = `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}…(truncated)`;
  }
  return { output: text || '(empty MCP result)', ok: !isError };
}

export function closeStdioMcpServer(serverId: string): void {
  const conn = pool.get(serverId);
  if (conn) conn.close();
}

export function closeStdioMcpServers(): void {
  for (const conn of [...pool.values()]) {
    conn.close();
  }
  pool.clear();
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
}

export function activeStdioMcpServerCount(): number {
  return pool.size;
}

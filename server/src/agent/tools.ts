import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { WebSocket } from 'ws';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { ssrfSafeFetch, validateExternalUrl } from '../lib/vault.js';
import { env } from '../env.js';
import { appendRow, getBotRow, listRoutines, toRoutine, describeCron } from '../store.js';
import { batchActions, executeComposio, hasComposio, LOOKUP_META_TOOLS, MULTI_EXECUTE, SANDBOX_META_TOOLS, toolkitInfo } from '../composio.js';
import { activeComputeProvider, workspaceDirFor } from '../compute/index.js';
import { cdpHttpRequest } from '../compute/docker.js';
import { resolveProviderSecret } from '../providers/registry.js';
import { memoryProviderFor } from '../memory/ali-memory.js';
import { evaluatePolicy, recordAudit } from '../policy/broker.js';
import { createBot, UserError } from '../bots.js';
import { scheduleRoutine, unscheduleRoutine } from '../routines.js';
import { createEventRoutine, deleteEventTrigger, describeEvent, listTriggerTypes } from '../triggers.js';
import { setCheckins } from '../proactive.js';
import { createRoom, postToRoom } from './rooms.js';
import { createBotSkill, findBotSkill, listBotSkills, updateBotSkill } from './skills.js';
import { listMcpServers, setBotMcpServerIds } from '../mcp/client.js';
import { createStructuredDelegation, listDelegations } from '../runtime/delegations.js';
import { LEGAL_TOOLS } from '../legal/tools.js';
import type { ActivityKind } from '../types.js';
import { Cron } from 'croner';

export interface ToolCtx {
  userId: string;
  botId: string;
  runId?: string;
  matterId?: string | null;
  delegationBatchId?: string;
  enqueueBotMessage: (fromBotId: string, toBotId: string, text: string, depth: number) => void;
  enqueueRoomTrigger?: (botId: string, trigger: any) => void;
  enqueueDelegation?: (botId: string, trigger: any) => void;
  depth: number;
  taintLevel?: 0 | 1 | 2 | 3;
}

export const SANDBOX_TOOLS: ReadonlySet<string> = new Set([
  'sandbox_exec',
  'browser_screenshot',
  'browser_action',
]);

export interface ToolResult {
  /** Text handed back to the agent. */
  output: string;
  summary?: string;
  /** End the turn after this tool (e.g. a question was asked). */
  endTurn?: boolean;
}

type Impl = (args: any, ctx: ToolCtx) => Promise<ToolResult>;

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  activity: ActivityKind;
  label: string;
  impl: Impl;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

function botByName(userId: string, name: string) {
  return db.prepare('SELECT * FROM bots WHERE user_id=? AND lower(name)=lower(?)').get(userId, name.trim()) as any;
}

/** Live X research through xAI's search tool. Returns the answer text followed by the posts it cites. */
async function xSearch(a: any, apiKey: string): Promise<string> {
  const clean = (v: unknown) => (Array.isArray(v) ? v.map((h) => String(h).replace(/^@/, '').trim()).filter(Boolean).slice(0, 10) : []);
  const tool: Record<string, unknown> = { type: 'x_search' };
  const only = clean(a.handles);
  const not = clean(a.exclude_handles);
  if (only.length) tool.allowed_x_handles = only;
  else if (not.length) tool.excluded_x_handles = not;
  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (day.test(String(a.from_date ?? ''))) tool.from_date = a.from_date;
  if (day.test(String(a.to_date ?? ''))) tool.to_date = a.to_date;
  const res = await ssrfSafeFetch('https://api.x.ai/v1/responses', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(240_000),
    body: JSON.stringify({
      model: env.xaiModel,
      store: false,
      tools: [tool],
      input: [
        { role: 'system', content: 'You are a research tool used by another AI agent. Search X and answer the question precisely. For each post you rely on give the author handle, the date, engagement numbers when you can see them, and the link. No preamble and no advice.' },
        { role: 'user', content: String(a.query ?? '') },
      ],
    }),
  });
  if (!res.ok) throw new Error(`X search failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const data: any = await res.json();
  const parts: string[] = [];
  const links = new Set<string>();
  for (const item of data.output ?? []) {
    if (item?.type !== 'message') continue;
    for (const c of item.content ?? []) {
      if (typeof c?.text === 'string') parts.push(c.text);
      for (const an of c?.annotations ?? []) if (an?.url) links.add(String(an.url));
    }
  }
  for (const u of data.citations ?? []) if (typeof u === 'string') links.add(u);
  const text = parts.join('\n\n').trim() || 'No answer came back.';
  const sources = [...links].slice(0, 40);
  return (sources.length ? `${text}\n\nSources:\n${sources.map((u) => `- ${u}`).join('\n')}` : text).slice(0, 60000);
}

// ---------- workspace symlink-safe file helpers ----------

function parseRelativeSegments(rawPath: string, opts: { allowEmpty?: boolean; sanitize?: boolean } = {}): string[] {
  const input = String(rawPath ?? '').trim();
  if (/[\0\r\n]/.test(input)) throw new Error('Invalid path characters');
  if (input.startsWith('/') || input.startsWith('\\')) throw new Error('Absolute paths are not allowed');
  const trimmed = input.replace(/^\/+|\/+$/g, '');
  if (!trimmed) {
    if (opts.allowEmpty) return [];
    throw new Error('Path cannot be empty');
  }
  const parts = trimmed.split('/');
  const out: string[] = [];
  for (const rawSeg of parts) {
    if (!rawSeg || rawSeg === '.' || rawSeg === '..' || rawSeg.includes('\\')) {
      throw new Error('Path traversal is not allowed');
    }
    const seg = opts.sanitize ? rawSeg.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) : rawSeg;
    if (!seg || seg === '.' || seg === '..') {
      throw new Error('Invalid path segment');
    }
    out.push(seg);
  }
  return out;
}

async function resolveSafeDirectory(realRoot: string, segments: string[], create: boolean): Promise<string> {
  let cur = realRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const st = await fs.lstat(cur).catch(() => null);
    if (st) {
      if (st.isSymbolicLink()) throw new Error('Refusing to traverse symlink inside workspace');
      if (!st.isDirectory()) throw new Error(`Expected directory at ${seg}`);
    } else if (create) {
      await fs.mkdir(cur, { mode: 0o755 });
    } else {
      throw new Error(`Directory not found: ${segments.join('/')}`);
    }
    const realCur = fsSync.realpathSync(cur);
    if (realCur !== realRoot && !realCur.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error('Workspace containment check failed');
    }
  }
  return cur;
}

async function writeWorkspaceFileSafe(
  botId: string,
  rawPath: string,
  data: string | Buffer,
): Promise<{ filename: string; path: string }> {
  const realRoot = fsSync.realpathSync(workspaceDirFor(botId));
  const segments = parseRelativeSegments(rawPath, { sanitize: true });
  const parentDir = await resolveSafeDirectory(realRoot, segments.slice(0, -1), true);
  const target = path.join(parentDir, segments[segments.length - 1]);

  const existing = await fs.lstat(target).catch(() => null);
  if (existing?.isSymbolicLink()) throw new Error('Refusing to overwrite symlink in workspace');
  if (existing?.isDirectory()) throw new Error('Target path is a directory');

  const flags =
    fsSync.constants.O_WRONLY |
    fsSync.constants.O_CREAT |
    fsSync.constants.O_TRUNC |
    fsSync.constants.O_NOFOLLOW;
  const fh = await fs.open(target, flags, 0o644);
  try {
    if (typeof data === 'string') await fh.writeFile(data, 'utf8');
    else await fh.writeFile(data);
  } finally {
    await fh.close();
  }

  const realTarget = fsSync.realpathSync(target);
  if (!realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error('Workspace containment check failed after write');
  }
  return { filename: segments.join('/'), path: target };
}

async function readWorkspaceFileSafe(
  botId: string,
  rawPath: string,
  maxBytes: number,
): Promise<{ path: string; size: number; truncated: boolean; content: string }> {
  const realRoot = fsSync.realpathSync(workspaceDirFor(botId));
  const segments = parseRelativeSegments(rawPath, { sanitize: false });
  const parentDir = await resolveSafeDirectory(realRoot, segments.slice(0, -1), false);
  const target = path.join(parentDir, segments[segments.length - 1]);

  const st = await fs.lstat(target);
  if (st.isSymbolicLink()) throw new Error('Refusing to read symlink in workspace');

  const fh = await fs.open(target, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
  try {
    const fstat = await fh.stat();
    if (!fstat.isFile()) throw new Error('Target is not a regular file');
    const toRead = Math.min(fstat.size, maxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return {
      path: segments.join('/'),
      size: fstat.size,
      truncated: fstat.size > maxBytes,
      content: buf.subarray(0, offset).toString('utf8'),
    };
  } finally {
    await fh.close();
  }
}

async function listWorkspaceFilesSafe(
  botId: string,
  rawPath?: string,
): Promise<{ path: string; files: { name: string; size: number; modifiedAt: number; isDir: boolean }[] }> {
  const realRoot = fsSync.realpathSync(workspaceDirFor(botId));
  const segments = parseRelativeSegments(rawPath ?? '', { allowEmpty: true, sanitize: false });
  const targetDir = segments.length ? await resolveSafeDirectory(realRoot, segments, false) : realRoot;

  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  const files: { name: string; size: number; modifiedAt: number; isDir: boolean }[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(targetDir, entry.name);
    const lst = await fs.lstat(full).catch(() => null);
    if (!lst) continue;
    if (lst.isSymbolicLink()) {
      try {
        const realTarget = fsSync.realpathSync(full);
        if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) continue;
        const st = await fs.stat(realTarget);
        files.push({
          name: entry.name,
          size: st.size,
          modifiedAt: Math.round(st.mtimeMs),
          isDir: st.isDirectory(),
        });
      } catch {
        continue; // skip broken or out-of-workspace symlinks
      }
    } else {
      files.push({
        name: entry.name,
        size: lst.size,
        modifiedAt: Math.round(lst.mtimeMs),
        isDir: lst.isDirectory(),
      });
    }
  }
  files.sort((a, b) => Number(b.isDir) - Number(a.isDir) || b.modifiedAt - a.modifiedAt);
  return { path: segments.join('/'), files };
}

// ---------- CDP helper for browser_action ----------

async function runCdpAction(
  cdpSock: string,
  args: Record<string, any>,
): Promise<Record<string, unknown>> {
  const targets: any[] = await cdpHttpRequest(cdpSock, '/json/list');
  const page =
    targets.find((t) => t.type === 'page' && t.id && !String(t.url ?? '').startsWith('devtools://')) ??
    targets.find((t) => t.type === 'page' && t.id) ??
    targets[0];
  if (!page?.id) throw new Error('No open browser tab in sandbox');

  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const ws = new WebSocket(`ws+unix://${cdpSock}:/devtools/page/${page.id}`);
    let seq = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch { /* ignore */ }
      reject(new Error('Browser CDP action timed out'));
    }, 15_000);

    const call = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((res, rej) => {
        const id = seq++;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const p = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP command failed'));
          else p.resolve(msg.result ?? {});
        }
      } catch { /* ignore */ }
    });

    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    ws.on('open', async () => {
      try {
        const action = String(args.action ?? '').trim();
        switch (action) {
          case 'navigate': {
            const url = String(args.url ?? '').trim();
            if (!/^https?:\/\//i.test(url)) throw new Error('navigate url must start with http:// or https://');
            // Pre-flight SSRF check before asking Chrome to navigate (never allow loopback even if ALLOW_LOCAL_MODEL_URLS=1; egress proxy also enforces DNS-pinned isolation on all subresources/redirects).
            await validateExternalUrl(url, { allowLocal: false, allowRemoteHttp: true });
            await call('Page.enable');
            const nav = await call('Page.navigate', { url });
            if (nav.errorText) throw new Error(`Navigation failed: ${nav.errorText}`);
            await new Promise((r) => setTimeout(r, 800));
            const info = await call('Runtime.evaluate', {
              expression: 'JSON.stringify({ url: location.href, title: document.title })',
              returnByValue: true,
            });
            const parsed = JSON.parse(String(info?.result?.value ?? '{}'));
            resolve({ ok: true, action, ...parsed });
            break;
          }
          case 'click': {
            let x = Number(args.x);
            let y = Number(args.y);
            if (args.selector) {
              const sel = JSON.stringify(String(args.selector));
              const evalRes = await call('Runtime.evaluate', {
                expression: `(() => { const el = document.querySelector(${sel}); if (!el) return null; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
                returnByValue: true,
              });
              const coords = evalRes?.result?.value;
              if (!coords) throw new Error(`Selector not found: ${args.selector}`);
              x = coords.x;
              y = coords.y;
            }
            if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('click requires x/y coordinates or a valid selector');
            await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
            await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
            resolve({ ok: true, action, x, y });
            break;
          }
          case 'type': {
            const text = String(args.text ?? '');
            if (args.selector) {
              const sel = JSON.stringify(String(args.selector));
              const focused = await call('Runtime.evaluate', {
                expression: `(() => { const el = document.querySelector(${sel}); if (!el) return false; el.focus(); return true; })()`,
                returnByValue: true,
              });
              if (!focused?.result?.value) throw new Error(`Selector not found: ${args.selector}`);
            }
            await call('Input.insertText', { text: text.slice(0, 16_000) });
            resolve({ ok: true, action, length: text.length });
            break;
          }
          case 'key': {
            const key = String(args.key ?? '').trim();
            if (!key) throw new Error('key action requires a key name');
            await call('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key.length === 1 ? key : undefined });
            await call('Input.dispatchKeyEvent', { type: 'keyUp', key });
            resolve({ ok: true, action, key });
            break;
          }
          case 'scroll': {
            const x = Number.isFinite(Number(args.x)) ? Number(args.x) : 400;
            const y = Number.isFinite(Number(args.y)) ? Number(args.y) : 400;
            const deltaY = Number.isFinite(Number(args.delta_y)) ? Number(args.delta_y) : 400;
            await call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
            resolve({ ok: true, action, deltaY });
            break;
          }
          case 'eval': {
            const expr = String(args.text ?? '');
            if (!expr) throw new Error('eval requires text (JS expression)');
            const res = await call('Runtime.evaluate', {
              expression: expr,
              returnByValue: true,
              awaitPromise: true,
            });
            if (res.exceptionDetails) {
              throw new Error(res.exceptionDetails.text || res.exceptionDetails.exception?.description || 'Evaluation error');
            }
            resolve({ ok: true, action, value: res?.result?.value ?? null });
            break;
          }
          case 'get_url': {
            const info = await call('Runtime.evaluate', {
              expression: 'JSON.stringify({ url: location.href, title: document.title })',
              returnByValue: true,
            });
            resolve({ ok: true, action, ...JSON.parse(String(info?.result?.value ?? '{}')) });
            break;
          }
          case 'get_text': {
            const info = await call('Runtime.evaluate', {
              expression: 'document.body?.innerText?.slice(0, 16000) ?? ""',
              returnByValue: true,
            });
            resolve({ ok: true, action, text: String(info?.result?.value ?? '') });
            break;
          }
          default:
            throw new Error(`Unsupported browser action: ${action}`);
        }
      } catch (e: any) {
        reject(e instanceof Error ? e : new Error(String(e)));
      } finally {
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
      }
    });
  });
}


export const TOOLS: ToolDef[] = [
  {
    name: 'save_file',
    description: "Save a finished deliverable (report, notes, CSV, code, markdown) to your Library workspace so the user can open and download it.",
    parameters: obj({ filename: { type: 'string', description: 'e.g. briefing-2026-11-09.md' }, content: { type: 'string' } }, ['filename', 'content']),
    activity: 'drafting_file',
    label: 'Saving a file',
    impl: async (a, ctx) => {
      const saved = await writeWorkspaceFileSafe(ctx.botId, String(a.filename ?? 'file.txt'), String(a.content ?? ''));
      return { output: JSON.stringify({ ok: true, filename: saved.filename, path: saved.path }), summary: `Saved ${saved.filename}` };
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file from your Library workspace folder.',
    parameters: obj({
      path: { type: 'string', description: 'Relative path inside your workspace, e.g. report.md' },
      max_bytes: { type: 'number', description: 'Max bytes to read (default 64000, max 200000)' },
    }, ['path']),
    activity: 'working',
    label: 'Reading a file',
    impl: async (a, ctx) => {
      const maxBytes = Math.min(200_000, Math.max(1024, Number(a.max_bytes) || 64_000));
      const res = await readWorkspaceFileSafe(ctx.botId, String(a.path ?? ''), maxBytes);
      return { output: JSON.stringify({ ok: true, ...res }), summary: `Read ${res.path}` };
    },
  },
  {
    name: 'list_files',
    description: 'List files and subdirectories in your Library workspace folder.',
    parameters: obj({
      path: { type: 'string', description: 'Optional relative subdirectory inside your workspace (defaults to root)' },
    }),
    activity: 'working',
    label: 'Listing files',
    impl: async (a, ctx) => {
      const res = await listWorkspaceFilesSafe(ctx.botId, typeof a.path === 'string' ? a.path : undefined);
      return { output: JSON.stringify({ ok: true, ...res }), summary: `Listed ${res.files.length} item(s)` };
    },
  },
  {
    name: 'memory_search',
    description: 'Search long-term memory for past facts, preferences, project briefs, and notes relevant to the current task.',
    parameters: obj({ query: { type: 'string', description: 'What to look up in memory.' }, limit: { type: 'number' } }, ['query']),
    activity: 'remembering',
    label: 'Searching memory',
    impl: async (a, ctx) => {
      const user = db.prepare('SELECT id, email FROM users WHERE id=?').get(ctx.userId) as any;
      const provider = memoryProviderFor(user);
      const hits = await provider.recall(ctx.botId, String(a.query ?? ''), Math.min(10, Math.max(1, Number(a.limit) || 5)));
      return { output: JSON.stringify({ provider: provider.id, hits }), summary: `Found ${hits.length} memory hit(s)` };
    },
  },
  {
    name: 'memory_propose_save',
    description: 'Propose saving a durable fact or preference to long-term memory. Shows a confirmation card for the user to ratify before writing.',
    parameters: obj({ text: { type: 'string', description: 'Concise fact or preference to remember.' } }, ['text']),
    activity: 'remembering',
    label: 'Proposing memory',
    impl: async (a, ctx) => {
      const text = String(a.text ?? '').trim().slice(0, 2000);
      if (!text) return { output: 'Memory text cannot be empty.' };
      appendRow(ctx.botId, 'card', { type: 'card', card: 'memory', botId: ctx.botId, text, status: 'pending' } as any);
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: 'Proposed memory card shown to the user for ratification.', summary: 'Proposed memory' };
    },
  },
  {
    name: 'sandbox_exec',
    description: 'Run a shell command inside this bot\'s isolated Docker sandbox (/workspace). Disabled when headless.',
    parameters: obj({ command: { type: 'string', description: 'Shell command to execute inside the container.' }, timeout_sec: { type: 'number' } }, ['command']),
    activity: 'running_commands',
    label: 'Running sandbox command',
    impl: async (a, ctx) => {
      const compute = activeComputeProvider();
      const bot = getBotRow(ctx.botId);
      const botTier = (bot?.compute_tier || 'headless') as 'headless' | 'browser' | 'desktop';
      if (!compute || botTier === 'headless') {
        return { output: 'Sandbox execution is disabled on Tier 1 (headless). Enable Docker or E2B compute and switch this bot to Tier 2 (browser) or Tier 3 (desktop) in Bot Settings.' };
      }
      const tier = botTier === 'desktop' ? 'desktop' : 'browser';
      await compute.acquire(ctx.botId, ctx.userId, tier);
      const timeoutMs = Math.min(120_000, Math.max(2_000, (Number(a.timeout_sec) || 30) * 1000));
      const r = await compute.execShell(ctx.botId, ['bash', '-lc', String(a.command ?? '')], { timeoutMs });
      const combined = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.slice(0, 16_000);
      return { output: JSON.stringify({ exit_code: r.exitCode, output: combined }), summary: r.exitCode === 0 ? 'Command succeeded' : `Exit ${r.exitCode}` };
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a PNG screenshot of your browser/desktop sandbox and save it into your workspace.',
    parameters: obj({
      filename: { type: 'string', description: 'Optional PNG filename in workspace (defaults to screenshot-<timestamp>.png)' },
    }),
    activity: 'browsing_web',
    label: 'Taking a screenshot',
    impl: async (a, ctx) => {
      const compute = activeComputeProvider();
      const bot = getBotRow(ctx.botId);
      const botTier = (bot?.compute_tier || 'headless') as 'headless' | 'browser' | 'desktop';
      if (!compute || botTier === 'headless') {
        return { output: 'Browser screenshot is disabled on Tier 1 (headless). Enable Docker or E2B compute and switch this bot to Tier 2 (browser) or Tier 3 (desktop) in Bot Settings.' };
      }
      const tier = botTier === 'desktop' ? 'desktop' : 'browser';
      await compute.acquire(ctx.botId, ctx.userId, tier);
      const buf = await compute.screenshot(ctx.botId);
      const rawName = String(a.filename ?? `screenshot-${Date.now()}.png`).trim() || `screenshot-${Date.now()}.png`;
      const name = rawName.endsWith('.png') ? rawName : `${rawName}.png`;
      const saved = await writeWorkspaceFileSafe(ctx.botId, name, buf);
      return {
        output: JSON.stringify({ ok: true, filename: saved.filename, path: saved.path, bytes: buf.length, mime: 'image/png' }),
        summary: `Captured ${saved.filename}`,
      };
    },
  },
  {
    name: 'browser_action',
    description: 'Control the browser in your sandbox via CDP: navigate, click, type, key, scroll, eval, get_url, or get_text.',
    parameters: obj({
      action: { type: 'string', enum: ['navigate', 'click', 'type', 'key', 'scroll', 'eval', 'get_url', 'get_text'], description: 'Browser action to perform' },
      url: { type: 'string', description: 'Target http/https URL for navigate' },
      selector: { type: 'string', description: 'Optional CSS selector for click or type' },
      x: { type: 'number', description: 'X coordinate for click or scroll' },
      y: { type: 'number', description: 'Y coordinate for click or scroll' },
      text: { type: 'string', description: 'Text for type or JavaScript expression for eval' },
      key: { type: 'string', description: 'Key name for key action (e.g. Enter, Tab, Escape)' },
      delta_y: { type: 'number', description: 'Vertical scroll delta in pixels' },
    }, ['action']),
    activity: 'browsing_web',
    label: 'Using the browser',
    impl: async (a, ctx) => {
      const compute = activeComputeProvider();
      const bot = getBotRow(ctx.botId);
      const botTier = (bot?.compute_tier || 'headless') as 'headless' | 'browser' | 'desktop';
      if (!compute || botTier === 'headless') {
        return { output: 'Browser control is disabled on Tier 1 (headless). Enable Docker or E2B compute and switch this bot to Tier 2 (browser) or Tier 3 (desktop) in Bot Settings.' };
      }
      const tier = botTier === 'desktop' ? 'desktop' : 'browser';
      const handle = await compute.acquire(ctx.botId, ctx.userId, tier);
      if (!handle.cdpSocketPath) {
        return { output: `Direct CDP control is unavailable on provider "${compute.id}". Use sandbox_exec or browser_screenshot instead.` };
      }
      const res = await runCdpAction(handle.cdpSocketPath, a ?? {});
      return { output: JSON.stringify(res), summary: `Browser ${String(a.action)}` };
    },
  },
  {
    name: 'x_search',
    description: "Research X (Twitter) live: what people are posting about a topic, what is going viral, reactions to news, or one account's recent posts. Returns a written answer with links to the posts. Ask one focused question per call and say what you want back, e.g. \"the 10 most-engaged posts about AI agents from the last 48 hours, with author, likes and link\".",
    parameters: obj({
      query: { type: 'string', description: 'What to find out, in plain words.' },
      handles: { type: 'array', items: { type: 'string' }, description: 'Only search posts from these accounts (without @). Up to 10.' },
      exclude_handles: { type: 'array', items: { type: 'string' }, description: 'Leave out posts from these accounts.' },
      from_date: { type: 'string', description: 'Earliest post date, YYYY-MM-DD.' },
      to_date: { type: 'string', description: 'Latest post date, YYYY-MM-DD.' },
    }, ['query']),
    activity: 'searching_web',
    label: 'Searching X',
    impl: async (a, ctx) => {
      const apiKey = await resolveProviderSecret(ctx.userId, 'xai');
      if (!apiKey) return { output: 'X search is unavailable because no xAI API key is configured in Model Providers or XAI_API_KEY.' };
      const r = await xSearch(a, apiKey);
      return { output: r, summary: 'Searched X' };
    },
  },
  {
    name: 'create_routine',
    description: 'Create a recurring routine you will run on a schedule. `schedule` is a 5-field cron expression (minute hour day-of-month month day-of-week), e.g. "0 8 * * 1-5" for weekdays at 8:00. Set `require_dry_run: true` to stage the routine in Supervised Dry-Run mode before arming cron.',
    parameters: obj({
      name: { type: 'string' },
      prompt: { type: 'string' },
      schedule: { type: 'string' },
      timezone: { type: 'string', description: 'IANA timezone, e.g. America/New_York' },
      require_dry_run: { type: 'boolean', description: 'When true, stage routine paused in dry_run_pending state until the user completes a supervised dry-run.' },
    }, ['name', 'prompt', 'schedule']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      try { new Cron(a.schedule, { paused: true, timezone: a.timezone || 'UTC' }); } catch (e: any) { return { output: `Invalid schedule: ${e.message}` }; }
      const id = newId('rt');
      const requireDryRun = Boolean(a.require_dry_run);
      const enabled = requireDryRun ? 0 : 1;
      const lifecycleState = requireDryRun ? 'dry_run_pending' : 'active';
      db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,lifecycle_state,consecutive_failures,created_at) VALUES (?,?,?,?,?,?,?,?,0,?)')
        .run(id, ctx.botId, a.name, a.prompt, a.schedule, a.timezone || 'UTC', enabled, lifecycleState, now());
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));
      if (!requireDryRun) scheduleRoutine(r);
      appendRow(ctx.botId, 'event', {
        type: 'event',
        event: 'routine-created',
        text: `${requireDryRun ? 'Routine staged (Dry-Run Required)' : 'Routine created'}: ${a.name} · ${describeCron(a.schedule)}`,
        ref: id,
      });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: JSON.stringify({ ok: true, routine: r }), summary: `${requireDryRun ? 'Staged' : 'Created'} routine ${a.name}` };
    },
  },
  {
    name: 'list_event_triggers',
    description: 'List the event triggers a connected app offers (e.g. new email, new Slack message, new GitHub PR), with each trigger\'s config fields. Use before create_event_routine.',
    parameters: obj({ toolkit: { type: 'string', description: 'Composio toolkit slug, e.g. gmail, slack, github, googlecalendar' } }, ['toolkit']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a) => {
      if (!hasComposio()) return { output: 'Connected apps are unavailable because COMPOSIO_API_KEY is not configured.' };
      return { output: JSON.stringify(await listTriggerTypes(String(a.toolkit).toLowerCase())) };
    },
  },
  {
    name: 'create_event_routine',
    description: 'Create a routine that runs whenever an event happens in a connected app (instead of on a schedule). `trigger_slug` comes from list_event_triggers; `config_json` is a JSON object string with that trigger\'s config fields (use "{}" if none). `prompt` is what you will do each time, given the event payload.',
    parameters: obj({ name: { type: 'string' }, prompt: { type: 'string' }, trigger_slug: { type: 'string' }, config_json: { type: 'string' } }, ['name', 'prompt', 'trigger_slug']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      if (!hasComposio()) return { output: 'Connected apps are unavailable because COMPOSIO_API_KEY is not configured.' };
      let config: Record<string, unknown> = {};
      try { config = a.config_json ? JSON.parse(a.config_json) : {}; } catch { return { output: 'config_json must be a JSON object string.' }; }
      try {
        const r = await createEventRoutine(ctx.userId, ctx.botId, { name: a.name, prompt: a.prompt, trigger_slug: a.trigger_slug, config });
        appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeEvent(`event:${String(a.trigger_slug).toUpperCase()}`)}`, ref: r.id });
        hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
        return { output: JSON.stringify({ ok: true, routine_id: r.id }), summary: `Created event routine ${a.name}` };
      } catch (e: any) {
        return { output: `Could not create the trigger: ${e?.message ?? e}. If the app isn't connected, call request_app_connection first.` };
      }
    },
  },
  {
    name: 'stay_silent',
    description: 'End this turn without sending the user anything. Use during check-ins, routines or bot-to-bot exchanges when there is nothing worth telling the user.',
    parameters: obj({ reason: { type: 'string' } }),
    activity: 'working',
    label: 'Finishing up',
    impl: async () => ({ output: 'OK, staying silent. End your turn now without writing a reply.', endTurn: true, summary: 'Stayed silent' }),
  },
  {
    name: 'set_checkins',
    description: "Turn proactive check-ins on or off and set when they happen (only the primary Bot does check-ins). times are local 24h 'HH:MM' strings; timezone is IANA (e.g. America/Los_Angeles). Ask the user for their timezone if you don't know it.",
    parameters: obj({ enabled: { type: 'boolean' }, times: { type: 'array', items: { type: 'string' } }, timezone: { type: 'string' } }, ['enabled']),
    activity: 'working',
    label: 'Updating check-ins',
    impl: async (a, ctx) => {
      try {
        const r = setCheckins(ctx.userId, { enabled: !!a.enabled, times: a.times, timezone: a.timezone });
        return { output: JSON.stringify({ ok: true, ...r }), summary: r.enabled ? `Check-ins at ${r.times.join(', ')} ${r.timezone}` : 'Check-ins off' };
      } catch (e: any) {
        return { output: `Could not update check-ins: ${e?.message ?? e}` };
      }
    },
  },
  {
    name: 'list_routines',
    description: 'List your routines.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking routines',
    impl: async (_a, ctx) => ({ output: JSON.stringify(listRoutines(ctx.botId)) }),
  },
  {
    name: 'update_routine',
    description: 'Change or pause one of your routines.',
    parameters: obj({ routine_id: { type: 'string' }, name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string' }, enabled: { type: 'boolean' } }, ['routine_id']),
    activity: 'working',
    label: 'Updating a routine',
    impl: async (a, ctx) => {
      const cur = db.prepare('SELECT * FROM routines WHERE id=? AND bot_id=?').get(a.routine_id, ctx.botId) as any;
      if (!cur) return { output: 'No such routine.' };
      const next = { ...cur, name: a.name ?? cur.name, prompt: a.prompt ?? cur.prompt, schedule: a.schedule ?? cur.schedule, timezone: a.timezone ?? cur.timezone, enabled: a.enabled === undefined ? cur.enabled : a.enabled ? 1 : 0 };
      if (String(next.schedule).startsWith('event:')) {
        if (!/^event:[A-Z0-9_]{3,80}$/i.test(String(next.schedule))) {
          return { output: `Invalid event schedule: ${next.schedule}` };
        }
        next.schedule = `event:${String(next.schedule).slice(6).toUpperCase()}`;
      } else {
        try { new Cron(next.schedule, { paused: true, timezone: next.timezone }); } catch (e: any) { return { output: `Invalid schedule: ${e.message}` }; }
      }
      db.prepare('UPDATE routines SET name=?,prompt=?,schedule=?,timezone=?,enabled=? WHERE id=?').run(next.name, next.prompt, next.schedule, next.timezone, next.enabled, cur.id);
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(cur.id));
      r.enabled ? scheduleRoutine(r) : unscheduleRoutine(r.id);
      appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-updated', text: `Routine updated: ${r.name} · ${r.enabled ? r.description : 'Paused'}`, ref: r.id });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: JSON.stringify({ ok: true, routine: r }) };
    },
  },
  {
    name: 'delete_routine',
    description: 'Delete one of your routines.',
    parameters: obj({ routine_id: { type: 'string' } }, ['routine_id']),
    activity: 'working',
    label: 'Removing a routine',
    impl: async (a, ctx) => {
      // Its own routines only, and checked first: otherwise naming another bot's routine would stop
      // its schedule and delete its trigger even though the row itself stayed.
      const cur = db.prepare('SELECT id FROM routines WHERE id=? AND bot_id=?').get(a.routine_id, ctx.botId) as any;
      if (!cur) return { output: 'No such routine.' };
      unscheduleRoutine(cur.id);
      await deleteEventTrigger(cur.id);
      db.prepare('DELETE FROM routines WHERE id=? AND bot_id=?').run(cur.id, ctx.botId);
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: 'Deleted.' };
    },
  },
  {
    name: 'create_task',
    description: 'Track a piece of work the user asked for as a task (use one per request when asked for several things at once).',
    parameters: obj({ title: { type: 'string' } }, ['title']),
    activity: 'working',
    label: 'Making a task',
    impl: async (a, ctx) => {
      const id = newId('task');
      db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,'working',?,?)").run(id, ctx.botId, a.title, now(), now());
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: JSON.stringify({ task_id: id }) };
    },
  },
  {
    name: 'update_task',
    description: 'Update a task: state is working, needs_input, or done.',
    parameters: obj({ task_id: { type: 'string' }, state: { type: 'string', enum: ['working', 'needs_input', 'done'] }, note: { type: 'string' } }, ['task_id', 'state']),
    activity: 'working',
    label: 'Updating a task',
    impl: async (a, ctx) => {
      db.prepare('UPDATE tasks SET state=?, note=COALESCE(?, note), updated_at=? WHERE id=? AND bot_id=?').run(a.state, a.note ?? null, now(), a.task_id, ctx.botId);
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: 'Updated.' };
    },
  },
  {
    name: 'send_to_bot',
    description: "Send a message to another Bot on the user's team (by name) to delegate work or ask a question. Their reply will arrive later as a new message to you.",
    parameters: obj({ bot_name: { type: 'string' }, message: { type: 'string' } }, ['bot_name', 'message']),
    activity: 'messaging_named',
    label: 'Messaging a Bot',
    impl: async (a, ctx) => {
      const target = botByName(ctx.userId, a.bot_name);
      if (!target) return { output: `No bot named "${a.bot_name}". Team: ${(db.prepare('SELECT name FROM bots WHERE user_id=?').all(ctx.userId) as any[]).map((b) => b.name).join(', ')}` };
      if (target.id === ctx.botId) return { output: 'That is you.' };
      if (target.kind === 'room') return { output: `"${target.name}" is a group chat; use post_to_group instead.` };
      if (ctx.depth >= 3) return { output: 'Too many hops between bots; answer the user directly instead.' };
      ctx.enqueueBotMessage(ctx.botId, target.id, String(a.message), ctx.depth + 1);
      return { output: `Sent to ${target.name}. Their reply will come back to you as a message.`, summary: `Messaged ${target.name}` };
    },
  },
  {
    name: 'create_bot',
    description:
      "Propose and create a new AI teammate bot on the user's team. Always requires user approval via an ApprovalCard before creation. Once approved, the bot appears immediately in the user's sidebar and can be messaged via send_to_bot.",
    parameters: obj(
      {
        name: { type: 'string', description: 'Short display name for the new teammate (1-60 chars), e.g. "Maya" or "Marketing".' },
        role: { type: 'string', description: 'Short role or title shown under the name (max 80 chars), e.g. "Social Media & Content Strategist".' },
        description: { type: 'string', description: 'Concise summary of what this teammate handles (max 1000 chars).' },
        instructions: {
          type: 'string',
          description: 'Detailed standing operating instructions, voice/tone rules, deliverables, and workflows for this teammate (max 20000 chars).',
        },
        compute_tier: {
          type: 'string',
          enum: ['headless', 'browser', 'desktop'],
          description: 'Compute tier: "headless" (default, 0 MB, API/tools only), "browser" (Chromium CDP sandbox), or "desktop" (full X11 desktop).',
        },
        avatar_color: {
          type: 'string',
          enum: ['brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'],
          description: 'Optional avatar color.',
        },
        avatar_shape: {
          type: 'string',
          enum: [
            'blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder',
            'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop',
            'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star',
          ],
          description: 'Optional avatar shape.',
        },
      },
      ['name'],
    ),
    activity: 'working',
    label: 'Creating a teammate',
    impl: async (a, ctx) => {
      const cleanName = String(a?.name ?? '').trim().slice(0, 60);
      if (!cleanName) return { output: JSON.stringify({ ok: false, error: 'A non-empty bot name is required.' }) };

      const existing = db
        .prepare("SELECT id, name FROM bots WHERE user_id=? AND LOWER(name)=LOWER(?) AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0")
        .get(ctx.userId, cleanName) as { id: string; name: string } | undefined;
      if (existing) {
        return {
          output: JSON.stringify({
            ok: false,
            error: `A teammate named "${existing.name}" already exists (id: ${existing.id}). Pick a different name or collaborate with them using send_to_bot.`,
          }),
        };
      }

      const rawTier = typeof a?.compute_tier === 'string' ? a.compute_tier.trim().toLowerCase() : 'headless';
      const computeTier: 'headless' | 'browser' | 'desktop' =
        rawTier === 'browser' || rawTier === 'desktop' ? rawTier : 'headless';

      try {
        const bot = createBot(ctx.userId, {
          name: cleanName,
          label: typeof a?.role === 'string' ? a.role.trim().slice(0, 80) : '',
          description: typeof a?.description === 'string' ? a.description.trim().slice(0, 1000) : '',
          instructions: typeof a?.instructions === 'string' ? a.instructions.slice(0, 20_000) : '',
          computeTier,
          avatarColor: typeof a?.avatar_color === 'string' ? a.avatar_color : undefined,
          avatarShape: typeof a?.avatar_shape === 'string' ? a.avatar_shape : undefined,
        });
        recordAudit({
          userId: ctx.userId,
          botId: ctx.botId,
          actor: 'bot',
          action: 'tool:create_bot',
          detail: { createdBotId: bot.id, name: bot.name, label: bot.label, computeTier: bot.computeTier },
        });
        return {
          output: JSON.stringify({
            ok: true,
            bot: {
              id: bot.id,
              name: bot.name,
              role: bot.label,
              description: bot.description,
              compute_tier: bot.computeTier,
            },
            note: `${bot.name} is now on the team and visible in the user's sidebar. You can message them anytime using send_to_bot.`,
          }),
          summary: `Created bot ${bot.name}`,
        };
      } catch (err) {
        if (err instanceof UserError) {
          return { output: JSON.stringify({ ok: false, error: err.message }) };
        }
        throw err;
      }
    },
  },
  {
    name: 'create_group',
    description: "Create a group chat between the user and several Bots on the team (by name). It appears in the user's sidebar; when the user posts there, the relevant Bots answer.",
    parameters: obj({ name: { type: 'string' }, bot_names: { type: 'array', items: { type: 'string' } } }, ['name', 'bot_names']),
    activity: 'working',
    label: 'Setting up a group',
    impl: async (a, ctx) => {
      const ids: string[] = [];
      const missing: string[] = [];
      for (const n of (a.bot_names ?? []) as string[]) {
        const b = botByName(ctx.userId, n);
        if (b && b.kind !== 'room') ids.push(b.id); else missing.push(n);
      }
      if (ids.length < 2) return { output: `A group needs at least 2 Bots. Not found: ${missing.join(', ') || 'none'}.` };
      const id = createRoom(ctx.userId, String(a.name), [...new Set(ids)]);
      appendRow(id, 'event', { type: 'event', event: 'bot-message', text: `Group created with ${(a.bot_names as string[]).filter((n) => !missing.includes(n)).join(', ')}` });
      return { output: JSON.stringify({ ok: true, group_id: id, missing }), summary: `Created group ${a.name}` };
    },
  },
  {
    name: 'post_to_group',
    description: 'Post a message into a group chat you are a member of. You can @mention another group member (e.g. @Name) to wake them for a follow-up turn in the group discussion.',
    parameters: obj({ group_name: { type: 'string' }, text: { type: 'string' } }, ['group_name', 'text']),
    activity: 'messaging_named',
    label: 'Posting to the group',
    impl: async (a, ctx) => {
      const out = postToRoom(ctx.botId, String(a.group_name), String(a.text), ctx.taintLevel ?? 2, {
        depth: ctx.depth,
        enqueue: ctx.enqueueRoomTrigger,
        matterId: ctx.matterId ?? null,
      });
      return { output: out, summary: `Posted to ${a.group_name}`, endTurn: out.startsWith('Posted to the group') };
    },
  },
  {
    name: 'list_skills',
    description:
      'List your reusable skills (id, name, version, source, description). The primary Chief of Staff agent may pass target_bot_name to inspect a teammate’s skills.',
    parameters: obj({
      target_bot_name: { type: 'string', description: 'Optional teammate bot name (primary Chief of Staff only).' },
      include_body: { type: 'boolean', description: 'When true, include full step-by-step skill bodies.' },
    }),
    activity: 'working',
    label: 'Checking skills',
    impl: async (a, ctx) => {
      const caller = getBotRow(ctx.botId);
      let target = caller;
      if (typeof a?.target_bot_name === 'string' && a.target_bot_name.trim()) {
        const candidate = botByName(ctx.userId, a.target_bot_name);
        if (!candidate || candidate.kind === 'room') {
          return { output: JSON.stringify({ ok: false, error: `No teammate bot named "${a.target_bot_name}".` }) };
        }
        if (candidate.id !== ctx.botId && !caller?.is_primary) {
          return { output: JSON.stringify({ ok: false, error: 'Only the primary Chief of Staff can inspect another teammate’s skills.' }) };
        }
        target = candidate;
      }
      if (!target) return { output: JSON.stringify({ ok: false, error: 'Bot not found.' }) };
      const skills = listBotSkills(target.id).map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        version: s.version ?? 1,
        source: s.source ?? 'manual',
        ...(a?.include_body ? { body: s.body } : { preview: s.body.slice(0, 240) }),
      }));
      return {
        output: JSON.stringify({ ok: true, bot_name: target.name, skills }),
        summary: `${skills.length} skill${skills.length === 1 ? '' : 's'}`,
      };
    },
  },
  {
    name: 'read_skill',
    description:
      'Load the full step-by-step instructions (SKILL.md body) for one saved skill on demand. Always call this before executing a skill listed in ## Skills. Primary Chief of Staff may pass target_bot_name to read a teammate’s skill.',
    parameters: obj({
      skill_id: { type: 'string', description: 'Skill ID (from ## Skills or list_skills).' },
      name: { type: 'string', description: 'Skill name if skill_id is omitted.' },
      target_bot_name: { type: 'string', description: 'Optional teammate bot name (primary Chief of Staff only).' },
    }),
    activity: 'working',
    label: 'Reading skill',
    impl: async (a, ctx) => {
      const caller = getBotRow(ctx.botId);
      let target = caller;
      if (typeof a?.target_bot_name === 'string' && a.target_bot_name.trim()) {
        const candidate = botByName(ctx.userId, a.target_bot_name);
        if (!candidate || candidate.kind === 'room') {
          return { output: JSON.stringify({ ok: false, error: `No teammate bot named "${a.target_bot_name}".` }) };
        }
        if (candidate.id !== ctx.botId && !caller?.is_primary) {
          return { output: JSON.stringify({ ok: false, error: 'Only the primary Chief of Staff can read another teammate’s skills.' }) };
        }
        target = candidate;
      }
      if (!target) return { output: JSON.stringify({ ok: false, error: 'Bot not found.' }) };
      const lookup = String(a?.skill_id ?? a?.name ?? '').trim();
      if (!lookup) return { output: JSON.stringify({ ok: false, error: 'Provide skill_id or name.' }) };
      const skill = findBotSkill(target.id, lookup);
      if (!skill) return { output: JSON.stringify({ ok: false, error: `Skill "${lookup}" not found on ${target.name}.` }) };
      return {
        output: JSON.stringify({
          ok: true,
          bot_name: target.name,
          skill: {
            id: skill.id,
            name: skill.name,
            description: skill.description,
            version: skill.version ?? 1,
            source: skill.source ?? 'manual',
            body: skill.body,
          },
        }),
        summary: `Loaded skill "${skill.name}"`,
      };
    },
  },
  {
    name: 'delegate_task',
    description:
      'Delegate a structured task to a specialist teammate bot (optionally attaching workspace files copied read-only into their inbox). You can invoke delegate_task multiple times in one step for parallel fan-out; when all teammates finish, you will automatically be woken with their fenced results.',
    parameters: obj(
      {
        to_bot: { type: 'string', description: 'Name of the specialist teammate bot.' },
        objective: { type: 'string', description: 'Clear, self-contained task objective and success criteria.' },
        expected_output_schema: { type: 'string', description: 'Optional expected response format (e.g. JSON fields or markdown headings).' },
        attach_files: { type: 'array', items: { type: 'string' }, description: 'Optional relative workspace filenames to copy read-only into the teammate’s inbox.' },
        timeout_sec: { type: 'number', description: 'Optional timeout in seconds (30-3600, default 300).' },
      },
      ['to_bot', 'objective'],
    ),
    activity: 'messaging_named',
    label: 'Delegating task',
    impl: async (a, ctx) => {
      const enqueueFn =
        ctx.enqueueDelegation ??
        ((toId: string, trig: any) => {
          ctx.enqueueBotMessage(ctx.botId, toId, String(trig?.text ?? ''), trig?.depth ?? ctx.depth + 1);
        });
      const res = await createStructuredDelegation({
        userId: ctx.userId,
        parentBotId: ctx.botId,
        parentRunId: ctx.runId ?? null,
        batchId: ctx.delegationBatchId ?? newId('delb'),
        toBotName: String(a?.to_bot ?? ''),
        objective: String(a?.objective ?? ''),
        expectedOutputSchema: typeof a?.expected_output_schema === 'string' ? a.expected_output_schema : undefined,
        attachFiles: Array.isArray(a?.attach_files) ? a.attach_files.map(String) : undefined,
        timeoutSec: typeof a?.timeout_sec === 'number' ? a.timeout_sec : undefined,
        depth: ctx.depth,
        sourceTaint: ctx.taintLevel ?? 2,
        enqueue: enqueueFn,
      });
      return {
        output: JSON.stringify(res),
        summary: res.ok ? `Delegated to ${res.targetBotName}` : 'Delegation failed',
      };
    },
  },
  {
    name: 'list_delegations',
    description: 'List recent structured delegations you sent or received and their status/results.',
    parameters: obj({ limit: { type: 'number', description: 'Max rows (default 20).' } }),
    activity: 'working',
    label: 'Checking delegations',
    impl: async (a, ctx) => {
      const items = listDelegations(ctx.userId, { botId: ctx.botId, limit: typeof a?.limit === 'number' ? a.limit : 20 });
      return { output: JSON.stringify({ ok: true, delegations: items }), summary: `${items.length} delegations` };
    },
  },
  {
    name: 'search_directory',
    description:
      'Search the live cursor-synced bot directory (botdirectory.ai + built-in + local Git bots) to discover ready-to-hire specialist bots with community works/rating scores and integration readiness.',
    parameters: obj({
      query: { type: 'string', description: 'Search keywords (role, workflow, tool).' },
      category: { type: 'string', description: 'Optional category filter (e.g. Engineering, Productivity, Research, Executive).' },
      integration: { type: 'string', description: 'Optional required integration filter (e.g. gmail, github, slack).' },
      limit: { type: 'number', description: 'Max results (default 10).' },
    }),
    activity: 'searching_web',
    label: 'Searching bot directory',
    impl: async (a, ctx) => {
      const { searchCatalogBots } = await import('../catalog/sync.js');
      const res = await searchCatalogBots(ctx.userId, {
        q: typeof a?.query === 'string' ? a.query : undefined,
        category: typeof a?.category === 'string' ? a.category : undefined,
        integration: typeof a?.integration === 'string' ? a.integration : undefined,
        limit: typeof a?.limit === 'number' ? Math.min(25, a.limit) : 10,
      });
      return {
        output: JSON.stringify({
          ok: true,
          categories: res.categories,
          bots: res.bots.map((b) => ({
            slug: b.slug,
            name: b.name,
            category: b.category,
            description: b.description,
            required_tools: b.requiredTools,
            required_mcp: b.requiredMcp,
            ready_to_hire: b.readyToHire,
            missing_tools: b.missingTools,
            works_count: b.worksCount,
            rating_avg: b.ratingAvg,
            lint_severity: b.lint?.severity ?? 'clean',
          })),
        }),
        summary: `${res.bots.length} directory matches`,
      };
    },
  },
  {
    name: 'hire_directory_bot',
    description:
      'Hire a specialist bot from the directory by slug (primary Chief of Staff only; approval-gated). Compiles its Markdown contract, clamps policies to ask, wires matching MCP servers, and stages any starter schedule in Supervised Dry-Run mode.',
    parameters: obj(
      {
        slug: { type: 'string', description: 'Directory bot slug from search_directory.' },
        custom_name: { type: 'string', description: 'Optional custom display name.' },
        compute_tier: { type: 'string', enum: ['headless', 'browser', 'desktop'] },
        max_daily_spend_usd: { type: 'number', description: 'Optional per-bot daily USD spend cap.' },
      },
      ['slug'],
    ),
    activity: 'working',
    label: 'Hiring directory teammate',
    impl: async (a, ctx) => {
      const caller = getBotRow(ctx.botId);
      if (!caller?.is_primary) {
        return { output: JSON.stringify({ ok: false, error: 'Only the primary Chief of Staff can hire bots from the directory.' }) };
      }
      try {
        const { hireCatalogBotBySlug } = await import('../catalog/sync.js');
        const res = await hireCatalogBotBySlug(ctx.userId, String(a?.slug ?? ''), {
          customName: typeof a?.custom_name === 'string' ? a.custom_name : undefined,
          computeTier: a?.compute_tier === 'browser' || a?.compute_tier === 'desktop' ? a.compute_tier : undefined,
          maxDailySpendUsd: typeof a?.max_daily_spend_usd === 'number' ? a.max_daily_spend_usd : undefined,
          actor: 'bot',
          actorBotId: ctx.botId,
        });
        return {
          output: JSON.stringify({
            ok: true,
            bot: { id: res.bot.id, name: res.bot.name, role: res.bot.label, compute_tier: res.bot.computeTier },
            imported: res.imported,
          }),
          summary: `Hired ${res.bot.name}`,
        };
      } catch (err: any) {
        return { output: JSON.stringify({ ok: false, error: String(err?.message ?? err) }) };
      }
    },
  },
  {
    name: 'configure_bot_tools',
    description:
      'Configure least-privilege tool scoping, assigned external MCP servers, per-bot daily budget cap, or sandbox egress allowlist for any teammate (primary Chief of Staff only; approval-gated).',
    parameters: obj(
      {
        target_bot_name: { type: 'string', description: 'Teammate bot name to configure.' },
        allowed_toolkits: { type: 'array', items: { type: 'string' }, description: 'Optional Composio toolkit slugs allowed for this bot (empty array hides all Composio apps).' },
        mcp_server_slugs: { type: 'array', items: { type: 'string' }, description: 'Optional external MCP server slugs to assign to this bot.' },
        max_daily_spend_usd: { type: 'number', description: 'Optional per-bot daily USD budget cap.' },
        egress_allowlist: { type: 'array', items: { type: 'string' }, description: 'Optional allowed outbound domains for Tier 2/3 sandbox (e.g. ["api.github.com", "*.docs.rs"]).' },
      },
      ['target_bot_name'],
    ),
    activity: 'working',
    label: 'Configuring teammate tools',
    impl: async (a, ctx) => {
      const caller = getBotRow(ctx.botId);
      if (!caller?.is_primary) {
        return { output: JSON.stringify({ ok: false, error: 'Only the primary Chief of Staff can configure teammate tool scopes and budgets.' }) };
      }
      const target = botByName(ctx.userId, String(a?.target_bot_name ?? ''));
      if (!target || target.kind === 'room') {
        return { output: JSON.stringify({ ok: false, error: `No teammate bot named "${a?.target_bot_name}".` }) };
      }
      const sets: string[] = [];
      const params: unknown[] = [];
      if (Array.isArray(a?.allowed_toolkits)) {
        sets.push('allowed_toolkits_json=?');
        params.push(JSON.stringify(a.allowed_toolkits.map((s: any) => String(s).trim().toLowerCase()).filter(Boolean)));
      }
      if (typeof a?.max_daily_spend_usd === 'number' && a.max_daily_spend_usd > 0) {
        sets.push('max_daily_spend_usd=?');
        params.push(Math.min(1000, a.max_daily_spend_usd));
      }
      if (Array.isArray(a?.egress_allowlist)) {
        sets.push('egress_allowlist_json=?');
        params.push(JSON.stringify(a.egress_allowlist.map((s: any) => String(s).trim().toLowerCase()).filter(Boolean)));
      }
      if (sets.length) {
        params.push(now(), target.id);
        db.prepare(`UPDATE bots SET ${sets.join(', ')}, updated_at=? WHERE id=?`).run(...params);
      }
      let assignedMcps: string[] | undefined;
      if (Array.isArray(a?.mcp_server_slugs)) {
        const wanted = new Set(a.mcp_server_slugs.map((s: any) => String(s).trim().toLowerCase()));
        const servers = listMcpServers(ctx.userId);
        const ids = servers.filter((s) => wanted.has(s.slug.toLowerCase())).map((s) => s.id);
        setBotMcpServerIds(ctx.userId, target.id, ids);
        assignedMcps = servers.filter((s) => ids.includes(s.id)).map((s) => s.slug);
      }
      recordAudit({
        userId: ctx.userId,
        botId: target.id,
        actor: 'bot',
        action: 'director:configure_bot_tools',
        detail: { configuredByBotId: ctx.botId, allowedToolkits: a?.allowed_toolkits, assignedMcps, maxDailySpendUsd: a?.max_daily_spend_usd },
      });
      hub.emit(ctx.userId, { type: 'roster' });
      return {
        output: JSON.stringify({ ok: true, bot_name: target.name, assigned_mcp_servers: assignedMcps }),
        summary: `Configured ${target.name}`,
      };
    },
  },
  {
    name: 'inspect_fleet_health',
    description:
      'Audit the entire AI team’s reliability scorecards, daily spend vs per-bot budgets, pending approvals, active delegations, and circuit-broken routines (primary Chief of Staff only).',
    parameters: obj({ period_days: { type: 'number', description: 'Lookback window in days (1-90, default 7).' } }),
    activity: 'working',
    label: 'Auditing fleet health',
    impl: async (a, ctx) => {
      const caller = getBotRow(ctx.botId);
      if (!caller?.is_primary) {
        return { output: JSON.stringify({ ok: false, error: 'Only the primary Chief of Staff can inspect fleet-wide health.' }) };
      }
      const days = typeof a?.period_days === 'number' ? Math.max(1, Math.min(90, Math.floor(a.period_days))) : 7;
      const { computeFleetHealth } = await import('../runtime/eval-twin.js');
      const health = computeFleetHealth(ctx.userId, days);
      return {
        output: JSON.stringify({ ok: true, ...health }),
        summary: `${health.summary.totalBots} bots audited`,
      };
    },
  },
  {
    name: 'create_skill',
    description:
      'Propose and save a new reusable step-by-step skill (requires user approval via an ApprovalCard). Any agent can create skills for itself when it learns a repeatable workflow; the primary Chief of Staff can also pass target_bot_name to create skills for any teammate.',
    parameters: obj(
      {
        name: { type: 'string', description: 'Short descriptive skill name (1-80 chars), e.g. "Weekly competitor digest".' },
        description: { type: 'string', description: 'When to trigger/use this skill (max 300 chars).' },
        body: { type: 'string', description: 'Clear step-by-step instructions, guardrails, and expected output format (markdown, max 20000 chars).' },
        target_bot_name: { type: 'string', description: 'Optional teammate bot name to assign this skill to (primary Chief of Staff only; omit for yourself).' },
      },
      ['name', 'body'],
    ),
    activity: 'drafting_file',
    label: 'Creating a skill',
    impl: async (a, ctx) => {
      const caller = getBotRow(ctx.botId);
      let target = caller;
      let isCrossBot = false;
      if (typeof a?.target_bot_name === 'string' && a.target_bot_name.trim()) {
        const candidate = botByName(ctx.userId, a.target_bot_name);
        if (!candidate || candidate.kind === 'room') {
          return { output: JSON.stringify({ ok: false, error: `No teammate bot named "${a.target_bot_name}".` }) };
        }
        if (candidate.id !== ctx.botId) {
          if (!caller?.is_primary) {
            return { output: JSON.stringify({ ok: false, error: 'Only the primary Chief of Staff can create skills for another teammate.' }) };
          }
          isCrossBot = true;
        }
        target = candidate;
      }
      if (!target) return { output: JSON.stringify({ ok: false, error: 'Bot not found.' }) };
      const res = createBotSkill({
        userId: ctx.userId,
        botId: target.id,
        name: String(a?.name ?? ''),
        description: typeof a?.description === 'string' ? a.description : '',
        body: String(a?.body ?? ''),
        source: isCrossBot ? 'chief' : 'agent',
        actor: 'bot',
        actorBotId: ctx.botId,
      });
      if (!res.ok) return { output: JSON.stringify(res) };
      return {
        output: JSON.stringify({
          ok: true,
          bot_name: target.name,
          skill_id: res.skill.id,
          name: res.skill.name,
          version: res.skill.version,
          source: res.skill.source,
        }),
        summary: `Created skill "${res.skill.name}" for ${target.name}`,
      };
    },
  },
  {
    name: 'update_skill',
    description:
      'Propose an evolved/improved version of an existing skill (increments version; requires user approval via an ApprovalCard with a diff preview). Use after discovering edge cases, recovering from tool failures, or receiving user corrections. Primary Chief of Staff can pass target_bot_name to evolve a teammate’s skill.',
    parameters: obj(
      {
        skill_id: { type: 'string', description: 'ID of the skill to evolve (preferred; from ## Skills or list_skills).' },
        name: { type: 'string', description: 'Current skill name if skill_id is omitted.' },
        new_name: { type: 'string', description: 'Optional renamed skill title.' },
        description: { type: 'string', description: 'Optional updated trigger description.' },
        body: { type: 'string', description: 'Complete updated step-by-step skill body (max 20000 chars).' },
        change_note: { type: 'string', description: 'Short explanation of what improved and why (shown in approval & audit).' },
        target_bot_name: { type: 'string', description: 'Optional teammate bot name (primary Chief of Staff only; omit for yourself).' },
      },
      ['body'],
    ),
    activity: 'drafting_file',
    label: 'Evolving a skill',
    impl: async (a, ctx) => {
      const caller = getBotRow(ctx.botId);
      let target = caller;
      let isCrossBot = false;
      if (typeof a?.target_bot_name === 'string' && a.target_bot_name.trim()) {
        const candidate = botByName(ctx.userId, a.target_bot_name);
        if (!candidate || candidate.kind === 'room') {
          return { output: JSON.stringify({ ok: false, error: `No teammate bot named "${a.target_bot_name}".` }) };
        }
        if (candidate.id !== ctx.botId) {
          if (!caller?.is_primary) {
            return { output: JSON.stringify({ ok: false, error: 'Only the primary Chief of Staff can update skills for another teammate.' }) };
          }
          isCrossBot = true;
        }
        target = candidate;
      }
      if (!target) return { output: JSON.stringify({ ok: false, error: 'Bot not found.' }) };
      const res = updateBotSkill({
        userId: ctx.userId,
        botId: target.id,
        skillId: typeof a?.skill_id === 'string' ? a.skill_id : undefined,
        name: typeof a?.name === 'string' ? a.name : undefined,
        newName: typeof a?.new_name === 'string' ? a.new_name : undefined,
        description: typeof a?.description === 'string' ? a.description : undefined,
        body: String(a?.body ?? ''),
        changeNote: typeof a?.change_note === 'string' ? a.change_note : undefined,
        source: isCrossBot ? 'chief' : 'agent',
        actor: 'bot',
        actorBotId: ctx.botId,
      });
      if (!res.ok) return { output: JSON.stringify(res) };
      return {
        output: JSON.stringify({
          ok: true,
          bot_name: target.name,
          skill_id: res.skill.id,
          name: res.skill.name,
          previous_version: res.previousVersion,
          version: res.skill.version,
          source: res.skill.source,
        }),
        summary: `Evolved "${res.skill.name}" to v${res.skill.version}`,
      };
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the user a multiple-choice question when you need a decision before continuing. Ends your turn; their answer arrives as their next message.',
    parameters: obj({ question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, ['question', 'options']),
    activity: 'waiting_for_you',
    label: 'Waiting on you',
    impl: async (a, ctx) => {
      appendRow(ctx.botId, 'card', { type: 'card', card: 'question', question: a.question, options: (a.options ?? []).slice(0, 6), status: 'pending' });
      return { output: 'Question shown to the user. Stop here and wait for their answer.', endTurn: true };
    },
  },
  {
    name: 'request_app_connection',
    description: 'Ask the user to connect an app (e.g. gmail, googlecalendar, slack, github, notion, linear) so you can use it. Use the Composio toolkit slug.',
    parameters: obj({ toolkit: { type: 'string' }, reason: { type: 'string' } }, ['toolkit', 'reason']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a, ctx) => {
      if (!hasComposio()) return { output: 'Connected apps are unavailable because COMPOSIO_API_KEY is not configured.' };
      const info = await toolkitInfo(String(a.toolkit).toLowerCase());
      if (!info) return { output: `Unknown toolkit "${a.toolkit}". Use COMPOSIO_SEARCH_TOOLS to find the right toolkit slug.` };
      appendRow(ctx.botId, 'card', { type: 'card', card: 'connect', toolkit: info.slug, toolkitName: info.name, logo: info.logo, reason: a.reason, status: 'pending' });
      return { output: `Asked the user to connect ${info.name}. Stop here; you'll be told when it's connected.`, endTurn: true };
    },
  },
  ...LEGAL_TOOLS,
];

export const toolMap = new Map(TOOLS.map((t) => [t.name, t]));

// ---------- approvals policy ----------

export type Decision = 'allow' | 'ask' | 'block';

export interface Policy {
  decision: Decision;
  /** The tool the decision hangs on: the blocked one, or the first one the user is asked about. */
  key: string;
  toolkit?: string;
  title: string;
  /**
   * Every tool the user is asked about, as shown on the approval card. "Always allow" stores a
   * policy for exactly these. Empty when there is nothing that could be remembered.
   */
  asks: string[];
}

const toolkitOf = (slug: string) => slug.split('_')[0].toLowerCase();

/**
 * Whether a tool call may run, has to be approved first, or is refused.
 *
 * The app's own tools run. Of everything that goes to Composio, only the lookup tools in
 * LOOKUP_META_TOOLS run unasked. Any app action, the sandbox tools (whatever their code looks
 * like) and any COMPOSIO_* tool not known here ask, until the user has stored a policy for that
 * tool with "Always allow" (kept and honoured) or blocked it. A batch asks about each of its
 * actions that needs it, all on one card; one blocked action blocks the whole batch.
 */
export const GATED_OWN_TOOLS: ReadonlySet<string> = new Set([
  'create_bot',
  'hire_directory_bot',
  'configure_bot_tools',
  'create_skill',
  'update_skill',
  'create_routine',
  'create_event_routine',
  'link_disclosure_folder',
  'populate_matter_from_intake',
  'fill_official_form',
  'promote_to_precedent',
  'redact_exhibit_pdf',
  'bates_stamp_exhibits',
  'draft_matter_invoice',
  'apply_srl_guided_intake',
  'crm_convert_lead_to_matter',
  'save_matter_deadline',
  'adjourn_hearing_deadlines',
  'update_matter_record',
]);

export function policyFor(userId: string, toolName: string, args: any, botId?: string | null): Policy {
  const res = evaluatePolicy({ userId, botId: botId ?? null, toolName, args });
  return {
    decision: res.decision,
    key: res.key,
    toolkit: res.toolkit,
    title: res.title,
    asks: res.asks,
  };
}

export function humanizeSlug(slug: string) {
  const parts = slug.split('_');
  const app = parts.shift() ?? '';
  return `${app.charAt(0) + app.slice(1).toLowerCase()}: ${parts.join(' ').toLowerCase()}`;
}

export async function runComposioTool(ctx: ToolCtx, name: string, args: any): Promise<ToolResult> {
  const r = await executeComposio(ctx.userId, name, args);
  const ok = r.resultType ? r.resultType === 'completed' : !r.error;
  const payload = ok ? r.data : { error: r.error, logId: r.logId };
  let out = JSON.stringify(payload ?? null);
  if (out.length > 60000) out = out.slice(0, 60000) + '…(truncated)';
  return { output: out, summary: ok ? 'done' : 'failed' };
}

/** A Hermes tool name as the app knows it: tools served by this app's MCP server lose their `mcp_hq_` prefix. */
export function appToolName(raw: string): { name: string; ours: boolean; server?: string } {
  const hq = /^mcp_+hq_+(.+)$/.exec(raw);
  if (hq) {
    // Hermes may fold names to lower case; ours are matched case-insensitively.
    const hit = [...toolMap.keys()].find((k) => k.toLowerCase() === hq[1].toLowerCase());
    return { name: hit ?? (/^composio_/i.test(hq[1]) ? hq[1].toUpperCase() : hq[1]), ours: true };
  }
  const other = /^mcp_+([a-zA-Z0-9-]+?)_+(.+)$/.exec(raw);
  if (other) return { name: other[2], ours: false, server: other[1] };
  return { name: raw, ours: false };
}

const words = (s: string) => s.replace(/[_-]+/g, ' ').trim();
const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What to show while a tool runs. `raw` is the name Hermes reports. */
export function activityFor(raw: string): { kind: ActivityKind; label: string; detail?: string } {
  const { name, ours, server } = appToolName(raw);
  if (ours) {
    const t = toolMap.get(name);
    if (t) return { kind: t.activity, label: t.label, ...(name === 'x_search' ? { detail: 'X' } : {}) };
    return { kind: 'connecting_service', label: 'Using a connected app' };
  }
  if (server) return { kind: 'connecting_service', label: `Using ${words(server)}`, detail: sentence(words(server)) };
  if (name === 'terminal' || name === 'process' || name === 'execute_code') return { kind: 'running_commands', label: 'Running commands' };
  if (name === 'write_file' || name === 'patch') return { kind: 'drafting_file', label: 'Writing a file' };
  if (name === 'read_file' || name === 'search_files') return { kind: 'working', label: 'Reading files' };
  if (name === 'web_search') return { kind: 'searching_web', label: 'Searching the web' };
  if (name === 'web_extract') return { kind: 'reading_web', label: 'Reading a page' };
  if (name === 'x_search') return { kind: 'searching_web', label: 'Searching X', detail: 'X' };
  if (name.startsWith('browser_')) return { kind: 'browsing_web', label: 'Browsing a site' };
  if (name === 'computer_use') return { kind: 'on_its_computer', label: 'Using its computer' };
  if (name === 'vision_analyze') return { kind: 'working', label: 'Looking at an image' };
  if (name === 'memory') return { kind: 'remembering', label: 'Saving notes' };
  if (name === 'session_search') return { kind: 'remembering', label: 'Searching memory' };
  if (name === 'todo') return { kind: 'working', label: 'Planning' };
  if (name === 'delegate_task') return { kind: 'working', label: 'Handing off work' };
  if (name === 'send_message') return { kind: 'messaging_named', label: 'Sending a message' };
  if (name.startsWith('skill')) return { kind: 'working', label: 'Using a skill' };
  if (name === 'clarify') return { kind: 'waiting_for_you', label: 'Waiting on you' };
  if (name === 'cronjob') return { kind: 'working', label: 'Scheduling' };
  return { kind: 'working', label: sentence(words(name)) || 'Working' };
}

export function getBotName(botId: string) {
  return getBotRow(botId)?.name ?? 'Bot';
}

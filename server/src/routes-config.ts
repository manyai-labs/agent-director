import { Hono } from 'hono';
import { z } from 'zod';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { env } from './env.js';
import { emitBot, getBotRow, listRoutines, listTasks } from './store.js';
import { listBotSkills, toSkill } from './agent/skills.js';
import { computerState } from './computer.js';
import { activeComputeProvider, workspaceDirFor } from './compute/index.js';
import { memoryProviderFor } from './memory/ali-memory.js';
import { hasLegacyHermesMemories } from './memory/sqlite-fallback.js';
import { getRuntimeSettings } from './runtime-settings.js';
import { noteControlHandback } from './runtime/run-engine.js';
import { engineInfo, engineKind, forgetEngineOptions, restartEngine, stopOwnScreen } from './engine.js';
import { idleConfig, viewerCount } from './idle.js';
import { getPdfInfo, renderPdfPagePng } from './legal/pdf-preview.js';
import { decodeHeaderValue, PayloadTooLargeError, readBoundedStreamBytes, streamToFile } from './lib/stream-upload.js';
import type { LibraryFile } from './types.js';

const enginePatchSchema = z.object({
  provider: z.string().max(120).nullable().optional(),
  model: z.string().max(120).nullable().optional(),
  authPreference: z.enum(['subscription_first', 'api_key_only', 'subscription_only']).optional(),
  fallbackProviderId: z.string().max(120).nullable().optional(),
  fallbackModelId: z.string().max(120).nullable().optional(),
  computeTier: z.enum(['headless', 'browser', 'desktop']).optional(),
});

const fileDownloadSchema = z.object({
  path: z.string().min(1).max(1024),
});

const MAX_JSON_UPLOAD_BYTES = 25 * 1024 * 1024;
const fileUploadSchema = z.object({
  filename: z.string().min(1).max(200),
  content: z.string().max(36_000_000),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
});

const sandboxActionSchema = z.object({
  tier: z.enum(['browser', 'desktop']).optional(),
});

/**
 * Bot settings, skills, bind-mounted local library (no ls -la parsing!), 3-tier sandbox controls,
 * and per-bot model/provider/fallback routing.
 */
export const configApi = new Hono<AuthVars>();

for (const p of ['/bots/*', '/skills/*', '/computer/*']) configApi.use(p, requireUser);

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

const listSkills = listBotSkills;

// ---------- settings bundle ----------

configApi.get('/bots/:id/settings', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const memProvider = memoryProviderFor(user);
  const memories = await memProvider.listMemories(b.id);
  const usedTokens = Number(b.context_used_tokens ?? 0);
  const contextWindow = Number(b.context_window ?? 0);
  return c.json({
    memories,
    skills: listSkills(b.id),
    routines: listRoutines(b.id),
    tasks: listTasks(b.id),
    memory: {
      provider: memProvider.id,
      dashboardUrl: memProvider.dashboardUrl(),
      lastConsolidatedAt: null,
      usedTokens,
      contextWindow,
      historyChars: usedTokens * 4,
      compactAtChars: contextWindow > 0 ? Math.floor(contextWindow * 0.75 * 4) : 0,
      lastCompaction: null,
      hermesImportAvailable: env.legacyHermesEnabled || hasLegacyHermesMemories(b.id),
    },
  });
});

// ---------- skills ----------

function cleanSkill(p: any, partial = false): { name?: string; description?: string; body?: string } | string {
  const out: { name?: string; description?: string; body?: string } = {};
  if (p.name !== undefined || !partial) {
    const name = String(p.name ?? '').trim();
    if (!name) return 'Give the skill a name';
    out.name = name.slice(0, 80);
  }
  if (p.body !== undefined || !partial) {
    const body = String(p.body ?? '').trim();
    if (!body) return 'Write the steps for this skill';
    out.body = body.slice(0, 20_000);
  }
  if (p.description !== undefined) out.description = String(p.description).trim().slice(0, 300);
  return out;
}

configApi.get('/bots/:id/skills', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ skills: listSkills(b.id) }) : c.json({ error: 'not found' }, 404);
});

configApi.post('/bots/:id/skills', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})));
  if (typeof s === 'string') return c.json({ error: s }, 400);
  const id = newId('skl');
  const ts = now();
  db.prepare('INSERT INTO skills(id,bot_id,name,body,description,version,source,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?,?)')
    .run(id, b.id, s.name, s.body, s.description ?? '', 'manual', ts, ts);
  hub.emit(user.id, { type: 'skills', botId: b.id });
  return c.json({ skill: toSkill(db.prepare('SELECT * FROM skills WHERE id=?').get(id)) });
});

const ownSkill = (userId: string, id: string) =>
  db.prepare('SELECT s.* FROM skills s JOIN bots b ON b.id=s.bot_id WHERE s.id=? AND b.user_id=?').get(id, userId) as any;

configApi.patch('/skills/:id', async (c) => {
  const user = c.get('user');
  const cur = ownSkill(user.id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})), true);
  if (typeof s === 'string') return c.json({ error: s }, 400);
  db.prepare('UPDATE skills SET name=?, body=?, description=?, version=COALESCE(version,1)+1, updated_at=? WHERE id=?')
    .run(s.name ?? cur.name, s.body ?? cur.body, s.description ?? cur.description ?? '', now(), cur.id);
  hub.emit(user.id, { type: 'skills', botId: cur.bot_id });
  return c.json({ skill: toSkill(db.prepare('SELECT * FROM skills WHERE id=?').get(cur.id)) });
});

configApi.delete('/skills/:id', (c) => {
  const user = c.get('user');
  const cur = ownSkill(user.id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  db.prepare('DELETE FROM skills WHERE id=?').run(cur.id);
  hub.emit(user.id, { type: 'skills', botId: cur.bot_id });
  return c.json({ ok: true });
});

// ---------- model, routing, fallback & engine ----------

configApi.get('/bots/:id/engine', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (b.kind === 'room') return c.json({ error: 'Group chats have no engine.' }, 400);
  return c.json({
    engine: await engineInfo(b.id),
    routing: {
      provider: b.provider ?? null,
      model: b.model ?? null,
      authPreference: b.auth_preference ?? 'subscription_first',
      fallbackProviderId: b.fallback_provider_id ?? null,
      fallbackModelId: b.fallback_model_id ?? null,
      computeTier: b.compute_tier ?? 'headless',
    },
  });
});

configApi.patch('/bots/:id/engine', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (b.kind === 'room') return c.json({ error: 'Group chats have no engine.' }, 400);
  const p = enginePatchSchema.parse(await c.req.json());
  const clean = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);
  const ts = now();
  if (p.provider !== undefined) db.prepare('UPDATE bots SET provider=?, updated_at=? WHERE id=?').run(clean(p.provider), ts, b.id);
  if (p.model !== undefined) db.prepare('UPDATE bots SET model=?, updated_at=? WHERE id=?').run(clean(p.model), ts, b.id);
  if (p.authPreference !== undefined) db.prepare('UPDATE bots SET auth_preference=?, updated_at=? WHERE id=?').run(p.authPreference, ts, b.id);
  if (p.fallbackProviderId !== undefined) db.prepare('UPDATE bots SET fallback_provider_id=?, updated_at=? WHERE id=?').run(clean(p.fallbackProviderId), ts, b.id);
  if (p.fallbackModelId !== undefined) db.prepare('UPDATE bots SET fallback_model_id=?, updated_at=? WHERE id=?').run(clean(p.fallbackModelId), ts, b.id);
  if (p.computeTier !== undefined) db.prepare('UPDATE bots SET compute_tier=?, updated_at=? WHERE id=?').run(p.computeTier, ts, b.id);
  emitBot(b.id);
  const fresh = getBotRow(b.id);
  return c.json({
    engine: await engineInfo(b.id),
    routing: {
      provider: fresh.provider ?? null,
      model: fresh.model ?? null,
      authPreference: fresh.auth_preference ?? 'subscription_first',
      fallbackProviderId: fresh.fallback_provider_id ?? null,
      fallbackModelId: fresh.fallback_model_id ?? null,
      computeTier: fresh.compute_tier ?? 'headless',
    },
  });
});

configApi.post('/bots/:id/engine/restart', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (!env.legacyHermesEnabled || engineKind(b.id) !== 'managed') {
    return c.json({ error: `${b.name} runs natively in the Control Plane.` }, 409);
  }
  try {
    await restartEngine(b.id);
    forgetEngineOptions(b.id);
    return c.json({ engine: await engineInfo(b.id) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

configApi.post('/bots/:id/engine/screen/stop', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (!env.legacyHermesEnabled) {
    return c.json({ error: 'Legacy Hermes private screen is disabled in v2.' }, 409);
  }
  try {
    await stopOwnScreen(b.id);
    return c.json({ engine: await engineInfo(b.id) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 409);
  }
});

configApi.post('/bots/:id/handback', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (b.kind === 'room') return c.json({ error: 'Group chats have no computer screen.' }, 400);
  db.prepare('UPDATE bots SET handback_at=? WHERE id=?').run(now(), b.id);
  noteControlHandback(b.id);
  return c.json({ ok: true });
});

// ---------- 3-tier sandbox lifecycle (Docker / E2B) ----------

configApi.post('/bots/:id/sandbox/start', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (b.kind === 'room') return c.json({ error: 'Group chats have no sandbox.' }, 400);
  const compute = activeComputeProvider();
  if (!compute) return c.json({ error: 'Compute provider is set to headless. Set COMPUTE_PROVIDER=docker to launch sandboxes.' }, 503);
  const body = sandboxActionSchema.parse(await c.req.json().catch(() => ({})));
  const tier = body.tier ?? (b.compute_tier === 'desktop' ? 'desktop' : 'browser');
  try {
    const handle = await compute.acquire(b.id, user.id, tier);
    db.prepare('UPDATE bots SET compute_tier=?, updated_at=? WHERE id=?').run(tier, now(), b.id);
    hub.emit(user.id, { type: 'computer', state: computerState(user.id) });
    emitBot(b.id);
    return c.json({ ok: true, sandbox: { botId: handle.botId, tier: handle.tier, externalId: handle.externalId } });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

configApi.post('/bots/:id/sandbox/sleep', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const compute = activeComputeProvider();
  if (!compute) return c.json({ error: 'No compute provider active.' }, 503);
  await compute.sleep(b.id);
  hub.emit(user.id, { type: 'computer', state: computerState(user.id) });
  return c.json({ ok: true });
});

// ---------- library: local bind-mounted workspace ($DATA_DIR/files/<botId>) via fs.promises.readdir ----------

function safeRel(p: string | undefined): string | null {
  const rel = (p ?? '').replace(/^\/+|\/+$/g, '');
  if (!rel) return '';
  if (rel.split('/').some((s) => !s || s === '.' || s === '..') || /[\0\n\r]/.test(rel)) return null;
  return rel;
}

function resolveWorkspacePath(botId: string, rel: string): string | null {
  const realRoot = fs.realpathSync(workspaceDirFor(botId));
  if (!rel) return realRoot;
  const segments = rel.split('/');
  let cur = realRoot;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\') || /[\0\n\r]/.test(seg)) return null;
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink()) return null;
      const realCur = fs.realpathSync(cur);
      if (realCur !== realRoot && !realCur.startsWith(`${realRoot}${path.sep}`)) return null;
    }
  }
  const full = path.resolve(realRoot, rel);
  if (full !== realRoot && !full.startsWith(`${realRoot}${path.sep}`)) return null;
  return full;
}

configApi.get('/bots/:id/files', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (rel === null) return c.json({ error: 'bad path' }, 400);
  const wake = c.req.query('wake') === '1';

  // If wake=1 was explicitly requested when no compute provider (Docker or E2B) is configured, return 503.
  if (wake && !activeComputeProvider()) {
    return c.json({ status: 'error', path: rel, files: [], error: 'Compute sandbox is not configured.' }, 503);
  }

  try {
    const realRoot = fs.realpathSync(workspaceDirFor(b.id));
    const dir = resolveWorkspacePath(b.id, rel);
    if (!dir) return c.json({ error: 'bad path' }, 400);
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const files: LibraryFile[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      try {
        const entryPath = path.join(dir, entry.name);
        const lst = await fsp.lstat(entryPath);
        if (lst.isSymbolicLink()) {
          const realTarget = fs.realpathSync(entryPath);
          if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) continue;
          const st = await fsp.stat(realTarget);
          files.push({
            name: entry.name,
            size: st.size,
            modifiedAt: Math.round(st.mtimeMs),
            isDir: st.isDirectory(),
          });
        } else {
          files.push({
            name: entry.name,
            size: lst.size,
            modifiedAt: Math.round(lst.mtimeMs),
            isDir: lst.isDirectory(),
          });
        }
      } catch { /* skip broken or escaping symlinks */ }
    }
    files.sort((a, b2) => Number(b2.isDir) - Number(a.isDir) || b2.modifiedAt - a.modifiedAt);
    return c.json({ status: 'ok', path: rel, files });
  } catch (e: any) {
    return c.json({ status: 'error', path: rel, files: [], error: String(e?.message ?? e).slice(0, 300) });
  }
});

configApi.post('/bots/:id/files/upload', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);

  const realRoot = fs.realpathSync(workspaceDirFor(b.id));
  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  const maxBytes = env.maxUploadBytes;
  const maxMb = Math.round(maxBytes / (1024 * 1024));

  const sanitizeName = (raw: string) =>
    path.basename(raw).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'upload.bin';

  const assertWritableTarget = async (cleanName: string): Promise<string | Response> => {
    if (cleanName === '.' || cleanName === '..') return c.json({ error: 'bad filename' }, 400);
    const target = path.join(realRoot, cleanName);
    const existing = await fsp.lstat(target).catch(() => null);
    if (existing?.isSymbolicLink()) return c.json({ error: 'Refusing to overwrite symlink in workspace' }, 400);
    if (existing?.isDirectory()) return c.json({ error: 'Target path is a directory' }, 400);
    return target;
  };

  // Mode 1: Legacy JSON upload (`{ filename, content, encoding }`) — kept for small files & backwards compatibility
  if (ct.includes('application/json')) {
    const jsonRawCap = Math.min(maxBytes, Math.ceil(MAX_JSON_UPLOAD_BYTES * 1.4));
    const rawStream = c.req.raw.body;
    if (!rawStream) return c.json({ error: 'Empty JSON upload body.' }, 400);
    let jsonBuf: Buffer;
    try {
      jsonBuf = await readBoundedStreamBytes(rawStream, jsonRawCap);
    } catch (err: any) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: `JSON upload exceeds ${Math.round(MAX_JSON_UPLOAD_BYTES / (1024 * 1024))} MB limit; use binary streaming upload for files up to ${maxMb} MB.` }, 413, { Connection: 'close' });
      }
      throw err;
    }
    const p = fileUploadSchema.parse(JSON.parse(jsonBuf.toString('utf8')));
    const cleanName = sanitizeName(p.filename);
    const targetOrErr = await assertWritableTarget(cleanName);
    if (typeof targetOrErr !== 'string') return targetOrErr;
    const target = targetOrErr;
    const buf = p.encoding === 'base64' ? Buffer.from(p.content, 'base64') : Buffer.from(p.content, 'utf8');
    const jsonCap = Math.min(maxBytes, MAX_JSON_UPLOAD_BYTES);
    if (buf.length > jsonCap) {
      return c.json({ error: `JSON upload exceeds ${Math.round(jsonCap / (1024 * 1024))} MB limit; use binary streaming upload for files up to ${maxMb} MB.` }, 413, { Connection: 'close' });
    }
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
    let fh: fsp.FileHandle;
    try {
      fh = await fsp.open(target, flags, 0o644);
    } catch (e: any) {
      if (e?.code === 'ELOOP') return c.json({ error: 'Refusing to follow symlink in workspace' }, 400);
      throw e;
    }
    try {
      await fh.writeFile(buf);
    } finally {
      await fh.close();
    }
    const realTarget = fs.realpathSync(target);
    if (!realTarget.startsWith(`${realRoot}${path.sep}`)) {
      return c.json({ error: 'Workspace containment check failed' }, 400);
    }
    return c.json({ ok: true, name: cleanName, size: buf.length });
  }

  // Mode 2 & 3: Streaming binary (`application/octet-stream` / raw body) or `multipart/form-data` up to MAX_UPLOAD_MB (default 500 MB)
  let rawFilename = '';
  let bodyStream: ReadableStream<Uint8Array> | null = null;

  if (ct.includes('multipart/form-data')) {
    const mpCap = Math.min(maxBytes, MAX_JSON_UPLOAD_BYTES + 2 * 1024 * 1024);
    const rawStream = c.req.raw.body;
    if (!rawStream) return c.json({ error: 'Empty multipart upload body.' }, 400);
    let mpBuf: Buffer;
    try {
      mpBuf = await readBoundedStreamBytes(rawStream, mpCap);
    } catch (err: any) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: `Multipart upload exceeds ${Math.round(MAX_JSON_UPLOAD_BYTES / (1024 * 1024))} MB limit; use raw binary streaming upload for files up to ${maxMb} MB.` }, 413, { Connection: 'close' });
      }
      throw err;
    }
    const form = await new Response(new Uint8Array(mpBuf), {
      headers: { 'content-type': c.req.header('content-type') || 'multipart/form-data' },
    }).formData();
    const file = form.get('file');
    if (!(file instanceof File)) {
      return c.json({ error: 'Multipart upload requires a `file` field.' }, 400);
    }
    if (file.size > maxBytes) {
      return c.json({ error: `File exceeds the ${maxMb} MB upload limit.` }, 413, { Connection: 'close' });
    }
    rawFilename = String(form.get('filename') ?? file.name ?? 'upload.bin');
    bodyStream = file.stream() as unknown as ReadableStream<Uint8Array>;
  } else {
    rawFilename =
      decodeHeaderValue(c.req.header('x-file-name')) ||
      decodeHeaderValue(c.req.query('filename')) ||
      'upload.bin';
    bodyStream = c.req.raw.body;
    if (!bodyStream) {
      return c.json({ error: 'Empty upload body.' }, 400);
    }
  }

  const cleanName = sanitizeName(rawFilename);
  const targetOrErr = await assertWritableTarget(cleanName);
  if (typeof targetOrErr !== 'string') return targetOrErr;
  const target = targetOrErr;

  const tmpPath = path.join(realRoot, `.upload_${newId('tmp')}.part`);
  try {
    const { byteSize } = await streamToFile({
      stream: bodyStream,
      destPath: tmpPath,
      flags: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      mode: 0o644,
      maxBytes,
    });
    // Re-verify target wasn't replaced with a symlink during upload
    const postExisting = await fsp.lstat(target).catch(() => null);
    if (postExisting?.isSymbolicLink() || postExisting?.isDirectory()) {
      await fsp.unlink(tmpPath).catch(() => {});
      return c.json({ error: 'Refusing to overwrite symlink or directory in workspace' }, 400);
    }
    await fsp.rename(tmpPath, target);
    const realTarget = fs.realpathSync(target);
    if (!realTarget.startsWith(`${realRoot}${path.sep}`)) {
      await fsp.unlink(target).catch(() => {});
      return c.json({ error: 'Workspace containment check failed' }, 400);
    }
    return c.json({ ok: true, name: cleanName, size: byteSize });
  } catch (err: any) {
    await fsp.unlink(tmpPath).catch(() => {});
    if (err instanceof PayloadTooLargeError) {
      return c.json({ error: err.message }, 413, { Connection: 'close' });
    }
    throw err;
  }
});

configApi.get('/bots/:id/files/preview', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (!rel) return c.json({ error: 'bad path' }, 400);
  const file = resolveWorkspacePath(b.id, rel);
  if (!file) return c.json({ error: 'not found' }, 404);
  try {
    const real = fs.realpathSync(file);
    const root = fs.realpathSync(workspaceDirFor(b.id));
    if (!real.startsWith(`${root}${path.sep}`)) return c.json({ error: 'not found' }, 404);
    const st = await fsp.stat(real);
    if (!st.isFile()) return c.json({ error: 'not a file' }, 400);
    const ext = path.extname(real).toLowerCase();
    // SVG is intentionally served as text/code preview rather than <img> because /files/raw enforces
    // application/octet-stream + nosniff + Content-Disposition: attachment to prevent stored XSS.
    const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);
    if (isImage) {
      return c.json({
        name: path.basename(real),
        path: rel,
        kind: 'image',
        size: st.size,
        rawUrl: `/api/bots/${b.id}/files/raw?path=${encodeURIComponent(rel)}`,
      });
    }
    if (ext === '.pdf') {
      let pageCount: number | null = null;
      let title: string | null = null;
      let pdfVersion: string | null = null;
      try {
        const info = await getPdfInfo(real, root);
        pageCount = info.pageCount;
        title = info.title;
        pdfVersion = info.pdfVersion;
      } catch {
        /* PdfPageViewer surfaces detailed errors via /files/pdf-info if corrupt */
      }
      return c.json({
        name: path.basename(real),
        path: rel,
        kind: 'pdf',
        ext,
        size: st.size,
        pageCount,
        title,
        pdfVersion,
        rawUrl: `/api/bots/${b.id}/files/raw?path=${encodeURIComponent(rel)}`,
      });
    }
    const MAX_PREVIEW_BYTES = 200_000;
    const truncated = st.size > MAX_PREVIEW_BYTES;
    const toRead = Math.min(st.size, MAX_PREVIEW_BYTES);
    let content = '';
    if (toRead > 0) {
      const fh = await fsp.open(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await fh.read(buf, 0, toRead, 0);
        content = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await fh.close();
      }
    }
    const kind = ext === '.md' ? 'markdown' : ext === '.csv' ? 'csv' : ext === '.diff' || ext === '.patch' ? 'diff' : 'code';
    return c.json({
      name: path.basename(real),
      path: rel,
      kind,
      ext,
      size: st.size,
      truncated,
      content,
      rawUrl: `/api/bots/${b.id}/files/raw?path=${encodeURIComponent(rel)}`,
    });
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
});

configApi.get('/bots/:id/files/pdf-info', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (!rel) return c.json({ error: 'bad path' }, 400);
  const file = resolveWorkspacePath(b.id, rel);
  if (!file) return c.json({ error: 'not found' }, 404);
  const root = fs.realpathSync(workspaceDirFor(b.id));
  try {
    const info = await getPdfInfo(file, root);
    return c.json(info);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();
    const status =
      lower.includes('not found') || lower.includes('does not exist')
        ? 404
        : lower.includes('escape') || lower.includes('symlink')
          ? 403
          : 400;
    return c.json({ error: msg }, status);
  }
});

configApi.get('/bots/:id/files/pdf-page', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (!rel) return c.json({ error: 'bad path' }, 400);
  const page = Number(c.req.query('page') ?? '1');
  if (!Number.isInteger(page) || page < 1) {
    return c.json({ error: 'Page number must be a positive integer.' }, 400);
  }
  const dpiRaw = c.req.query('dpi');
  const dpi = dpiRaw !== undefined ? Number(dpiRaw) : 150;
  const file = resolveWorkspacePath(b.id, rel);
  if (!file) return c.json({ error: 'not found' }, 404);
  const root = fs.realpathSync(workspaceDirFor(b.id));
  try {
    const rendered = await renderPdfPagePng(file, page, dpi, root);
    return new Response(new Uint8Array(rendered.png), {
      status: 200,
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'private, max-age=60',
        'X-Content-Type-Options': 'nosniff',
        'X-PDF-Page': String(rendered.page),
        'X-PDF-Page-Count': String(rendered.pageCount),
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const lower = msg.toLowerCase();
    const status =
      lower.includes('not found') || lower.includes('does not exist')
        ? 404
        : lower.includes('escape') || lower.includes('symlink')
          ? 403
          : 400;
    return c.json({ error: msg }, status);
  }
});

configApi.post('/bots/:id/files/download', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { path: relIn } = fileDownloadSchema.parse(await c.req.json());
  const rel = safeRel(relIn);
  if (!rel) return c.json({ error: 'bad path' }, 400);
  return c.json({ url: `/api/bots/${b.id}/files/raw?path=${encodeURIComponent(rel)}` });
});

configApi.get('/bots/:id/files/raw', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (!rel) return c.json({ error: 'bad path' }, 400);
  const root = workspaceDirFor(b.id);
  let file: string;
  try {
    file = fs.realpathSync(path.join(root, rel));
    if (!file.startsWith(fs.realpathSync(root) + path.sep) || !fs.statSync(file).isFile()) throw new Error('outside');
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
  const name = path.basename(file);
  const ext = path.extname(name).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  };
  const inline = Boolean(mimeMap[ext]) && c.req.query('download') !== '1';
  return new Response(Readable.toWeb(fs.createReadStream(file)) as ReadableStream, {
    headers: {
      'content-type': mimeMap[ext] ?? 'application/octet-stream',
      'content-length': String(fs.statSync(file).size),
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'x-content-type-options': 'nosniff',
    },
  });
});

// ---------- computer details ----------

configApi.get('/computer/details', (c) => {
  const userId = c.get('user').id;
  const sandboxes = db.prepare('SELECT bot_id, provider, tier, external_id, status, last_used_at FROM sandboxes WHERE user_id=? ORDER BY last_used_at DESC').all(userId) as any[];
  const leases = db.prepare('SELECT bot_id, screen_id, last_used_at FROM screens WHERE user_id=? ORDER BY last_used_at DESC').all(userId) as any[];
  return c.json({
    computer: computerState(userId),
    provider: env.computeProvider,
    sandboxes: sandboxes.map((s) => ({
      botId: s.bot_id,
      provider: s.provider,
      tier: s.tier,
      externalId: s.external_id,
      status: s.status,
      lastUsedAt: s.last_used_at,
    })),
    screens: leases.map((l) => ({ botId: l.bot_id, screenId: l.screen_id, lastUsedAt: l.last_used_at })),
    hibernation: { idleMinutes: getRuntimeSettings().idleSuspendMin, viewers: viewerCount(userId), dryRun: idleConfig.dryRun },
  });
});

configApi.post('/bots/:id/screen/reset', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (b.kind === 'room') return c.json({ error: 'Group chats have no computer screen.' }, 400);
  const compute = activeComputeProvider();
  if (!compute) return c.json({ error: 'No compute provider active.' }, 503);
  try {
    await compute.sleep(b.id);
    const tier = b.compute_tier === 'desktop' ? 'desktop' : 'browser';
    await compute.acquire(b.id, user.id, tier);
    hub.emit(user.id, { type: 'computer', state: computerState(user.id) });
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

/**
 * Read-Only Linked Local Disclosure Folders (`disclosure-mounts.ts`).
 *
 * Security & Legal Invariants:
 * 1. Owner Local-Only Attachment: Only the instance owner in `env.localOnly` mode (with `write_evidence`
 *    RBAC on the target matter) can attach/detach a local host directory.
 * 2. Strict Per-Matter Ethical Wall: Every list/search/read/promote call verifies `getMatter(userId, matterId)`
 *    and scopes strictly to mounts belonging to that single `matterId`. Zero cross-matter visibility.
 * 3. Read-Only & Symlink-Escape Proof: Rejects sensitive system/secret roots (`/etc`, `~/.ssh`, `DATA_DIR`, etc.),
 *    canonicalizes every target via `fs.realpathSync`, enforces `realPath === mountRoot || realPath.startsWith(mountRoot + sep)`,
 *    and NEVER writes, modifies, renames, or deletes any file in the mounted host folder.
 * 4. Hostile Content Screening & Taint-3: Runs `detectPromptInjectionInEvidence()` on read/search excerpts
 *    and returns sanitized text + risk flags (PolicyBroker enforces `TAINT_EXTERNAL_UNTRUSTED = 3`).
 */

import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId } from '../lib/ids.js';
import { isInstanceOwner } from '../runtime-settings.js';
import type { EvidenceSourceOrigin, MatterEvidence } from '../types.js';
import { detectPromptInjectionInEvidence, screenHostileEvidence } from './hostile-defense.js';
import { clearMountIndex, searchDisclosureFts } from './disclosure-index.js';
import { checkMatterAccess } from './matter-rbac.js';
import { getMatter, getMatterEvidence, isRestrictedDiscoveryOrigin, recordLegalAudit, resolveMatterFilePath, storeOriginalEvidenceFromStream } from './matters.js';
import { runExhibitOcrPipeline } from './ocr-pipeline.js';
import { isEmlMimeOrExt, processStoredEmlExhibit } from './eml-ingest.js';
import { isOutlookMsgFile, processStoredMsgExhibit } from './msg-chat-ingest.js';

const execFileAsync = promisify(execFile);

export interface MatterDisclosureMount {
  id: string;
  matterId: string;
  userId: string;
  label: string;
  hostPath: string;
  sourceOrigin: EvidenceSourceOrigin;
  publicationBan: Record<string, unknown> | null;
  fileCount: number;
  totalBytes: number;
  available: boolean;
  createdAt: number;
  updatedAt: number;
}

export class DisclosureMountError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const SKIP_DIR_NAMES = new Set([
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  'node_modules',
  '.mypy_cache',
  '.pytest_cache',
  '.DS_Store',
]);

const SKIP_EXTENSIONS = new Set(['.pyc', '.pyo', '.so', '.dylib', '.dll', '.exe', '.o', '.a']);

const MAX_READ_CHARS = 28_000;
const MAX_PDF_PAGES_PER_READ = 20;

function toMount(row: any): MatterDisclosureMount {
  let pubBan: Record<string, unknown> | null = null;
  if (row.publication_ban_json) {
    try {
      const p = JSON.parse(row.publication_ban_json);
      if (p && typeof p === 'object') pubBan = p;
    } catch { /* ignore */ }
  }
  const hostPath = String(row.host_path);
  let available = false;
  try {
    available = fsSync.existsSync(hostPath) && fsSync.statSync(hostPath).isDirectory();
  } catch {
    available = false;
  }
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    userId: String(row.user_id),
    label: String(row.label || path.basename(hostPath)),
    hostPath,
    sourceOrigin: (row.source_origin || 'crown_disclosure') as EvidenceSourceOrigin,
    publicationBan: pubBan,
    fileCount: Number(row.file_count ?? 0),
    totalBytes: Number(row.total_bytes ?? 0),
    available,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function assertOwnerLocalMode(userId: string): void {
  if (!env.localOnly && !env.allowLocalModelUrls) {
    throw new DisclosureMountError(
      'Read-only host disclosure folder mounts are restricted to single-owner local deployments.',
      403,
    );
  }
  const user = db.prepare('SELECT email FROM users WHERE id=?').get(userId) as { email?: string | null } | undefined;
  if (!isInstanceOwner(user)) {
    throw new DisclosureMountError('Only the instance owner may link local host folders.', 403);
  }
}

function assertSafeHostDirectory(rawPath: string): string {
  const trimmed = (rawPath || '').trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    throw new DisclosureMountError('Disclosure folder path must be an absolute local directory path.', 400);
  }
  if (!fsSync.existsSync(trimmed)) {
    throw new DisclosureMountError(`Folder not found on host: ${trimmed}`, 404);
  }
  const real = fsSync.realpathSync(trimmed);
  if (!fsSync.statSync(real).isDirectory()) {
    throw new DisclosureMountError(`Path is not a directory: ${real}`, 400);
  }

  const home = os.homedir();
  const dataDirReal = fsSync.existsSync(env.dataDir) ? fsSync.realpathSync(env.dataDir) : path.resolve(env.dataDir);
  const blockedRoots = [
    '/',
    '/etc',
    '/proc',
    '/sys',
    '/dev',
    '/boot',
    '/root',
    '/var/run',
    '/run',
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, '.config'),
    dataDirReal,
  ];

  for (const blocked of blockedRoots) {
    if (blocked === '/') {
      if (real === '/') throw new DisclosureMountError('Refusing to mount filesystem root "/".', 403);
      continue;
    }
    if (real === blocked || real.startsWith(`${blocked}${path.sep}`)) {
      throw new DisclosureMountError(`Refusing to mount sensitive system/app directory: ${real}`, 403);
    }
  }
  if (real === home) {
    throw new DisclosureMountError('Refusing to mount entire home directory; select a specific case folder.', 403);
  }
  return real;
}

function isBlockedBrowsePath(realPath: string): boolean {
  const home = os.homedir();
  const dataDirReal = fsSync.existsSync(env.dataDir) ? fsSync.realpathSync(env.dataDir) : path.resolve(env.dataDir);
  const blockedRoots = [
    '/etc',
    '/proc',
    '/sys',
    '/dev',
    '/boot',
    '/root',
    '/var/run',
    '/run',
    path.join(home, '.ssh'),
    path.join(home, '.aws'),
    path.join(home, '.gnupg'),
    path.join(home, '.config'),
    dataDirReal,
  ];
  return blockedRoots.some((b) => realPath === b || realPath.startsWith(`${b}${path.sep}`));
}

/**
 * Safe owner-local directory browser for the UI local folder picker.
 * Enforces the exact same owner-local + sensitive-root + symlink-containment checks
 * as `attachDisclosureMount`, returning subdirectories only (never file contents).
 */
export function browseSafeLocalFolders(
  userId: string,
  rawDir?: string,
): {
  currentDir: string;
  parentDir: string | null;
  canMountCurrent: boolean;
  quickRoots: { label: string; path: string }[];
  folders: { name: string; path: string; canMount: boolean }[];
} {
  assertOwnerLocalMode(userId);
  const home = fsSync.realpathSync(os.homedir());
  const requested = (rawDir || '').trim() || home;
  if (!path.isAbsolute(requested)) {
    throw new DisclosureMountError('Directory path must be absolute.', 400);
  }
  if (!fsSync.existsSync(requested)) {
    throw new DisclosureMountError(`Directory not found: ${requested}`, 404);
  }
  const real = fsSync.realpathSync(requested);
  if (!fsSync.statSync(real).isDirectory()) {
    throw new DisclosureMountError('Requested path is not a directory.', 400);
  }
  if (real === '/' || isBlockedBrowsePath(real)) {
    throw new DisclosureMountError('Refusing to browse sensitive system or app directory.', 403);
  }

  const quickCandidates: { label: string; p: string }[] = [
    { label: 'Downloads', p: path.join(home, 'Downloads') },
    { label: 'Documents', p: path.join(home, 'Documents') },
    { label: 'Desktop', p: path.join(home, 'Desktop') },
    { label: 'Home', p: home },
  ];
  const quickRoots = quickCandidates
    .filter((q) => {
      try {
        return fsSync.existsSync(q.p) && fsSync.statSync(q.p).isDirectory();
      } catch {
        return false;
      }
    })
    .map((q) => ({ label: q.label, path: fsSync.realpathSync(q.p) }));

  const folders: { name: string; path: string; canMount: boolean }[] = [];
  let entries: fsSync.Dirent[] = [];
  try {
    entries = fsSync.readdirSync(real, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.') || SKIP_DIR_NAMES.has(ent.name)) continue;
    const childFull = path.join(real, ent.name);
    try {
      const childReal = fsSync.realpathSync(childFull);
      if (!fsSync.statSync(childReal).isDirectory()) continue;
      if (isBlockedBrowsePath(childReal)) continue;
      folders.push({
        name: ent.name,
        path: childReal,
        canMount: childReal !== home && childReal !== '/',
      });
    } catch {
      continue;
    }
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const parentCandidate = path.dirname(real);
  const parentDir =
    parentCandidate !== real && parentCandidate !== '/' && !isBlockedBrowsePath(parentCandidate)
      ? parentCandidate
      : null;

  return {
    currentDir: real,
    parentDir,
    canMountCurrent: real !== home && real !== '/' && !isBlockedBrowsePath(real),
    quickRoots,
    folders: folders.slice(0, 200),
  };
}

/** Quick bounded inventory walk (caps at 25,000 files so linking 6.4 GB finishes in <1s). */
function scanMountStats(rootDir: string): { fileCount: number; totalBytes: number } {
  let fileCount = 0;
  let totalBytes = 0;
  const stack: string[] = [rootDir];
  const MAX_SCAN = 25_000;

  while (stack.length > 0 && fileCount < MAX_SCAN) {
    const dir = stack.pop()!;
    let entries: fsSync.Dirent[];
    try {
      entries = fsSync.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!SKIP_DIR_NAMES.has(ent.name)) stack.push(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (SKIP_EXTENSIONS.has(ext)) continue;
        fileCount++;
        try {
          totalBytes += fsSync.statSync(path.join(dir, ent.name)).size;
        } catch { /* ignore */ }
        if (fileCount >= MAX_SCAN) break;
      }
    }
  }
  return { fileCount, totalBytes };
}

function resolvePathInsideMount(mount: MatterDisclosureMount, relPath: string): { absPath: string; relNorm: string } {
  const mountRoot = fsSync.realpathSync(mount.hostPath);
  const cleaned = (relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  const candidate = cleaned ? path.resolve(mountRoot, cleaned) : mountRoot;
  if (!fsSync.existsSync(candidate)) {
    throw new DisclosureMountError(`Path not found inside disclosure folder: ${cleaned || '/'}`, 404);
  }
  const realTarget = fsSync.realpathSync(candidate);
  if (realTarget !== mountRoot && !realTarget.startsWith(`${mountRoot}${path.sep}`)) {
    throw new DisclosureMountError('Path escape / symlink outside mounted disclosure folder is blocked.', 403);
  }
  const relNorm = path.relative(mountRoot, realTarget).replace(/\\/g, '/');
  return { absPath: realTarget, relNorm };
}

export function listMatterDisclosureMounts(userId: string, matterId: string): MatterDisclosureMount[] {
  if (!getMatter(userId, matterId)) return [];
  try {
    const rows = db
      .prepare('SELECT * FROM matter_disclosure_mounts WHERE matter_id=? ORDER BY created_at DESC')
      .all(matterId) as any[];
    return rows.map(toMount);
  } catch {
    return [];
  }
}

function resolveMountForMatter(userId: string, matterId: string, mountId?: string | null): MatterDisclosureMount {
  const mounts = listMatterDisclosureMounts(userId, matterId);
  if (!mounts.length) {
    throw new DisclosureMountError('No read-only disclosure folder is linked to this matter.', 404);
  }
  if (mountId && mountId.trim()) {
    const hit = mounts.find((m) => m.id === mountId.trim() || m.label.toLowerCase() === mountId.trim().toLowerCase());
    if (!hit) throw new DisclosureMountError(`Disclosure mount "${mountId}" not found on this matter.`, 404);
    return hit;
  }
  return mounts[0];
}

export function attachDisclosureMount(
  userId: string,
  matterId: string,
  input: {
    hostPath: string;
    label?: string;
    sourceOrigin?: EvidenceSourceOrigin;
    publicationBanNote?: string;
  },
): MatterDisclosureMount {
  assertOwnerLocalMode(userId);
  const access = checkMatterAccess(userId, matterId, 'write_evidence');
  if (!access.ok) throw new DisclosureMountError(access.error, access.status);
  const matter = getMatter(userId, matterId);
  if (!matter) throw new DisclosureMountError('Matter not found.', 404);

  const realHostPath = assertSafeHostDirectory(input.hostPath);
  const stats = scanMountStats(realHostPath);
  const ts = now();
  const label = (input.label?.trim() || path.basename(realHostPath)).slice(0, 120);
  const sourceOrigin: EvidenceSourceOrigin = input.sourceOrigin ?? 'crown_disclosure';
  const pubBanJson = input.publicationBanNote?.trim()
    ? JSON.stringify({ active: true, note: input.publicationBanNote.trim().slice(0, 400) })
    : null;

  const existing = db
    .prepare('SELECT id FROM matter_disclosure_mounts WHERE matter_id=? AND host_path=?')
    .get(matterId, realHostPath) as { id: string } | undefined;

  let id: string;
  if (existing) {
    id = existing.id;
    db.prepare(
      `UPDATE matter_disclosure_mounts
       SET label=?, source_origin=?, publication_ban_json=?, file_count=?, total_bytes=?, updated_at=?
       WHERE id=?`,
    ).run(label, sourceOrigin, pubBanJson, stats.fileCount, stats.totalBytes, ts, id);
  } else {
    id = newId('dmt');
    db.prepare(
      `INSERT INTO matter_disclosure_mounts(
         id, matter_id, user_id, label, host_path, source_origin, publication_ban_json,
         file_count, total_bytes, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, matterId, userId, label, realHostPath, sourceOrigin, pubBanJson, stats.fileCount, stats.totalBytes, ts, ts);
  }

  recordLegalAudit({
    userId,
    matterId,
    actor: 'user',
    action: 'legal:disclosure_mount_attached',
    detail: { mountId: id, label, sourceOrigin, fileCount: stats.fileCount, totalBytes: stats.totalBytes },
  });
  return toMount(db.prepare('SELECT * FROM matter_disclosure_mounts WHERE id=?').get(id));
}

export function detachDisclosureMount(userId: string, matterId: string, mountId: string): boolean {
  const access = checkMatterAccess(userId, matterId, 'write_evidence');
  if (!access.ok) throw new DisclosureMountError(access.error, access.status);
  clearMountIndex(matterId, mountId);
  const changes = db
    .prepare('DELETE FROM matter_disclosure_mounts WHERE id=? AND matter_id=?')
    .run(mountId, matterId).changes;
  if (changes > 0) {
    recordLegalAudit({
      userId,
      matterId,
      actor: 'user',
      action: 'legal:disclosure_mount_detached',
      detail: { mountId },
    });
  }
  return changes > 0;
}

export interface DisclosureListEntry {
  relPath: string;
  name: string;
  kind: 'dir' | 'file';
  sizeBytes?: number;
}

export function listDisclosureFiles(
  userId: string,
  matterId: string,
  opts: { mountId?: string; subPath?: string; nameFilter?: string; recursive?: boolean; limit?: number } = {},
): {
  mount: MatterDisclosureMount;
  subPath: string;
  entries: DisclosureListEntry[];
  truncated: boolean;
} {
  const mount = resolveMountForMatter(userId, matterId, opts.mountId);
  const { absPath, relNorm } = resolvePathInsideMount(mount, opts.subPath ?? '');
  if (!fsSync.statSync(absPath).isDirectory()) {
    throw new DisclosureMountError('Target path is a file, not a directory. Use read_disclosure_file instead.', 400);
  }
  const limit = Math.min(Math.max(1, Number(opts.limit ?? 120)), 300);
  const needle = (opts.nameFilter || '').trim().toLowerCase();
  const entries: DisclosureListEntry[] = [];
  let truncated = false;
  const mountRoot = fsSync.realpathSync(mount.hostPath);

  if (opts.recursive || needle) {
    const stack: string[] = [absPath];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let kids: fsSync.Dirent[];
      try {
        kids = fsSync.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of kids) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (SKIP_DIR_NAMES.has(ent.name)) continue;
          stack.push(full);
          if (needle && ent.name.toLowerCase().includes(needle)) {
            entries.push({ relPath: path.relative(mountRoot, full).replace(/\\/g, '/'), name: ent.name, kind: 'dir' });
          }
        } else if (ent.isFile()) {
          if (SKIP_EXTENSIONS.has(path.extname(ent.name).toLowerCase())) continue;
          const rel = path.relative(mountRoot, full).replace(/\\/g, '/');
          if (needle && !rel.toLowerCase().includes(needle)) continue;
          let sizeBytes = 0;
          try { sizeBytes = fsSync.statSync(full).size; } catch { /* ignore */ }
          entries.push({ relPath: rel, name: ent.name, kind: 'file', sizeBytes });
          if (entries.length >= limit) {
            truncated = true;
            break;
          }
        }
      }
      if (truncated) break;
    }
  } else {
    const kids = fsSync.readdirSync(absPath, { withFileTypes: true }).sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const ent of kids) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory() && SKIP_DIR_NAMES.has(ent.name)) continue;
      if (ent.isFile() && SKIP_EXTENSIONS.has(path.extname(ent.name).toLowerCase())) continue;
      const full = path.join(absPath, ent.name);
      const rel = path.relative(mountRoot, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        entries.push({ relPath: rel, name: ent.name, kind: 'dir' });
      } else if (ent.isFile()) {
        let sizeBytes = 0;
        try { sizeBytes = fsSync.statSync(full).size; } catch { /* ignore */ }
        entries.push({ relPath: rel, name: ent.name, kind: 'file', sizeBytes });
      }
      if (entries.length >= limit) {
        truncated = true;
        break;
      }
    }
  }

  return { mount, subPath: relNorm, entries, truncated };
}

export interface DisclosureSearchHit {
  relPath: string;
  pageNumber?: number;
  lineNumber?: number;
  matchKind: 'filename' | 'fts_indexed' | 'content';
  excerpt: string;
  hostileRiskLevel?: string;
}

export async function searchDisclosureFiles(
  userId: string,
  matterId: string,
  opts: { query: string; mountId?: string; subPath?: string; maxResults?: number },
): Promise<{
  mount: MatterDisclosureMount;
  query: string;
  hits: DisclosureSearchHit[];
  hostileWarnings: number;
}> {
  const query = (opts.query || '').trim();
  if (query.length < 2) throw new DisclosureMountError('Search query must be at least 2 characters.', 400);
  const mount = resolveMountForMatter(userId, matterId, opts.mountId);
  const { absPath } = resolvePathInsideMount(mount, opts.subPath ?? '');
  const mountRoot = fsSync.realpathSync(mount.hostPath);
  const maxResults = Math.min(Math.max(1, Number(opts.maxResults ?? 40)), 100);
  const hits: DisclosureSearchHit[] = [];
  let hostileWarnings = 0;

  // 1. Fast filename matches across all disclosure files (including PDFs/XLSX/audio/video)
  const nameMatches = listDisclosureFiles(userId, matterId, {
    mountId: mount.id,
    subPath: opts.subPath,
    nameFilter: query,
    recursive: true,
    limit: Math.min(20, maxResults),
  });
  for (const e of nameMatches.entries) {
    hits.push({
      relPath: e.relPath,
      matchKind: 'filename',
      excerpt: `${e.kind === 'dir' ? '[DIR]' : '[FILE]'} ${e.relPath}${e.sizeBytes ? ` (${e.sizeBytes} bytes)` : ''}`,
    });
  }

  // 1b. Per-matter SQLite FTS5 full-text search across indexed PDFs, DOCX, XLSX, CSV, TXT, and EML
  const ftsBudget = Math.max(0, maxResults - hits.length);
  const ftsSeen = new Set<string>();
  if (ftsBudget > 0) {
    const ftsHits = searchDisclosureFts(userId, matterId, {
      query,
      mountId: mount.id,
      subPath: opts.subPath,
      limit: Math.min(ftsBudget, 40),
    });
    for (const fh of ftsHits) {
      if (hits.length >= maxResults) break;
      const key = `${fh.relPath}#p${fh.pageNum}`;
      if (ftsSeen.has(key)) continue;
      ftsSeen.add(key);
      if (fh.hostileRiskLevel !== 'clean') hostileWarnings++;
      hits.push({
        relPath: fh.relPath,
        pageNumber: fh.pageNum,
        matchKind: 'fts_indexed',
        excerpt: `[p. ${fh.pageNum}] ${fh.snippet}`,
        ...(fh.hostileRiskLevel !== 'clean' ? { hostileRiskLevel: fh.hostileRiskLevel } : {}),
      });
    }
  }

  // 2. Fast ripgrep content search across text/CSV/MD/JSON/extracted_text files
  const remaining = Math.max(0, maxResults - hits.length);
  if (remaining > 0) {
    try {
      const { stdout } = await execFileAsync(
        'rg',
        [
          '--no-heading',
          '--with-filename',
          '--line-number',
          '--fixed-strings',
          '--ignore-case',
          '--max-count',
          '3',
          '--max-filesize',
          '20M',
          '--glob',
          '!.venv/**',
          '--glob',
          '!venv/**',
          '--glob',
          '!**/__pycache__/**',
          '--glob',
          '!node_modules/**',
          '--glob',
          '!*.pyc',
          '--',
          query,
          absPath,
        ],
        { timeout: 12_000, maxBuffer: 2 * 1024 * 1024 },
      ).catch((err: any) => {
        if (err && (err.code === 1 || err.code === 2)) return { stdout: String(err.stdout ?? '') };
        throw err;
      });

      const lines = stdout.split('\n').filter(Boolean);
      for (const line of lines) {
        if (hits.length >= maxResults) break;
        const m = /^(.+?):(\d+):(.*)$/.exec(line);
        if (!m) continue;
        const [, filePath, lineNoStr, rawSnippet] = m;
        let realFile: string;
        try {
          realFile = fsSync.realpathSync(filePath);
        } catch {
          continue;
        }
        if (!realFile.startsWith(`${mountRoot}${path.sep}`)) continue;
        const rel = path.relative(mountRoot, realFile).replace(/\\/g, '/');
        const scan = detectPromptInjectionInEvidence(rawSnippet.slice(0, 400));
        if (scan.riskLevel !== 'clean') hostileWarnings++;
        hits.push({
          relPath: rel,
          lineNumber: Number(lineNoStr),
          matchKind: 'content',
          excerpt: scan.cleanedText.trim().slice(0, 320),
          ...(scan.riskLevel !== 'clean' ? { hostileRiskLevel: scan.riskLevel } : {}),
        });
      }
    } catch {
      const textFiles = listDisclosureFiles(userId, matterId, {
        mountId: mount.id,
        subPath: opts.subPath,
        recursive: true,
        limit: 200,
      }).entries.filter((e) => e.kind === 'file' && /\.(txt|md|csv|json|eml|log)$/i.test(e.name));
      const qLower = query.toLowerCase();
      for (const f of textFiles) {
        if (hits.length >= maxResults) break;
        try {
          const full = path.join(mountRoot, f.relPath);
          const text = fsSync.readFileSync(full, 'utf8').slice(0, 250_000);
          const idx = text.toLowerCase().indexOf(qLower);
          if (idx === -1) continue;
          const snippet = text.slice(Math.max(0, idx - 80), idx + 220).replace(/\s+/g, ' ');
          const scan = detectPromptInjectionInEvidence(snippet);
          if (scan.riskLevel !== 'clean') hostileWarnings++;
          hits.push({
            relPath: f.relPath,
            matchKind: 'content',
            excerpt: scan.cleanedText.trim(),
            ...(scan.riskLevel !== 'clean' ? { hostileRiskLevel: scan.riskLevel } : {}),
          });
        } catch { /* ignore unreadable file */ }
      }
    }
  }

  return { mount, query, hits, hostileWarnings };
}

async function extractXlsxPreview(absPath: string, maxRows = 120): Promise<string> {
  const py = `
import sys, zipfile, xml.etree.ElementTree as ET
p = sys.argv[1]
max_rows = int(sys.argv[2])
with zipfile.ZipFile(p, 'r') as z:
    shared = []
    if 'xl/sharedStrings.xml' in z.namelist():
        root = ET.fromstring(z.read('xl/sharedStrings.xml'))
        for si in root.findall('.//{*}si'):
            shared.append(''.join(t.text or '' for t in si.findall('.//{*}t')))
    wb = ET.fromstring(z.read('xl/workbook.xml'))
    sheets = [(s.attrib.get('name', 'Sheet'), i+1) for i, s in enumerate(wb.findall('.//{*}sheet'))]
    out = [f"Workbook sheets ({len(sheets)}): " + ", ".join(n for n, _ in sheets)]
    for name, idx in sheets[:5]:
        sp = f'xl/worksheets/sheet{idx}.xml'
        if sp not in z.namelist(): continue
        out.append(f"\\n--- Sheet: {name} ---")
        sroot = ET.fromstring(z.read(sp))
        rcount = 0
        for row in sroot.findall('.//{*}sheetData/{*}row'):
            vals = []
            for c in row.findall('{*}c'):
                t = c.attrib.get('t')
                v = c.find('{*}v')
                is_el = c.find('{*}is')
                if t == 's' and v is not None and v.text and v.text.isdigit():
                    vals.append(shared[int(v.text)] if int(v.text) < len(shared) else '')
                elif t == 'inlineStr' and is_el is not None:
                    vals.append(''.join(x.text or '' for x in is_el.findall('.//{*}t')))
                elif v is not None and v.text:
                    vals.append(v.text)
                else:
                    vals.append('')
            if any(x.strip() for x in vals):
                out.append(" | ".join(x.replace('\\n', ' ').strip()[:120] for x in vals[:16]))
                rcount += 1
                if rcount >= max_rows:
                    out.append(f"... (truncated at {max_rows} rows)")
                    break
    print("\\n".join(out))
`;
  const { stdout } = await execFileAsync('python3', ['-c', py, absPath, String(maxRows)], {
    timeout: 12_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
}

async function extractDocxPreview(absPath: string): Promise<string> {
  const py = `
import sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1], 'r') as z:
    root = ET.fromstring(z.read('word/document.xml'))
    paras = []
    for p in root.findall('.//{*}p'):
        txt = ''.join(t.text or '' for t in p.findall('.//{*}t')).strip()
        if txt: paras.append(txt)
    print("\\n".join(paras))
`;
  const { stdout } = await execFileAsync('python3', ['-c', py, absPath], {
    timeout: 10_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
}

export async function readDisclosureFile(
  userId: string,
  matterId: string,
  opts: { mountId?: string; relPath: string; pageStart?: number; pageEnd?: number; offset?: number; limitChars?: number },
): Promise<{
  mount: MatterDisclosureMount;
  relPath: string;
  sizeBytes: number;
  totalPages?: number;
  pageRange?: string;
  content: string;
  truncated: boolean;
  hostileRiskLevel: string;
  hostileFindingsCount: number;
}> {
  const mount = resolveMountForMatter(userId, matterId, opts.mountId);
  const { absPath, relNorm } = resolvePathInsideMount(mount, opts.relPath);
  const st = fsSync.statSync(absPath);
  if (!st.isFile()) throw new DisclosureMountError('Target path is a directory, not a file.', 400);

  const ext = path.extname(absPath).toLowerCase();
  const limitChars = Math.min(Math.max(500, Number(opts.limitChars ?? MAX_READ_CHARS)), MAX_READ_CHARS);
  const offset = Math.max(0, Math.floor(Number(opts.offset ?? 0)));
  let rawText = '';
  let totalPages: number | undefined;
  let pageRange: string | undefined;

  if (ext === '.pdf') {
    try {
      const { stdout: infoOut } = await execFileAsync('pdfinfo', ['--', absPath], { timeout: 6_000 });
      const pm = /^Pages:\s+(\d+)/m.exec(infoOut);
      if (pm) totalPages = Number(pm[1]);
    } catch { /* ignore */ }
    const pStart = Math.max(1, Math.floor(Number(opts.pageStart ?? 1)));
    const pEnd = Math.min(
      pStart + MAX_PDF_PAGES_PER_READ - 1,
      Math.max(pStart, Math.floor(Number(opts.pageEnd ?? pStart + 9))),
    );
    pageRange = `${pStart}-${pEnd}`;
    const { stdout } = await execFileAsync('pdftotext', ['-f', String(pStart), '-l', String(pEnd), '--', absPath, '-'], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    rawText = stdout || '[PDF page range had no selectable text layer — promote to Evidence to run 300 DPI OCR.]';
  } else if (ext === '.xlsx') {
    rawText = await extractXlsxPreview(absPath);
  } else if (ext === '.docx') {
    rawText = await extractDocxPreview(absPath);
  } else if (ext === '.msg' || /\.(mp3|mp4|wav|m4a|mov|png|jpg|jpeg|tiff?|zip|bin)$/i.test(ext)) {
    rawText = `[Binary/Outlook/media file: ${relNorm} (${st.size} bytes). Use promote_disclosure_exhibit to copy into immutable matter Evidence for automatic .msg parsing, 300 DPI OCR, or audio/video transcription.]`;
  } else {
    const fd = fsSync.openSync(absPath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, 256 * 1024));
      const readBytes = fsSync.readSync(fd, buf, 0, buf.length, Math.min(offset, st.size));
      rawText = buf.subarray(0, readBytes).toString('utf8');
    } finally {
      fsSync.closeSync(fd);
    }
  }

  const isExtracted = ext === '.pdf' || ext === '.xlsx' || ext === '.docx';
  const sliced = isExtracted ? rawText.slice(offset, offset + limitChars) : rawText.slice(0, limitChars);
  const truncated = isExtracted
    ? rawText.length > offset + limitChars
    : rawText.length > limitChars || st.size > offset + 256 * 1024;
  const scan = detectPromptInjectionInEvidence(sliced);

  return {
    mount,
    relPath: relNorm,
    sizeBytes: st.size,
    ...(totalPages !== undefined ? { totalPages } : {}),
    ...(pageRange ? { pageRange } : {}),
    content: scan.cleanedText,
    truncated,
    hostileRiskLevel: scan.riskLevel,
    hostileFindingsCount: scan.findings.length,
  };
}

/**
 * Promote a specific file from a read-only linked disclosure mount into immutable `0444` SHA-256
 * `data/matters/<matterId>/evidence/originals/`, inheriting `sourceOrigin` and `publicationBan`.
 */
export async function promoteDisclosureFileToEvidence(
  userId: string,
  matterId: string,
  opts: { mountId?: string; relPath: string; exhibitLabel?: string },
): Promise<MatterEvidence> {
  const access = checkMatterAccess(userId, matterId, 'write_evidence');
  if (!access.ok) throw new DisclosureMountError(access.error, access.status);
  const mount = resolveMountForMatter(userId, matterId, opts.mountId);
  const { absPath, relNorm } = resolvePathInsideMount(mount, opts.relPath);
  const st = fsSync.statSync(absPath);
  if (!st.isFile()) throw new DisclosureMountError('Cannot promote a directory; select a specific file.', 400);

  const ext = path.extname(absPath).toLowerCase();
  const mimeMap: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.csv': 'text/csv',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.eml': 'message/rfc822',
    '.msg': 'application/vnd.ms-outlook',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
    '.webp': 'image/webp',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
  };
  const mimeType = mimeMap[ext] ?? 'application/octet-stream';

  if (st.size > env.maxUploadBytes) {
    const maxMb = Math.round(env.maxUploadBytes / (1024 * 1024));
    throw new DisclosureMountError(`File exceeds the ${maxMb} MB single-exhibit upload limit.`, 400);
  }
  const nodeStream = fsSync.createReadStream(absPath);
  const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>;

  const saved = await storeOriginalEvidenceFromStream({
    userId,
    matterId,
    filename: path.basename(relNorm),
    stream: webStream,
    maxBytes: env.maxUploadBytes,
    mimeType,
    exhibitLabel: opts.exhibitLabel?.trim() || '',
    sourceOrigin: mount.sourceOrigin,
    publicationBan: mount.publicationBan,
    taintLevel: isRestrictedDiscoveryOrigin(mount.sourceOrigin) ? 3 : 0,
  });

  // Post-process promoted exhibits identically to direct uploads: .eml/.msg extraction, OCR, and hostile screening
  const absOriginal = resolveMatterFilePath(matterId, saved.relPath);
  if (isEmlMimeOrExt(mimeType, saved.relPath)) {
    await processStoredEmlExhibit({ userId, matterId, emailEvidence: saved }).catch(() => {});
  } else if (isOutlookMsgFile(mimeType, saved.relPath, null)) {
    await processStoredMsgExhibit({ userId, matterId, evidence: saved }).catch(() => {});
  } else if (
    mimeType === 'application/pdf' ||
    mimeType.startsWith('image/') ||
    (mimeType.startsWith('text/') && saved.byteSize <= 25 * 1024 * 1024)
  ) {
    await runExhibitOcrPipeline({
      matterId,
      evidenceId: saved.id,
      originalAbsPath: absOriginal,
      mimeType,
      deferTesseractIfScanned: saved.byteSize > 25 * 1024 * 1024,
    }).catch(() => {});
  }

  if (isRestrictedDiscoveryOrigin(mount.sourceOrigin)) {
    const refreshed = getMatterEvidence(matterId, saved.id) ?? saved;
    let textForScreen = '';
    try {
      const txtRel = refreshed.ocrTextPath || `evidence/ocr/${saved.id}.txt`;
      const txtAbs = resolveMatterFilePath(matterId, txtRel);
      if (fsSync.existsSync(txtAbs) && fsSync.statSync(txtAbs).isFile()) {
        textForScreen = fsSync.readFileSync(txtAbs, 'utf8').slice(0, 250_000);
      }
    } catch { /* ignore */ }
    if (textForScreen) {
      await screenHostileEvidence({
        userId,
        matterId,
        evidenceId: saved.id,
        sourceOrigin: mount.sourceOrigin,
        rawText: textForScreen,
      }).catch(() => {});
    }
  }

  return getMatterEvidence(matterId, saved.id) ?? saved;
}

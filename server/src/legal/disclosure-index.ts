/**
 * Incremental Per-Matter SQLite FTS5 Disclosure Indexer (`disclosure-index.ts`).
 *
 * Security & Legal Invariants:
 * 1. Strict Single-Matter Ethical Wall: Every insert, query, stat, and delete filters strictly by
 *    `matter_id`. Zero cross-matter FTS5 leakage.
 * 2. Read-Only & Symlink-Escape Proof: Never modifies any file inside the linked host folder;
 *    skips symlinks and validates `fs.realpathSync` containment under `mountRoot`.
 * 3. Hostile Content Screening: Every extracted page/chunk passes through
 *    `detectPromptInjectionInEvidence()` before indexing so stored snippets are sanitized and
 *    flagged (`hostile_risk`).
 * 4. Incremental & Resumable: Skips files whose `(mtime_ms, size_bytes)` match the existing
 *    SQLite index and prunes stale entries for files removed from the host folder.
 */

import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { db, now } from '../db.js';
import type { EvidenceSourceOrigin } from '../types.js';
import { detectPromptInjectionInEvidence } from './hostile-defense.js';
import { getMatter, recordLegalAudit } from './matters.js';
import type { MatterDisclosureMount } from './disclosure-mounts.js';

const execFileAsync = promisify(execFile);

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

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.csv',
  '.tsv',
  '.json',
  '.eml',
  '.log',
  '.xml',
  '.html',
  '.htm',
  '.rtf',
]);

const MAX_PAGE_TEXT_CHARS = 32_000;
const MAX_TEXT_FILE_BYTES = 512 * 1024;
const MAX_PDF_PAGES_INDEX = 400;

export interface DisclosureIndexStats {
  mountId: string;
  matterId: string;
  indexedFiles: number;
  indexedPages: number;
  totalChars: number;
  hostileFlaggedPages: number;
  lastIndexedAt: number | null;
}

export interface DisclosureFtsHit {
  mountId: string;
  relPath: string;
  pageNum: number;
  snippet: string;
  hostileRiskLevel: string;
  rank: number;
}

export interface IndexedDisclosureChunk {
  mountId: string;
  mountLabel: string;
  sourceOrigin: EvidenceSourceOrigin;
  relPath: string;
  pageNum: number;
  text: string;
}

export interface IndexDisclosureResult extends Record<string, unknown> {
  mountId: string;
  matterId: string;
  scannedFiles: number;
  indexedFiles: number;
  skippedUnchangedFiles: number;
  removedStaleFiles: number;
  indexedPages: number;
  hostileFlaggedPages: number;
  cancelled: boolean;
  errors: string[];
}

function isIndexableExt(ext: string): boolean {
  return ext === '.pdf' || ext === '.docx' || ext === '.xlsx' || TEXT_EXTENSIONS.has(ext);
}

async function extractPdfPages(absPath: string, maxPages: number): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      'pdftotext',
      ['-f', '1', '-l', String(maxPages), '--', absPath, '-'],
      { timeout: 30_000, maxBuffer: 24 * 1024 * 1024 },
    );
    if (!stdout || !stdout.trim()) return [];
    const pages = stdout.split('\f');
    if (pages.length > 1 && !pages[pages.length - 1].trim()) pages.pop();
    return pages.slice(0, maxPages);
  } catch {
    return [];
  }
}

async function extractDocxText(absPath: string): Promise<string> {
  const py = `
import sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1], 'r') as z:
    if 'word/document.xml' not in z.namelist():
        sys.exit(0)
    root = ET.fromstring(z.read('word/document.xml'))
    paras = []
    for p in root.findall('.//{*}p'):
        txt = ''.join(t.text or '' for t in p.findall('.//{*}t')).strip()
        if txt: paras.append(txt)
    print("\\n".join(paras))
`;
  try {
    const { stdout } = await execFileAsync('python3', ['-c', py, absPath], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout || '';
  } catch {
    return '';
  }
}

async function extractXlsxText(absPath: string): Promise<string> {
  const py = `
import sys, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(sys.argv[1], 'r') as z:
    shared = []
    if 'xl/sharedStrings.xml' in z.namelist():
        root = ET.fromstring(z.read('xl/sharedStrings.xml'))
        for si in root.findall('.//{*}si'):
            shared.append(''.join(t.text or '' for t in si.findall('.//{*}t')))
    if 'xl/workbook.xml' not in z.namelist():
        sys.exit(0)
    wb = ET.fromstring(z.read('xl/workbook.xml'))
    sheets = [(s.attrib.get('name', 'Sheet'), i+1) for i, s in enumerate(wb.findall('.//{*}sheet'))]
    out = []
    for name, idx in sheets[:8]:
        sp = f'xl/worksheets/sheet{idx}.xml'
        if sp not in z.namelist(): continue
        out.append(f"--- Sheet: {name} ---")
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
                if rcount >= 300:
                    break
    print("\\n".join(out))
`;
  try {
    const { stdout } = await execFileAsync('python3', ['-c', py, absPath], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return stdout || '';
  } catch {
    return '';
  }
}

function readBoundedPlainText(absPath: string, sizeBytes: number): string {
  const fd = fsSync.openSync(absPath, 'r');
  try {
    const toRead = Math.min(sizeBytes, MAX_TEXT_FILE_BYTES);
    const buf = Buffer.alloc(toRead);
    const bytesRead = fsSync.readSync(fd, buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    fsSync.closeSync(fd);
  }
}

function chunkTextToPages(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const chunks: string[] = [];
  for (let i = 0; i < trimmed.length && chunks.length < 30; i += MAX_PAGE_TEXT_CHARS) {
    chunks.push(trimmed.slice(i, i + MAX_PAGE_TEXT_CHARS));
  }
  return chunks;
}

/**
 * Incrementally extract and index PDFs, DOCX, XLSX, CSV, TXT, MD, JSON, and EML files
 * inside a linked read-only disclosure folder into per-matter SQLite FTS5.
 */
export async function indexDisclosureMount(
  userId: string,
  matterId: string,
  mount: MatterDisclosureMount,
  opts: {
    maxFiles?: number;
    maxPagesPerPdf?: number;
    onProgress?: (pct: number, message: string) => void;
    isCancelled?: () => boolean;
  } = {},
): Promise<IndexDisclosureResult> {
  const matter = getMatter(userId, matterId);
  if (!matter || mount.matterId !== matter.id) {
    throw new Error('Disclosure mount does not belong to the active matter.');
  }
  if (!fsSync.existsSync(mount.hostPath) || !fsSync.statSync(mount.hostPath).isDirectory()) {
    throw new Error(`Linked disclosure folder is unavailable on host: ${mount.hostPath}`);
  }

  const mountRoot = fsSync.realpathSync(mount.hostPath);
  const maxFiles = Math.min(Math.max(1, Number(opts.maxFiles ?? 5000)), 25_000);
  const maxPagesPerPdf = Math.min(Math.max(1, Number(opts.maxPagesPerPdf ?? MAX_PDF_PAGES_INDEX)), 1000);
  const isCancelled = opts.isCancelled ?? (() => false);

  opts.onProgress?.(5, `Scanning files in "${mount.label}"…`);

  const discovered: { absPath: string; relPath: string; ext: string; mtimeMs: number; sizeBytes: number }[] = [];
  const stack: string[] = [mountRoot];

  while (stack.length > 0 && discovered.length < maxFiles) {
    if (isCancelled()) break;
    const dir = stack.pop()!;
    let entries: fsSync.Dirent[];
    try {
      entries = fsSync.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIR_NAMES.has(ent.name)) stack.push(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!isIndexableExt(ext)) continue;
        try {
          const real = fsSync.realpathSync(full);
          if (!real.startsWith(`${mountRoot}${path.sep}`)) continue;
          const st = fsSync.statSync(real);
          const relPath = path.relative(mountRoot, real).replace(/\\/g, '/');
          discovered.push({
            absPath: real,
            relPath,
            ext,
            mtimeMs: Math.round(st.mtimeMs),
            sizeBytes: st.size,
          });
          if (discovered.length >= maxFiles) break;
        } catch {
          continue;
        }
      }
    }
  }

  // Load existing file signatures for incremental skipping & stale pruning
  const existingRows = db
    .prepare(
      `SELECT rel_path, MAX(mtime_ms) AS mtime_ms, MAX(size_bytes) AS size_bytes
       FROM matter_disclosure_index
       WHERE matter_id=? AND mount_id=?
       GROUP BY rel_path`,
    )
    .all(matter.id, mount.id) as { rel_path: string; mtime_ms: number; size_bytes: number }[];
  const existingMap = new Map<string, { mtimeMs: number; sizeBytes: number }>();
  for (const r of existingRows) {
    existingMap.set(r.rel_path, { mtimeMs: Number(r.mtime_ms), sizeBytes: Number(r.size_bytes) });
  }

  const seenPaths = new Set(discovered.map((d) => d.relPath));
  let removedStaleFiles = 0;
  if (!isCancelled()) {
    const deleteFileStmt = db.prepare(
      'DELETE FROM matter_disclosure_index WHERE matter_id=? AND mount_id=? AND rel_path=?',
    );
    for (const oldRel of existingMap.keys()) {
      if (!seenPaths.has(oldRel)) {
        deleteFileStmt.run(matter.id, mount.id, oldRel);
        removedStaleFiles++;
      }
    }
  }

  const deleteExistingForFile = db.prepare(
    'DELETE FROM matter_disclosure_index WHERE matter_id=? AND mount_id=? AND rel_path=?',
  );
  const insertPage = db.prepare(
    `INSERT INTO matter_disclosure_index(
       matter_id, mount_id, rel_path, page_num, mtime_ms, size_bytes, text_body, hostile_risk, indexed_at
     ) VALUES (?,?,?,?,?,?,?,?,?)`,
  );

  let indexedFiles = 0;
  let skippedUnchangedFiles = 0;
  let indexedPages = 0;
  let hostileFlaggedPages = 0;
  const errors: string[] = [];
  const total = Math.max(1, discovered.length);

  for (let i = 0; i < discovered.length; i++) {
    if (isCancelled()) break;
    const item = discovered[i];
    const prev = existingMap.get(item.relPath);
    if (prev && prev.mtimeMs === item.mtimeMs && prev.sizeBytes === item.sizeBytes) {
      skippedUnchangedFiles++;
      continue;
    }

    if (i % 5 === 0 || i === discovered.length - 1) {
      const pct = 10 + Math.round(((i + 1) / total) * 85);
      opts.onProgress?.(pct, `Indexing ${i + 1}/${discovered.length}: ${path.basename(item.relPath)}`);
    }

    try {
      let pages: string[] = [];
      if (item.ext === '.pdf') {
        pages = await extractPdfPages(item.absPath, maxPagesPerPdf);
      } else if (item.ext === '.docx') {
        pages = chunkTextToPages(await extractDocxText(item.absPath));
      } else if (item.ext === '.xlsx') {
        pages = chunkTextToPages(await extractXlsxText(item.absPath));
      } else {
        pages = chunkTextToPages(readBoundedPlainText(item.absPath, item.sizeBytes));
      }

      const ts = now();
      const nonEmptyPages: { pageNum: number; cleaned: string; risk: string }[] = [];
      for (let p = 0; p < pages.length; p++) {
        const rawPage = pages[p].trim();
        if (!rawPage) continue;
        const clipped = rawPage.slice(0, MAX_PAGE_TEXT_CHARS);
        const scan = detectPromptInjectionInEvidence(clipped);
        if (scan.riskLevel !== 'clean') hostileFlaggedPages++;
        nonEmptyPages.push({ pageNum: p + 1, cleaned: scan.cleanedText, risk: scan.riskLevel });
      }

      db.transaction(() => {
        deleteExistingForFile.run(matter.id, mount.id, item.relPath);
        if (nonEmptyPages.length === 0) {
          // Record a lightweight empty marker so scanned/image-only PDFs aren't endlessly re-extracted until mtime changes.
          insertPage.run(matter.id, mount.id, item.relPath, 1, item.mtimeMs, item.sizeBytes, '', 'clean', ts);
        } else {
          for (const pg of nonEmptyPages) {
            insertPage.run(
              matter.id,
              mount.id,
              item.relPath,
              pg.pageNum,
              item.mtimeMs,
              item.sizeBytes,
              pg.cleaned,
              pg.risk,
              ts,
            );
          }
        }
      })();

      indexedFiles++;
      indexedPages += nonEmptyPages.length;
    } catch (err: any) {
      if (errors.length < 25) {
        errors.push(`${item.relPath}: ${String(err?.message ?? err).slice(0, 120)}`);
      }
    }
  }

  const cancelled = isCancelled();
  opts.onProgress?.(
    cancelled ? 90 : 100,
    cancelled
      ? `Cancelled after ${indexedFiles} file(s)`
      : `Indexed ${indexedFiles} file(s) (${indexedPages} pages); ${skippedUnchangedFiles} unchanged`,
  );

  recordLegalAudit({
    userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:disclosure_mount_indexed',
    detail: {
      mountId: mount.id,
      scannedFiles: discovered.length,
      indexedFiles,
      skippedUnchangedFiles,
      removedStaleFiles,
      indexedPages,
      hostileFlaggedPages,
      cancelled,
    },
  });

  return {
    mountId: mount.id,
    matterId: matter.id,
    scannedFiles: discovered.length,
    indexedFiles,
    skippedUnchangedFiles,
    removedStaleFiles,
    indexedPages,
    hostileFlaggedPages,
    cancelled,
    errors,
  };
}

function buildSafeFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'*:^()[\]{}]/g, '').trim())
    .filter((t) => t.length >= 2)
    .slice(0, 10);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(' AND ');
}

/**
 * Full-text search strictly scoped to a single `matterId` across indexed disclosure pages
 * (PDFs, DOCX, XLSX, CSV, TXT, EML). Returns page-cited excerpts.
 */
export function searchDisclosureFts(
  userId: string,
  matterId: string,
  opts: { query: string; mountId?: string; subPath?: string; limit?: number },
): DisclosureFtsHit[] {
  const matter = getMatter(userId, matterId);
  if (!matter) return [];
  const ftsQuery = buildSafeFtsQuery(opts.query);
  if (!ftsQuery) return [];
  const limit = Math.min(Math.max(1, Number(opts.limit ?? 30)), 100);
  const subNorm = (opts.subPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');

  const whereParts = ['idx.matter_id = ?', 'matter_disclosure_fts MATCH ?'];
  const params: unknown[] = [matter.id, ftsQuery];
  if (opts.mountId?.trim()) {
    whereParts.push('idx.mount_id = ?');
    params.push(opts.mountId.trim());
  }
  if (subNorm) {
    whereParts.push('(idx.rel_path = ? OR idx.rel_path LIKE ?)');
    params.push(subNorm, `${subNorm}/%`);
  }
  params.push(limit);

  try {
    const rows = db
      .prepare(
        `SELECT idx.mount_id, idx.rel_path, idx.page_num, idx.hostile_risk,
                snippet(matter_disclosure_fts, 4, '[', ']', ' … ', 28) AS snip,
                bm25(matter_disclosure_fts) AS rank
         FROM matter_disclosure_fts
         JOIN matter_disclosure_index idx ON idx.id = matter_disclosure_fts.rowid
         WHERE ${whereParts.join(' AND ')}
         ORDER BY rank ASC
         LIMIT ?`,
      )
      .all(...params) as any[];

    return rows.map((r) => ({
      mountId: String(r.mount_id),
      relPath: String(r.rel_path),
      pageNum: Number(r.page_num ?? 1),
      snippet: String(r.snip || '').replace(/\s+/g, ' ').trim().slice(0, 340),
      hostileRiskLevel: String(r.hostile_risk || 'clean'),
      rank: Number(r.rank ?? 0),
    }));
  } catch {
    return [];
  }
}

export function getMountIndexStats(userId: string, matterId: string, mountId: string): DisclosureIndexStats | null {
  const matter = getMatter(userId, matterId);
  if (!matter) return null;
  try {
    const row = db
      .prepare(
        `SELECT COUNT(DISTINCT rel_path) AS indexed_files,
                SUM(CASE WHEN length(text_body) > 0 THEN 1 ELSE 0 END) AS indexed_pages,
                COALESCE(SUM(length(text_body)), 0) AS total_chars,
                SUM(CASE WHEN hostile_risk != 'clean' THEN 1 ELSE 0 END) AS hostile_pages,
                MAX(indexed_at) AS last_indexed_at
         FROM matter_disclosure_index
         WHERE matter_id=? AND mount_id=?`,
      )
      .get(matter.id, mountId) as any;
    return {
      mountId,
      matterId: matter.id,
      indexedFiles: Number(row?.indexed_files ?? 0),
      indexedPages: Number(row?.indexed_pages ?? 0),
      totalChars: Number(row?.total_chars ?? 0),
      hostileFlaggedPages: Number(row?.hostile_pages ?? 0),
      lastIndexedAt: row?.last_indexed_at ? Number(row.last_indexed_at) : null,
    };
  } catch {
    return null;
  }
}

export function clearMountIndex(matterId: string, mountId: string): number {
  try {
    return db
      .prepare('DELETE FROM matter_disclosure_index WHERE matter_id=? AND mount_id=?')
      .run(matterId, mountId).changes;
  } catch {
    return 0;
  }
}

/**
 * Return bounded per-matter indexed disclosure chunks strictly for `matterId`
 * so Timeline, Contradictions, and Case Guide automatically incorporate linked disclosure folders
 * without duplicating multi-GB files.
 */
export function listIndexedDisclosureTexts(
  matterId: string,
  opts: { maxChunks?: number; maxCharsPerChunk?: number } = {},
): IndexedDisclosureChunk[] {
  const maxChunks = Math.min(Math.max(1, Number(opts.maxChunks ?? 80)), 250);
  const maxChars = Math.min(Math.max(500, Number(opts.maxCharsPerChunk ?? 12_000)), 32_000);
  try {
    const rows = db
      .prepare(
        `SELECT idx.mount_id, m.label AS mount_label, m.source_origin,
                idx.rel_path, idx.page_num, substr(idx.text_body, 1, ?) AS text_slice
         FROM matter_disclosure_index idx
         JOIN matter_disclosure_mounts m ON m.id = idx.mount_id AND m.matter_id = idx.matter_id
         WHERE idx.matter_id = ? AND length(idx.text_body) > 20
         ORDER BY idx.rel_path ASC, idx.page_num ASC
         LIMIT ?`,
      )
      .all(maxChars, matterId, maxChunks) as any[];

    return rows.map((r) => ({
      mountId: String(r.mount_id),
      mountLabel: String(r.mount_label || 'Disclosure'),
      sourceOrigin: (r.source_origin || 'crown_disclosure') as EvidenceSourceOrigin,
      relPath: String(r.rel_path),
      pageNum: Number(r.page_num ?? 1),
      text: String(r.text_slice || ''),
    }));
  } catch {
    return [];
  }
}

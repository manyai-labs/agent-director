import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * CSP-Safe Visual PDF Page Renderer.
 *
 * Converts individual PDF pages to PNG `Buffer`s server-side via local Poppler binaries
 * (`pdfinfo`, `pdftoppm -png -r <dpi> -f N -l N -singlefile`) so the web UI can display
 * crisp court filings and exhibits via plain `<img>` tags (zero `<iframe/>`, `<object/>`, or PDF.js eval).
 *
 * Security invariants:
 * 1. Strict `realpathSync` containment checks when `allowedRootDir` is provided; symlinks are ALWAYS rejected.
 * 2. Validates `%PDF-` magic header before invoking `pdfinfo` / `pdftoppm`.
 * 3. `execFile` with `shell: false`, sanitized minimal environment, and strict 15s timeout.
 * 4. Bounded in-memory LRU cache (max 40 rendered pages keyed by `realpath:mtimeMs:size:page:dpi`).
 */

const EXEC_TIMEOUT_MS = 15_000;
const MAX_CACHE_ENTRIES = 40;
const MIN_DPI = 72;
const MAX_DPI = 300;
const DEFAULT_DPI = 150;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface PdfInfoResult {
  pageCount: number;
  title: string | null;
  pdfVersion: string | null;
}

export interface RenderedPdfPage {
  png: Buffer;
  pageCount: number;
  page: number;
}

const pageCache = new Map<string, RenderedPdfPage>();

function buildSanitizedEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    HOME: os.tmpdir(),
  };
}

function resolveBinary(preferredAbs: string, fallbackName: string): string {
  try {
    fsSync.accessSync(preferredAbs, fsSync.constants.X_OK);
    return preferredAbs;
  } catch {
    return fallbackName;
  }
}

function clampDpi(dpi?: number): number {
  const n = Number(dpi);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_DPI;
  return Math.min(MAX_DPI, Math.max(MIN_DPI, Math.round(n)));
}

/**
 * Enforce strict symlink rejection and `realpathSync` containment inside `allowedRootDir` (when supplied),
 * and confirm the file starts with a valid `%PDF-` header.
 */
export function assertSafePdfPath(
  absPath: string,
  allowedRootDir?: string,
): { realPath: string; mtimeMs: number; size: number } {
  const raw = String(absPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Invalid PDF path.');
  }

  let lst: fsSync.Stats;
  try {
    lst = fsSync.lstatSync(raw);
  } catch {
    throw new Error('PDF file not found.');
  }
  if (lst.isSymbolicLink()) {
    throw new Error('Symlinks are forbidden for PDF preview.');
  }
  if (!lst.isFile()) {
    throw new Error('Target path is not a regular file.');
  }

  const realPath = fsSync.realpathSync(raw);

  if (allowedRootDir !== undefined) {
    const rawRoot = String(allowedRootDir ?? '').trim();
    if (!rawRoot || rawRoot.includes('\0')) {
      throw new Error('Invalid allowedRootDir for PDF containment check.');
    }
    let realRoot: string;
    try {
      realRoot = fsSync.realpathSync(rawRoot);
    } catch {
      throw new Error('Allowed root directory does not exist.');
    }

    if (realPath === realRoot || !realPath.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error('PDF path escapes allowed root directory.');
    }

    // Also inspect each path segment from the resolved root to the requested path to reject any intermediate symlink.
    const resolvedInput = path.resolve(raw);
    const resolvedRoot = path.resolve(rawRoot);
    if (resolvedInput.startsWith(`${resolvedRoot}${path.sep}`)) {
      const rel = path.relative(resolvedRoot, resolvedInput);
      let cur = resolvedRoot;
      for (const seg of rel.split(path.sep).filter(Boolean)) {
        cur = path.join(cur, seg);
        const segStat = fsSync.lstatSync(cur);
        if (segStat.isSymbolicLink()) {
          throw new Error('Symlink path component rejected by PDF containment check.');
        }
      }
    }
  }

  // Verify PDF magic header (%PDF- within first 1024 bytes per PDF 1.7/2.0 specification).
  const fd = fsSync.openSync(realPath, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
  try {
    const headerLen = Math.min(1024, lst.size);
    const headerBuf = Buffer.alloc(headerLen);
    const bytesRead = fsSync.readSync(fd, headerBuf, 0, headerLen, 0);
    if (bytesRead < 5 || !headerBuf.subarray(0, bytesRead).includes('%PDF-')) {
      throw new Error('Target file is not a valid PDF document.');
    }
  } finally {
    fsSync.closeSync(fd);
  }

  return {
    realPath,
    mtimeMs: lst.mtimeMs,
    size: lst.size,
  };
}

function lruGet(key: string): RenderedPdfPage | undefined {
  const hit = pageCache.get(key);
  if (!hit) return undefined;
  // Promote to most-recently-used.
  pageCache.delete(key);
  pageCache.set(key, hit);
  return hit;
}

function lruSet(key: string, value: RenderedPdfPage): void {
  if (pageCache.has(key)) pageCache.delete(key);
  pageCache.set(key, value);
  while (pageCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = pageCache.keys().next().value;
    if (oldestKey === undefined) break;
    pageCache.delete(oldestKey);
  }
}

/** Clear the in-memory PDF page preview LRU cache. */
export function clearPdfPreviewCache(): void {
  pageCache.clear();
}

/** Return current LRU cache occupancy for diagnostics/testing. */
export function getPdfPreviewCacheStats(): { size: number; maxEntries: number } {
  return { size: pageCache.size, maxEntries: MAX_CACHE_ENTRIES };
}

/**
 * Inspect PDF metadata (`pageCount`, `title`, `pdfVersion`) using local `pdfinfo` (`shell: false`, 15s timeout).
 * When `allowedRootDir` is supplied, enforces strict `realpathSync` containment and rejects symlinks/escapes.
 */
export async function getPdfInfo(absPath: string, allowedRootDir?: string): Promise<PdfInfoResult> {
  const { realPath } = assertSafePdfPath(absPath, allowedRootDir);
  const pdfinfoBin = resolveBinary('/usr/bin/pdfinfo', 'pdfinfo');

  const res = await execFileAsync(pdfinfoBin, [realPath], {
    shell: false,
    timeout: EXEC_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
    env: buildSanitizedEnv(),
    encoding: 'utf8',
  });

  const out = String(res.stdout ?? '');
  const pagesMatch = out.match(/^Pages:[ \t]+(\d+)[ \t]*$/m);
  if (!pagesMatch) {
    throw new Error('Unable to determine PDF page count from pdfinfo output.');
  }
  const pageCount = Number(pagesMatch[1]);
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw new Error(`Invalid PDF page count: ${pagesMatch[1]}`);
  }

  const titleMatch = out.match(/^Title:[ \t]*([^\r\n]*)$/m);
  const rawTitle = titleMatch ? titleMatch[1].trim() : '';
  const versionMatch = out.match(/^PDF version:[ \t]*([^\r\n]*)$/m);
  const rawVersion = versionMatch ? versionMatch[1].trim() : '';

  return {
    pageCount,
    title: rawTitle || null,
    pdfVersion: rawVersion || null,
  };
}

/**
 * Render a single 1-indexed PDF page to PNG bytes (`Buffer`) using `pdftoppm -png -r <dpi> -f N -l N -singlefile`
 * with a 40-page LRU cache keyed by `realpath:mtimeMs:size:page:dpi`.
 *
 * When `allowedRootDir` is supplied, enforces strict `realpathSync` containment and rejects symlinks/escapes.
 */
export async function renderPdfPagePng(
  absPath: string,
  page: number,
  dpi = DEFAULT_DPI,
  allowedRootDir?: string,
): Promise<RenderedPdfPage> {
  const pageNum = Number(page);
  if (!Number.isInteger(pageNum) || pageNum < 1) {
    throw new Error(`Invalid PDF page number: ${page}`);
  }
  const clampedDpi = clampDpi(dpi);
  const { realPath, mtimeMs, size } = assertSafePdfPath(absPath, allowedRootDir);

  const cacheKey = `${realPath}:${mtimeMs}:${size}:${pageNum}:${clampedDpi}`;
  const cached = lruGet(cacheKey);
  if (cached) {
    return cached;
  }

  const info = await getPdfInfo(realPath, allowedRootDir);
  if (pageNum > info.pageCount) {
    throw new Error(`Requested page ${pageNum} exceeds PDF page count (${info.pageCount}).`);
  }

  const pdftoppmBin = resolveBinary('/usr/bin/pdftoppm', 'pdftoppm');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bothq-pdfprev-'));
  try {
    await fs.chmod(tmpDir, 0o700).catch(() => {});
    const outPrefix = path.join(tmpDir, 'page');
    await execFileAsync(
      pdftoppmBin,
      ['-png', '-r', String(clampedDpi), '-f', String(pageNum), '-l', String(pageNum), '-singlefile', realPath, outPrefix],
      {
        shell: false,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: buildSanitizedEnv(),
        encoding: 'utf8',
      },
    );

    const pngPath = `${outPrefix}.png`;
    const png = await fs.readFile(pngPath);
    if (png.byteLength < PNG_MAGIC.byteLength || !png.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
      throw new Error('Rendered PDF page output is not a valid PNG image.');
    }

    const result: RenderedPdfPage = {
      png,
      pageCount: info.pageCount,
      page: pageNum,
    };
    lruSet(cacheKey, result);
    return result;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

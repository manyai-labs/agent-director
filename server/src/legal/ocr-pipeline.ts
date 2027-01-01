import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { db } from '../db.js';
import { readBoundedPrefixSync } from '../lib/stream-upload.js';
import { ensureMatterDirectories, matterRootDir, resolveMatterFilePath } from './matters.js';

const execFileAsync = promisify(execFile);

/**
 * Automatic 300 DPI Local OCR Pipeline for Legal Exhibits.
 *
 * Security & Chain-of-Custody Invariants:
 * 1. NEVER modifies `originalAbsPath` (`evidence/originals/` stays immutable `0444` with unchanged SHA-256).
 * 2. All derived artifacts (`.txt`, `.pdf`) and transient raster PNGs live strictly inside
 *    `$DATA_DIR/matters/<matterId>/evidence/ocr/` (zero privileged images written to shared `/tmp`).
 * 3. Local binaries only (`pdftotext`, `pdfinfo`, `pdftoppm`, `/usr/bin/tesseract`, `gs`) executed via
 *    `execFile` (`shell: false`, strict timeouts, sanitized environment, zero network access).
 * 4. Gracefully degrades when `tesseract` (or Poppler/Ghostscript) is absent on a host.
 */

const SAFE_EVIDENCE_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const TEXT_LAYER_MIN_CHARS = 40;
const MAX_OCR_PAGES = 500;
const OCR_CHUNK_SIZE = 10;
const DEFAULT_OCR_DPI = 300;

const PDFINFO_TIMEOUT_MS = 15_000;
const PDFTOTEXT_TIMEOUT_MS = 45_000;
const PDFTOPPM_TIMEOUT_MS = 90_000;
const TESSERACT_PAGE_TIMEOUT_MS = 45_000;
const GS_MERGE_TIMEOUT_MS = 90_000;

const IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/tiff',
  'image/tif',
  'image/webp',
]);

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.webp']);

export interface OcrPipelineOptions {
  matterId: string;
  evidenceId: string;
  originalAbsPath: string;
  mimeType: string;
  /** Tesseract language code (default: auto-detects 'eng+fra' on bilingual/Quebec matters if 'fra' installed, else 'eng'). */
  lang?: string;
  /** Maximum pages to rasterize & OCR for scanned PDFs (default: 500, capped at 500; chunked 10 pages at a time). */
  maxPages?: number;
  /** DPI for rasterization and Tesseract (default: 300, clamped to 150..600). */
  dpi?: number;
  /** Force OCR even when the PDF already has >= 40 chars of selectable text. */
  forceOcr?: boolean;
  /** When true (used for >25 MB PDFs during HTTP upload), extract fast selectable text but defer slow Tesseract raster OCR. */
  deferTesseractIfScanned?: boolean;
  /** Optional progress callback for background legal jobs. */
  onProgress?: (pct: number, message: string) => void;
}

export interface OcrPipelineResult {
  ocrPerformed: boolean;
  hasTextLayer: boolean;
  /** Matter-relative path (`evidence/ocr/<evidenceId>.txt`), or null if no text was produced. */
  textPath: string | null;
  /** Matter-relative path (`evidence/ocr/<evidenceId>.pdf`) when OCR produced a searchable PDF, else null. */
  ocrPdfPath: string | null;
  pageCount: number | null;
  textChars: number;
  truncatedPages?: boolean;
  deferred?: boolean;
  warning?: string;
}

export interface ExhibitOcrStatus {
  evidenceId: string;
  matterId: string;
  hasOcrText: boolean;
  hasSearchablePdf: boolean;
  textPath: string | null;
  ocrPdfPath: string | null;
}

function buildSanitizedEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    HOME: os.tmpdir(),
    OMP_THREAD_LIMIT: '2',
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

async function execLocalBinary(
  bin: string,
  args: string[],
  timeoutMs: number,
  maxBuffer = 16 * 1024 * 1024,
): Promise<{ stdout: string; stderr: string }> {
  const res = await execFileAsync(bin, args, {
    shell: false,
    timeout: timeoutMs,
    maxBuffer,
    env: buildSanitizedEnv(),
    encoding: 'utf8',
  });
  return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
}

async function isBinaryExecutable(bin: string, probeArgs: string[]): Promise<boolean> {
  try {
    await execLocalBinary(bin, probeArgs, 5_000, 512 * 1024);
    return true;
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'EACCES') return false;
    // Some binaries (like pdfinfo -v) write version to stderr or exit non-zero on flag probes,
    // which still proves the binary executed.
    return typeof err?.code === 'number';
  }
}

function assertValidEvidenceId(evidenceId: string): string {
  const clean = String(evidenceId ?? '').trim();
  if (!SAFE_EVIDENCE_ID_RE.test(clean)) {
    throw new Error(`Invalid evidence ID: ${evidenceId}`);
  }
  return clean;
}

function assertOriginalExhibitPath(matterId: string, originalAbsPath: string): string {
  const raw = String(originalAbsPath ?? '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Invalid original exhibit path.');
  }
  const matterRoot = ensureMatterDirectories(matterId);
  const realMatterRoot = fsSync.realpathSync(matterRoot);

  let lst: fsSync.Stats;
  try {
    lst = fsSync.lstatSync(raw);
  } catch {
    throw new Error('Original exhibit file does not exist.');
  }
  if (lst.isSymbolicLink()) {
    throw new Error('Symlinks are forbidden as original exhibit inputs.');
  }
  if (!lst.isFile()) {
    throw new Error('Original exhibit path is not a regular file.');
  }

  const realOriginal = fsSync.realpathSync(raw);
  if (realOriginal !== realMatterRoot && !realOriginal.startsWith(`${realMatterRoot}${path.sep}`)) {
    throw new Error('Original exhibit path escapes the matter directory.');
  }
  return realOriginal;
}

function assertInsideOcrDir(ocrRealDir: string, targetAbsPath: string): void {
  const resolved = path.resolve(targetAbsPath);
  if (!resolved.startsWith(`${ocrRealDir}${path.sep}`)) {
    throw new Error('OCR output path escaped evidence/ocr/ directory.');
  }
}

async function writeTextAtomicInOcrDir(ocrRealDir: string, targetAbsPath: string, content: string): Promise<void> {
  assertInsideOcrDir(ocrRealDir, targetAbsPath);
  const tmpFile = path.join(ocrRealDir, `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  try {
    await fs.writeFile(tmpFile, content, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmpFile, targetAbsPath);
    try {
      await fs.chmod(targetAbsPath, 0o600);
    } catch {
      /* ignore on non-POSIX filesystems */
    }
  } catch (err) {
    await fs.rm(tmpFile, { force: true }).catch(() => {});
    throw err;
  }
}

async function moveFileAtomicIntoOcrDir(ocrRealDir: string, srcAbsPath: string, destAbsPath: string): Promise<void> {
  assertInsideOcrDir(ocrRealDir, destAbsPath);
  await fs.rename(srcAbsPath, destAbsPath);
  try {
    await fs.chmod(destAbsPath, 0o600);
  } catch {
    /* ignore on non-POSIX filesystems */
  }
}

function updateMatterEvidenceOcrRecord(
  matterId: string,
  evidenceId: string,
  ocrTextPath: string | null,
  pageCount: number | null,
): void {
  try {
    db.prepare(
      'UPDATE matter_evidence SET ocr_text_path=?, page_count=COALESCE(?, page_count) WHERE id=? AND matter_id=?',
    ).run(ocrTextPath, pageCount, evidenceId, matterId);
  } catch {
    // Allow standalone execution if matter_evidence row does not exist or DB schema differs.
  }
}

function parsePageNumberFromPng(filename: string): number {
  const m = filename.match(/(\d+)\.png$/i);
  return m ? Number(m[1]) : 0;
}

function sanitizeTesseractLang(lang?: string): string {
  const cleaned = String(lang ?? 'eng').trim();
  if (/^[a-zA-Z0-9_+-]{2,32}$/.test(cleaned)) return cleaned;
  return 'eng';
}

let cachedTesseractLangs: Set<string> | null = null;

async function resolveEffectiveTesseractLang(
  tesseractBin: string,
  requestedLang?: string,
  matterId?: string,
): Promise<string> {
  if (cachedTesseractLangs === null) {
    try {
      const { stdout } = await execLocalBinary(tesseractBin, ['--list-langs'], 5_000, 512 * 1024);
      const langs = new Set(
        stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => /^[a-zA-Z0-9_-]{2,20}$/.test(l)),
      );
      cachedTesseractLangs = langs;
    } catch {
      cachedTesseractLangs = new Set(['eng']);
    }
  }
  let desired = sanitizeTesseractLang(requestedLang);
  if (!requestedLang && matterId && cachedTesseractLangs.has('fra')) {
    try {
      const row = db.prepare('SELECT jurisdiction FROM matters WHERE id=?').get(matterId) as
        | { jurisdiction?: string }
        | undefined;
      if (row?.jurisdiction && /(ca-qc|ca-fc|ca-nb)/i.test(row.jurisdiction)) {
        desired = 'eng+fra';
      }
    } catch { /* ignore */ }
  }
  const parts = desired.split('+').filter((p) => cachedTesseractLangs!.has(p));
  return parts.length > 0 ? parts.join('+') : 'eng';
}

function isPdfInput(mimeType: string, absPath: string): boolean {
  const mt = String(mimeType ?? '').trim().toLowerCase();
  return mt === 'application/pdf' || path.extname(absPath).toLowerCase() === '.pdf';
}

function isImageInput(mimeType: string, absPath: string): boolean {
  const mt = String(mimeType ?? '').trim().toLowerCase();
  if (IMAGE_MIME_TYPES.has(mt)) return true;
  return IMAGE_EXTENSIONS.has(path.extname(absPath).toLowerCase());
}

function isTextInput(mimeType: string, absPath: string): boolean {
  const mt = String(mimeType ?? '').trim().toLowerCase();
  if (mt.startsWith('text/')) return true;
  const ext = path.extname(absPath).toLowerCase();
  return ext === '.txt' || ext === '.md' || ext === '.csv' || ext === '.json';
}

/** Check whether derived OCR text and/or searchable PDF artifacts already exist for an exhibit. */
export function getExhibitOcrStatus(matterId: string, evidenceId: string): ExhibitOcrStatus {
  const cleanEvidenceId = assertValidEvidenceId(evidenceId);
  const textRel = `evidence/ocr/${cleanEvidenceId}.txt`;
  const pdfRel = `evidence/ocr/${cleanEvidenceId}.pdf`;
  let hasOcrText = false;
  let hasSearchablePdf = false;
  try {
    const textAbs = resolveMatterFilePath(matterId, textRel);
    hasOcrText = fsSync.existsSync(textAbs) && fsSync.lstatSync(textAbs).isFile();
  } catch {
    hasOcrText = false;
  }
  try {
    const pdfAbs = resolveMatterFilePath(matterId, pdfRel);
    hasSearchablePdf = fsSync.existsSync(pdfAbs) && fsSync.lstatSync(pdfAbs).isFile();
  } catch {
    hasSearchablePdf = false;
  }
  return {
    evidenceId: cleanEvidenceId,
    matterId,
    hasOcrText,
    hasSearchablePdf,
    textPath: hasOcrText ? textRel : null,
    ocrPdfPath: hasSearchablePdf ? pdfRel : null,
  };
}

/**
 * Run the local 300 DPI OCR pipeline for an immutable exhibit inside a matter.
 *
 * - Never touches or modifies `originalAbsPath`.
 * - Writes outputs strictly inside `$DATA_DIR/matters/<matterId>/evidence/ocr/`.
 * - Updates `matter_evidence.ocr_text_path` (and `page_count` when known).
 */
export async function runExhibitOcrPipeline(opts: OcrPipelineOptions): Promise<OcrPipelineResult> {
  const evidenceId = assertValidEvidenceId(opts.evidenceId);
  const realOriginal = assertOriginalExhibitPath(opts.matterId, opts.originalAbsPath);

  const ocrDir = resolveMatterFilePath(opts.matterId, 'evidence/ocr');
  await fs.mkdir(ocrDir, { recursive: true, mode: 0o700 });
  const ocrRealDir = fsSync.realpathSync(ocrDir);

  const ocrTxtRel = `evidence/ocr/${evidenceId}.txt`;
  const ocrPdfRel = `evidence/ocr/${evidenceId}.pdf`;
  const ocrTxtAbs = resolveMatterFilePath(opts.matterId, ocrTxtRel);
  const ocrPdfAbs = resolveMatterFilePath(opts.matterId, ocrPdfRel);

  const dpi = Math.min(600, Math.max(150, Math.round(Number(opts.dpi) || DEFAULT_OCR_DPI)));
  const maxPages = Math.min(MAX_OCR_PAGES, Math.max(1, Math.round(Number(opts.maxPages) || MAX_OCR_PAGES)));

  const pdfinfoBin = resolveBinary('/usr/bin/pdfinfo', 'pdfinfo');
  const pdftotextBin = resolveBinary('/usr/bin/pdftotext', 'pdftotext');
  const pdftoppmBin = resolveBinary('/usr/bin/pdftoppm', 'pdftoppm');
  const tesseractBin = resolveBinary('/usr/bin/tesseract', 'tesseract');
  const gsBin = resolveBinary('/usr/bin/gs', 'gs');

  // 1. Plain-text exhibits: copy bounded prefix to evidence/ocr/<evidenceId>.txt without loading 500MB into RAM
  if (isTextInput(opts.mimeType, realOriginal)) {
    const raw = readBoundedPrefixSync(realOriginal, 4 * 1024 * 1024);
    const trimmedLen = raw.trim().length;
    await writeTextAtomicInOcrDir(ocrRealDir, ocrTxtAbs, raw);
    updateMatterEvidenceOcrRecord(opts.matterId, evidenceId, ocrTxtRel, null);
    return {
      ocrPerformed: false,
      hasTextLayer: trimmedLen > 0,
      textPath: ocrTxtRel,
      ocrPdfPath: null,
      pageCount: null,
      textChars: trimmedLen,
    };
  }

  // 2. PDF exhibits: probe existing selectable text first; run 300 DPI OCR if scanned / image-only
  if (isPdfInput(opts.mimeType, realOriginal)) {
    let pageCount: number | null = null;
    try {
      const infoRes = await execLocalBinary(pdfinfoBin, [realOriginal], PDFINFO_TIMEOUT_MS, 2 * 1024 * 1024);
      const m = infoRes.stdout.match(/^Pages:[ \t]+(\d+)[ \t]*$/m);
      if (m) pageCount = Number(m[1]);
    } catch {
      pageCount = null;
    }

    let extractedText = '';
    try {
      const txtRes = await execLocalBinary(pdftotextBin, [realOriginal, '-'], PDFTOTEXT_TIMEOUT_MS, 64 * 1024 * 1024);
      extractedText = txtRes.stdout ?? '';
    } catch {
      extractedText = '';
    }

    const existingTextChars = extractedText.trim().length;
    if (!opts.forceOcr && existingTextChars >= TEXT_LAYER_MIN_CHARS) {
      await writeTextAtomicInOcrDir(ocrRealDir, ocrTxtAbs, extractedText);
      updateMatterEvidenceOcrRecord(opts.matterId, evidenceId, ocrTxtRel, pageCount);
      const charsPerPage = pageCount && pageCount > 0 ? existingTextChars / pageCount : existingTextChars;
      const hybridWarning =
        pageCount !== null && pageCount >= 10 && charsPerPage < 80
          ? `Hybrid/partially scanned PDF detected (${pageCount} pp, avg ${Math.round(charsPerPage)} chars/page). Some exhibit pages may be image-only scans — run forced OCR if text is missing.`
          : undefined;
      return {
        ocrPerformed: false,
        hasTextLayer: true,
        textPath: ocrTxtRel,
        ocrPdfPath: null,
        pageCount,
        textChars: existingTextChars,
        ...(hybridWarning ? { warning: hybridWarning } : {}),
      };
    }

    if (opts.deferTesseractIfScanned && !opts.forceOcr) {
      let fallbackTextPath: string | null = null;
      if (existingTextChars > 0) {
        await writeTextAtomicInOcrDir(ocrRealDir, ocrTxtAbs, extractedText);
        fallbackTextPath = ocrTxtRel;
      }
      updateMatterEvidenceOcrRecord(opts.matterId, evidenceId, fallbackTextPath, pageCount);
      return {
        ocrPerformed: false,
        hasTextLayer: false,
        textPath: fallbackTextPath,
        ocrPdfPath: null,
        pageCount,
        textChars: existingTextChars,
        deferred: true,
        warning: 'Large scanned PDF (>25 MB) stored safely with SHA-256 chain of custody. Click "Run OCR" when ready to process scanned pages.',
      };
    }

    // Scanned / image-only PDF (<40 selectable chars) -> verify local OCR toolchain
    const hasTesseract = await isBinaryExecutable(tesseractBin, ['--version']);
    if (!hasTesseract) {
      let fallbackTextPath: string | null = null;
      if (existingTextChars > 0) {
        await writeTextAtomicInOcrDir(ocrRealDir, ocrTxtAbs, extractedText);
        updateMatterEvidenceOcrRecord(opts.matterId, evidenceId, ocrTxtRel, pageCount);
        fallbackTextPath = ocrTxtRel;
      }
      return {
        ocrPerformed: false,
        hasTextLayer: false,
        textPath: fallbackTextPath,
        ocrPdfPath: null,
        pageCount,
        textChars: existingTextChars,
        warning: 'Tesseract OCR is not installed on this host; scanned PDF could not be OCR-processed.',
      };
    }

    const hasPdftoppm = await isBinaryExecutable(pdftoppmBin, ['-v']);
    const hasGs = await isBinaryExecutable(gsBin, ['--version']);
    if (!hasPdftoppm || !hasGs) {
      const missing = [!hasPdftoppm ? 'pdftoppm' : null, !hasGs ? 'gs' : null].filter(Boolean).join(', ');
      return {
        ocrPerformed: false,
        hasTextLayer: false,
        textPath: null,
        ocrPdfPath: null,
        pageCount,
        textChars: existingTextChars,
        warning: `Required local PDF OCR dependency missing (${missing}); scanned PDF could not be OCR-processed.`,
      };
    }

    const pagesToRender = pageCount !== null ? Math.min(pageCount, maxPages) : maxPages;
    const truncatedPages = pageCount !== null && pageCount > maxPages;
    const effectiveLang = await resolveEffectiveTesseractLang(tesseractBin, opts.lang, opts.matterId);

    const tmpDir = await fs.mkdtemp(path.join(ocrRealDir, '.tmp-ocr-'));
    try {
      const pagePdfs: string[] = [];
      const pageTexts: string[] = [];
      let processedPages = 0;

      // Chunked rasterization (10 pages per chunk) removes the old 50-page ceiling without
      // blowing up temp disk or timeouts on 200–500 page scanned productions.
      for (let chunkStart = 1; chunkStart <= pagesToRender; chunkStart += OCR_CHUNK_SIZE) {
        const chunkEnd = Math.min(pagesToRender, chunkStart + OCR_CHUNK_SIZE - 1);
        const pagePrefix = path.join(tmpDir, `chunk_${chunkStart}_page`);
        await execLocalBinary(
          pdftoppmBin,
          ['-png', '-r', String(dpi), '-f', String(chunkStart), '-l', String(chunkEnd), realOriginal, pagePrefix],
          PDFTOPPM_TIMEOUT_MS,
          4 * 1024 * 1024,
        );

        const entries = await fs.readdir(tmpDir);
        const pngRe = new RegExp(`^chunk_${chunkStart}_page-\\d+\\.png$`, 'i');
        const pngFiles = entries
          .filter((f) => pngRe.test(f))
          .sort((a, b) => parsePageNumberFromPng(a) - parsePageNumberFromPng(b));

        if (!pngFiles.length) break;

        for (let i = 0; i < pngFiles.length; i++) {
          processedPages++;
          const pct = Math.min(92, Math.max(8, Math.round((processedPages / pagesToRender) * 88)));
          opts.onProgress?.(pct, `OCR page ${processedPages}/${pagesToRender} (${effectiveLang})…`);

          const pngAbs = path.join(tmpDir, pngFiles[i]);
          const outBase = path.join(tmpDir, `ocr_${String(processedPages).padStart(4, '0')}`);
          await execLocalBinary(
            tesseractBin,
            [pngAbs, outBase, '--dpi', String(dpi), '-l', effectiveLang, 'pdf', 'txt'],
            TESSERACT_PAGE_TIMEOUT_MS,
            4 * 1024 * 1024,
          );

          const pageTxtAbs = `${outBase}.txt`;
          const pagePdfAbs = `${outBase}.pdf`;
          const pageText = await fs.readFile(pageTxtAbs, 'utf8').catch(() => '');
          pageTexts.push(pageText.trimEnd());
          pagePdfs.push(pagePdfAbs);

          await fs.rm(pngAbs, { force: true }).catch(() => {});
        }
      }

      if (!pagePdfs.length) {
        return {
          ocrPerformed: false,
          hasTextLayer: false,
          textPath: null,
          ocrPdfPath: null,
          pageCount,
          textChars: existingTextChars,
          warning: 'pdftoppm produced zero rasterized pages from scanned PDF.',
        };
      }

      opts.onProgress?.(95, `Merging ${pagePdfs.length} searchable OCR page(s)…`);
      const mergedTmpPdf = path.join(tmpDir, 'merged.pdf');
      await execLocalBinary(
        gsBin,
        [
          '-dSAFER',
          '-dBATCH',
          '-dNOPAUSE',
          '-q',
          '-sDEVICE=pdfwrite',
          `-sOutputFile=${mergedTmpPdf}`,
          ...pagePdfs,
        ],
        GS_MERGE_TIMEOUT_MS,
        4 * 1024 * 1024,
      );

      const combinedText = pageTexts.join('\n\f\n');
      await moveFileAtomicIntoOcrDir(ocrRealDir, mergedTmpPdf, ocrPdfAbs);
      await writeTextAtomicInOcrDir(ocrRealDir, ocrTxtAbs, combinedText);

      const finalPageCount = pageCount ?? processedPages;
      updateMatterEvidenceOcrRecord(opts.matterId, evidenceId, ocrTxtRel, finalPageCount);
      opts.onProgress?.(100, `OCR complete (${processedPages} pages)`);

      return {
        ocrPerformed: true,
        hasTextLayer: false,
        textPath: ocrTxtRel,
        ocrPdfPath: ocrPdfRel,
        pageCount: finalPageCount,
        textChars: combinedText.trim().length,
        ...(truncatedPages
          ? {
              truncatedPages: true,
              warning: `PDF has ${pageCount} pages; automatic OCR processed the first ${pagesToRender} pages.`,
            }
          : {}),
      };
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // 3. Image exhibits (PNG, JPEG, TIFF, WebP) -> emit both searchable PDF and TXT via Tesseract
  if (isImageInput(opts.mimeType, realOriginal)) {
    const hasTesseract = await isBinaryExecutable(tesseractBin, ['--version']);
    if (!hasTesseract) {
      return {
        ocrPerformed: false,
        hasTextLayer: false,
        textPath: null,
        ocrPdfPath: null,
        pageCount: 1,
        textChars: 0,
        warning: 'Tesseract OCR is not installed on this host; image exhibit could not be OCR-processed.',
      };
    }

    const effectiveImgLang = await resolveEffectiveTesseractLang(tesseractBin, opts.lang, opts.matterId);
    const tmpDir = await fs.mkdtemp(path.join(ocrRealDir, '.tmp-ocr-'));
    try {
      const outBase = path.join(tmpDir, 'image_ocr');
      await execLocalBinary(
        tesseractBin,
        [realOriginal, outBase, '--dpi', String(dpi), '-l', effectiveImgLang, 'pdf', 'txt'],
        TESSERACT_PAGE_TIMEOUT_MS,
        4 * 1024 * 1024,
      );

      const ocrText = await fs.readFile(`${outBase}.txt`, 'utf8').catch(() => '');
      await moveFileAtomicIntoOcrDir(ocrRealDir, `${outBase}.pdf`, ocrPdfAbs);
      await writeTextAtomicInOcrDir(ocrRealDir, ocrTxtAbs, ocrText);
      updateMatterEvidenceOcrRecord(opts.matterId, evidenceId, ocrTxtRel, 1);

      return {
        ocrPerformed: true,
        hasTextLayer: false,
        textPath: ocrTxtRel,
        ocrPdfPath: ocrPdfRel,
        pageCount: 1,
        textChars: ocrText.trim().length,
      };
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // 4. Unsupported binary MIME type
  return {
    ocrPerformed: false,
    hasTextLayer: false,
    textPath: null,
    ocrPdfPath: null,
    pageCount: null,
    textChars: 0,
    warning: `OCR skipped: unsupported MIME type "${opts.mimeType}".`,
  };
}

/** Resolve the immutable matter root directory (re-exported for callers validating exhibit paths). */
export { matterRootDir };

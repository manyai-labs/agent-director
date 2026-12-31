import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { newId } from '../lib/ids.js';
import { sha256FileSync } from '../lib/stream-upload.js';
import {
  ensureMatterDirectories,
  getMatter,
  listMatterEvidence,
  recordLegalAudit,
  resolveMatterFilePath,
  verifyEvidenceIntegrity,
} from './matters.js';

const execFileAsync = promisify(execFile);

/**
 * Offline Deterministic Bates Stamping & Production Indexer (`bates.ts`).
 *
 * Security & Evidentiary Invariants:
 * 1. Strictly scoped to a single `matterId` — zero cross-matter reads.
 * 2. NEVER modifies original exhibits in `evidence/originals/` (`0444`, SHA-256 verified pre & post).
 * 3. Outputs stamped individual PDFs, `00_Bates_Index.csv`, merged `Bates_Production.pdf`,
 *    and downloadable ZIP strictly inside `$DATA_DIR/matters/<matterId>/filings/bates-<batchId>/`.
 */

export type BatesPosition = 'bottom-right' | 'bottom-center' | 'top-right';

export interface BatesStampInput {
  userId: string;
  matterId: string;
  evidenceIds?: string[];
  prefix?: string;
  startNumber?: number;
  padWidth?: number;
  position?: BatesPosition;
  includeMergedPdf?: boolean;
}

export interface BatesEntryReceipt {
  order: number;
  evidenceId: string;
  exhibitLabel: string;
  filename: string;
  stampedFilename: string;
  sourceOrigin: string;
  originalSha256: string;
  pageCount: number;
  startBates: string;
  endBates: string;
  outputBytes: number;
}

export interface BatesBatchResult {
  ok: true;
  batchId: string;
  matterId: string;
  prefix: string;
  position: BatesPosition;
  startBates: string;
  endBates: string;
  totalPages: number;
  exhibitCount: number;
  originalsIntact: boolean;
  indexCsvRelPath: string;
  mergedPdfRelPath: string | null;
  zipRelPath: string;
  zipSha256: string;
  zipBytes: number;
  entries: BatesEntryReceipt[];
  createdAt: string;
}

const SAFE_BATCH_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

function resolveBatesScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'bates_stamp.py'),
    path.resolve(process.cwd(), 'server/src/legal/bates_stamp.py'),
    path.resolve(process.cwd(), 'src/legal/bates_stamp.py'),
  ];
  for (const p of candidates) {
    if (fsSync.existsSync(p)) return p;
  }
  throw new Error('bates_stamp.py helper not found.');
}

function sanitizePrefix(raw?: string): string {
  const clean = String(raw ?? 'BATES-')
    .replace(/[^A-Za-z0-9._\-\s]/g, '')
    .trim()
    .slice(0, 28);
  return clean ? (clean.endsWith('-') || clean.endsWith('_') || clean.endsWith(' ') ? clean : `${clean}-`) : 'BATES-';
}

export async function stampMatterExhibitsBates(opts: BatesStampInput): Promise<BatesBatchResult> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  ensureMatterDirectories(matter.id);

  const allEvidence = listMatterEvidence(opts.userId, matter.id);
  const pdfEvidence = allEvidence.filter(
    (e) => e.mimeType === 'application/pdf' || /\.pdf$/i.test(e.relPath),
  );

  let selected = pdfEvidence;
  if (opts.evidenceIds && opts.evidenceIds.length > 0) {
    const byId = new Map(pdfEvidence.map((e) => [e.id, e]));
    selected = [];
    for (const id of opts.evidenceIds) {
      const hit = byId.get(id);
      if (hit) selected.push(hit);
    }
  } else {
    // Stable ascending upload order for sequential Bates numbering
    selected = [...pdfEvidence].reverse();
  }

  if (selected.length === 0) {
    throw new Error('No PDF exhibits found in this matter to Bates-stamp.');
  }

  // Verify pre-stamp chain-of-custody SHA-256 on every selected original
  for (const ev of selected) {
    const pre = verifyEvidenceIntegrity(matter.id, ev.id);
    if (!pre.ok) {
      throw new Error(`Chain-of-custody check failed for ${path.basename(ev.relPath)}: ${pre.error ?? 'SHA-256 mismatch'}`);
    }
  }

  const batchId = newId('bat');
  const prefix = sanitizePrefix(opts.prefix);
  const startNumber = Math.max(1, Math.min(9_999_999, Math.round(opts.startNumber ?? 1)));
  const padWidth = Math.max(2, Math.min(8, Math.round(opts.padWidth ?? 4)));
  const position: BatesPosition =
    opts.position === 'bottom-center' || opts.position === 'top-right' ? opts.position : 'bottom-right';
  const includeMergedPdf = opts.includeMergedPdf !== false;

  const batchRelDir = `filings/bates-${batchId}`;
  const absBatchDir = resolveMatterFilePath(matter.id, batchRelDir);
  await fs.mkdir(absBatchDir, { recursive: true, mode: 0o700 });

  const safeMatterTag = (matter.courtFileNumber || matter.matterNumber || matter.id)
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 40);

  const indexCsvRelPath = `${batchRelDir}/00_Bates_Index.csv`;
  const mergedPdfRelPath = includeMergedPdf ? `${batchRelDir}/${safeMatterTag}_Bates_Production.pdf` : null;
  const zipRelPath = `${batchRelDir}/${safeMatterTag}_Bates_Package.zip`;

  const configItems = selected.map((ev, i) => {
    const absIn = resolveMatterFilePath(matter.id, ev.relPath);
    const stem = path
      .basename(ev.relPath, path.extname(ev.relPath))
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .slice(0, 56);
    const outRel = `${batchRelDir}/${String(i + 1).padStart(2, '0')}_${stem}_BATES.pdf`;
    return {
      evidenceId: ev.id,
      exhibitLabel: ev.exhibitLabel || `Exhibit ${i + 1}`,
      filename: path.basename(ev.relPath),
      sourceOrigin: ev.sourceOrigin,
      originalSha256: ev.sha256,
      inputPdf: absIn,
      outputPdf: resolveMatterFilePath(matter.id, outRel),
    };
  });

  const cfgPath = resolveMatterFilePath(matter.id, `${batchRelDir}/bates-cfg.json`);
  await fs.writeFile(
    cfgPath,
    JSON.stringify({
      prefix,
      startNumber,
      padWidth,
      position,
      outputDir: absBatchDir,
      indexCsv: resolveMatterFilePath(matter.id, indexCsvRelPath),
      mergedPdf: mergedPdfRelPath ? resolveMatterFilePath(matter.id, mergedPdfRelPath) : null,
      zipPath: resolveMatterFilePath(matter.id, zipRelPath),
      items: configItems,
    }),
    { mode: 0o600 },
  );

  let pyOut: any;
  try {
    const script = resolveBatesScript();
    const { stdout } = await execFileAsync('python3', [script, '--config', cfgPath], {
      shell: false,
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
    });
    pyOut = JSON.parse(stdout.trim());
    if (!pyOut?.ok) throw new Error(pyOut?.error || 'Bates stamping failed.');
  } catch (err: any) {
    const detail = err?.stderr ? String(err.stderr).trim() : String(err?.message ?? err);
    try {
      const parsed = JSON.parse(detail);
      if (parsed?.error) throw new Error(parsed.error);
    } catch {
      // keep raw detail
    }
    throw new Error(`Bates stamping failed: ${detail}`);
  } finally {
    await fs.rm(cfgPath, { force: true }).catch(() => {});
  }

  // Re-verify original exhibits remained 100% immutable after stamping
  let originalsIntact = true;
  for (const ev of selected) {
    if (!verifyEvidenceIntegrity(matter.id, ev.id).ok) {
      originalsIntact = false;
    }
  }

  const absZip = resolveMatterFilePath(matter.id, zipRelPath);
  const zipSha256 = sha256FileSync(absZip);
  const zipBytes = fsSync.statSync(absZip).size;

  const result: BatesBatchResult = {
    ok: true,
    batchId,
    matterId: matter.id,
    prefix: String(pyOut.prefix ?? prefix),
    position,
    startBates: String(pyOut.startBates ?? ''),
    endBates: String(pyOut.endBates ?? ''),
    totalPages: Number(pyOut.totalPages ?? 0),
    exhibitCount: Number(pyOut.exhibitCount ?? selected.length),
    originalsIntact,
    indexCsvRelPath,
    mergedPdfRelPath,
    zipRelPath,
    zipSha256,
    zipBytes,
    entries: Array.isArray(pyOut.entries) ? pyOut.entries : [],
    createdAt: new Date().toISOString(),
  };

  await fs.writeFile(
    resolveMatterFilePath(matter.id, `${batchRelDir}/receipt.json`),
    JSON.stringify(result, null, 2),
    { mode: 0o600 },
  );

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:bates_stamped',
    detail: {
      batchId,
      prefix: result.prefix,
      startBates: result.startBates,
      endBates: result.endBates,
      exhibitCount: result.exhibitCount,
      totalPages: result.totalPages,
      originalsIntact,
      zipSha256,
    },
  });

  return result;
}

export function resolveMatterBatesArtifact(
  userId: string,
  matterId: string,
  batchId: string,
  kind: 'zip' | 'pdf' | 'csv' = 'zip',
): { absPath: string; filename: string; contentType: string } | null {
  const matter = getMatter(userId, matterId);
  if (!matter) return null;
  if (!SAFE_BATCH_ID_RE.test(batchId)) return null;

  const receiptRel = `filings/bates-${batchId}/receipt.json`;
  const receiptAbs = resolveMatterFilePath(matter.id, receiptRel);
  if (!fsSync.existsSync(receiptAbs)) return null;

  const receipt = JSON.parse(fsSync.readFileSync(receiptAbs, 'utf8')) as BatesBatchResult;
  const rel =
    kind === 'csv'
      ? receipt.indexCsvRelPath
      : kind === 'pdf'
        ? receipt.mergedPdfRelPath
        : receipt.zipRelPath;
  if (!rel) return null;

  const absPath = resolveMatterFilePath(matter.id, rel);
  if (!fsSync.existsSync(absPath)) return null;

  const contentType =
    kind === 'csv'
      ? 'text/csv; charset=utf-8'
      : kind === 'pdf'
        ? 'application/pdf'
        : 'application/zip';

  return { absPath, filename: path.basename(absPath), contentType };
}

import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { newId } from '../lib/ids.js';
import { sha256FileSync } from '../lib/stream-upload.js';
import type { FilingCheckItem, MatterFilingCheck } from '../types.js';
import {
  ensureMatterDirectories,
  getMatter,
  getMatterEvidence,
  listMatterParties,
  recordLegalAudit,
  resolveMatterFilePath,
  saveMatterFilingCheck,
  verifyEvidenceIntegrity,
} from './matters.js';
import { getJurisdictionRulepack } from './rulepacks.js';
import { serializeFilingCheckForApi } from './filing-artifacts.js';

const execFileAsync = promisify(execFile);

/**
 * Offline Destructive PDF Exhibit Redactor (`redactor.ts`).
 *
 * Security & Compliance Invariants:
 * 1. NEVER modifies `evidence/originals/` (`0444`, SHA-256 verified unchanged = `SERVICE_COPY`).
 * 2. Permanently destroys redacted pixels and underlying text streams via rasterize-blackout-rebuild
 *    (`redact_pdf.py`), verifying via `pdftotext` that ZERO matched PII tokens survive.
 * 3. Sensitive custom terms (e.g., minor names, account numbers) are passed via a private `0600`
 *    JSON config file inside the matter directory (removed in `finally`) — never via CLI argv.
 * 4. Audit logs and receipts record ONLY counts, categories, pages, and SHA-256 hashes — zero raw PII.
 * 5. Registers a `matter_filing_checks` row (`form_code: 'REDACTED_EXHIBIT'`) so export of the
 *    redacted `FILING_COPY` still obeys the mandatory human visual inspection & attestation gate.
 */

export const DEFAULT_REDACT_CATEGORIES = [
  'sin',
  'ohip',
  'credit_card',
  'account',
  'email',
  'phone',
  'dob',
] as const;

export type RedactCategory = (typeof DEFAULT_REDACT_CATEGORIES)[number] | 'postal_code';

export interface ManualRedactionBox {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RedactExhibitInput {
  userId: string;
  matterId: string;
  evidenceId: string;
  autoDetect?: RedactCategory[];
  customTerms?: string[];
  manualBoxes?: ManualRedactionBox[];
  includeMatterMinorsAndParties?: boolean;
  dpi?: number;
  makeSearchable?: boolean;
}

export interface RedactionReceipt {
  evidenceId: string;
  exhibitLabel: string | null;
  originalFilename: string;
  serviceCopyPath: string;
  filingCopyPath: string;
  originalSha256: string;
  redactedSha256: string;
  originalIntact: boolean;
  pageCount: number;
  pagesRedacted: number[];
  redactionCount: number;
  boxesApplied: number;
  categories: Record<string, number>;
  verifiedZeroLeak: boolean;
  isPdfA: boolean;
  searchableOcr: boolean;
  outputBytes: number;
  warning?: string | null;
  redactedAt: string;
}

export interface RedactExhibitResult {
  ok: true;
  receipt: RedactionReceipt;
  filingCheckId: string;
  filingCheck: ReturnType<typeof serializeFilingCheckForApi>;
}

const MAX_REDACT_PDF_BYTES = 100 * 1024 * 1024; // 100 MB cap per exhibit redaction pass

function resolveRedactScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'redact_pdf.py'),
    path.resolve(process.cwd(), 'server/src/legal/redact_pdf.py'),
    path.resolve(process.cwd(), 'src/legal/redact_pdf.py'),
  ];
  for (const p of candidates) {
    if (fsSync.existsSync(p)) return p;
  }
  throw new Error('redact_pdf.py helper not found.');
}

function assertValidPdfMagic(absPath: string): void {
  const st = fsSync.statSync(absPath);
  if (!st.isFile()) throw new Error('Evidence path is not a regular file.');
  if (st.size > MAX_REDACT_PDF_BYTES) {
    throw new Error(`Exhibit exceeds ${Math.round(MAX_REDACT_PDF_BYTES / (1024 * 1024))} MB redaction limit.`);
  }
  const fd = fsSync.openSync(absPath, 'r');
  try {
    const hdr = Buffer.alloc(5);
    const n = fsSync.readSync(fd, hdr, 0, 5, 0);
    if (n < 5 || hdr.toString('ascii') !== '%PDF-') {
      throw new Error('Destructive redactor requires a valid PDF exhibit (%PDF- header).');
    }
  } finally {
    fsSync.closeSync(fd);
  }
}

export async function redactMatterExhibitPdf(opts: RedactExhibitInput): Promise<RedactExhibitResult> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');

  const evidence = getMatterEvidence(matter.id, opts.evidenceId);
  if (!evidence) throw new Error('Evidence exhibit not found in this matter.');

  const isPdf = evidence.mimeType === 'application/pdf' || /\.pdf$/i.test(evidence.relPath);
  if (!isPdf) {
    throw new Error('Destructive PDF redaction supports PDF exhibits only.');
  }

  ensureMatterDirectories(matter.id);
  const absInput = resolveMatterFilePath(matter.id, evidence.relPath);
  assertValidPdfMagic(absInput);

  // Verify chain-of-custody BEFORE redaction
  const preCheck = verifyEvidenceIntegrity(matter.id, evidence.id);
  if (!preCheck.ok) {
    throw new Error(`Chain-of-custody integrity check failed for original exhibit: ${preCheck.error ?? 'SHA-256 mismatch'}`);
  }

  // Gather automatic minor / redact-flagged party names strictly from THIS matter
  const customTerms = new Set<string>(
    (opts.customTerms ?? []).map((t) => String(t).trim()).filter((t) => t.length >= 2),
  );
  if (opts.includeMatterMinorsAndParties !== false) {
    const parties = listMatterParties(opts.userId, matter.id);
    for (const p of parties) {
      if (p.isMinor || p.redactInFilings) {
        if (p.fullName.trim().length >= 2) customTerms.add(p.fullName.trim());
        for (const a of p.aliases ?? []) {
          if (a.trim().length >= 2) customTerms.add(a.trim());
        }
      }
    }
  }

  const autoDetect =
    opts.autoDetect !== undefined
      ? Array.from(new Set(opts.autoDetect))
      : [...DEFAULT_REDACT_CATEGORIES];

  const manualBoxes = (opts.manualBoxes ?? []).filter(
    (b) =>
      Number.isInteger(b.page) &&
      b.page >= 1 &&
      b.x >= 0 &&
      b.x <= 1 &&
      b.y >= 0 &&
      b.y <= 1 &&
      b.width > 0 &&
      b.width <= 1 &&
      b.height > 0 &&
      b.height <= 1,
  );

  const stamp = `${Date.now()}-${newId('red').slice(-6)}`;
  const safeEx = (evidence.exhibitLabel || evidence.id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48);
  const filingCopyRel = `filings/redacted-${safeEx}-${stamp}-FILING_COPY.pdf`;
  const receiptRel = `filings/redacted-${safeEx}-${stamp}-receipt.json`;
  const absOutPdf = resolveMatterFilePath(matter.id, filingCopyRel);
  const absReceipt = resolveMatterFilePath(matter.id, receiptRel);

  // Private config file inside matter filings/ (never /tmp, never CLI argv)
  const cfgRel = `filings/redact-cfg-${stamp}.json`;
  const absCfg = resolveMatterFilePath(matter.id, cfgRel);
  await fs.writeFile(
    absCfg,
    JSON.stringify({
      autoDetect,
      customTerms: Array.from(customTerms),
      manualBoxes,
      dpi: opts.dpi ?? 200,
      makeSearchable: opts.makeSearchable !== false,
      maxPages: 100,
    }),
    { mode: 0o600 },
  );

  let pyResult: any;
  try {
    const script = resolveRedactScript();
    const { stdout } = await execFileAsync(
      'python3',
      [script, '--input', absInput, '--output', absOutPdf, '--config', absCfg],
      {
        shell: false,
        timeout: 240_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
      },
    );
    pyResult = JSON.parse(stdout.trim());
    if (!pyResult?.ok) {
      throw new Error(pyResult?.error || 'PDF redactor failed.');
    }
  } catch (err: any) {
    await fs.rm(absOutPdf, { force: true }).catch(() => {});
    const detail = err?.stderr ? String(err.stderr).trim() : String(err?.message ?? err);
    try {
      const parsed = JSON.parse(detail);
      if (parsed?.error) throw new Error(parsed.error);
    } catch {
      // keep raw detail
    }
    throw new Error(`Destructive PDF redaction failed: ${detail}`);
  } finally {
    await fs.rm(absCfg, { force: true }).catch(() => {});
  }

  // Re-verify original exhibit integrity AFTER redaction (must be 100% immutable)
  const postCheck = verifyEvidenceIntegrity(matter.id, evidence.id);
  const redactedSha256 = sha256FileSync(absOutPdf);
  const rulepack = getJurisdictionRulepack(matter.jurisdiction);

  const receipt: RedactionReceipt = {
    evidenceId: evidence.id,
    exhibitLabel: evidence.exhibitLabel,
    originalFilename: path.basename(evidence.relPath),
    serviceCopyPath: evidence.relPath,
    filingCopyPath: filingCopyRel,
    originalSha256: evidence.sha256,
    redactedSha256,
    originalIntact: postCheck.ok,
    pageCount: Number(pyResult.pageCount ?? 0),
    pagesRedacted: Array.isArray(pyResult.pagesRedacted) ? pyResult.pagesRedacted : [],
    redactionCount: Number(pyResult.redactionCount ?? 0),
    boxesApplied: Number(pyResult.boxesApplied ?? 0),
    categories: (pyResult.categories && typeof pyResult.categories === 'object') ? pyResult.categories : {},
    verifiedZeroLeak: Boolean(pyResult.verifiedZeroLeak),
    isPdfA: Boolean(pyResult.isPdfA),
    searchableOcr: Boolean(pyResult.searchableOcr),
    outputBytes: Number(pyResult.outputBytes ?? 0),
    warning: pyResult.warning ?? null,
    redactedAt: new Date().toISOString(),
  };

  await fs.writeFile(absReceipt, JSON.stringify(receipt, null, 2), { mode: 0o600 });

  const checks: FilingCheckItem[] = [
    {
      id: 'destructive_redaction_zero_leak',
      layer: 1,
      category: 'redaction',
      severity: receipt.verifiedZeroLeak ? 'pass' : 'block',
      ruleRef: rulepack?.redaction.rule_ref ?? 'Permanent Text-Layer Redaction',
      message: receipt.verifiedZeroLeak
        ? `Destructive raster blackout applied (${receipt.redactionCount} redaction(s) across ${receipt.pagesRedacted.length} page(s)); pdftotext verified ZERO sensitive tokens survive.`
        : 'Redaction leak detected in output text layer; export blocked.',
    },
    {
      id: 'original_exhibit_immutable',
      layer: 1,
      category: 'integrity',
      severity: receipt.originalIntact ? 'pass' : 'block',
      ruleRef: 'Canada Evidence Act ss. 31.1–31.2',
      message: receipt.originalIntact
        ? `Original SERVICE_COPY preserved untouched (0444, SHA-256 ${receipt.originalSha256.slice(0, 12)}…).`
        : 'Original exhibit integrity mismatch detected.',
    },
    {
      id: 'pdfa_conformance',
      layer: 1,
      category: 'pdf_technical',
      severity: receipt.isPdfA ? 'pass' : 'warn',
      ruleRef: rulepack?.pdf_technical.pdf_standard ?? 'PDF/A-2b',
      message: receipt.isPdfA
        ? `Flattened archival PDF/A-2b output (${receipt.searchableOcr ? 're-OCR searchable' : 'rasterized'}, ${receipt.pageCount} pp).`
        : receipt.warning || 'Flattened PDF created (PDF/A profile fallback).',
    },
  ];

  const verdict: MatterFilingCheck['verdict'] =
    !receipt.verifiedZeroLeak || !receipt.originalIntact
      ? 'block'
      : receipt.redactionCount === 0
        ? 'warn'
        : 'pass';

  if (receipt.redactionCount === 0) {
    checks.push({
      id: 'no_redactions_matched',
      layer: 2,
      category: 'redaction',
      severity: 'warn',
      ruleRef: rulepack?.redaction.rule_ref ?? 'Redaction Review',
      message: 'No PII patterns or custom terms matched in this exhibit. Visually inspect every page or add custom terms/manual boxes if sensitive data appears in images or handwriting.',
    });
  }

  const savedCheck = saveMatterFilingCheck({
    matterId: matter.id,
    artifactPath: filingCopyRel,
    jurisdiction: matter.jurisdiction,
    formCode: 'REDACTED_EXHIBIT',
    verdict,
    checks,
    quoteAudit: {
      entries: [],
      _artifacts: {
        documentTitle: `Redacted ${evidence.exhibitLabel || path.basename(evidence.relPath)} (FILING_COPY)`,
        evidenceId: evidence.id,
        exhibitLabel: evidence.exhibitLabel,
        docxRelPath: null,
        filingPdfRelPath: filingCopyRel,
        servicePdfRelPath: evidence.relPath,
        serviceDocxRelPath: null,
        receiptPath: receiptRel,
        redactionReceipt: receipt,
        dualCopy: true,
      },
    },
  });

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:exhibit_redacted',
    detail: {
      evidenceId: evidence.id,
      filingCheckId: savedCheck.id,
      pageCount: receipt.pageCount,
      pagesRedacted: receipt.pagesRedacted.length,
      redactionCount: receipt.redactionCount,
      categories: receipt.categories,
      verifiedZeroLeak: receipt.verifiedZeroLeak,
      redactedSha256: receipt.redactedSha256,
    },
  });

  return {
    ok: true,
    receipt,
    filingCheckId: savedCheck.id,
    filingCheck: serializeFilingCheckForApi(savedCheck),
  };
}

import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { newId } from '../lib/ids.js';
import { sha256FileSync } from '../lib/stream-upload.js';
import type { Matter, MatterFilingCheck } from '../types.js';
import {
  ensureMatterDirectories,
  getMatter,
  listMatterFilingChecks,
  recordLegalAudit,
  resolveMatterFilePath,
} from './matters.js';
import { getJurisdictionRulepack, type JurisdictionRulepack } from './rulepacks.js';
import { extractArtifactsMeta } from './filing-artifacts.js';

const execFileAsync = promisify(execFile);

/**
 * 1-Click Court Portal Filing Package ZIP Builder (`portal-zip.ts`).
 *
 * Security & Compliance Invariants:
 * 1. HARD PRE-FILING GATE: Refuses to package ANY filing check whose `verdict === 'block'` (HTTP 422)
 *    or whose `attestedAt == null` (HTTP 403).
 * 2. Always prefers `filingCopyPath` (redacted `FILING_COPY`) over unredacted `serviceCopyPath` so
 *    Family Rule 1.2(1) / publication-banned unredacted copies are never accidentally uploaded to a court portal.
 * 3. Uses court-portal-compliant sequential filenames (`01_Notice_of_Motion_Form37A.pdf`, `.docx` factum for
 *    Ontario Case Center, multi-volume Motion Record splits, redacted exhibits) plus `00_Portal_Filing_Manifest.txt`.
 * 4. Streams files directly from disk into ZIP via Python stdlib `zipfile` (zero Node RAM buffering for large records).
 */

export class PortalPackageGateError extends Error {
  readonly statusCode: 400 | 403 | 422;
  constructor(message: string, statusCode: 400 | 403 | 422) {
    super(message);
    this.name = 'PortalPackageGateError';
    this.statusCode = statusCode;
  }
}

export interface PortalPackageFileEntry {
  filingCheckId: string;
  formCode: string;
  archiveName: string;
  sourceRelPath: string;
  byteSize: number;
  sha256: string;
  exceedsPortalMaxMb: boolean;
  isRedactedFilingCopy: boolean;
}

export interface PortalPackagePreview {
  matterId: string;
  matterTitle: string;
  jurisdiction: string;
  portalName: string;
  portalMaxFileMb: number;
  requireDocxForFactum: boolean;
  readyCount: number;
  blockedCount: number;
  unattestedCount: number;
  files: PortalPackageFileEntry[];
  warnings: string[];
  blockedChecks: { id: string; formCode: string; reason: string }[];
  unattestedChecks: { id: string; formCode: string }[];
}

export interface PortalPackageZipResult {
  ok: true;
  zipRelPath: string;
  zipAbsPath: string;
  zipFilename: string;
  zipBytes: number;
  zipSha256: string;
  fileCount: number;
  manifestText: string;
  preview: PortalPackagePreview;
}

function sanitizeSegment(raw: string, maxLen = 48, preserveFrench = false): string {
  const base = String(raw || '');
  if (preserveFrench) {
    return (
      base
        .normalize('NFC')
        .replace(/[^A-Za-z0-9\u00C0-\u017F -]+/g, '_')
        .replace(/\s+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, maxLen) || 'Document'
    );
  }
  return (
    base
      .normalize('NFKD')
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, maxLen) || 'Document'
  );
}

function formSortPriority(formCode: string): number {
  const c = formCode.toUpperCase();
  if (/^(37A|14|32|27|359|DEMANDE|7A|15A|CHARTER|NOTICE)/.test(c)) return 10;
  if (/^(4D|14A|109|49|80A|28USC1746|AFFIDAVIT|SERMENT)/.test(c)) return 20;
  if (/^REDACTED_EXHIBIT/.test(c)) return 25;
  if (/^MOTION_RECORD/.test(c)) return 30;
  if (/^(FACTUM|MEMO)/.test(c)) return 40;
  if (/^(16B|6B|146A|15|SERVICE)/.test(c)) return 50;
  if (/^(37B|14C|CONFIRM)/.test(c)) return 60;
  return 70;
}

function pickPrimaryPortal(rulepack: JurisdictionRulepack | null): {
  portalName: string;
  maxFileMb: number;
  requireDocxForFactum: boolean;
} {
  if (!rulepack) {
    return { portalName: 'Court E-Filing Portal', maxFileMb: 30, requireDocxForFactum: false };
  }
  const portals = Object.values(rulepack.pdf_technical.portals ?? {});
  const primary = portals[0];
  return {
    portalName: primary?.name ?? rulepack.court_name,
    maxFileMb: primary?.max_file_mb ?? 30,
    requireDocxForFactum: Boolean(rulepack.pdf_technical.require_docx_for_factum || primary?.require_docx_for_factum),
  };
}

function collectCandidateFiles(
  matter: Matter,
  checks: MatterFilingCheck[],
  portalMaxMb: number,
): { files: PortalPackageFileEntry[]; warnings: string[] } {
  const sorted = [...checks].sort((a, b) => {
    const p = formSortPriority(a.formCode) - formSortPriority(b.formCode);
    if (p !== 0) return p;
    return a.createdAt - b.createdAt;
  });

  const maxBytes = portalMaxMb * 1024 * 1024;
  const files: PortalPackageFileEntry[] = [];
  const warnings: string[] = [];
  const usedNames = new Set<string>();
  let seq = 1;

  const pushFile = (
    check: MatterFilingCheck,
    relPath: string,
    labelSlug: string,
    ext: string,
    isRedactedFilingCopy: boolean,
  ) => {
    let abs: string;
    try {
      abs = resolveMatterFilePath(matter.id, relPath);
    } catch {
      warnings.push(`Skipped unsafe path on check ${check.id}.`);
      return;
    }
    if (!fsSync.existsSync(abs) || !fsSync.statSync(abs).isFile()) {
      warnings.push(`Artifact missing on disk for ${check.formCode} (${path.basename(relPath)}).`);
      return;
    }
    const byteSize = fsSync.statSync(abs).size;
    const sha256 = sha256FileSync(abs);
    const prefix = String(seq++).padStart(2, '0');
    const preserveFr = matter.jurisdiction.toLowerCase().startsWith('ca-qc');
    const safeCode = sanitizeSegment(check.formCode, 24, preserveFr);
    const safeLabel = preserveFr ? sanitizeSegment(labelSlug, 48, true) : labelSlug;
    let archiveName = `${prefix}_${safeLabel}_${safeCode}${ext}`;
    let dedupe = 2;
    while (usedNames.has(archiveName.toLowerCase())) {
      archiveName = `${prefix}_${safeLabel}_${safeCode}_${dedupe++}${ext}`;
    }
    usedNames.add(archiveName.toLowerCase());
    const exceeds = byteSize > maxBytes;
    if (exceeds) {
      warnings.push(
        `${archiveName} is ${(byteSize / (1024 * 1024)).toFixed(1)} MB, exceeding ${portalMaxMb} MB portal single-file limit (split volumes before upload).`,
      );
    }
    files.push({
      filingCheckId: check.id,
      formCode: check.formCode,
      archiveName,
      sourceRelPath: relPath,
      byteSize,
      sha256,
      exceedsPortalMaxMb: exceeds,
      isRedactedFilingCopy,
    });
  };

  for (const check of sorted) {
    const meta = extractArtifactsMeta(check);
    const caArts = ((check.citationAudit as Record<string, any> | undefined)?._artifacts ?? {}) as Record<string, any>;
    const qaArts = ((check.quoteAudit as Record<string, any> | undefined)?._artifacts ?? {}) as Record<string, any>;
    const rawArts: Record<string, any> = { ...caArts, ...qaArts };
    const volumes = Array.isArray(qaArts.volumes) && qaArts.volumes.length
      ? qaArts.volumes
      : Array.isArray(caArts.volumes) && caArts.volumes.length
        ? caArts.volumes
        : [];
    const titleSlug = sanitizeSegment(
      String(rawArts.documentTitle ?? rawArts.title ?? check.formCode),
      36,
    );

    // Multi-volume Motion Record bundle
    if (volumes.length > 0) {
      for (const vol of volumes) {
        const rel = typeof vol?.relPath === 'string' ? vol.relPath : '';
        if (!rel) continue;
        const volTag =
          volumes.length > 1
            ? `Vol${vol.volumeNumber ?? 1}_of_${volumes.length}`
            : 'PDF_A';
        pushFile(check, rel, `${titleSlug}_${volTag}`, '.pdf', false);
      }
      continue;
    }

    // Prefer redacted FILING_COPY PDF when present (never pack unredacted SERVICE_COPY for court upload)
    const filingPdf =
      meta.filingPdfRelPath ||
      (check.artifactPath?.endsWith('.pdf') ? check.artifactPath : '');

    const isRedacted = Boolean(meta.dualCopy || check.formCode === 'REDACTED_EXHIBIT');
    if (filingPdf) {
      const cleanSlug = titleSlug.replace(/_?FILING_COPY$/i, '');
      const suffix = isRedacted ? `${cleanSlug}_FILING_COPY` : `${titleSlug}_PDF_A`;
      pushFile(check, filingPdf, suffix, '.pdf', isRedacted);
    }

    // Companion Word (.docx) — required by Ontario Case Center for factums & editable filings
    if (meta.docxRelPath) {
      pushFile(check, meta.docxRelPath, `${titleSlug}_Word`, '.docx', isRedacted);
    }
  }

  return { files, warnings };
}

export function previewCourtPortalPackage(
  userId: string,
  matterId: string,
  opts: { filingCheckIds?: string[] } = {},
): PortalPackagePreview {
  const matter = getMatter(userId, matterId);
  if (!matter) throw new Error('Matter not found.');

  const allChecks = listMatterFilingChecks(userId, matter.id);
  const selected = opts.filingCheckIds?.length
    ? allChecks.filter((c) => opts.filingCheckIds!.includes(c.id))
    : allChecks;

  const ready: MatterFilingCheck[] = [];
  const blockedChecks: { id: string; formCode: string; reason: string }[] = [];
  const unattestedChecks: { id: string; formCode: string }[] = [];

  for (const c of selected) {
    if (c.verdict === 'block') {
      const blockMsg = c.checks.find((x) => x.severity === 'block')?.message ?? 'Pre-filing validation blocked.';
      blockedChecks.push({ id: c.id, formCode: c.formCode, reason: blockMsg });
    } else if (!c.attestedByUserAt) {
      unattestedChecks.push({ id: c.id, formCode: c.formCode });
    } else {
      ready.push(c);
    }
  }

  const rulepack = getJurisdictionRulepack(matter.jurisdiction);
  const portal = pickPrimaryPortal(rulepack);
  const { files, warnings } = collectCandidateFiles(matter, ready, portal.maxFileMb);

  if (portal.requireDocxForFactum) {
    const hasFactumPdf = files.some((f) => /factum/i.test(f.formCode) && f.archiveName.endsWith('.pdf'));
    const hasFactumDocx = files.some((f) => /factum/i.test(f.formCode) && f.archiveName.endsWith('.docx'));
    if (hasFactumPdf && !hasFactumDocx) {
      warnings.push(`${portal.portalName} requires a Word (.docx) copy alongside the Factum PDF.`);
    }
  }

  return {
    matterId: matter.id,
    matterTitle: matter.title,
    jurisdiction: matter.jurisdiction,
    portalName: portal.portalName,
    portalMaxFileMb: portal.maxFileMb,
    requireDocxForFactum: portal.requireDocxForFactum,
    readyCount: ready.length,
    blockedCount: blockedChecks.length,
    unattestedCount: unattestedChecks.length,
    files,
    warnings,
    blockedChecks,
    unattestedChecks,
  };
}

function buildManifestText(matter: Matter, preview: PortalPackagePreview, rulepack: JurisdictionRulepack | null): string {
  const lines: string[] = [
    '========================================================================',
    'COURT PORTAL E-FILING PACKAGE MANIFEST',
    '========================================================================',
    `Matter:            ${matter.title}`,
    `Court File No.:    ${matter.courtFileNumber || '[VERIFY COURT FILE NUMBER BEFORE UPLOAD]'}`,
    `Jurisdiction:      ${rulepack?.name ?? matter.jurisdiction}`,
    `Target Portal:     ${preview.portalName} (Max single file: ${preview.portalMaxFileMb} MB)`,
    `Generated (UTC):   ${new Date().toISOString()}`,
    '',
    'NON-DELEGABLE HUMAN REVIEW REMINDER:',
    '- All included files passed pre-filing automated checks and received explicit human attestation.',
    '- Confirm every Affidavit is formally sworn/affirmed before an authorized Commissioner/Notary',
    '  before removing the UNSWORN DRAFT copy or uploading the executed version.',
    '- For Family / publication-banned matters, upload ONLY *_FILING_COPY files to the court portal;',
    '  serve unredacted SERVICE_COPY documents separately in accordance with the Rules.',
  ];

  if (rulepack?.citations_and_ai.factum_authenticity_cert.required) {
    lines.push(
      `- Authenticity Certificate Required (${rulepack.citations_and_ai.factum_authenticity_cert.rule_ref}): verify every authority & verbatim quote.`,
    );
  }
  if (rulepack?.citations_and_ai.ai_declaration.required) {
    lines.push(
      `- Mandatory AI Declaration (${rulepack.citations_and_ai.ai_declaration.rule_ref}): confirm placement in paragraph 1 / cover.`,
    );
  }

  lines.push('', 'FILES INCLUDED IN THIS PACKAGE:', '------------------------------------------------------------------------');
  for (const f of preview.files) {
    const mb = (f.byteSize / (1024 * 1024)).toFixed(2);
    const flag = f.exceedsPortalMaxMb ? ' [EXCEEDS PORTAL FILE CAP]' : '';
    const redTag = f.isRedactedFilingCopy ? ' [REDACTED FILING_COPY]' : '';
    lines.push(`${f.archiveName}  (${mb} MB)${redTag}${flag}`);
    lines.push(`   Form: ${f.formCode} | Check ID: ${f.filingCheckId} | SHA-256: ${f.sha256}`);
  }

  if (preview.warnings.length > 0) {
    lines.push('', 'WARNINGS:', '------------------------------------------------------------------------');
    for (const w of preview.warnings) {
      lines.push(`- ${w}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export async function buildCourtPortalPackageZip(
  userId: string,
  matterId: string,
  opts: { filingCheckIds?: string[] } = {},
): Promise<PortalPackageZipResult> {
  const matter = getMatter(userId, matterId);
  if (!matter) throw new Error('Matter not found.');

  const preview = previewCourtPortalPackage(userId, matter.id, opts);

  // Strict Pre-Filing Gate enforcement when explicit IDs are requested
  if (opts.filingCheckIds?.length) {
    if (preview.blockedCount > 0) {
      throw new PortalPackageGateError(
        `Cannot export portal package: ${preview.blockedCount} selected filing(s) have verdict="block". Fix blocking issues first.`,
        422,
      );
    }
    if (preview.unattestedCount > 0) {
      throw new PortalPackageGateError(
        `Cannot export portal package: ${preview.unattestedCount} selected filing(s) require human attestation before export.`,
        403,
      );
    }
  }

  if (preview.files.length === 0) {
    if (preview.blockedCount > 0) {
      throw new PortalPackageGateError(
        `No exportable filings: ${preview.blockedCount} filing(s) are blocked by pre-filing validation.`,
        422,
      );
    }
    if (preview.unattestedCount > 0) {
      throw new PortalPackageGateError(
        `No attested filings ready: attest ${preview.unattestedCount} pending filing(s) before downloading the portal package.`,
        403,
      );
    }
    throw new PortalPackageGateError(
      'No assembled, attested filings found in this matter to package for portal upload.',
      400,
    );
  }

  ensureMatterDirectories(matter.id);
  const rulepack = getJurisdictionRulepack(matter.jurisdiction);
  const manifestText = buildManifestText(matter, preview, rulepack);

  const stamp = `${Date.now()}-${newId('zip').slice(-6)}`;
  const safeMatter = sanitizeSegment(matter.courtFileNumber || matter.matterNumber || matter.title, 36);
  const zipFilename = `${safeMatter}_${matter.jurisdiction}_Portal_Package.zip`;
  const zipRelPath = `filings/portal-package-${stamp}.zip`;
  const zipAbsPath = resolveMatterFilePath(matter.id, zipRelPath);

  const specRelPath = `filings/portal-zip-spec-${stamp}.json`;
  const specAbsPath = resolveMatterFilePath(matter.id, specRelPath);
  const entries = preview.files.map((f) => ({
    src: resolveMatterFilePath(matter.id, f.sourceRelPath),
    arcname: f.archiveName,
  }));

  await fs.writeFile(
    specAbsPath,
    JSON.stringify({ outputZip: zipAbsPath, manifestText, entries }),
    { mode: 0o600 },
  );

  // Stream files straight from disk via Python stdlib zipfile (no Node heap buffering)
  const pyCode = `
import json, sys, zipfile
with open(sys.argv[1], 'r', encoding='utf-8') as f:
    spec = json.load(f)
with zipfile.ZipFile(spec['outputZip'], 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
    zf.writestr('00_Portal_Filing_Manifest.txt', spec['manifestText'].encode('utf-8'))
    for item in spec['entries']:
        zf.write(item['src'], arcname=item['arcname'])
`;

  try {
    await execFileAsync('python3', ['-c', pyCode, specAbsPath], {
      shell: false,
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
    });
  } catch (err: any) {
    await fs.rm(zipAbsPath, { force: true }).catch(() => {});
    throw new Error(`Portal ZIP assembly failed: ${String(err?.stderr || err?.message || err)}`);
  } finally {
    await fs.rm(specAbsPath, { force: true }).catch(() => {});
  }

  const zipBytes = fsSync.statSync(zipAbsPath).size;
  const zipSha256 = sha256FileSync(zipAbsPath);

  recordLegalAudit({
    userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:portal_package_exported',
    detail: {
      zipRelPath,
      zipSha256,
      zipBytes,
      fileCount: preview.files.length + 1,
      portalName: preview.portalName,
    },
  });

  return {
    ok: true,
    zipRelPath,
    zipAbsPath,
    zipFilename,
    zipBytes,
    zipSha256,
    fileCount: preview.files.length + 1,
    manifestText,
    preview,
  };
}

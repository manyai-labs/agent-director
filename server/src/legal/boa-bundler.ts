/**
 * Deterministic Offline Book of Authorities (BOA) Builder (`boa-bundler.ts`).
 *
 * Compiles verified `matter_citations` (`full_text` preferred; `unverified` strictly excluded)
 * into a court-ready PDF/A-2b Book of Authorities with:
 * - Hyperlinked Index of Authorities & Table of Contents (`bundle_court_record.py`)
 * - Tab dividers (`Tab 1`, `Tab 2`, ...) matching Rule 4.06.1 Schedule A hierarchy
 * - Full-text authority PDFs (using uploaded official CanLII PDFs when present in `evidence/originals/`,
 *   or rendering verified `evidence/authorities/*.txt` text with `>>> [CITED PINPOINT]` callout markers
 *   for cited paragraph numbers)
 * - Archival PDF/A-2b bookmarks + automatic portal MB/page volume splitting
 * - Persisted `matter_filing_checks` row (`form_code: 'BOOK_OF_AUTHORITIES'`) gated behind human attestation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { FilingCheckItem, MatterCitation, MatterFilingCheck } from '../types.js';
import { newId } from '../lib/ids.js';
import { assembleCourtDocument } from './assembler.js';
import { buildRule4061Schedules, resolveBundlerScriptPath, type BundledVolumeInfo } from './bundler.js';
import { listMatterCitations } from './citation-gate.js';
import {
  ensureMatterDirectories,
  getMatter,
  getMatterFilingCheck,
  listMatterEvidence,
  listMatterParties,
  recordLegalAudit,
  resolveMatterFilePath,
  saveMatterFilingCheck,
} from './matters.js';
import { getJurisdictionRulepack } from './rulepacks.js';

const execFileAsync = promisify(execFile);

export interface AssembleBoaOptions {
  userId: string;
  matterId: string;
  title?: string;
  citationIds?: string[];
  includeMetadataOnlyStubs?: boolean;
  includeBacksheet?: boolean;
  volumeCapPages?: number;
  volumeCapMb?: number;
}

export interface AssembleBoaResult {
  ok: true;
  matterId: string;
  title: string;
  includedCount: number;
  fullTextCount: number;
  metadataOnlyCount: number;
  excludedUnverifiedCount: number;
  overturnedWarnings: string[];
  volumes: BundledVolumeInfo[];
  totalPages: number;
  bookmarks: { label: string; page: number; volume: number }[];
  filingCheckId: string;
  filingCheck: MatterFilingCheck;
  warnings: string[];
}

function normalizeCitationForMatch(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function findMatchingEvidencePdf(
  matterId: string,
  cite: MatterCitation,
  evidenceList: ReturnType<typeof listMatterEvidence>,
): string | null {
  const needle = normalizeCitationForMatch(cite.canonicalCitation);
  if (!needle) return null;
  for (const ev of evidenceList) {
    if (!ev.relPath.toLowerCase().endsWith('.pdf')) continue;
    const labelNorm = normalizeCitationForMatch(`${ev.exhibitLabel || ''} ${path.basename(ev.relPath)}`);
    if (labelNorm.includes(needle)) {
      const abs = resolveMatterFilePath(matterId, ev.relPath);
      if (fs.existsSync(abs)) return abs;
    }
  }
  return null;
}

function formatAuthorityParagraphs(
  rawText: string,
  pinpointParagraphs: number[],
): { text: string; isBlockQuote?: boolean }[] {
  const pinSet = new Set(pinpointParagraphs);
  const rawBlocks = rawText
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.replace(/\s+/g, ' ').trim())
    .filter((b) => b.length > 0);

  const paras: { text: string; isBlockQuote?: boolean }[] = [];
  for (const block of rawBlocks.slice(0, 180)) {
    const paraNumMatch = /^\[(\d{1,4})\]/.exec(block);
    const pNum = paraNumMatch ? Number(paraNumMatch[1]) : null;
    const isCitedPin = pNum !== null && pinSet.has(pNum);
    const clipped = block.slice(0, 1600);
    paras.push({
      text: isCitedPin ? `>>> [CITED PINPOINT — PARA. ${pNum}] ${clipped}` : clipped,
      isBlockQuote: isCitedPin,
    });
  }
  if (paras.length === 0) {
    paras.push({ text: rawText.slice(0, 1600) || '[Authority text empty]' });
  }
  return paras;
}

export async function assembleBookOfAuthorities(opts: AssembleBoaOptions): Promise<AssembleBoaResult> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  ensureMatterDirectories(matter.id);

  const rp = getJurisdictionRulepack(matter.jurisdiction);
  const parties = listMatterParties(opts.userId, matter.id);
  const apps = parties
    .filter((p) => /client|applicant|plaintiff|moving|appellant|petitioner/i.test(p.role))
    .map((p) => p.fullName);
  const resps = parties
    .filter((p) => /respondent|defendant|opposing|crown|accused/i.test(p.role))
    .map((p) => p.fullName);

  const allCitations = listMatterCitations(matter.id);
  const filterSet =
    opts.citationIds && opts.citationIds.length > 0
      ? new Set(opts.citationIds.map((s) => s.trim().toLowerCase()))
      : null;

  const scoped = filterSet
    ? allCitations.filter(
        (c) =>
          filterSet.has(c.id.toLowerCase()) ||
          filterSet.has(c.canonicalCitation.toLowerCase()) ||
          filterSet.has(c.rawCitation.toLowerCase()),
      )
    : allCitations;

  const excludedUnverified = scoped.filter((c) => c.verificationDepth === 'unverified');
  const verifiedCases = scoped.filter((c) => c.verificationDepth !== 'unverified');

  const includeStubs = opts.includeMetadataOnlyStubs !== false;
  const eligible = verifiedCases.filter(
    (c) => c.verificationDepth === 'full_text' || includeStubs,
  );

  if (eligible.length === 0) {
    throw new Error(
      'No verified authorities available for Book of Authorities. Verify cases via CanLaw (or upload official CanLII PDFs) first.',
    );
  }

  const evidenceList = listMatterEvidence(opts.userId, matter.id);
  const runToken = newId('boa');
  const filingsDir = resolveMatterFilePath(matter.id, 'filings');
  const scratchDir = fs.mkdtempSync(path.join(filingsDir, 'boa_tmp_'));
  try { fs.chmodSync(scratchDir, 0o700); } catch { /* ignore */ }

  const warnings: string[] = [];
  const overturnedWarnings: string[] = [];
  let fullTextCount = 0;
  let metadataOnlyCount = 0;

  try {
    const tabs: {
      tabNumber: number;
      label: string;
      pdfPath: string;
    }[] = [];

    for (let i = 0; i < eligible.length; i++) {
      const cite = eligible[i];
      const tabNum = i + 1;
      if (cite.treatmentStatus === 'overturned' || cite.treatmentStatus === 'repealed') {
        overturnedWarnings.push(
          `Tab ${tabNum} (${cite.canonicalCitation}) is flagged as "${cite.treatmentStatus}" — review before relying on it in court.`,
        );
      }

      const uploadedPdf = findMatchingEvidencePdf(matter.id, cite, evidenceList);
      if (uploadedPdf) {
        fullTextCount++;
        tabs.push({
          tabNumber: tabNum,
          label: `${cite.rawCitation}${cite.pinpointParagraphs.length ? ` (paras. ${cite.pinpointParagraphs.join(', ')})` : ''}`,
          pdfPath: uploadedPdf,
        });
        continue;
      }

      let bodyText = '';
      if (cite.cachedTextPath) {
        try {
          const absTxt = resolveMatterFilePath(matter.id, cite.cachedTextPath);
          if (fs.existsSync(absTxt)) {
            bodyText = fs.readFileSync(absTxt, 'utf8').trim();
          }
        } catch { /* ignore */ }
      }

      const hasFullText = cite.verificationDepth === 'full_text' && bodyText.length > 40;
      if (hasFullText) {
        fullTextCount++;
      } else {
        metadataOnlyCount++;
        warnings.push(
          `Tab ${tabNum} (${cite.canonicalCitation}) has METADATA_ONLY verification — download the official CanLII PDF and upload it to Evidence to include full reported pages.`,
        );
      }

      const paragraphs = hasFullText
        ? formatAuthorityParagraphs(bodyText, cite.pinpointParagraphs)
        : [
            {
              text: `Authority Reference: ${cite.rawCitation} (${cite.canonicalCitation}).`,
            },
            {
              text: `CanLII URL: ${cite.canliiUrl || 'Verify directly on CanLII.org'} | Court: ${cite.court || 'Unknown'} | Decision Date: ${cite.decisionDate || 'Unknown'} | Treatment: ${cite.treatmentStatus}.`,
            },
            {
              text: 'METADATA_ONLY PLACEHOLDER: Full text is not available via A2AJ for this court. Download the official CanLII PDF and upload it via Citations -> Upload Official PDF before filing this Book of Authorities.',
            },
          ];

      const rendered = await assembleCourtDocument({
        outputDir: scratchDir,
        baseFilename: `boa_tab_${String(tabNum).padStart(2, '0')}`,
        enablePdfA: false,
        skipRedaction: true,
        spec: {
          jurisdictionId: matter.jurisdiction,
          documentType: 'factum',
          formCode: `TAB-${tabNum}`,
          title: `TAB ${tabNum} — ${cite.canonicalCitation}`,
          isDraft: false,
          aiAssisted: false,
          caption: {
            courtName: matter.courtName || rp?.court_name || 'Court',
            courtFileNumber: matter.courtFileNumber || '',
            applicantsOrPlaintiffs: apps.length ? apps : ['Applicant / Moving Party'],
            respondentsOrDefendants: resps.length ? resps : ['Respondent'],
          },
          sections: [
            {
              heading: `${cite.rawCitation}${cite.pinpointParagraphs.length ? ` — Cited Pinpoints: paras. ${cite.pinpointParagraphs.join(', ')}` : ''}`,
              paragraphs,
            },
          ],
          citations: cite.canliiUrl
            ? [
                {
                  citation: cite.canonicalCitation,
                  canliiUrl: cite.canliiUrl,
                  pinpoint: cite.pinpointParagraphs.join(', ') || undefined,
                  verificationDepth: cite.verificationDepth,
                },
              ]
            : [],
        },
      });

      tabs.push({
        tabNumber: tabNum,
        label: `${cite.rawCitation}${cite.pinpointParagraphs.length ? ` (paras. ${cite.pinpointParagraphs.join(', ')})` : ''}`,
        pdfPath: rendered.filing.pdfPath,
      });
    }

    const schedules = buildRule4061Schedules(matter.id, { citationIds: opts.citationIds });
    const title = (opts.title || `Book of Authorities — ${matter.title}`).trim().slice(0, 180);
    const baseFilename = `Book_of_Authorities_${runToken}`;
    const manifestPath = path.join(scratchDir, 'boa_manifest.json');

    const portals = rp ? Object.values(rp.pdf_technical.portals) : [];
    const portalPages = portals
      .map((p) => p.max_pages)
      .filter((n): n is number => typeof n === 'number' && n > 0);
    const portalMbs = portals
      .map((p) => p.max_file_mb)
      .filter((n): n is number => typeof n === 'number' && n > 0);
    const defaultCapPages = portalPages.length ? Math.min(...portalPages) : 500;
    const defaultCapMb = portalMbs.length ? Math.min(...portalMbs) : 30;

    const manifest = {
      title,
      baseFilename,
      outputDir: filingsDir,
      jurisdiction: matter.jurisdiction,
      courtName: matter.courtName || rp?.court_name || 'Court',
      courtFileNumber: matter.courtFileNumber || '',
      styleOfCause: {
        applicants: apps.length ? apps : ['Applicant / Moving Party'],
        respondents: resps.length ? resps : ['Respondent'],
      },
      volumeCapPages: opts.volumeCapPages ?? defaultCapPages,
      volumeCapMb: opts.volumeCapMb ?? defaultCapMb,
      backsheet: opts.includeBacksheet !== false ? { enabled: true } : false,
      unswornWatermark: false,
      tabs,
      schedules: {
        scheduleA: schedules.scheduleA,
        scheduleB: schedules.scheduleB,
      },
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), { encoding: 'utf8', mode: 0o600 });

    const bundlerScript = resolveBundlerScriptPath();
    const { stdout } = await execFileAsync('python3', [bundlerScript, '--input', manifestPath], {
      timeout: 180_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' },
    });
    const rawResult = JSON.parse(stdout.trim());
    if (!rawResult?.ok || !Array.isArray(rawResult.volumes) || rawResult.volumes.length === 0) {
      throw new Error(rawResult?.error || 'Book of Authorities bundling failed.');
    }

    const matterRootAbs = resolveMatterFilePath(matter.id, '', { allowEmpty: true });
    const volumes: BundledVolumeInfo[] = rawResult.volumes.map((v: any) => ({
      volumeNumber: Number(v.volumeNumber),
      totalVolumes: Number(v.totalVolumes),
      path: String(v.path),
      relPath: path.relative(matterRootAbs, String(v.path)).replace(/\\/g, '/'),
      pageCount: Number(v.pageCount),
      byteSize: Number(v.byteSize),
      sha256: String(v.sha256),
      isPdfA: Boolean(v.isPdfA),
      bookmarks: Array.isArray(v.bookmarks) ? v.bookmarks : [],
    }));
    if (Array.isArray(rawResult.warnings)) {
      warnings.push(...rawResult.warnings.map(String));
    }

    const checks: FilingCheckItem[] = [
      {
        id: 'boa_verified_only',
        layer: 2,
        category: 'citations',
        severity: excludedUnverified.length > 0 ? 'warn' : 'pass',
        ruleRef: 'Rule 4.06.1 / Book of Authorities',
        message:
          excludedUnverified.length > 0
            ? `Included ${eligible.length} verified authority tab(s); automatically excluded ${excludedUnverified.length} unverified citation(s).`
            : `All ${eligible.length} included authority tab(s) are verified.`,
      },
      {
        id: 'boa_overturned_check',
        layer: 2,
        category: 'citations',
        severity: overturnedWarnings.length > 0 ? 'block' : 'pass',
        ruleRef: 'Good-Law Treatment Check',
        message:
          overturnedWarnings.length > 0
            ? `${overturnedWarnings.length} included authority flagged as overturned/repealed: ${overturnedWarnings[0]}`
            : 'Zero overturned or repealed authorities included.',
      },
      {
        id: 'boa_metadata_only_notice',
        layer: 2,
        category: 'citations',
        severity: metadataOnlyCount > 0 ? 'warn' : 'pass',
        ruleRef: 'Official Reported Pages',
        message:
          metadataOnlyCount > 0
            ? `${metadataOnlyCount} tab(s) are METADATA_ONLY placeholders — upload official CanLII PDFs before court filing.`
            : `All ${fullTextCount} tab(s) include full authority text or official uploaded PDFs.`,
      },
    ];

    const verdict: 'pass' | 'warn' | 'block' =
      overturnedWarnings.length > 0 ? 'block' : metadataOnlyCount > 0 || excludedUnverified.length > 0 ? 'warn' : 'pass';

    const primaryVol = volumes[0];
    const saved = saveMatterFilingCheck({
      matterId: matter.id,
      artifactPath: primaryVol.relPath,
      jurisdiction: matter.jurisdiction,
      formCode: 'BOOK_OF_AUTHORITIES',
      verdict,
      checks,
      citationAudit: {
        includedCount: eligible.length,
        fullTextCount,
        metadataOnlyCount,
        excludedUnverifiedCount: excludedUnverified.length,
        overturnedWarnings,
      },
      quoteAudit: {
        _artifacts: {
          documentTitle: title,
          filingPdfRelPath: primaryVol.relPath,
          volumes: volumes.map((v) => ({
            volumeNumber: v.volumeNumber,
            totalVolumes: v.totalVolumes,
            relPath: v.relPath,
            pageCount: v.pageCount,
            byteSize: v.byteSize,
            sha256: v.sha256,
            isPdfA: v.isPdfA,
          })),
        },
      },
      piiFindings: [],
    });

    const refreshed = getMatterFilingCheck(matter.id, saved.id) ?? saved;
    recordLegalAudit({
      userId: opts.userId,
      matterId: matter.id,
      actor: 'user',
      action: 'legal:boa_assembled',
      detail: {
        filingCheckId: refreshed.id,
        includedCount: eligible.length,
        fullTextCount,
        metadataOnlyCount,
        excludedUnverifiedCount: excludedUnverified.length,
        totalPages: Number(rawResult.totalPages ?? 0),
        volumeCount: volumes.length,
        verdict,
      },
    });

    return {
      ok: true,
      matterId: matter.id,
      title,
      includedCount: eligible.length,
      fullTextCount,
      metadataOnlyCount,
      excludedUnverifiedCount: excludedUnverified.length,
      overturnedWarnings,
      volumes,
      totalPages: Number(rawResult.totalPages ?? 0),
      bookmarks: Array.isArray(rawResult.bookmarks) ? rawResult.bookmarks : [],
      filingCheckId: refreshed.id,
      filingCheck: refreshed,
      warnings: [...warnings, ...overturnedWarnings],
    };
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

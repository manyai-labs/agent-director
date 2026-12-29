import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FilingCheckItem, MatterCitation, MatterFilingCheck } from '../types.js';
import {
  assembleCourtDocument,
  type CourtDocumentSpec,
  type CourtDocumentSpecInput,
} from './assembler.js';
import { listMatterCitations } from './citation-gate.js';
import {
  ensureMatterDirectories,
  getMatter,
  getMatterEvidence,
  getMatterFilingCheck,
  listMatterParties,
  recordLegalAudit,
  resolveMatterFilePath,
  saveMatterFilingCheck,
  verifyEvidenceIntegrity,
} from './matters.js';
import { getJurisdictionRulepack, type JurisdictionRulepack } from './rulepacks.js';
import {
  validateCourtFiling,
  type CitationAuditInput,
  type PreFilingValidationResult,
} from './validator.js';

/**
 * Motion Record & Book of Authorities Bundler + Ontario Rule 4.06.1 Schedules A & B.
 *
 * Security & Compliance Invariants:
 * 1. `buildRule4061Schedules` queries ONLY verified `matter_citations` (`full_text` or `metadata_only`)
 *    and NEVER emits unverified / hallucinated authorities into Schedule A or Schedule B.
 * 2. `assembleMotionRecordBundle` verifies immutable SHA-256 integrity of every original exhibit
 *    (`verifyEvidenceIntegrity`) before bundling, automatically preferring OCR-processed searchable
 *    PDFs (`evidence/ocr/<evidenceId>.pdf`) when present without ever mutating `evidence/originals/`.
 * 3. Invokes `bundle_court_record.py` completely offline (scrubbed environment, zero proxy/API keys)
 *    to merge Tabs, Exhibit Covers, Schedules A & B, TOC with clickable `/LNK` annotations, Level-1
 *    `/OUT` bookmarks, and optional Backsheet into archival PDF/A-2b with automatic volume splitting.
 * 4. Runs `validateCourtFiling` on the merged bundle and persists a `matter_filing_checks` row
 *    (`form_code: 'MOTION_RECORD'`) enforcing the mandatory human attestation gate before export.
 */

export type VerificationBadge = 'FULL_TEXT' | 'METADATA_ONLY — verify quote manually';

export interface ScheduleAEntry {
  id: string;
  citation: string;
  rawCitation: string;
  caseName: string;
  canliiUrl: string | null;
  court: string | null;
  decisionDate: string | null;
  pinpointParagraphs: number[];
  pinpointsFormatted: string;
  treatmentStatus: string;
  verificationDepth: 'full_text' | 'metadata_only';
  verificationBadge: VerificationBadge;
}

export interface ScheduleBEntry {
  id: string;
  citation: string;
  title: string;
  canliiUrl: string | null;
  verificationDepth: 'full_text' | 'metadata_only';
  verificationBadge: VerificationBadge;
  cachedTextPath: string | null;
  text: string;
}

export interface Rule4061SchedulesResult {
  matterId: string;
  scheduleA: ScheduleAEntry[];
  scheduleB: ScheduleBEntry[];
  excludedUnverifiedCount: number;
  excludedUnverifiedCitations: string[];
  metadataOnlyCount: number;
  hasOverturnedAuthorities: boolean;
  markdown: string;
  sections: CourtDocumentSpec['sections'];
  citations: CourtDocumentSpec['citations'];
  statutes: CourtDocumentSpec['statutes'];
  generatedAt: string;
}

export interface MotionRecordItemInput {
  tabLabel: string;
  pdfPath?: string;
  spec?: CourtDocumentSpecInput;
  evidenceId?: string;
  exhibitLetter?: string;
  /** Optional convenience: resolve filing PDF from an existing `matter_filing_checks` row. */
  filingCheckId?: string;
}

export interface AssembleMotionRecordBundleOpts {
  userId: string;
  matterId: string;
  title: string;
  jurisdiction: string;
  items: MotionRecordItemInput[];
  includeSchedules?: boolean;
  includeBacksheet?: boolean;
  citationIds?: string[];
  volumeCapPages?: number;
  volumeCapMb?: number;
  courtName?: string;
  courtFileNumber?: string;
  deponentName?: string;
  unswornWatermark?: string | boolean;
  filer?: CourtDocumentSpecInput['filer'];
  rulepacksDir?: string;
}

export interface BundledVolumeInfo {
  volumeNumber: number;
  totalVolumes: number;
  path: string;
  relPath: string;
  pageCount: number;
  byteSize: number;
  sha256: string;
  isPdfA: boolean;
  bookmarks: { label: string; page: number }[];
}

export interface MotionRecordBundleResult {
  ok: true;
  volumes: BundledVolumeInfo[];
  totalPages: number;
  bookmarks: { label: string; page: number; volume: number }[];
  schedules: Rule4061SchedulesResult | null;
  validation: PreFilingValidationResult;
  filingCheckId: string;
  filingCheck: MatterFilingCheck;
  warnings: string[];
}

// ---------- Script Resolution (works from BOTH `server/dist/legal/` and `server/src/legal/`) ----------

export function resolveBundlerScriptPath(): string {
  const candidates = [
    path.resolve(new URL('./bundle_court_record.py', import.meta.url).pathname),
    path.resolve(new URL('../../src/legal/bundle_court_record.py', import.meta.url).pathname),
    path.resolve(process.cwd(), 'server/src/legal/bundle_court_record.py'),
    path.resolve(process.cwd(), 'src/legal/bundle_court_record.py'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`bundle_court_record.py not found in any expected location: ${candidates.join(', ')}`);
}

// ---------- Rule 4.06.1 Schedules A & B Builder ----------

const LEGISLATION_TYPES = new Set(['statute', 'legislation', 'regulation', 'rule']);

const COURT_RANK: Record<string, number> = {
  SCC: 1,
  CSC: 1,
  FCA: 2,
  CAF: 2,
  ONCA: 3,
  QCCA: 3,
  BCCA: 3,
  ABCA: 3,
  MBCA: 3,
  SKCA: 3,
  NSCA: 3,
  NBCA: 3,
  NLCA: 3,
  PECA: 3,
  FC: 4,
  CF: 4,
  TCC: 4,
  ONSC: 5,
  ONSCJ: 5,
  ONSCDC: 5,
  QCCS: 5,
  BCSC: 5,
  ABKB: 5,
  ABQB: 5,
  ONCJ: 6,
  QCCQ: 6,
};

function courtHierarchyRank(court: string | null): number {
  if (!court) return 50;
  return COURT_RANK[court.trim().toUpperCase()] ?? 20;
}

function verificationBadgeFor(depth: 'full_text' | 'metadata_only'): VerificationBadge {
  return depth === 'full_text' ? 'FULL_TEXT' : 'METADATA_ONLY — verify quote manually';
}

function formatPinpoints(paragraphs: number[]): string {
  if (!paragraphs.length) return '';
  const sorted = [...new Set(paragraphs)].sort((a, b) => a - b);
  if (sorted.length === 1) return `para. ${sorted[0]}`;
  return `paras. ${sorted.join(', ')}`;
}

function inferCaseName(citation: MatterCitation, cachedText: string | null): string {
  // Check if rawCitation includes a case style of cause before the neutral citation, e.g. "Hryniak v. Mauldin, 2014 SCC 7"
  const raw = citation.rawCitation.trim();
  const canon = citation.canonicalCitation.trim();
  const idx = raw.toLowerCase().indexOf(canon.toLowerCase());
  if (idx > 3) {
    const prefix = raw.slice(0, idx).replace(/[,\s;—–-]+$/, '').trim();
    if (prefix.length >= 3) return prefix;
  }
  // Check first line of cached authority text for "X v. Y" or "X c. Y"
  if (cachedText) {
    const firstLines = cachedText.split('\n').slice(0, 6).map((l) => l.trim()).filter(Boolean);
    for (const line of firstLines) {
      if (line.length <= 140 && /\b(?:v\.|c\.)\b/i.test(line)) {
        return line;
      }
    }
  }
  return canon;
}

function readCachedTextSafe(matterId: string, relPath: string | null, maxChars = 24_000): string | null {
  if (!relPath) return null;
  try {
    const abs = resolveMatterFilePath(matterId, relPath);
    if (!fs.existsSync(abs)) return null;
    const raw = fs.readFileSync(abs, 'utf8').trim();
    if (!raw) return null;
    return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n[... truncated for schedule length ...]` : raw;
  } catch {
    return null;
  }
}

/**
 * Build Ontario Rule 4.06.1 Schedule A (List of Authorities) & Schedule B (Text of Statutes,
 * Regulations and Rules) strictly from VERIFIED `matter_citations` for `matterId`.
 *
 * Unverified citations are NEVER included in Schedule A or Schedule B.
 */
export function buildRule4061Schedules(
  matterId: string,
  opts?: { citationIds?: string[]; includeLegislationText?: boolean },
): Rule4061SchedulesResult {
  const allRows = listMatterCitations(matterId);
  const filterSet =
    opts?.citationIds && opts.citationIds.length > 0
      ? new Set(opts.citationIds.map((s) => s.trim().toLowerCase()))
      : null;

  const scoped = filterSet
    ? allRows.filter(
        (c) =>
          filterSet.has(c.id.toLowerCase()) ||
          filterSet.has(c.canonicalCitation.toLowerCase()) ||
          filterSet.has(c.rawCitation.toLowerCase()),
      )
    : allRows;

  const excludedUnverifiedCitations: string[] = [];
  const verified: MatterCitation[] = [];

  for (const c of scoped) {
    if (c.verificationDepth === 'unverified') {
      excludedUnverifiedCitations.push(c.canonicalCitation);
      continue;
    }
    verified.push(c);
  }

  const includeLegislationText = opts?.includeLegislationText !== false;
  const scheduleA: ScheduleAEntry[] = [];
  const scheduleB: ScheduleBEntry[] = [];

  for (const c of verified) {
    const depth = c.verificationDepth as 'full_text' | 'metadata_only';
    const badge = verificationBadgeFor(depth);
    const isLegislation = LEGISLATION_TYPES.has(c.citationType.trim().toLowerCase());

    if (isLegislation) {
      const text = includeLegislationText
        ? (readCachedTextSafe(matterId, c.cachedTextPath) ??
          'Verified metadata only — retrieve and attach official in-force statutory text prior to filing.')
        : '';
      scheduleB.push({
        id: c.id,
        citation: c.canonicalCitation,
        title: c.rawCitation.trim() || c.canonicalCitation,
        canliiUrl: c.canliiUrl,
        verificationDepth: depth,
        verificationBadge: badge,
        cachedTextPath: c.cachedTextPath,
        text,
      });
    } else {
      const cached = c.cachedTextPath ? readCachedTextSafe(matterId, c.cachedTextPath, 2000) : null;
      scheduleA.push({
        id: c.id,
        citation: c.canonicalCitation,
        rawCitation: c.rawCitation,
        caseName: inferCaseName(c, cached),
        canliiUrl: c.canliiUrl,
        court: c.court,
        decisionDate: c.decisionDate,
        pinpointParagraphs: c.pinpointParagraphs,
        pinpointsFormatted: formatPinpoints(c.pinpointParagraphs),
        treatmentStatus: c.treatmentStatus,
        verificationDepth: depth,
        verificationBadge: badge,
      });
    }
  }

  // Deterministic court-hierarchy ordering (SCC -> Appellate -> Trial -> alphabetical)
  scheduleA.sort(
    (a, b) =>
      courtHierarchyRank(a.court) - courtHierarchyRank(b.court) ||
      a.citation.localeCompare(b.citation),
  );
  scheduleB.sort((a, b) => a.title.localeCompare(b.title));

  const metadataOnlyCount =
    scheduleA.filter((a) => a.verificationDepth === 'metadata_only').length +
    scheduleB.filter((b) => b.verificationDepth === 'metadata_only').length;
  const hasOverturnedAuthorities = scheduleA.some((a) => a.treatmentStatus === 'overturned');

  // Build court-ready Markdown
  const mdLines: string[] = [];
  mdLines.push('# SCHEDULE "A" — LIST OF AUTHORITIES');
  mdLines.push('');
  if (scheduleA.length === 0) {
    mdLines.push('_No verified case authorities recorded for this matter._');
  } else {
    scheduleA.forEach((a, idx) => {
      const display = a.caseName !== a.citation ? `${a.caseName}, ${a.citation}` : a.citation;
      const linked = a.canliiUrl ? `[${display}](${a.canliiUrl})` : display;
      const pinPart = a.pinpointsFormatted ? ` — ${a.pinpointsFormatted}` : '';
      const treatmentPart =
        a.treatmentStatus && a.treatmentStatus !== 'unknown' ? ` | Treatment: \`${a.treatmentStatus}\`` : '';
      mdLines.push(`${idx + 1}. ${linked}${pinPart} — **\`${a.verificationBadge}\`**${treatmentPart}`);
    });
  }

  if (metadataOnlyCount > 0) {
    mdLines.push('');
    mdLines.push(
      `> **Rule 4.06.1 / O. Reg. 275/26 Warning:** ${metadataOnlyCount} authority(ies) carry \`METADATA_ONLY — verify quote manually\`. Upload official CanLII PDFs into \`evidence/authorities/\` or manually confirm every quotation and pinpoint paragraph before signing the Certificate of Authenticity.`,
    );
  }
  if (excludedUnverifiedCitations.length > 0) {
    mdLines.push('');
    mdLines.push(
      `> **Excluded Unverified Citations (${excludedUnverifiedCitations.length}):** ${excludedUnverifiedCitations.join('; ')} — omitted from Schedule A/B until verified.`,
    );
  }

  mdLines.push('');
  mdLines.push('# SCHEDULE "B" — TEXT OF STATUTES, REGULATIONS AND RULES');
  mdLines.push('');
  if (scheduleB.length === 0) {
    mdLines.push('_No verified statutory or regulatory provisions recorded for this matter._');
  } else {
    scheduleB.forEach((st, idx) => {
      const linked = st.canliiUrl ? `[${st.title}](${st.canliiUrl})` : st.title;
      mdLines.push(`## ${idx + 1}. ${linked} — \`${st.verificationBadge}\``);
      mdLines.push('');
      if (st.text) {
        mdLines.push(st.text);
        mdLines.push('');
      }
    });
  }

  // Build CourtDocumentSpec-compatible sections, citations & statutes
  const scheduleAParagraphs: CourtDocumentSpec['sections'][number]['paragraphs'] =
    scheduleA.length > 0
      ? scheduleA.map((a) => ({
          text:
            `${a.caseName !== a.citation ? `${a.caseName}, ${a.citation}` : a.citation}` +
            `${a.pinpointsFormatted ? ` (${a.pinpointsFormatted})` : ''} [${a.verificationBadge}]`,
          isBlockQuote: false,
          sourceExhibitIds: [],
          citationIds: [a.id],
        }))
      : [
          {
            text: 'No verified case authorities recorded for this matter.',
            isBlockQuote: false,
            sourceExhibitIds: [],
            citationIds: [],
          },
        ];

  const scheduleBParagraphs: CourtDocumentSpec['sections'][number]['paragraphs'] =
    scheduleB.length > 0
      ? scheduleB.map((st) => ({
          text: `${st.title} [${st.verificationBadge}]${st.text ? `\n${st.text}` : ''}`,
          isBlockQuote: false,
          sourceExhibitIds: [],
          citationIds: [],
        }))
      : [
          {
            text: 'No verified statutory or regulatory provisions recorded for this matter.',
            isBlockQuote: false,
            sourceExhibitIds: [],
            citationIds: [],
          },
        ];

  const sections: CourtDocumentSpec['sections'] = [
    { heading: 'SCHEDULE "A" — LIST OF AUTHORITIES', paragraphs: scheduleAParagraphs },
    { heading: 'SCHEDULE "B" — TEXT OF STATUTES, REGULATIONS AND RULES', paragraphs: scheduleBParagraphs },
  ];

  const citations: CourtDocumentSpec['citations'] = scheduleA.map((a) => ({
    id: a.id,
    citation: a.citation,
    ...(a.canliiUrl ? { canliiUrl: a.canliiUrl } : {}),
    ...(a.pinpointsFormatted ? { pinpoint: a.pinpointsFormatted } : {}),
    verificationDepth: a.verificationDepth,
    treatmentStatus:
      a.treatmentStatus === 'caution' ||
      a.treatmentStatus === 'distinguished' ||
      a.treatmentStatus === 'overturned'
        ? a.treatmentStatus
        : a.treatmentStatus === 'followed'
          ? 'good_law'
          : 'not_checked',
  }));

  const statutes: CourtDocumentSpec['statutes'] = scheduleB.map((st) => ({
    title: st.title,
    text: st.text || 'Verified metadata only — attach official statutory text prior to filing.',
  }));

  return {
    matterId,
    scheduleA,
    scheduleB,
    excludedUnverifiedCount: excludedUnverifiedCitations.length,
    excludedUnverifiedCitations,
    metadataOnlyCount,
    hasOverturnedAuthorities,
    markdown: mdLines.join('\n').trim() + '\n',
    sections,
    citations,
    statutes,
    generatedAt: new Date().toISOString(),
  };
}

// ---------- Motion Record Bundler Orchestration ----------

interface RawPythonBundleResult {
  ok: boolean;
  error?: string;
  volumes?: {
    volumeNumber: number;
    totalVolumes: number;
    path: string;
    pageCount: number;
    byteSize: number;
    sha256: string;
    isPdfA: boolean;
    bookmarks: { label: string; page: number }[];
  }[];
  totalPages?: number;
  bookmarks?: { label: string; page: number; volume: number }[];
  warnings?: string[];
}

function runPythonBundler(manifest: unknown): Promise<RawPythonBundleResult> {
  const scriptPath = resolveBundlerScriptPath();
  return new Promise((resolve, reject) => {
    const child = execFile(
      'python3',
      [scriptPath],
      {
        timeout: 300_000,
        maxBuffer: 8 * 1024 * 1024,
        // Scrubbed offline environment: zero API keys, zero proxy/network variables
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          LANG: 'C.UTF-8',
          LC_ALL: 'C.UTF-8',
          TZ: 'UTC',
          PYTHONNOUSERSITE: '1',
          HTTP_PROXY: '',
          HTTPS_PROXY: '',
          ALL_PROXY: '',
        },
      },
      (err, stdout, stderr) => {
        if (stdout && stdout.trim()) {
          try {
            const parsed = JSON.parse(stdout) as RawPythonBundleResult;
            if (parsed.ok) {
              resolve(parsed);
              return;
            }
            reject(new Error(`Motion record bundler failed: ${parsed.error || stderr || err?.message || 'unknown error'}`));
            return;
          } catch {
            /* fall through */
          }
        }
        if (err) {
          reject(
            new Error(
              `Motion record bundler execution failed: ${err.message}${stderr ? ` | stderr: ${stderr.trim()}` : ''}`,
            ),
          );
          return;
        }
        reject(new Error('Motion record bundler returned empty or invalid JSON output.'));
      },
    );
    child.stdin?.end(JSON.stringify(manifest));
  });
}

function extractExhibitLetter(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const m = raw.replace(/^exhibit\s+/i, '').trim().toUpperCase().match(/^([A-Z]{1,2})\b/);
  return m ? m[1] : undefined;
}

function derivePortalVolumeCaps(rp: JurisdictionRulepack): { capPages: number; capMb: number } {
  const portals = Object.values(rp.pdf_technical.portals);
  const pageCaps = portals
    .map((p) => p.max_pages)
    .filter((n): n is number => typeof n === 'number' && n > 0);
  const mbCaps = portals
    .map((p) => p.max_file_mb)
    .filter((n): n is number => typeof n === 'number' && n > 0);

  return {
    capPages: pageCaps.length ? Math.min(...pageCaps) : 500,
    capMb: mbCaps.length ? Math.min(...mbCaps) : 30,
  };
}

function sanitizeBundleBasename(title: string): string {
  const cleaned = title
    .replace(/[^A-Za-z0-9 .'-]/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || 'Motion_Record';
}

const MONTHS_UPPER = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function formatOntarioDateToken(d = new Date()): string {
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mmm = MONTHS_UPPER[d.getUTCMonth()];
  const yyyy = d.getUTCFullYear();
  return `${dd}-${mmm}-${yyyy}`;
}

function sanitizePortalSegment(s: string, maxLen = 48): string {
  return s
    .replace(/[^A-Za-z0-9 .'-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function chooseBundleBaseFilename(
  rp: JurisdictionRulepack,
  title: string,
  primaryParty: string,
  filingsDir: string,
): string {
  if (rp.id === 'ca-on-scj-civil' || rp.id === 'ca-on-scj-family') {
    const docLabel = sanitizePortalSegment(title, 48) || 'Motion Record';
    const partyRole = rp.id === 'ca-on-scj-family' ? 'Applicant' : 'Moving Party';
    const partyName = sanitizePortalSegment(primaryParty, 36) || 'Party';
    const dateToken = formatOntarioDateToken();
    const base = `${docLabel} - ${partyRole} - ${partyName} - ${dateToken}`;
    if (!fs.existsSync(path.join(filingsDir, `${base}.pdf`))) {
      return base;
    }
    for (let n = 2; n <= 99; n++) {
      const numbered = `${n}. ${base}`;
      if (!fs.existsSync(path.join(filingsDir, `${numbered}.pdf`))) {
        return numbered;
      }
    }
  }
  const timestampTag = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
  return `${sanitizeBundleBasename(title)}_${timestampTag}`;
}

function toMatterRelPath(matterId: string, absPath: string): string {
  const root = fs.realpathSync(ensureMatterDirectories(matterId));
  const realTarget = fs.existsSync(absPath) ? fs.realpathSync(absPath) : path.resolve(absPath);
  if (!realTarget.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Bundled output escaped matter directory: ${absPath}`);
  }
  return path.relative(root, realTarget).replace(/\\/g, '/');
}

function extractFilingPdfRelFromCheck(check: MatterFilingCheck): string | null {
  const ca = (check.citationAudit ?? {}) as Record<string, any>;
  const qa = (check.quoteAudit ?? {}) as Record<string, any>;
  const meta = (ca._artifacts ?? qa._artifacts ?? null) as Record<string, any> | null;
  if (typeof meta?.filingPdfRelPath === 'string' && meta.filingPdfRelPath.trim()) {
    return meta.filingPdfRelPath.trim();
  }
  if (check.artifactPath && check.artifactPath.toLowerCase().endsWith('.pdf')) {
    return check.artifactPath;
  }
  return null;
}

/**
 * Assemble a complete, court-styled Motion Record / Book of Authorities PDF/A-2b bundle:
 * - Renders any `spec` items via `assembleCourtDocument`
 * - Verifies immutable SHA-256 of any `evidenceId` items and prefers OCR PDFs (`evidence/ocr/<id>.pdf`)
 * - Appends Rule 4.06.1 Schedule A & B (verified citations only) when `includeSchedules` is true
 * - Invokes `bundle_court_record.py` for TOC + clickable `/LNK` + Exhibit Covers + Level-1 `/OUT` bookmarks
 *   + optional Backsheet + automatic volume splitting under page/MB portal caps
 * - Validates the merged bundle via `validateCourtFiling` and saves a `matter_filing_checks` row (`MOTION_RECORD`).
 */
export async function assembleMotionRecordBundle(
  opts: AssembleMotionRecordBundleOpts,
): Promise<MotionRecordBundleResult> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) {
    throw new Error(`Matter "${opts.matterId}" not found or access denied.`);
  }

  const jurisdictionId = (opts.jurisdiction || matter.jurisdiction || 'ca-on-scj-civil').trim();
  const rp = getJurisdictionRulepack(jurisdictionId, opts.rulepacksDir);
  if (!rp) {
    throw new Error(`Unknown jurisdiction rulepack "${jurisdictionId}".`);
  }

  if (!Array.isArray(opts.items) || opts.items.length === 0) {
    throw new Error('At least one tab item is required to assemble a Motion Record bundle.');
  }

  ensureMatterDirectories(matter.id);
  const filingsDir = resolveMatterFilePath(matter.id, 'filings');
  const parties = listMatterParties(opts.userId, matter.id);

  const applicants = parties
    .filter((p) => /client|applicant|plaintiff|moving|appellant|petitioner/i.test(p.role))
    .map((p) => p.fullName);
  const respondents = parties
    .filter((p) => /respondent|defendant|opposing|crown|accused/i.test(p.role))
    .map((p) => p.fullName);

  const minorFullNames = parties.filter((p) => p.isMinor).map((p) => p.fullName);
  const redactPartyNames = parties.filter((p) => !p.isMinor && p.redactInFilings).map((p) => p.fullName);

  const courtName = (opts.courtName || matter.courtName || rp.court_name).trim();
  const courtFileNumber = (opts.courtFileNumber ?? matter.courtFileNumber ?? '').trim();
  const includeBacksheet = opts.includeBacksheet ?? Boolean(rp.forms.backsheet?.required);

  const portalCaps = derivePortalVolumeCaps(rp);
  const volumeCapPages = opts.volumeCapPages ?? portalCaps.capPages;
  const volumeCapMb = opts.volumeCapMb ?? portalCaps.capMb;

  const tmpDir = fs.mkdtempSync(path.join(filingsDir, '.bundle_tmp_'));
  const warnings: string[] = [];

  try {
    const manifestTabs: {
      tabNumber: number;
      label: string;
      pdfPath: string;
      exhibitLetter?: string;
      sha256?: string;
      sourceFilename?: string;
      deponentName?: string;
    }[] = [];

    const bundledExhibitsForValidator: NonNullable<CourtDocumentSpecInput['exhibits']> = [];

    for (let idx = 0; idx < opts.items.length; idx++) {
      const item = opts.items[idx];
      const tabNumber = idx + 1;
      const tabLabel = (item.tabLabel || `Tab ${tabNumber}`).trim();
      let resolvedPdfPath: string | null = null;
      let exhibitLetter = extractExhibitLetter(item.exhibitLetter);
      let sha256: string | undefined;
      let sourceFilename: string | undefined;

      if (item.spec) {
        const assembled = await assembleCourtDocument({
          spec: {
            ...item.spec,
            jurisdictionId: item.spec.jurisdictionId || rp.id,
          },
          outputDir: tmpDir,
          baseFilename: `tab_${tabNumber}_${sanitizeBundleBasename(tabLabel)}`,
          enablePdfA: true,
          rulepacksDir: opts.rulepacksDir,
        });
        resolvedPdfPath = assembled.filing.pdfPath;
        sourceFilename = path.basename(assembled.filing.pdfPath);
      } else if (item.evidenceId) {
        const ev = getMatterEvidence(matter.id, item.evidenceId);
        if (!ev) {
          throw new Error(`Evidence "${item.evidenceId}" not found in matter "${matter.id}".`);
        }
        // Fail-closed chain-of-custody verification against immutable `evidence/originals/`
        const integrity = verifyEvidenceIntegrity(matter.id, item.evidenceId);
        if (!integrity.ok) {
          throw new Error(
            `Chain-of-custody SHA-256 verification failed for evidence "${item.evidenceId}": ${integrity.error || 'digest mismatch'}`,
          );
        }

        sha256 = ev.sha256;
        sourceFilename = path.basename(ev.relPath);
        if (!exhibitLetter) {
          exhibitLetter = extractExhibitLetter(ev.exhibitLabel);
        }

        // Prefer OCR-generated searchable PDF (`evidence/ocr/<evidenceId>.pdf`) if available!
        const ocrPdfRel = `evidence/ocr/${ev.id}.pdf`;
        const ocrPdfAbs = resolveMatterFilePath(matter.id, ocrPdfRel);
        const origAbs = resolveMatterFilePath(matter.id, ev.relPath);

        if (fs.existsSync(ocrPdfAbs)) {
          resolvedPdfPath = ocrPdfAbs;
        } else if (ev.mimeType === 'application/pdf' || origAbs.toLowerCase().endsWith('.pdf')) {
          resolvedPdfPath = origAbs;
        } else if (ev.mimeType.startsWith('text/') || /\.(txt|md|csv|json)$/i.test(origAbs)) {
          // Deterministically wrap plain-text original evidence into a PDF tab without modifying original
          const txtBody = fs.readFileSync(origAbs, 'utf8').trim() || '(empty text exhibit)';
          const renderedTxt = await assembleCourtDocument({
            spec: {
              jurisdictionId: rp.id,
              documentType: 'procedural_motion',
              title: tabLabel,
              isDraft: false,
              dualCopy: false,
              caption: {
                courtName,
                courtFileNumber: courtFileNumber || '[TO BE ASSIGNED]',
                applicantsOrPlaintiffs: applicants.length ? applicants : ['Applicant'],
                respondentsOrDefendants: respondents.length ? respondents : ['Respondent'],
              },
              sections: [
                {
                  heading: tabLabel,
                  paragraphs: [{ text: txtBody.slice(0, 60_000) }],
                },
              ],
              redactionTargets: { minorFullNames, redactPartyNames, customLiterals: [] },
            },
            outputDir: tmpDir,
            baseFilename: `evidence_${ev.id}`,
            enablePdfA: true,
            rulepacksDir: opts.rulepacksDir,
          });
          resolvedPdfPath = renderedTxt.filing.pdfPath;
        } else {
          throw new Error(
            `Evidence "${item.evidenceId}" (${sourceFilename}) is not a PDF and has no OCR PDF at "${ocrPdfRel}". Run the OCR pipeline first.`,
          );
        }

        if (exhibitLetter) {
          bundledExhibitsForValidator.push({
            letter: exhibitLetter,
            title: tabLabel,
            sourcePath: origAbs,
            sourceFilename,
            sha256: ev.sha256,
            ...(ev.pageCount ? { pageCount: ev.pageCount } : {}),
          });
        }
      } else if (item.filingCheckId) {
        const fc = getMatterFilingCheck(matter.id, item.filingCheckId);
        if (!fc) {
          throw new Error(`Filing check "${item.filingCheckId}" not found in matter "${matter.id}".`);
        }
        const pdfRel = extractFilingPdfRelFromCheck(fc);
        if (!pdfRel) {
          throw new Error(`Filing check "${item.filingCheckId}" has no PDF artifact.`);
        }
        const abs = resolveMatterFilePath(matter.id, pdfRel);
        if (!fs.existsSync(abs)) {
          throw new Error(`Filing check PDF artifact missing on disk: ${pdfRel}`);
        }
        resolvedPdfPath = abs;
        sourceFilename = path.basename(abs);
        if (exhibitLetter) {
          bundledExhibitsForValidator.push({
            letter: exhibitLetter,
            title: tabLabel,
            sourcePath: abs,
            sourceFilename,
          });
        }
      } else if (item.pdfPath) {
        const rawPath = item.pdfPath.trim();
        const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : resolveMatterFilePath(matter.id, rawPath);
        if (!fs.existsSync(abs)) {
          throw new Error(`Tab ${tabNumber} PDF file not found: ${rawPath}`);
        }
        resolvedPdfPath = abs;
        sourceFilename = path.basename(abs);
        if (exhibitLetter) {
          bundledExhibitsForValidator.push({
            letter: exhibitLetter,
            title: tabLabel,
            sourcePath: abs,
            sourceFilename,
          });
        }
      } else {
        throw new Error(`Tab ${tabNumber} ("${tabLabel}") must provide one of spec, evidenceId, filingCheckId, or pdfPath.`);
      }

      manifestTabs.push({
        tabNumber,
        label: tabLabel,
        pdfPath: resolvedPdfPath,
        ...(exhibitLetter ? { exhibitLetter } : {}),
        ...(sha256 ? { sha256 } : {}),
        ...(sourceFilename ? { sourceFilename } : {}),
        ...(opts.deponentName ? { deponentName: opts.deponentName } : {}),
      });
    }

    // Build Rule 4.06.1 Schedule A & B strictly from verified matter_citations
    const schedules = opts.includeSchedules
      ? buildRule4061Schedules(matter.id, {
          citationIds: opts.citationIds,
          includeLegislationText: true,
        })
      : null;

    const baseFilename = chooseBundleBaseFilename(rp, opts.title, applicants[0] || 'Party', filingsDir);

    const manifest = {
      title: opts.title,
      jurisdiction: rp.id,
      courtName,
      courtFileNumber,
      styleOfCause: {
        applicants: applicants.length ? applicants : ['Applicant'],
        respondents: respondents.length ? respondents : ['Respondent'],
      },
      outputDir: filingsDir,
      baseFilename,
      volumeCapPages,
      volumeCapMb,
      deponentName: opts.deponentName,
      exhibitEndorsementTemplate: rp.commissioning.exhibit_endorsement_template,
      tabs: manifestTabs,
      ...(schedules
        ? {
            schedules: {
              scheduleA: schedules.scheduleA,
              scheduleB: schedules.scheduleB,
            },
          }
        : {}),
      ...(includeBacksheet
        ? {
            backsheet: {
              enabled: true,
              formCode: rp.forms.backsheet?.code || (rp.id === 'ca-on-scj-civil' ? '4C' : ''),
              documentTitle: opts.title,
              filer: opts.filer,
            },
          }
        : { backsheet: false }),
      ...(opts.unswornWatermark !== undefined ? { unswornWatermark: opts.unswornWatermark } : {}),
    };

    const rawResult = await runPythonBundler(manifest);
    if (!rawResult.ok || !rawResult.volumes || rawResult.volumes.length === 0) {
      throw new Error(rawResult.error || 'Motion record bundler produced no output volumes.');
    }

    if (Array.isArray(rawResult.warnings)) {
      warnings.push(...rawResult.warnings);
    }

    const volumes: BundledVolumeInfo[] = rawResult.volumes.map((v) => ({
      volumeNumber: v.volumeNumber,
      totalVolumes: v.totalVolumes,
      path: v.path,
      relPath: toMatterRelPath(matter.id, v.path),
      pageCount: v.pageCount,
      byteSize: v.byteSize,
      sha256: v.sha256,
      isPdfA: v.isPdfA,
      bookmarks: v.bookmarks,
    }));

    const primaryVol = volumes[0];
    const totalPages = rawResult.totalPages ?? volumes.reduce((sum, v) => sum + v.pageCount, 0);
    const bookmarks = rawResult.bookmarks ?? [];

    // Run deterministic offline Pre-Filing Validator against the merged primary volume
    const storedCitations = listMatterCitations(matter.id);
    const verifiedCanliiUrls = storedCitations
      .filter((c) => c.verificationDepth !== 'unverified' && c.canliiUrl)
      .map((c) => c.canliiUrl!);

    const citationAudit: CitationAuditInput[] = (schedules?.scheduleA ?? []).map((a) => ({
      citation: a.citation,
      canliiUrl: a.canliiUrl ?? undefined,
      verificationDepth: a.verificationDepth,
      treatmentStatus:
        a.treatmentStatus === 'caution' ||
        a.treatmentStatus === 'distinguished' ||
        a.treatmentStatus === 'overturned'
          ? a.treatmentStatus
          : a.treatmentStatus === 'followed'
            ? 'good_law'
            : 'not_checked',
    }));

    // Build sequential-safe exhibit list for validator cross-reference (only if sequential A..Z)
    const validatorExhibits = bundledExhibitsForValidator.every(
      (e, i) => e.letter === String.fromCharCode(65 + i),
    )
      ? bundledExhibitsForValidator
      : [];

    const validatorSpec: CourtDocumentSpecInput = {
      jurisdictionId: rp.id,
      documentType: 'notice_of_motion',
      title: opts.title,
      isDraft: Boolean(opts.unswornWatermark),
      aiAssisted: false,
      dualCopy: false,
      caption: {
        courtName,
        courtFileNumber,
        applicantsOrPlaintiffs: applicants.length ? applicants : ['Applicant'],
        respondentsOrDefendants: respondents.length ? respondents : ['Respondent'],
      },
      sections: [
        {
          heading: opts.title,
          paragraphs: manifestTabs.map((t) => ({
            text: t.exhibitLetter ? `Exhibit "${t.exhibitLetter}" — ${t.label}` : `Tab ${t.tabNumber} — ${t.label}`,
          })),
        },
      ],
      citations: schedules?.citations ?? [],
      statutes: schedules?.statutes ?? [],
      exhibits: validatorExhibits,
      redactionTargets: {
        minorFullNames,
        redactPartyNames,
        customLiterals: [],
      },
    };

    const validation = validateCourtFiling({
      spec: validatorSpec,
      filingPdfPath: primaryVol.path,
      verifiedCanliiUrls,
      citationAudit,
      rulepacksDir: opts.rulepacksDir,
      isMotionRecordBundle: true,
    });

    const checks: FilingCheckItem[] = [...validation.layer1, ...validation.layer2].map((c) => ({
      id: c.id,
      layer: c.layer,
      category: c.category,
      severity: c.status,
      ruleRef: c.ruleRef,
      message: c.message,
      detail: c.remediation,
    }));

    const piiFindings = validation.piiFindings.map((p) => ({
      category: p.category,
      count: p.count,
      locations: p.locations.map((loc) => {
        const m = /offset:(\d+)/.exec(loc);
        const start = m ? Number(m[1]) : 0;
        return { start, end: start };
      }),
    }));

    const filingCheck = saveMatterFilingCheck({
      matterId: matter.id,
      artifactPath: primaryVol.relPath,
      jurisdiction: rp.id,
      formCode: 'MOTION_RECORD',
      verdict: validation.verdict,
      checks,
      citationAudit: {
        entries: (schedules?.scheduleA ?? []).map((a) => ({
          citation: a.citation,
          canonicalCitation: a.citation,
          status: a.verificationDepth === 'full_text' ? 'verified' : 'metadata_only',
          canliiUrl: a.canliiUrl,
          court: a.court,
          note: a.verificationBadge,
        })),
        excludedUnverifiedCount: schedules?.excludedUnverifiedCount ?? 0,
        metadataOnlyAuthorities: validation.metadataOnlyAuthorities,
        _artifacts: {
          docxRelPath: null,
          filingPdfRelPath: primaryVol.relPath,
          servicePdfRelPath: null,
          serviceDocxRelPath: null,
          dualCopy: false,
          volumes: volumes.map((v) => ({
            volumeNumber: v.volumeNumber,
            totalVolumes: v.totalVolumes,
            relPath: v.relPath,
            pageCount: v.pageCount,
            byteSize: v.byteSize,
            isPdfA: v.isPdfA,
          })),
        },
      },
      quoteAudit: {
        entries: [],
        summary: `Bundled ${volumes.length} volume(s), ${totalPages} page(s), ${bookmarks.length} bookmark(s).`,
        _artifacts: {
          documentTitle: opts.title,
          docxRelPath: null,
          filingPdfRelPath: primaryVol.relPath,
          servicePdfRelPath: null,
          serviceDocxRelPath: null,
          dualCopy: false,
          volumes: volumes.map((v) => ({
            volumeNumber: v.volumeNumber,
            totalVolumes: v.totalVolumes,
            relPath: v.relPath,
            pageCount: v.pageCount,
            byteSize: v.byteSize,
            isPdfA: v.isPdfA,
          })),
        },
      },
      piiFindings,
    });

    recordLegalAudit({
      userId: opts.userId,
      matterId: matter.id,
      actor: 'user',
      action: 'legal:motion_record_bundled',
      detail: {
        title: opts.title,
        jurisdiction: rp.id,
        volumeCount: volumes.length,
        totalPages,
        bookmarkCount: bookmarks.length,
        includeSchedules: Boolean(opts.includeSchedules),
        includeBacksheet,
        verdict: validation.verdict,
        filingCheckId: filingCheck.id,
      },
    });

    return {
      ok: true,
      volumes,
      totalPages,
      bookmarks,
      schedules,
      validation,
      filingCheckId: filingCheck.id,
      filingCheck,
      warnings,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

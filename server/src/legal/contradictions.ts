import path from 'node:path';
import type { Matter, MatterEvidence } from '../types.js';
import { readBoundedPrefixSync } from '../lib/stream-upload.js';
import {
  getMatter,
  listMatterEvidence,
  recordLegalAudit,
  resolveMatterFilePath,
} from './matters.js';
import { listIndexedDisclosureTexts } from './disclosure-index.js';
import { buildSimpleDocxBuffer } from './precedents-timeline.js';

/**
 * Cross-Document Contradiction & Impeachment Matrix + Missing Exhibit Detector.
 *
 * Strictly scoped to a single `matterId` (hard ethical wall — never reads across matters).
 * Runs 100% deterministic forensic extraction over `matter_evidence` extracted text:
 *   1. Dollar-Amount Discrepancies across documents sharing contextual anchors
 *   2. Date-of-Event Conflicts across documents referencing the same event action
 *   3. Polarity / Denial Contradictions (affirmative documentary proof vs opposing denial)
 *   4. Missing Referenced Exhibits / Schedules (cited in text but never uploaded)
 */

export type ContradictionKind =
  | 'amount_conflict'
  | 'date_conflict'
  | 'polarity_conflict'
  | 'missing_exhibit';

export type ContradictionSeverity = 'high' | 'medium';

export interface ContradictionSideRef {
  evidenceId: string;
  filename: string;
  exhibitLabel: string | null;
  sourceOrigin: string;
  side: 'opposing' | 'own';
  page: number | null;
  value: string;
  excerpt: string;
}

export interface ContradictionFinding {
  id: string;
  kind: ContradictionKind;
  severity: ContradictionSeverity;
  summary: string;
  sharedAnchors: string[];
  crossSide: boolean;
  sourceA: ContradictionSideRef;
  sourceB?: ContradictionSideRef;
  impeachmentNote: string;
}

export interface MissingExhibitGap {
  refLabel: string;
  normalizedLetter: string;
  citedIn: {
    evidenceId: string;
    filename: string;
    page: number | null;
    excerpt: string;
  }[];
}

export interface MatterContradictionsReport {
  matterId: string;
  matterTitle: string;
  jurisdiction: string;
  evidenceScanned: number;
  hasRestrictedDiscovery: boolean;
  findings: ContradictionFinding[];
  missingExhibits: MissingExhibitGap[];
  summary: {
    totalFindings: number;
    crossSideCount: number;
    amountConflicts: number;
    dateConflicts: number;
    polarityConflicts: number;
    missingExhibitCount: number;
  };
  generatedAt: string;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'from', 'this', 'were', 'was', 'have', 'has', 'had',
  'are', 'not', 'but', 'all', 'any', 'can', 'her', 'his', 'its', 'our', 'out', 'she', 'who',
  'will', 'would', 'about', 'after', 'also', 'been', 'before', 'being', 'between', 'both',
  'could', 'does', 'done', 'during', 'each', 'into', 'made', 'more', 'most', 'only', 'other',
  'over', 'same', 'should', 'some', 'such', 'than', 'their', 'them', 'then', 'there', 'these',
  'they', 'through', 'under', 'upon', 'very', 'what', 'when', 'where', 'which', 'while',
  'within', 'without', 'court', 'ontario', 'canada', 'dated', 'date', 'page', 'paragraph',
  'affidavit', 'exhibit', 'motion', 'action', 'party', 'parties', 'plaintiff', 'defendant',
  'applicant', 'respondent', 'statement', 'document', 'attached', 'hereto', 'marked',
]);

const EVENT_ANCHORS = [
  'signed', 'executed', 'delivered', 'delivery', 'terminated', 'termination', 'paid', 'payment',
  'invoiced', 'invoice', 'notice', 'demand', 'breach', 'default', 'meeting', 'agreed',
  'agreement', 'contract', 'lease', 'deposit', 'shipment', 'transfer', 'wired', 'served',
  'inspection', 'damage', 'damaged', 'loan', 'mortgage', 'closing', 'possession', 'vacated',
];

const DENIAL_PATTERNS: { label: string; negRe: RegExp; posRe: RegExp }[] = [
  {
    label: 'Receipt / Notice',
    negRe: /\b(?:never\s+received|did\s+not\s+receive|no\s+(?:prior\s+)?notice|not\s+notified|unaware\s+of)\b/i,
    posRe: /\b(?:received|acknowledged\s+receipt|delivered\s+(?:notice|to)|served\s+(?:on|upon)|sent\s+notice|confirmed\s+receipt)\b/i,
  },
  {
    label: 'Execution / Agreement',
    negRe: /\b(?:never\s+signed|did\s+not\s+sign|no\s+(?:written\s+)?agreement|never\s+agreed|did\s+not\s+consent|without\s+consent)\b/i,
    posRe: /\b(?:signed|executed\s+(?:the\s+)?(?:agreement|contract)|agreed\s+in\s+writing|consented|accepted\s+the\s+terms)\b/i,
  },
  {
    label: 'Payment / Arrears',
    negRe: /\b(?:paid\s+in\s+full|no\s+balance\s+owing|nothing\s+owing|never\s+owed|no\s+arrears|fully\s+paid)\b/i,
    posRe: /\b(?:unpaid|outstanding\s+balance|in\s+arrears|failed\s+to\s+pay|defaulted\s+on\s+payment|remains\s+owing)\b/i,
  },
  {
    label: 'Inspection / Condition',
    negRe: /\b(?:no\s+damage|undamaged|good\s+condition|no\s+defect|never\s+complained)\b/i,
    posRe: /\b(?:damaged|defective|broken|unusable|written\s+complaint|reported\s+damage)\b/i,
  },
];

const DOLLAR_RE = /\$\s*(\d{1,3}(?:,\d{3})+|\d{3,})(?:\.(\d{2}))?\b/g;

const MONTH_MAP: Record<string, string> = {
  jan: '01', january: '01', feb: '02', february: '02', mar: '03', march: '03',
  apr: '04', april: '04', may: '05', jun: '06', june: '06', jul: '07', july: '07',
  aug: '08', august: '08', sep: '09', sept: '09', september: '09',
  oct: '10', october: '10', nov: '11', november: '11', dec: '12', december: '12',
};

const DATE_RE =
  /\b((?:19|20)\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b|\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan\.?|Feb\.?|Mar\.?|Apr\.?|Jun\.?|Jul\.?|Aug\.?|Sep\.?|Sept\.?|Oct\.?|Nov\.?|Dec\.?)\s+([0-3]?\d)(?:st|nd|rd|th)?,?\s+((?:19|20)\d{2})\b/gi;

const EXHIBIT_REF_RE = /\bExhibit\s+[""'“]?([A-Z]{1,2}|[1-9]\d?)[""'”]?\b/g;

function classifySide(ev: MatterEvidence): 'opposing' | 'own' {
  if (ev.sourceOrigin === 'opposing_discovery_r30_1' || ev.sourceOrigin === 'crown_disclosure') {
    return 'opposing';
  }
  const fname = path.basename(ev.relPath).toLowerCase();
  if (/(opposing|defendant|respondent|defence|defense|reply.*defendant|cross[\s_-]?exam)/i.test(fname)) {
    return 'opposing';
  }
  return 'own';
}

function readEvidenceExtractedText(matterId: string, ev: MatterEvidence): string {
  const rel = ev.ocrTextPath ?? (/\.(txt|md|csv)$/i.test(ev.relPath) ? ev.relPath : null);
  if (!rel) return '';
  try {
    const abs = resolveMatterFilePath(matterId, rel);
    return readBoundedPrefixSync(abs, 1_200_000);
  } catch {
    return '';
  }
}

interface IndexedSentence {
  evidenceId: string;
  filename: string;
  exhibitLabel: string | null;
  sourceOrigin: string;
  side: 'opposing' | 'own';
  page: number | null;
  text: string;
  tokens: Set<string>;
}

const LEGAL_CONCEPT_SYNONYMS: Readonly<Record<string, string>> = {
  wire: 'payment',
  wired: 'payment',
  transfer: 'payment',
  transferred: 'payment',
  remittance: 'payment',
  cheque: 'payment',
  check: 'payment',
  paid: 'payment',
  invoiced: 'invoice',
  bill: 'invoice',
  billed: 'invoice',
  fired: 'terminated',
  dismissed: 'terminated',
  termination: 'terminated',
  evicted: 'terminated',
  executed: 'signed',
  initialled: 'signed',
  contract: 'agreement',
  lease: 'agreement',
  letter: 'notice',
  correspondence: 'notice',
  warning: 'notice',
  defective: 'damage',
  damaged: 'damage',
  broken: 'damage',
  disrepair: 'damage',
  arrears: 'balance',
  owing: 'balance',
  unpaid: 'balance',
};

function extractAnchorTokens(sentence: string): Set<string> {
  const words = sentence.toLowerCase().match(/[a-z][a-z0-9-]{3,24}/g) ?? [];
  const out = new Set<string>();
  for (const w of words) {
    if (!STOP_WORDS.has(w)) {
      out.add(w);
      const canonical = LEGAL_CONCEPT_SYNONYMS[w];
      if (canonical) out.add(canonical);
    }
  }
  return out;
}

function splitEvidenceIntoSentences(matterId: string, ev: MatterEvidence): IndexedSentence[] {
  const raw = readEvidenceExtractedText(matterId, ev);
  if (!raw.trim()) return [];
  const filename = path.basename(ev.relPath);
  const side = classifySide(ev);
  const out: IndexedSentence[] = [];
  let currentPage: number | null = 1;

  for (const line of raw.split(/\r?\n/)) {
    const pageMarker = line.match(/^\s*(?:---\s*)?(?:Page|PAGE)\s+(\d+)\b/i);
    if (pageMarker) {
      currentPage = Number(pageMarker[1]);
      continue;
    }
    if (line.includes('\f')) {
      currentPage = (currentPage ?? 1) + 1;
    }
    const clean = line.replace(/\f/g, ' ').replace(/\s+/g, ' ').trim();
    if (clean.length < 18) continue;
    const parts = clean.split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/).filter((s) => s.length >= 18);
    for (const part of parts) {
      const clipped = part.slice(0, 320);
      out.push({
        evidenceId: ev.id,
        filename,
        exhibitLabel: ev.exhibitLabel,
        sourceOrigin: ev.sourceOrigin,
        side,
        page: currentPage,
        text: clipped,
        tokens: extractAnchorTokens(clipped),
      });
      if (out.length >= 1_800) return out;
    }
  }
  return out;
}

function sharedAnchorWords(a: Set<string>, b: Set<string>): string[] {
  const shared: string[] = [];
  for (const tok of a) {
    if (b.has(tok)) shared.push(tok);
  }
  return shared;
}

function normalizeIsoDate(match: RegExpExecArray): string | null {
  if (match[1] && match[2] && match[3]) {
    return `${match[1]}-${match[2]}-${match[3]}`;
  }
  if (match[4] && match[5] && match[6]) {
    const mm = MONTH_MAP[match[4].replace(/\.$/, '').toLowerCase()];
    const dd = String(Number(match[5])).padStart(2, '0');
    if (mm && Number(dd) >= 1 && Number(dd) <= 31) {
      return `${match[6]}-${mm}-${dd}`;
    }
  }
  return null;
}

function normalizeExhibitKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/^exhibit\s+/i, '')
    .replace(/^tab\s+/i, '')
    .replace(/['"""“”.,:()]/g, '')
    .trim()
    .toUpperCase();
  const m = cleaned.match(/^([A-Z]{1,2}|[1-9]\d?)\b/);
  return m ? m[1] : null;
}

function toRef(s: IndexedSentence, value: string): ContradictionSideRef {
  return {
    evidenceId: s.evidenceId,
    filename: s.filename,
    exhibitLabel: s.exhibitLabel,
    sourceOrigin: s.sourceOrigin,
    side: s.side,
    page: s.page,
    value,
    excerpt: s.text,
  };
}

export function buildMatterContradictions(userId: string, matterId: string): MatterContradictionsReport {
  const matter: Matter | null = getMatter(userId, matterId);
  if (!matter) throw new Error('Matter not found');

  const evidence = listMatterEvidence(userId, matter.id);
  const indexedChunks = listIndexedDisclosureTexts(matter.id, { maxChunks: 60, maxCharsPerChunk: 10_000 });
  const hasRestrictedDiscovery =
    evidence.some((ev) => ev.sourceOrigin === 'opposing_discovery_r30_1' || ev.sourceOrigin === 'crown_disclosure') ||
    indexedChunks.some(
      (c) => c.sourceOrigin === 'opposing_discovery_r30_1' || c.sourceOrigin === 'crown_disclosure',
    );

  const allSentences: IndexedSentence[] = [];
  const uploadedExhibitKeys = new Set<string>();

  for (const ev of evidence) {
    const key = normalizeExhibitKey(ev.exhibitLabel);
    if (key) uploadedExhibitKeys.add(key);
    allSentences.push(...splitEvidenceIntoSentences(matter.id, ev));
  }

  // Merge indexed read-only linked disclosure pages strictly scoped to this matter
  for (const chunk of indexedChunks) {
    const pseudoId = `mount:${chunk.mountId}:${chunk.relPath}`;
    const side: 'opposing' | 'own' =
      chunk.sourceOrigin === 'opposing_discovery_r30_1' || chunk.sourceOrigin === 'crown_disclosure'
        ? 'opposing'
        : 'own';
    const lines = chunk.text.split(/\r?\n/);
    for (const line of lines) {
      const clean = line.replace(/\s+/g, ' ').trim();
      if (clean.length < 18) continue;
      const parts = clean.split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/).filter((s) => s.length >= 18);
      for (const part of parts) {
        const clipped = part.slice(0, 320);
        allSentences.push({
          evidenceId: pseudoId,
          filename: chunk.relPath,
          exhibitLabel: `${chunk.mountLabel} (linked)`,
          sourceOrigin: chunk.sourceOrigin,
          side,
          page: chunk.pageNum,
          text: clipped,
          tokens: extractAnchorTokens(clipped),
        });
        if (allSentences.length >= 4_500) break;
      }
      if (allSentences.length >= 4_500) break;
    }
    if (allSentences.length >= 4_500) break;
  }

  const findings: ContradictionFinding[] = [];
  const dedup = new Set<string>();
  const addFinding = (f: Omit<ContradictionFinding, 'id'>) => {
    const sig = `${f.kind}|${[f.sourceA.evidenceId, f.sourceB?.evidenceId ?? ''].sort().join(':')}|${f.sourceA.value}|${f.sourceB?.value ?? ''}`;
    if (dedup.has(sig) || findings.length >= 60) return;
    dedup.add(sig);
    findings.push({ id: `ctr_${findings.length + 1}`, ...f });
  };

  // 1. Dollar-Amount Discrepancies across different evidence files sharing >= 2 substantive anchor tokens
  const amountMentions: { s: IndexedSentence; amount: number; formatted: string }[] = [];
  for (const s of allSentences) {
    DOLLAR_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = DOLLAR_RE.exec(s.text)) !== null) {
      const num = Number(`${m[1].replace(/,/g, '')}.${m[2] || '00'}`);
      if (Number.isFinite(num) && num >= 100) {
        amountMentions.push({ s, amount: num, formatted: m[0].replace(/\s+/g, '') });
        break;
      }
    }
  }

  for (let i = 0; i < amountMentions.length && findings.length < 25; i++) {
    for (let j = i + 1; j < amountMentions.length; j++) {
      const a = amountMentions[i];
      const b = amountMentions[j];
      if (a.s.evidenceId === b.s.evidenceId) continue;
      if (Math.abs(a.amount - b.amount) < 1) continue;
      const anchors = sharedAnchorWords(a.s.tokens, b.s.tokens);
      const hasFinancialAnchor = anchors.some((w) =>
        /(invoice|contract|payment|balance|arrears|deposit|loan|damages|rent|claim|total|amount|fee|settlement|transfer|wire|account|shipment|order)/i.test(w),
      );
      if (anchors.length >= 2 && hasFinancialAnchor) {
        const crossSide = a.s.side !== b.s.side;
        addFinding({
          kind: 'amount_conflict',
          severity: crossSide ? 'high' : 'medium',
          summary: `Conflicting dollar amount (${a.formatted} vs ${b.formatted}) regarding ${anchors.slice(0, 3).join(', ')}`,
          sharedAnchors: anchors.slice(0, 5),
          crossSide,
          sourceA: toRef(a.s, a.formatted),
          sourceB: toRef(b.s, b.formatted),
          impeachmentNote: crossSide
            ? 'Cross-side monetary discrepancy — verify against primary ledger/invoice and prepare for cross-examination.'
            : 'Internal record monetary discrepancy — reconcile before commissioning affidavit or filing factum.',
        });
      }
    }
  }

  // 2. Date-of-Event Conflicts across different evidence files referencing the same event action
  const dateMentions: { s: IndexedSentence; iso: string; eventWords: string[] }[] = [];
  for (const s of allSentences) {
    const eventWords = EVENT_ANCHORS.filter((kw) => s.tokens.has(kw));
    if (!eventWords.length) continue;
    DATE_RE.lastIndex = 0;
    const m = DATE_RE.exec(s.text);
    if (!m) continue;
    const iso = normalizeIsoDate(m);
    if (iso) dateMentions.push({ s, iso, eventWords });
  }

  for (let i = 0; i < dateMentions.length && findings.length < 40; i++) {
    for (let j = i + 1; j < dateMentions.length; j++) {
      const a = dateMentions[i];
      const b = dateMentions[j];
      if (a.s.evidenceId === b.s.evidenceId || a.iso === b.iso) continue;
      const sharedEvents = a.eventWords.filter((w) => b.eventWords.includes(w));
      if (!sharedEvents.length) continue;
      const anchors = sharedAnchorWords(a.s.tokens, b.s.tokens);
      if (anchors.length >= 2) {
        const crossSide = a.s.side !== b.s.side;
        addFinding({
          kind: 'date_conflict',
          severity: crossSide ? 'high' : 'medium',
          summary: `Conflicting date for "${sharedEvents[0]}" (${a.iso} vs ${b.iso})`,
          sharedAnchors: anchors.slice(0, 5),
          crossSide,
          sourceA: toRef(a.s, a.iso),
          sourceB: toRef(b.s, b.iso),
          impeachmentNote: crossSide
            ? 'Opposing date conflicts with documentary record — anchor exact timestamp/metadata exhibit.'
            : 'Two files in your record state different dates for the same event — confirm exact date before swearing.',
        });
      }
    }
  }

  // 3. Polarity / Denial Contradictions across documents
  for (const pat of DENIAL_PATTERNS) {
    const negs = allSentences.filter((s) => pat.negRe.test(s.text));
    const poss = allSentences.filter((s) => pat.posRe.test(s.text));
    for (const neg of negs) {
      for (const pos of poss) {
        if (neg.evidenceId === pos.evidenceId) continue;
        const anchors = sharedAnchorWords(neg.tokens, pos.tokens);
        if (anchors.length >= 2) {
          const crossSide = neg.side !== pos.side;
          addFinding({
            kind: 'polarity_conflict',
            severity: crossSide ? 'high' : 'medium',
            summary: `${pat.label} contradiction (${anchors.slice(0, 3).join(', ')})`,
            sharedAnchors: anchors.slice(0, 5),
            crossSide,
            sourceA: toRef(neg, 'Denial / Negative assertion'),
            sourceB: toRef(pos, 'Affirmative / Documentary record'),
            impeachmentNote: crossSide
              ? 'Direct factual denial contradicted by documentary proof — prime impeachment exhibit pair.'
              : 'Potential internal inconsistency between statements — verify exact wording before filing.',
          });
        }
      }
    }
  }

  // 4. Missing Referenced Exhibits / Schedules (cited in text, not present in matter_evidence exhibitLabel)
  const missingMap = new Map<string, MissingExhibitGap>();
  for (const s of allSentences) {
    EXHIBIT_REF_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = EXHIBIT_REF_RE.exec(s.text)) !== null) {
      const letter = m[1].toUpperCase();
      if (uploadedExhibitKeys.has(letter)) continue;
      let gap = missingMap.get(letter);
      if (!gap) {
        gap = { refLabel: `Exhibit "${letter}"`, normalizedLetter: letter, citedIn: [] };
        missingMap.set(letter, gap);
      }
      if (!gap.citedIn.some((c) => c.evidenceId === s.evidenceId && c.page === s.page) && gap.citedIn.length < 5) {
        gap.citedIn.push({
          evidenceId: s.evidenceId,
          filename: s.filename,
          page: s.page,
          excerpt: s.text,
        });
      }
    }
  }
  const missingExhibits = Array.from(missingMap.values()).sort((a, b) =>
    a.normalizedLetter.localeCompare(b.normalizedLetter, undefined, { numeric: true }),
  );

  findings.sort((a, b) => {
    if (a.crossSide !== b.crossSide) return a.crossSide ? -1 : 1;
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    return a.kind.localeCompare(b.kind);
  });

  const report: MatterContradictionsReport = {
    matterId: matter.id,
    matterTitle: matter.title,
    jurisdiction: matter.jurisdiction,
    evidenceScanned: evidence.length,
    hasRestrictedDiscovery,
    findings,
    missingExhibits,
    summary: {
      totalFindings: findings.length,
      crossSideCount: findings.filter((f) => f.crossSide).length,
      amountConflicts: findings.filter((f) => f.kind === 'amount_conflict').length,
      dateConflicts: findings.filter((f) => f.kind === 'date_conflict').length,
      polarityConflicts: findings.filter((f) => f.kind === 'polarity_conflict').length,
      missingExhibitCount: missingExhibits.length,
    },
    generatedAt: new Date().toISOString(),
  };

  recordLegalAudit({
    userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:contradictions_analyzed',
    detail: report.summary,
  });

  return report;
}

export function exportContradictionsDocx(report: MatterContradictionsReport): Buffer {
  const rows: string[][] = [];
  for (const f of report.findings) {
    const locA = `${f.sourceA.filename}${f.sourceA.exhibitLabel ? ` (${f.sourceA.exhibitLabel})` : ''}${f.sourceA.page ? `, p. ${f.sourceA.page}` : ''}`;
    const locB = f.sourceB
      ? `${f.sourceB.filename}${f.sourceB.exhibitLabel ? ` (${f.sourceB.exhibitLabel})` : ''}${f.sourceB.page ? `, p. ${f.sourceB.page}` : ''}`
      : '—';
    rows.push([
      `${f.severity.toUpperCase()} · ${f.kind.replace(/_/g, ' ')}`,
      f.summary,
      `${locA}: "${f.sourceA.excerpt}"`,
      f.sourceB ? `${locB}: "${f.sourceB.excerpt}"` : '—',
      f.impeachmentNote,
    ]);
  }
  for (const gap of report.missingExhibits) {
    const first = gap.citedIn[0];
    rows.push([
      'MISSING EXHIBIT',
      `${gap.refLabel} referenced in record but not uploaded`,
      first ? `${first.filename}${first.page ? `, p. ${first.page}` : ''}: "${first.excerpt}"` : '—',
      'Not uploaded to matter evidence',
      'Upload original exhibit or obtain from opposing counsel before filing Motion Record.',
    ]);
  }

  const subtitle = [
    `Matter: ${report.matterTitle} (${report.jurisdiction})`,
    `Evidence scanned: ${report.evidenceScanned} · Findings: ${report.summary.totalFindings} (${report.summary.crossSideCount} cross-side) · Missing Exhibits: ${report.summary.missingExhibitCount}`,
    report.hasRestrictedDiscovery
      ? 'CONFIDENTIALITY NOTICE: Includes materials subject to Deemed Undertaking (R. 30.1) or Crown Disclosure — restricted strictly to this proceeding.'
      : 'INTERNAL WORK PRODUCT — Verify all excerpts against original PDF pages prior to examination or filing.',
  ].join(' | ');

  return buildSimpleDocxBuffer(
    `Contradiction & Impeachment Matrix — ${report.matterTitle}`,
    subtitle,
    ['Category', 'Discrepancy / Gap', 'Source A (Pinpoint & Excerpt)', 'Source B (Pinpoint & Excerpt)', 'Action / Impeachment Note'],
    rows.length ? rows : [['CLEAR', 'No cross-document contradictions or missing exhibits detected.', '—', '—', 'Continue manual review of original pages.']],
  );
}

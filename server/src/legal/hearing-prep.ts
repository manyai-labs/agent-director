import path from 'node:path';
import type { MatterCitation, MatterEvidence } from '../types.js';
import { listMatterCitations } from './citation-gate.js';
import {
  buildMatterContradictions,
  type ContradictionFinding,
  type MissingExhibitGap,
} from './contradictions.js';
import {
  getMatter,
  getUserLegalProfile,
  listMatterDeadlines,
  listMatterEvidence,
  listMatterParties,
  recordLegalAudit,
} from './matters.js';
import {
  buildMatterEvidenceTimeline,
  buildSimpleDocxBuffer,
} from './precedents-timeline.js';
import { getJurisdictionRulepack } from './rulepacks.js';
import { pdfEscapeWinAnsi } from './pdf-winansi.js';

/**
 * Hearing Prep, Oral Argument Roadmap & Cross-Examination Impeachment Pack (`hearing-prep.ts`).
 *
 * Security & Ethics Invariants:
 * 1. Strictly scoped to a single `matterId` (hard ethical wall — zero cross-matter reads).
 * 2. 100% deterministic synthesis from verified `matter_evidence`, `matter_citations`,
 *    `buildMatterEvidenceTimeline`, and `buildMatterContradictions` (zero LLM citation fabrication).
 * 3. Excludes `unverified` citations from oral authority scripts and explicitly flags
 *    `metadata_only` citations so counsel/SRL never reads an unverified quote to a judge.
 * 4. Marks SRL drafts clearly as preparation aids (not legal advice) and surfaces active
 *    Rule 30.1 / Crown disclosure / publication-ban restrictions prominently.
 */

export interface OralOutlineSection {
  stepNumber: number;
  title: string;
  allocatedMinutes: number;
  objective: string;
  talkingPoints: string[];
}

export interface CrossExamSequence {
  id: string;
  priority: 'high' | 'medium';
  crossSide: boolean;
  kind: ContradictionFinding['kind'];
  topic: string;
  targetSource: {
    filename: string;
    exhibitLabel: string | null;
    page: number | null;
    value: string;
    excerpt: string;
  };
  impeachmentExhibit: {
    filename: string;
    exhibitLabel: string | null;
    page: number | null;
    value: string;
    excerpt: string;
  } | null;
  setupQuestion: string;
  commitQuestion: string;
  expectedAnswer: string;
  confrontScript: string;
  closingSubmission: string;
}

export interface HearingAuthorityCard {
  id: string;
  citation: string;
  court: string | null;
  decisionDate: string | null;
  canliiUrl: string | null;
  verificationDepth: 'full_text' | 'metadata_only';
  treatmentStatus: string;
  pinpoints: string;
  cautionNote: string | null;
}

export interface HearingExhibitCard {
  evidenceId: string;
  exhibitLabel: string;
  filename: string;
  sourceOrigin: string;
  pageCount: number | null;
  sha256Short: string;
  hasPublicationBan: boolean;
}

export interface HearingPrepPack {
  matterId: string;
  matterTitle: string;
  courtName: string;
  courtFileNumber: string;
  jurisdiction: string;
  jurisdictionName: string;
  workspaceMode: 'lawyer' | 'srl';
  timeBudgetMinutes: number;
  hasRestrictedDiscovery: boolean;
  hasPublicationBan: boolean;
  disclaimer: string;
  oralOutline: OralOutlineSection[];
  crossExamScripts: CrossExamSequence[];
  authorities: HearingAuthorityCard[];
  excludedUnverifiedCitationsCount: number;
  exhibits: HearingExhibitCard[];
  missingExhibits: MissingExhibitGap[];
  upcomingDeadlines: { title: string; ruleRef: string; dueDateIso: string; status: string }[];
  generatedAt: string;
}

function formatPinpoints(pins: number[]): string {
  if (!pins || pins.length === 0) return 'Verify pinpoint para.';
  const sorted = [...new Set(pins)].sort((a, b) => a - b);
  return sorted.length === 1 ? `para. ${sorted[0]}` : `paras. ${sorted.join(', ')}`;
}

function refLabel(src: { filename: string; exhibitLabel: string | null; page: number | null }): string {
  const base = src.exhibitLabel ? `${src.exhibitLabel} (${src.filename})` : src.filename;
  return src.page ? `${base}, p. ${src.page}` : base;
}

function buildCrossExamFromFinding(f: ContradictionFinding, index: number): CrossExamSequence {
  const oppFirst = f.sourceB && f.sourceB.side === 'opposing' && f.sourceA.side !== 'opposing';
  const target = oppFirst && f.sourceB ? f.sourceB : f.sourceA;
  const proof = oppFirst ? f.sourceA : (f.sourceB ?? null);

  const targetRef = refLabel(target);
  const proofRef = proof ? refLabel(proof) : null;
  const anchorText = f.sharedAnchors.slice(0, 4).join(', ') || 'this transaction';

  let setupQuestion = `Directing your attention to the events concerning ${anchorText}, you reviewed your sworn material before this hearing, correct?`;
  let commitQuestion = `In ${targetRef}, you stated "${target.value}" — you stand by that statement today, correct?`;
  const expectedAnswer = 'Yes / I believe so (if witness hedges, read verbatim excerpt from target document).';
  let confrontScript =
    proofRef && proof
      ? `Please turn to ${proofRef}. That document directly states "${proof.value}": "${proof.excerpt}". You cannot reconcile "${target.value}" with "${proof.value}", can you?`
      : `Confirm whether the original supporting record for "${target.value}" was omitted from the filed record.`;

  if (f.kind === 'amount_conflict') {
    setupQuestion = `Let us look at the dollar figure recorded for ${anchorText}.`;
    commitQuestion = `In ${targetRef}, you represented the amount as ${target.value}, correct?`;
    confrontScript =
      proofRef && proof
        ? `Turn to ${proofRef}. That contemporaneous record states ${proof.value} ("${proof.excerpt}"). That differs from ${target.value}, correct?`
        : confrontScript;
  } else if (f.kind === 'date_conflict') {
    setupQuestion = `Focusing on the chronology of ${anchorText}, dates matter to the legal test here, correct?`;
    commitQuestion = `In ${targetRef}, you placed this event on ${target.value}, correct?`;
    confrontScript =
      proofRef && proof
        ? `Look at ${proofRef}, which records the date as ${proof.value} ("${proof.excerpt}"). Those two dates do not match, correct?`
        : confrontScript;
  } else if (f.kind === 'polarity_conflict') {
    setupQuestion = `Turning to the issue of ${anchorText}:`;
    commitQuestion = `In ${targetRef}, your position is "${target.value}" ("${target.excerpt}"), correct?`;
    confrontScript =
      proofRef && proof
        ? `Now turn to ${proofRef}. It explicitly records "${proof.value}" ("${proof.excerpt}"). That directly contradicts your denial, correct?`
        : confrontScript;
  }

  return {
    id: `xex_${index + 1}_${f.id}`,
    priority: f.crossSide || f.severity === 'high' ? 'high' : 'medium',
    crossSide: f.crossSide,
    kind: f.kind,
    topic: f.summary,
    targetSource: {
      filename: target.filename,
      exhibitLabel: target.exhibitLabel,
      page: target.page,
      value: target.value,
      excerpt: target.excerpt,
    },
    impeachmentExhibit: proof
      ? {
          filename: proof.filename,
          exhibitLabel: proof.exhibitLabel,
          page: proof.page,
          value: proof.value,
          excerpt: proof.excerpt,
        }
      : null,
    setupQuestion,
    commitQuestion,
    expectedAnswer,
    confrontScript,
    closingSubmission: `Reserve for oral argument (do not argue with witness): ${f.impeachmentNote}`,
  };
}

export function buildMatterHearingPrepPack(
  userId: string,
  matterId: string,
  opts: { timeBudgetMinutes?: number } = {},
): HearingPrepPack {
  const matter = getMatter(userId, matterId);
  if (!matter) throw new Error('Matter not found.');

  const profile = getUserLegalProfile(userId);
  const workspaceMode = profile.workspaceMode ?? matter.workspaceMode ?? 'lawyer';
  const timeBudget = Math.max(10, Math.min(240, Math.round(opts.timeBudgetMinutes ?? 30)));
  const rulepack = getJurisdictionRulepack(matter.jurisdiction);

  const parties = listMatterParties(userId, matter.id);
  const evidence = listMatterEvidence(userId, matter.id);
  const deadlines = listMatterDeadlines(userId, matter.id);
  const allCitations = listMatterCitations(matter.id);
  const timeline = buildMatterEvidenceTimeline(userId, matter.id);
  const contradictions = buildMatterContradictions(userId, matter.id);

  const hasPublicationBan = evidence.some((ev) => Boolean(ev.publicationBan && Object.keys(ev.publicationBan).length > 0));

  const verifiedCitations = allCitations.filter(
    (c): c is MatterCitation & { verificationDepth: 'full_text' | 'metadata_only' } =>
      c.verificationDepth === 'full_text' || c.verificationDepth === 'metadata_only',
  );
  const excludedUnverifiedCitationsCount = allCitations.length - verifiedCitations.length;

  const authorities: HearingAuthorityCard[] = verifiedCitations.map((c) => {
    const cautions: string[] = [];
    if (c.verificationDepth === 'metadata_only') {
      cautions.push('METADATA_ONLY: upload official CanLII PDF & verify verbatim quote before reading aloud to the Court.');
    }
    if (c.treatmentStatus === 'overturned') {
      cautions.push('OVERTURNED / NEGATIVE TREATMENT: do not rely on as good law — verify appellate history.');
    } else if (c.treatmentStatus === 'caution' || c.treatmentStatus === 'distinguished') {
      cautions.push(`Treatment flagged (${c.treatmentStatus}): prepare to distinguish in oral submissions.`);
    }
    return {
      id: c.id,
      citation: c.canonicalCitation || c.rawCitation,
      court: c.court,
      decisionDate: c.decisionDate,
      canliiUrl: c.canliiUrl,
      verificationDepth: c.verificationDepth,
      treatmentStatus: c.treatmentStatus || 'not_checked',
      pinpoints: formatPinpoints(c.pinpointParagraphs),
      cautionNote: cautions.length ? cautions.join(' ') : null,
    };
  });

  const exhibits: HearingExhibitCard[] = evidence.map((ev: MatterEvidence, idx: number) => ({
    evidenceId: ev.id,
    exhibitLabel: ev.exhibitLabel || `Exhibit ${String.fromCharCode(65 + (idx % 26))}`,
    filename: path.basename(ev.relPath),
    sourceOrigin: ev.sourceOrigin,
    pageCount: ev.pageCount,
    sha256Short: ev.sha256.slice(0, 12),
    hasPublicationBan: Boolean(ev.publicationBan && Object.keys(ev.publicationBan).length > 0),
  }));

  const sortedFindings = [...contradictions.findings].sort((a, b) => {
    if (a.crossSide !== b.crossSide) return a.crossSide ? -1 : 1;
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    return 0;
  });
  const crossExamScripts = sortedFindings.slice(0, 15).map((f, idx) => buildCrossExamFromFinding(f, idx));

  const m1 = Math.max(2, Math.round(timeBudget * 0.15));
  const m2 = Math.max(3, Math.round(timeBudget * 0.30));
  const m3 = Math.max(3, Math.round(timeBudget * 0.35));
  const m4 = Math.max(1, Math.round(timeBudget * 0.10));
  const m5 = Math.max(1, timeBudget - (m1 + m2 + m3 + m4));

  const applicants = parties.filter((p) => /applicant|plaintiff|moving|client|appellant/i.test(p.role)).map((p) => p.fullName);
  const respondents = parties.filter((p) => /respondent|defendant|opposing|crown/i.test(p.role)).map((p) => p.fullName);
  const styleLine =
    applicants.length || respondents.length
      ? `${applicants.join(', ') || 'Moving Party'} v. ${respondents.join(', ') || 'Responding Party'}`
      : matter.title;

  const keyEvents = (timeline?.events ?? []).filter((e) => e.kind === 'evidence').slice(0, 8);
  const factPoints =
    keyEvents.length > 0
      ? keyEvents.map((e) => `${e.dateIso} — [${e.exhibitLabel} · ${e.documentName}]: ${e.summary}`)
      : ['Anchor each key factual submission directly to a sworn Affidavit paragraph and Exhibit Tab number.'];

  const lawPoints =
    authorities.length > 0
      ? authorities.slice(0, 8).map(
          (a) =>
            `${a.citation} (${a.pinpoints}) [${a.verificationDepth.toUpperCase()}${
              a.cautionNote ? ` — ${a.cautionNote}` : ''
            }]`,
        )
      : ['No verified matter_citations recorded yet — run CanLII Researcher before quoting any authority in Court.'];

  const rebuttalPoints: string[] = [];
  if (crossExamScripts.length > 0) {
    rebuttalPoints.push(
      `Press ${crossExamScripts.filter((x) => x.crossSide).length} cross-side record contradiction(s) using Commit -> Confront exhibit jumps below.`,
    );
  }
  if (contradictions.missingExhibits.length > 0) {
    rebuttalPoints.push(
      `Address ${contradictions.missingExhibits.length} missing referenced exhibit(s) before hearing: ${contradictions.missingExhibits
        .slice(0, 5)
        .map((g) => g.refLabel)
        .join(', ')}.`,
    );
  }
  if (excludedUnverifiedCitationsCount > 0) {
    rebuttalPoints.push(
      `${excludedUnverifiedCitationsCount} unverified citation(s) were automatically omitted from this bench script — verify on CanLII before citing.`,
    );
  }
  if (authorities.some((a) => a.verificationDepth === 'metadata_only')) {
    rebuttalPoints.push('Verify verbatim wording of METADATA_ONLY authorities from official CanLII PDFs prior to oral quotation.');
  }
  if (rebuttalPoints.length === 0) {
    rebuttalPoints.push('Prepare a 2-minute answer to the weakest point in your factual record and opposing counsel’s strongest authority.');
  }

  const oralOutline: OralOutlineSection[] = [
    {
      stepNumber: 1,
      title: 'Opening, Posture & Relief Sought',
      allocatedMinutes: m1,
      objective: 'Orient the presiding judge in 60 seconds: who you are, the exact order requested, and why the record supports it.',
      talkingPoints: [
        `Proceeding: ${styleLine}${matter.courtFileNumber ? ` (Court File No.: ${matter.courtFileNumber})` : ''}`,
        `Governing Rules: ${rulepack?.governing_rules?.[0]?.citation ?? matter.jurisdiction}`,
        `State your exact order requested upfront and confirm all materials uploaded to ${
          Object.values(rulepack?.pdf_technical.portals ?? {})[0]?.name ?? 'the court portal'
        }.`,
        ...(hasPublicationBan
          ? ['PUBLICATION BAN ALERT: Remind the Court at the outset of active statutory/court publication bans before naming protected persons.']
          : []),
      ],
    },
    {
      stepNumber: 2,
      title: 'Chronological Record Facts (Exhibit-Pinned)',
      allocatedMinutes: m2,
      objective: 'Walk the judge cleanly through key undisputed and documentary facts with exact Exhibit & page numbers.',
      talkingPoints: factPoints,
    },
    {
      stepNumber: 3,
      title: 'Governing Legal Test & Verified Authorities',
      allocatedMinutes: m3,
      objective: 'Apply binding appellate authorities first, citing pinpoint paragraphs and linking each branch of the legal test to record exhibits.',
      talkingPoints: lawPoints,
    },
    {
      stepNumber: 4,
      title: 'Anticipated Judicial Questions & Rebuttal',
      allocatedMinutes: m4,
      objective: 'Pre-empt evidentiary gaps, adverse treatment, and opposing contradictions concisely.',
      talkingPoints: rebuttalPoints,
    },
    {
      stepNumber: 5,
      title: 'Closing Summary, Draft Order & Costs',
      allocatedMinutes: m5,
      objective: 'Re-state precise relief, hand up or reference the draft Order, and address Costs outline/bill of costs.',
      talkingPoints: [
        'Re-state the exact relief sought (and any alternative/interim relief).',
        'Confirm whether costs submissions are addressed now (Costs Outline / Bill of Costs) or reserved.',
        'Stop speaking once the Court indicates it has heard enough on an issue.',
      ],
    },
  ];

  const upcomingDeadlines = deadlines.slice(0, 10).map((d) => ({
    title: d.title,
    ruleRef: d.ruleRef,
    dueDateIso: new Date(d.dueAt).toISOString().slice(0, 10),
    status: d.status,
  }));

  const disclaimer =
    workspaceMode === 'srl'
      ? 'PREPARATION AID ONLY — NOT LEGAL ADVICE. Verify every date, exhibit page number, and authority personally against the filed record before addressing the Court.'
      : 'COUNSEL HEARING WORK PRODUCT — Verify all pinpoint citations, METADATA_ONLY quotes, and active publication bans before oral submissions.';

  recordLegalAudit({
    userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:hearing_prep_generated',
    detail: {
      timeBudgetMinutes: timeBudget,
      crossExamCount: crossExamScripts.length,
      verifiedAuthorities: authorities.length,
      excludedUnverifiedCitationsCount,
    },
  });

  return {
    matterId: matter.id,
    matterTitle: matter.title,
    courtName: matter.courtName || rulepack?.court_name || 'Court / Tribunal',
    courtFileNumber: matter.courtFileNumber || '[VERIFY FILE NUMBER]',
    jurisdiction: matter.jurisdiction,
    jurisdictionName: rulepack?.name ?? matter.jurisdiction,
    workspaceMode,
    timeBudgetMinutes: timeBudget,
    hasRestrictedDiscovery: contradictions.hasRestrictedDiscovery,
    hasPublicationBan,
    disclaimer,
    oralOutline,
    crossExamScripts,
    authorities,
    excludedUnverifiedCitationsCount,
    exhibits,
    missingExhibits: contradictions.missingExhibits,
    upcomingDeadlines,
    generatedAt: new Date().toISOString(),
  };
}

function packToParagraphLines(pack: HearingPrepPack): string[] {
  const lines: string[] = [
    `HEARING PREP & CROSS-EXAMINATION PACK — ${pack.matterTitle}`,
    `Court: ${pack.courtName} | File No.: ${pack.courtFileNumber} | Jurisdiction: ${pack.jurisdictionName}`,
    `Time Budget: ${pack.timeBudgetMinutes} minutes | Generated: ${pack.generatedAt.slice(0, 10)}`,
    pack.disclaimer,
  ];
  if (pack.hasRestrictedDiscovery) {
    lines.push('RESTRICTION: Contains Rule 30.1 Deemed Undertaking / Crown Disclosure evidence — strictly restricted to this proceeding.');
  }
  if (pack.hasPublicationBan) {
    lines.push('PUBLICATION BAN ACTIVE: Verify redaction & anonymization of all protected names before oral argument.');
  }

  lines.push('', 'PART I — ORAL ARGUMENT ROADMAP');
  for (const sec of pack.oralOutline) {
    lines.push(`${sec.stepNumber}. ${sec.title} (~${sec.allocatedMinutes} min) — ${sec.objective}`);
    for (const tp of sec.talkingPoints) {
      lines.push(`   - ${tp}`);
    }
  }

  lines.push('', `PART II — EXHIBIT-PINNED CROSS-EXAMINATION & IMPEACHMENT SCRIPT (${pack.crossExamScripts.length})`);
  if (pack.crossExamScripts.length === 0) {
    lines.push('No cross-document contradictions detected across scanned evidence yet.');
  } else {
    for (const [idx, seq] of pack.crossExamScripts.entries()) {
      lines.push(
        `[${idx + 1}] (${seq.priority.toUpperCase()} · ${seq.crossSide ? 'CROSS-SIDE' : 'INTERNAL'}) ${seq.topic}`,
      );
      lines.push(`   Setup Q:    ${seq.setupQuestion}`);
      lines.push(`   Commit Q:   ${seq.commitQuestion}`);
      lines.push(`   Expected:   ${seq.expectedAnswer}`);
      lines.push(`   Confront:   ${seq.confrontScript}`);
      lines.push(`   Argument:   ${seq.closingSubmission}`);
    }
  }

  lines.push('', `PART III — VERIFIED AUTHORITY BENCH CARD (${pack.authorities.length})`);
  if (pack.authorities.length === 0) {
    lines.push('No verified authorities recorded in matter_citations.');
  } else {
    for (const a of pack.authorities) {
      lines.push(
        `- ${a.citation} (${a.pinpoints}) [${a.verificationDepth.toUpperCase()} | treatment: ${a.treatmentStatus}]${
          a.canliiUrl ? ` — ${a.canliiUrl}` : ''
        }${a.cautionNote ? ` | CAUTION: ${a.cautionNote}` : ''}`,
      );
    }
  }

  lines.push('', `PART IV — EXHIBIT INDEX (${pack.exhibits.length})`);
  for (const ex of pack.exhibits) {
    lines.push(
      `- ${ex.exhibitLabel}: ${ex.filename}${ex.pageCount ? ` (${ex.pageCount} pp)` : ''} · ${ex.sourceOrigin} · SHA-256 ${ex.sha256Short}${
        ex.hasPublicationBan ? ' [PUBLICATION BAN]' : ''
      }`,
    );
  }

  if (pack.missingExhibits.length > 0) {
    lines.push('', `PART V — MISSING REFERENCED EXHIBITS TO RESOLVE (${pack.missingExhibits.length})`);
    for (const gap of pack.missingExhibits) {
      lines.push(
        `- ${gap.refLabel}: referenced in ${gap.citedIn.map((c) => `${c.filename}${c.page ? ` p.${c.page}` : ''}`).join(', ')}`,
      );
    }
  }

  return lines;
}

export function exportHearingPrepDocx(pack: HearingPrepPack): Buffer {
  const subtitle = `${pack.courtName} | File No.: ${pack.courtFileNumber} | ${pack.jurisdictionName} | Time Budget: ${pack.timeBudgetMinutes} min | ${pack.disclaimer}`;
  const rows: string[][] = [];

  for (const sec of pack.oralOutline) {
    rows.push([
      `Part I.${sec.stepNumber}`,
      `${sec.title} (~${sec.allocatedMinutes} min)`,
      `${sec.objective} | ${sec.talkingPoints.join(' ; ')}`,
    ]);
  }
  for (const [idx, seq] of pack.crossExamScripts.entries()) {
    rows.push([
      `Cross-Exam #${idx + 1}`,
      `${seq.priority.toUpperCase()} (${seq.crossSide ? 'CROSS-SIDE' : 'INTERNAL'}): ${seq.topic}`,
      `Setup: ${seq.setupQuestion} | Commit: ${seq.commitQuestion} | Confront: ${seq.confrontScript} | Argue: ${seq.closingSubmission}`,
    ]);
  }
  for (const a of pack.authorities) {
    rows.push([
      'Authority',
      `${a.citation} (${a.pinpoints})`,
      `[${a.verificationDepth.toUpperCase()} · ${a.treatmentStatus}]${a.canliiUrl ? ` ${a.canliiUrl}` : ''}${a.cautionNote ? ` — ${a.cautionNote}` : ''}`,
    ]);
  }
  for (const ex of pack.exhibits) {
    rows.push([
      ex.exhibitLabel,
      ex.filename,
      `${ex.sourceOrigin}${ex.pageCount ? ` · ${ex.pageCount} pp` : ''} · SHA-256 ${ex.sha256Short}${ex.hasPublicationBan ? ' [PUBLICATION BAN]' : ''}`,
    ]);
  }
  for (const gap of pack.missingExhibits) {
    rows.push([
      'Missing Exhibit',
      gap.refLabel,
      `Referenced in: ${gap.citedIn.map((c) => `${c.filename}${c.page ? ` p.${c.page}` : ''}`).join(', ')}`,
    ]);
  }

  return buildSimpleDocxBuffer(
    `Hearing Prep & Cross-Examination Pack — ${pack.matterTitle}`,
    subtitle,
    ['Section / Tab', 'Topic / Citation', 'Script, Exhibit Pinpoints & Courtroom Notes'],
    rows,
  );
}

function pdfEscape(raw: string): string {
  return raw
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapTextLine(line: string, maxChars = 88): string[] {
  if (!line.trim()) return [''];
  const words = line.split(/\s+/);
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur += ` ${w}`;
    } else {
      out.push(cur);
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Deterministic pure-TypeScript multi-page printable PDF generator for Hearing Prep Bench Pack. */
export function exportHearingPrepPdf(pack: HearingPrepPack): Buffer {
  const wrapped: string[] = [];
  for (const raw of packToParagraphLines(pack)) {
    wrapped.push(...wrapTextLine(raw, 88));
  }

  const linesPerPage = 48;
  const pages: string[][] = [];
  for (let i = 0; i < wrapped.length; i += linesPerPage) {
    pages.push(wrapped.slice(i, i + linesPerPage));
  }
  if (pages.length === 0) pages.push(['Hearing Prep Pack']);

  const objs: string[] = [];
  const pageObjNums: number[] = [];
  for (let i = 0; i < pages.length; i++) {
    pageObjNums.push(5 + i * 2);
  }

  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  for (let p = 0; p < pages.length; p++) {
    const contentObjNum = 6 + p * 2;
    const pageLines = pages[p];
    const streamCmds: string[] = ['BT', '/F2 10 Tf', '54 756 Td'];
    streamCmds.push(
      `(${pdfEscapeWinAnsi(`${pack.matterTitle.slice(0, 60)} — Hearing Prep Pack  |  Page ${p + 1} of ${pages.length}`)}) Tj`,
    );
    streamCmds.push('/F1 9.5 Tf', '0 -20 Td');
    for (const ln of pageLines) {
      if (/^(PART\s+[IVX]+|HEARING PREP|\[\d+\])/.test(ln)) {
        streamCmds.push(`/F2 10 Tf (${pdfEscapeWinAnsi(ln)}) Tj /F1 9.5 Tf 0 -14 Td`);
      } else {
        streamCmds.push(`(${pdfEscapeWinAnsi(ln)}) Tj 0 -14 Td`);
      }
    }
    streamCmds.push('ET');
    const streamBody = streamCmds.join('\n');

    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjNum} 0 R >>`,
    );
    objs.push(`<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}\nendstream`);
  }

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
  let offset = chunks[0].length;
  const offsets: number[] = [0];

  for (let i = 0; i < objs.length; i++) {
    offsets.push(offset);
    const entry = Buffer.from(`${i + 1} 0 obj\n${objs[i]}\nendobj\n`, 'binary');
    chunks.push(entry);
    offset += entry.length;
  }

  const xrefStart = offset;
  const xrefLines = [`xref`, `0 ${objs.length + 1}`, `0000000000 65535 f `];
  for (let i = 1; i < offsets.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n `);
  }
  xrefLines.push(
    `trailer`,
    `<< /Size ${objs.length + 1} /Root 1 0 R >>`,
    `startxref`,
    String(xrefStart),
    `%%EOF`,
    ``,
  );
  chunks.push(Buffer.from(xrefLines.join('\n'), 'binary'));
  return Buffer.concat(chunks);
}

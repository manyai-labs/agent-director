import type {
  BundleMotionRecordResult,
  CourtDocumentSpecInput,
  JurisdictionFormSummary,
  MatterCitation,
  MatterEvidence,
  MatterFilingCheck,
  OfficialFormTemplate,
} from '../../../lib/legalApi';
import { filingCheckToCardBody, type FilingCheckCardBody } from '../../legal/FilingCheckCard';

export interface ParagraphDraft {
  key: string;
  heading: string;
  text: string;
  knowledgeBasis: 'personal' | 'info_and_belief' | 'submission';
}

export interface BundleTabDraft {
  key: string;
  kind: 'filing' | 'evidence';
  tabLabel: string;
  filingCheckId?: string;
  evidenceId?: string;
  exhibitLetter?: string;
  meta?: string;
}

export interface FormChoice {
  key: string;
  code: string;
  title: string;
  ruleRef?: string;
  documentType: string;
  isAffidavit: boolean;
}

let draftCounter = 1;
export const nextKey = (prefix: string) => `${prefix}-${draftCounter++}`;

export function inferDocTypeAndAffidavit(
  code: string,
  title: string,
): { documentType: string; isAffidavit: boolean } {
  const c = code.trim().toUpperCase();
  const t = title.trim().toLowerCase();
  if (
    c === '16B' ||
    c === '16B.1' ||
    c === '6B' ||
    c === '146A' ||
    c === '15' ||
    c === 'SIGNIFICATION' ||
    c === 'CERT-SVC' ||
    t.includes('service') ||
    t.includes('signification')
  ) {
    return { documentType: 'service_affidavit', isAffidavit: t.includes('affidavit') };
  }
  if (
    c === '4D' ||
    c === '14A' ||
    c === '80A' ||
    c === '109' ||
    c === '49' ||
    c === 'SERMENT' ||
    c === '28USC1746' ||
    t.includes('affidavit') ||
    t.includes('declaration') ||
    t.includes('serment')
  ) {
    return { documentType: 'affidavit', isAffidavit: true };
  }
  if (c === '37B' || c === '14C' || t.includes('confirmation')) {
    return { documentType: 'confirmation', isAffidavit: false };
  }
  if (c === '14B' || t.includes('procedural')) {
    return { documentType: 'procedural_motion', isAffidavit: false };
  }
  if (c === '33' || t.includes('response')) {
    return { documentType: 'application_response', isAffidavit: false };
  }
  if (c === '32' || c === '27' || t.includes('notice of application') || t === 'application') {
    return { documentType: 'notice_of_application', isAffidavit: false };
  }
  if (
    c === '37A' ||
    c === '14' ||
    c === '359' ||
    c === 'DEMANDE' ||
    c === 'FRCP-7B' ||
    t.includes('motion') ||
    t.includes('demande')
  ) {
    return { documentType: 'notice_of_motion', isAffidavit: false };
  }
  if (c.includes('MEMO') || t.includes('memorandum')) {
    return { documentType: 'memo_of_fact_and_law', isAffidavit: false };
  }
  return { documentType: 'factum', isAffidavit: false };
}

export function buildFormChoices(forms: JurisdictionFormSummary[] | undefined): FormChoice[] {
  const fallback: JurisdictionFormSummary[] = [
    { code: '37A', title: 'Notice of Motion' },
    { code: '4D', title: 'Affidavit' },
    { code: 'FACTUM', title: 'Factum / Brief' },
    { code: '16B', title: 'Certificate / Affidavit of Service' },
  ];
  const raw = forms?.length ? forms : fallback;
  const filtered = raw.filter(
    (f) =>
      !/^(4A|4B|4C|66|1|ENT[EÊ]TE-CS|ENDOS|FRCP-10)$/i.test(f.code.trim()) &&
      !/general heading|backsheet|ent[eê]te|endos|caption/i.test(f.title),
  );
  const source = filtered.length ? filtered : fallback;
  const seen = new Set<string>();
  const out: FormChoice[] = [];
  for (const f of source) {
    const dedupeKey = `${f.code.toUpperCase()}::${f.title.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const { documentType, isAffidavit } = inferDocTypeAndAffidavit(f.code, f.title);
    out.push({
      key: dedupeKey,
      code: f.code,
      title: f.title,
      ruleRef: f.ruleRef,
      documentType,
      isAffidavit,
    });
  }
  return out;
}

export function letterForIndex(idx: number): string {
  if (idx < 26) return String.fromCharCode(65 + idx);
  return `${String.fromCharCode(65 + Math.floor(idx / 26) - 1)}${String.fromCharCode(65 + (idx % 26))}`;
}

export function extractExhibitLetter(label: string | null | undefined, fallbackIdx: number): string {
  if (label) {
    const cleaned = label.replace(/^exhibit\s+/i, '').trim().toUpperCase().replace(/[^A-Z]/g, '');
    if (cleaned.length >= 1 && cleaned.length <= 2) return cleaned;
  }
  return letterForIndex(fallbackIdx);
}

export function splitPartyLines(raw: string): string[] {
  return raw
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function buildOfficialFormDefaults(
  form: OfficialFormTemplate,
  prev: Record<string, unknown>,
  ctx: { applicantsText: string; respondentsText: string; courtName: string; courtFileNumber: string },
): Record<string, unknown> {
  const apps = splitPartyLines(ctx.applicantsText).join(', ');
  const resps = splitPartyLines(ctx.respondentsText).join(', ');
  const today = new Date().toISOString().slice(0, 10);
  const next: Record<string, unknown> = { ...prev };
  for (const field of form.fields) {
    if (next[field.id] !== undefined && next[field.id] !== '') continue;
    if (field.defaultFromMatter === 'applicants' && apps) next[field.id] = apps;
    else if (field.defaultFromMatter === 'respondents' && resps) next[field.id] = resps;
    else if (field.defaultFromMatter === 'courtName' && ctx.courtName) next[field.id] = ctx.courtName;
    else if (field.defaultFromMatter === 'courtFileNumber' && ctx.courtFileNumber) {
      next[field.id] = ctx.courtFileNumber;
    } else if (field.defaultFromMatter === 'today') next[field.id] = today;
    else if (field.type === 'select' && field.options?.length) next[field.id] = field.options[0];
    else if (field.type === 'checkbox') next[field.id] = false;
  }
  return next;
}

export function buildSingleDocumentSpec(args: {
  jurisdiction: string;
  matterTitle: string;
  defaultCourtName: string;
  selectedForm: FormChoice;
  courtName: string;
  courtFileNumber: string;
  docTitle: string;
  applicants: string[];
  respondents: string[];
  paragraphs: {
    number: number;
    heading?: string;
    text: string;
    knowledgeBasis: 'personal' | 'info_and_belief' | 'submission';
  }[];
  evidence: MatterEvidence[];
  selectedExhibits: Record<string, { selected: boolean; letter: string; description: string }>;
  citations: MatterCitation[];
  selectedCitations: Record<string, { selected: boolean; pinpoint: string }>;
  juratMode: 'in_person' | 'remote';
  deponentName: string;
  aiUsed: boolean;
  redactPiiForFilingCopy: boolean;
}): CourtDocumentSpecInput {
  const chosenExhibits = args.evidence
    .filter((ev) => args.selectedExhibits[ev.id]?.selected)
    .map((ev, idx) => {
      const cfg = args.selectedExhibits[ev.id];
      return {
        evidenceId: ev.id,
        label: (cfg?.letter || extractExhibitLetter(ev.exhibitLabel, idx)).toUpperCase(),
        description: cfg?.description?.trim() || ev.filename || ev.relPath,
        relPath: ev.relPath,
        sha256: ev.sha256,
      };
    });

  const chosenCitations = args.citations
    .filter((c) => args.selectedCitations[c.id]?.selected)
    .map((c) => ({
      citationId: c.id,
      rawCitation: c.canonicalCitation || c.rawCitation,
      pinpoint: args.selectedCitations[c.id]?.pinpoint?.trim() || undefined,
    }));

  return {
    jurisdiction: args.jurisdiction,
    formCode: args.selectedForm.code,
    documentType: args.selectedForm.documentType,
    caption: {
      courtName: args.courtName.trim() || args.defaultCourtName,
      courtFileNumber: args.courtFileNumber.trim(),
      applicants: args.applicants,
      respondents: args.respondents,
      title: args.docTitle.trim() || `${args.selectedForm.title} — ${args.matterTitle}`,
    },
    paragraphs: args.paragraphs,
    exhibits: chosenExhibits,
    citations: chosenCitations,
    juratMode: args.selectedForm.isAffidavit ? args.juratMode : undefined,
    deponentName: args.selectedForm.isAffidavit
      ? args.deponentName.trim() || args.applicants[0]
      : undefined,
    aiUsed: args.aiUsed,
    redactPiiForFilingCopy: args.redactPiiForFilingCopy,
    dualCopy: args.redactPiiForFilingCopy,
  };
}

export function buildBundleResultCard(args: {
  matterId: string;
  jurisdiction: string;
  jurisdictionName: string;
  bundleTitle: string;
  res: BundleMotionRecordResult;
  check: MatterFilingCheck | null;
}): FilingCheckCardBody | null {
  const summary = args.res.totalPages
    ? `Assembled ${args.res.volumes?.length ?? 1} volume(s) · ${args.res.totalPages} total pages · ${args.res.bookmarks?.length ?? 0} PDF bookmarks.`
    : undefined;
  if (args.check) {
    return filingCheckToCardBody(args.check, {
      documentTitle: args.bundleTitle,
      jurisdictionName: args.jurisdictionName,
      summary,
    });
  }
  if (!args.res.filingCheckId) return null;
  const rawVal = (args.res.validation ?? {}) as Record<string, unknown>;
  const verdict =
    rawVal.verdict === 'pass' || rawVal.verdict === 'warn' || rawVal.verdict === 'block'
      ? rawVal.verdict
      : 'warn';
  return {
    card: 'filing_check',
    checkId: args.res.filingCheckId,
    matterId: args.matterId,
    jurisdiction: args.jurisdiction,
    jurisdictionName: args.jurisdictionName,
    formCode: 'MOTION_RECORD',
    documentTitle: args.bundleTitle,
    verdict,
    checks: [],
    hasDocx: false,
    hasFilingPdf: true,
    hasServicePdf: false,
    attestedByUserAt: null,
    summary,
  };
}

export function parseMarkdownDraftToParagraphs(
  markdown: string,
  defaultBasis: ParagraphDraft['knowledgeBasis'],
): ParagraphDraft[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out: ParagraphDraft[] = [];
  let currentHeading = '';
  let buf: string[] = [];

  const flush = () => {
    const text = buf.join(' ').replace(/\s+/g, ' ').trim();
    buf = [];
    if (!text) return;
    out.push({
      key: nextKey('p'),
      heading: currentHeading,
      text,
      knowledgeBasis: defaultBasis,
    });
    currentHeading = '';
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (/^#{1,4}\s+/.test(line)) {
      flush();
      currentHeading = line.replace(/^#{1,4}\s+/, '').trim().slice(0, 120);
      continue;
    }
    if (/^(---|\*\*\*|___)$/.test(line)) {
      flush();
      continue;
    }
    const cleaned = line.replace(/^\d+\.\s+/, '').replace(/^[-*]\s+/, '').trim();
    if (cleaned) buf.push(cleaned);
  }
  flush();
  return out;
}

export function autoFillInspectedFormFields(
  fields: { id: string; label: string; type: string; currentValue?: string }[],
  ctx: {
    courtName: string;
    courtFileNumber: string;
    applicantsText: string;
    respondentsText: string;
    deponentName: string;
  },
): Record<string, unknown> {
  const apps = splitPartyLines(ctx.applicantsText).join(', ');
  const resps = splitPartyLines(ctx.respondentsText).join(', ');
  const today = new Date().toISOString().slice(0, 10);
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.type === 'checkbox') {
      out[f.id] = f.currentValue === 'Yes';
      continue;
    }
    if (f.currentValue) {
      out[f.id] = f.currentValue;
      continue;
    }
    const hay = `${f.id} ${f.label}`.toLowerCase();
    if (/file.?no|file.?num|docket|case.?no|court.?file/.test(hay) && ctx.courtFileNumber) {
      out[f.id] = ctx.courtFileNumber;
    } else if (/court.?name|tribunal/.test(hay) && ctx.courtName) {
      out[f.id] = ctx.courtName;
    } else if (/applicant|plaintiff|claimant|moving|appellant|petitioner|tenant/.test(hay) && apps) {
      out[f.id] = apps;
    } else if (/respondent|defendant|opposing|landlord|accused/.test(hay) && resps) {
      out[f.id] = resps;
    } else if (/deponent|affiant|declarant/.test(hay) && (ctx.deponentName || apps)) {
      out[f.id] = ctx.deponentName || apps;
    } else if (/date/.test(hay) && !/birth|dob|marriage|incident/.test(hay)) {
      out[f.id] = today;
    } else {
      out[f.id] = '';
    }
  }
  return out;
}

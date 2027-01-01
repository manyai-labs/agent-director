import { listMatterCitations } from './citation-gate.js';
import { listMatterDisclosureMounts } from './disclosure-mounts.js';
import { loadEvidenceQuarantineReport } from './hostile-defense.js';
import {
  getMatter,
  getUserLegalProfile,
  isRestrictedDiscoveryOrigin,
  listMatterDeadlines,
  listMatterEvidence,
  listMatterFilingChecks,
  listMatterParties,
  updateMatter,
} from './matters.js';
import { getJurisdictionRulepack, listJurisdictionRulepacks } from './rulepacks.js';
import type { LegalWorkspaceMode, Matter } from '../types.js';

/**
 * State-Aware Interactive Step-by-Step Legal Case Coach (`case-guide.ts`).
 *
 * Computes real-time procedural guidance across all 7 rulepacks (`ca-on-scj-civil`,
 * `ca-on-scj-family`, `ca-fc`, `ca-bc-sc`, `ca-ab-kb`, `ca-qc-cs`, `us-fed-frcp`)
 * for both Self-Represented Litigants (plain-English coach + UPL boundary + glossary)
 * and Licensed Counsel (rapid compliance & filing gate tracker).
 */

export type ProceedingTrack =
  | 'bring_motion'
  | 'respond_motion'
  | 'start_claim'
  | 'judicial_review'
  | 'general_filing';

export type CaseGuideStepStatus = 'done' | 'in_progress' | 'attention' | 'blocked' | 'todo';

export type CaseGuideActionKind =
  | 'upload_evidence'
  | 'open_evidence'
  | 'open_deadlines'
  | 'open_citations'
  | 'open_builder'
  | 'open_bundle'
  | 'open_portal'
  | 'coach_chat';

export interface CaseGuideStep {
  id: string;
  order: number;
  title: string;
  shortTitle: string;
  status: CaseGuideStepStatus;
  scope: 'in_app' | 'hybrid' | 'off_app';
  manualCheckable: boolean;
  manualDone: boolean;
  ruleRef: string;
  summary: string;
  whyItMatters: string;
  whatToDo: string[];
  liveNotes: string[];
  primaryAction: {
    kind: CaseGuideActionKind;
    label: string;
    url?: string;
  };
  coachPrompt: string;
}

export interface CaseGuideGlossaryItem {
  term: string;
  plainEnglish: string;
}

export interface CaseGuideResponse {
  matterId: string;
  matterTitle: string;
  jurisdiction: string;
  jurisdictionName: string;
  courtName: string;
  rulesCitation: string;
  portalName: string;
  portalUrl: string | null;
  workspaceMode: LegalWorkspaceMode;
  proceedingTrack: ProceedingTrack;
  proceedingTrackLabel: string;
  availableTracks: { id: ProceedingTrack; label: string; description: string }[];
  completedCount: number;
  totalCount: number;
  percentComplete: number;
  nextStepId: string | null;
  manualSteps: Record<string, boolean>;
  metrics: {
    partyCount: number;
    evidenceCount: number;
    unOcrPdfCount: number;
    unscreenedRestrictedCount: number;
    deadlineCount: number;
    urgentDeadlineCount: number;
    citationCount: number;
    metadataOnlyCitationCount: number;
    blockedCitationCount: number;
    filingCount: number;
    blockedFilingCount: number;
    attestedFilingCount: number;
  };
  steps: CaseGuideStep[];
  glossary: CaseGuideGlossaryItem[];
}

export const PROCEEDING_TRACKS: { id: ProceedingTrack; label: string; description: string }[] = [
  {
    id: 'bring_motion',
    label: 'Bring a Motion / Application',
    description: 'Ask the court for an order (e.g., set aside injunction, interim relief, disclosure, procedural order).',
  },
  {
    id: 'respond_motion',
    label: 'Respond to an Opposing Motion',
    description: 'Answer a motion or application served on you by the other side before the responding deadline.',
  },
  {
    id: 'start_claim',
    label: 'Start a Claim / Originating Process',
    description: 'Prepare an initial claim, application, or pleading and check strict statutory limitation periods.',
  },
  {
    id: 'judicial_review',
    label: 'Judicial Review (Administrative Decision)',
    description: 'Challenge a tribunal, board, or government decision (strict short filing window, e.g., 30 days in Federal Court).',
  },
  {
    id: 'general_filing',
    label: 'General Court Filing & Record Assembly',
    description: 'Organize evidence, verify authorities, assemble a PDF/A filing or record, and prepare for service.',
  },
];

const VALID_TRACKS = new Set<ProceedingTrack>(PROCEEDING_TRACKS.map((t) => t.id));

export const LEGAL_GLOSSARY: CaseGuideGlossaryItem[] = [
  {
    term: 'Affidavit',
    plainEnglish: 'A written statement of facts that you swear or affirm is true in front of a commissioner of oaths or notary. Stick strictly to facts you personally saw, heard, or did — never argue the law inside an affidavit.',
  },
  {
    term: 'Deponent',
    plainEnglish: 'The person who signs and swears/affirms the affidavit.',
  },
  {
    term: 'Jurat',
    plainEnglish: 'The signature block at the end of an affidavit recording where, when, and before which commissioner/notary you swore or affirmed the statement.',
  },
  {
    term: 'Exhibit',
    plainEnglish: 'A supporting document (letter, contract, email, bank statement, court order) attached to an affidavit and labelled Exhibit "A", "B", "C", with a signed exhibit stamp/cover sheet.',
  },
  {
    term: 'Factum / Memorandum of Fact and Law',
    plainEnglish: 'Your written legal argument explaining the facts (citing affidavit paragraphs), the legal issues, the verified case law & statutes, and the exact order you are asking the judge to make.',
  },
  {
    term: 'Motion Record',
    plainEnglish: 'A single indexed PDF/A binder containing your Notice of Motion, Affidavits, Exhibits, and supporting orders with a clickable Table of Contents and PDF bookmarks.',
  },
  {
    term: 'Service & Affidavit of Service',
    plainEnglish: 'Officially delivering your court documents to the other party according to the court rules, then filing sworn proof (e.g., Form 16B or Form 6B) showing how and when they were delivered.',
  },
  {
    term: 'Deemed Undertaking (Rule 30.1)',
    plainEnglish: 'Evidence produced by the opposing party in discovery may ONLY be used for this specific lawsuit — never shared publicly or reused in unrelated matters.',
  },
  {
    term: 'PDF/A-2b',
    plainEnglish: 'An archival, searchable PDF format with embedded fonts and bookmarks that Canadian and US e-filing portals accept without formatting corruption.',
  },
];

interface JurisdictionGuideProfile {
  portalName: string;
  portalUrl: string | null;
  rulesCitation: string;
  motionForms: string;
  responseForms: string;
  commissioningRule: string;
  serviceRule: string;
  filingRule: string;
  aiCertificateRule: string;
  dualCopyNote: string | null;
}

const JURISDICTION_PROFILES: Record<string, JurisdictionGuideProfile> = {
  'ca-on-scj-civil': {
    portalName: 'Justice Services Online (JSO) & Case Center',
    portalUrl: 'https://www.ontario.ca/page/file-civil-court-documents-online',
    rulesCitation: 'Ontario Rules of Civil Procedure (R.R.O. 1990, Reg. 194)',
    motionForms: 'Form 37A (Notice of Motion), Form 4D (Affidavit), Motion Record, Factum + Schedules A & B, and Form 37B (Confirmation of Motion).',
    responseForms: 'Responding Motion Record (Form 4D Affidavit + Exhibits), Responding Factum + Schedules A & B, and Form 37B Confirmation.',
    commissioningRule: 'Swear/affirm each Form 4D Affidavit and have the commissioner endorse every Exhibit A/B/C cover sheet (in person or via O. Reg. 431/20 remote commissioning).',
    serviceRule: 'Serve the Motion Record at least 7 days before the hearing (R. 37.07(6)) and complete Form 16B (Affidavit of Service) or Form 16B.1 (Lawyer Certificate of Service).',
    filingRule: 'Upload searchable PDF/A files to Justice Services Online (JSO) and Case Center (upload Word .docx for factums too), and file Form 37B Confirmation before 2:00 p.m., 5 days before the motion (R. 37.10.1).',
    aiCertificateRule: 'Ontario Rule 4.06.1(2.1)–(2.2) / O. Reg. 275/26 requires certifying the authenticity of every authority and verbatim quotation (applies to both lawyers and self-represented parties).',
    dualCopyNote: null,
  },
  'ca-on-scj-family': {
    portalName: 'Justice Services Online — Family Submissions',
    portalUrl: 'https://www.ontario.ca/page/file-family-court-documents-online',
    rulesCitation: 'Ontario Family Law Rules (O. Reg. 114/99)',
    motionForms: 'Form 14 (Notice of Motion) or Form 14B (Procedural/Consent Motion), Form 14A (Affidavit — General), Financial Statement if applicable, and Form 14C (Confirmation).',
    responseForms: 'Responding Form 14A Affidavit (serve at least 4 business days before hearing) and Form 14C Confirmation.',
    commissioningRule: 'Swear/affirm Form 14A Affidavit and have the commissioner sign every exhibit endorsement (in person or O. Reg. 431/20 remote commissioning).',
    serviceRule: 'CRITICAL (Family Law Rule 6): For special service, you CANNOT personally hand documents to the other party — use an adult (18+) non-party or process server, then have them swear Form 6B (Affidavit of Service).',
    filingRule: 'Upload ONLY the permanently redacted FILING_COPY via JSO Family Submissions (keep unredacted SERVICE_COPY for service/judge) and file Form 14C Confirmation before 2:00 p.m., 3 business days before the motion.',
    aiCertificateRule: 'Ontario O. Reg. 275/26 authenticity mandate + Family Law Rule 1.2(1) mandatory dual-copy PII redaction (SIN, bank/credit accounts, protected minor names).',
    dualCopyNote: 'Mandatory Dual-Copy Redaction (Rule 1.2(1)): Serve SERVICE_COPY, file permanently text-stripped FILING_COPY.',
  },
  'ca-fc': {
    portalName: 'Federal Court E-Filing Portal',
    portalUrl: 'https://www.fct-cf.gc.ca/en/pages/online-access/e-filing',
    rulesCitation: 'Federal Courts Rules (SOR/98-106)',
    motionForms: 'Form 359 (Notice of Motion), Form 80A (Affidavit), Written Representations / Memorandum of Fact and Law (<=30 lines/page, >=12pt Times New Roman / Arial / Tahoma), and Motion Record.',
    responseForms: 'Responding Motion Record (Form 80A Affidavit + Written Representations) served within Rule 365 timelines.',
    commissioningRule: 'Swear/affirm Form 80A Affidavit before a commissioner/notary and ensure every exhibit cover sheet is properly endorsed.',
    serviceRule: 'Serve according to Federal Courts Rules Part 4 and file Form 146A (Affidavit of Service) or Solicitor Certificate of Service.',
    filingRule: 'Submit searchable PDF/A with Level-1 bookmarks via the Federal Court E-Filing Portal and include the mandatory first-paragraph AI Declaration (May 7, 2024 Notice) if AI assisted with content.',
    aiCertificateRule: 'Federal Court Notice to the Parties and the Profession (May 7, 2024): mandatory first-paragraph AI Declaration + human verification of every authority.',
    dualCopyNote: null,
  },
  'ca-bc-sc': {
    portalName: 'BC Court Services Online (CSO)',
    portalUrl: 'https://justice.gov.bc.ca/cso/index.do',
    rulesCitation: 'BC Supreme Court Civil Rules (B.C. Reg. 168/2009)',
    motionForms: 'Form 32 (Notice of Application — max 10 pages under R. 8-1), Form 109 (Affidavit), and Application Record (indexed binder).',
    responseForms: 'Form 33 (Application Response — max 10 pages, served within 5 business days for standard / 8 business days for summary applications) and responding Form 109 Affidavit.',
    commissioningRule: 'Swear/affirm Form 109 Affidavit in person or via BC R. 22-2(6.1) remote video commissioning, with commissioner initials/stamps on every exhibit.',
    serviceRule: 'Serve Notice of Application & supporting affidavits at least 8 business days before the hearing (12 business days for summary trial/judgment) and prepare Form 15 (Affidavit of Personal Service) / Proof of Service.',
    filingRule: 'File via Court Services Online (CSO) and provide the Application Record to the registry by 4:00 p.m. on the business day that is 1 full business day before the hearing (R. 8-1(15)).',
    aiCertificateRule: 'BC Supreme Court Practice Direction PD-61: every authority and quotation must be independently verified against official sources (CanLII / court judgments).',
    dualCopyNote: null,
  },
  'ca-ab-kb': {
    portalName: "Alberta Court of King's Bench E-Filing",
    portalUrl: 'https://www.albertacourts.ca/kb/resources/filing-digital-service',
    rulesCitation: 'Alberta Rules of Court (Alta Reg 124/2010)',
    motionForms: 'Form 27 (Application), Form 49 (Affidavit), and Brief / Written Argument (<=10 pages for regular chambers; observe Special Chambers page caps).',
    responseForms: 'Responding Form 49 Affidavit and Responding Brief served within Alberta Rules of Court Rule 6.3 / Chambers Practice Note timelines.',
    commissioningRule: 'Swear/affirm Form 49 Affidavit before a Commissioner for Oaths / Notary Public in Alberta (or remote video commissioning per Law Society of Alberta guidelines) and endorse all exhibits.',
    serviceRule: 'Serve Application & supporting Affidavits at least 5 days before regular chambers (Rule 6.3(3)) and prepare an Affidavit of Service.',
    filingRule: "Submit bookmarked, hyperlinked PDF/A via Alberta Court of King's Bench Digital Filing Service under Civil Practice Note 2.",
    aiCertificateRule: 'Alberta Courts Notice on Artificial Intelligence (Oct 2023): strict human verification of all authorities, citations, and quotations against official reports/CanLII.',
    dualCopyNote: null,
  },
  'ca-qc-cs': {
    portalName: 'Greffe numérique judiciaire du Québec (GNJQ)',
    portalUrl: 'https://www.quebec.ca/justice-et-etat-civil/systeme-judiciaire/greffe-numerique-judiciaire-quebec',
    rulesCitation: 'Code de procédure civile du Québec (C.p.c., RLRQ c. C-25.01)',
    motionForms: 'Demande en cours d’instance (art. 101 C.p.c.), Déclaration sous serment (art. 105 C.p.c.), Inventaire des pièces (P-1, P-2 / D-1, D-2), et Plan d’argumentation.',
    responseForms: 'Contestation / Déclaration sous serment en réponse, Inventaire des pièces de la défense (D-1, D-2), et Plan d’argumentation.',
    commissioningRule: 'Assermentez la Déclaration sous serment devant un commissaire à l’assermentation ou notaire (en personne ou à distance selon les directives de la Cour supérieure).',
    serviceRule: 'Notifiez la demande et les pièces à la partie adverse (notification par huissier ou moyen autorisé, art. 109–140 C.p.c.) et conservez la preuve de notification.',
    filingRule: 'Déposez les fichiers PDF/A consultables avec signets via le Greffe numérique judiciaire du Québec (GNJQ) en respectant la numérotation des pièces (P-/D-) et le préavis minimal.',
    aiCertificateRule: 'Directives de la Cour supérieure du Québec & Loi 25 : vérification humaine intégrale de la jurisprudence/législation et évaluation des facteurs relatifs à la vie privée (ÉFVP) avant tout traitement infonuagique.',
    dualCopyNote: null,
  },
  'us-fed-frcp': {
    portalName: 'US Federal Court PACER / CM/ECF',
    portalUrl: 'https://pacer.uscourts.gov/',
    rulesCitation: 'Federal Rules of Civil Procedure (FRCP) & Local District Rules',
    motionForms: 'FRCP Rule 7(b) Motion, Memorandum of Law / Supporting Brief, 28 U.S.C. § 1746 Unsworn Declaration under Penalty of Perjury (no notary required!), Proposed Order, and Certificate of Service.',
    responseForms: 'Opposition Brief / Memorandum of Law, Opposing 28 U.S.C. § 1746 Declaration + Exhibits, and Certificate of Service.',
    commissioningRule: 'In US Federal Court, 28 U.S.C. § 1746 allows an unsworn Declaration signed "under penalty of perjury" without a notary (check local rules if an affidavit is specifically required).',
    serviceRule: 'Check Local Rule meet-and-confer requirements (e.g., L.R. 7-3 / 37) BEFORE filing, serve via CM/ECF or FRCP Rule 5(b) for pro se parties, and attach a signed Certificate of Service.',
    filingRule: 'Verify FRCP Rule 5.2 redactions (SSN last 4 digits, DOB year only, minor initials, financial account last 4 digits), then upload PDF/A (<35 MB/file) via CM/ECF or the pro se clerk intake desk.',
    aiCertificateRule: 'FRCP Rule 11(b) reasonable inquiry duty + District Standing Orders on Generative AI: verify every case, quote, and pinpoint citation independently.',
    dualCopyNote: null,
  },
  'ca-criminal': {
    portalName: 'Ontario SCJ Case Center (Criminal) / Court Registry',
    portalUrl: 'https://www.ontariocourts.ca/scj/practice/provincial-practice-directions/criminal/',
    rulesCitation: 'Criminal Code (R.S.C. 1985, c. C-46) & Criminal Proceedings Rules (SI/2012-7)',
    motionForms: 'Form 1 Notice of Charter / Pre-Trial Application, Application Record, Factum (<=30 pp), and Proof of Service on Crown & Attorneys General.',
    responseForms: 'Responding Application Record & Factum (Crown response due >=10 days before hearing per CPR r. 27.05(4)).',
    commissioningRule: 'Avoid swearing an unnecessary accused affidavit to protect the right against self-incrimination; where a third-party/counsel affidavit is needed, swear before a Commissioner or Notary (O. Reg. 431/20 supported).',
    serviceRule: 'Serve Crown Attorney at least 30 days before Charter hearing (CPR r. 27.04) and serve Attorneys General of Canada & Ontario >=15 days prior if challenging statutory constitutionality (CJA s. 109).',
    filingRule: 'Keep matter on strict_local privacy tier, tag all Stinchcombe materials as crown_disclosure, and permanently burn-in redact complainant/witness/youth identifiers covered by Criminal Code ss. 486.4/517/539 or YCJA s. 110.',
    aiCertificateRule: 'Verify every Charter & criminal authority directly on CanLII before filing; zero unverified quotations or cloud disclosure leaks.',
    dualCopyNote: 'Mandatory Publication-Ban & Disclosure Protection: permanently redact protected identifiers in public FILING_COPY.',
  },
  'ca-on-small-claims': {
    portalName: 'Small Claims Court Submissions Online (JSO)',
    portalUrl: 'https://www.ontario.ca/page/file-small-claims-court-documents-online',
    rulesCitation: 'Rules of the Small Claims Court (O. Reg. 258/98)',
    motionForms: "Form 7A (Plaintiff's Claim), Form 15A (Notice of Motion and Supporting Affidavit), and Form 8A (Affidavit of Service).",
    responseForms: 'Form 9A (Defence — due 20 calendar days after service of Form 7A), Form 10A (Defendant’s Claim), and Form 8A (Affidavit of Service).',
    commissioningRule: 'Have Form 15A (Supporting Affidavit) and Form 8A (Affidavit of Service) sworn/affirmed before a Commissioner of Oaths (often available at the Small Claims Court clerk counter or remotely under O. Reg. 431/20).',
    serviceRule: 'Serve Form 15A at least 7 days before the motion hearing (SCR r. 15.01(3)) and serve any trial documents not attached to pleadings at least 30 days before trial (r. 18.02).',
    filingRule: 'Upload searchable PDFs (<=30 MB) via Small Claims Court Submissions Online with SINs and full bank/card numbers stripped; file Form 15A + Form 8A at least 3 days before the motion.',
    aiCertificateRule: 'Check monetary jurisdiction cap and the 2-year Ontario Limitations Act, 2002 deadline; verify every cited case on CanLII.',
    dualCopyNote: null,
  },
  'ca-on-tribunals': {
    portalName: 'Tribunals Ontario Portal (TOP)',
    portalUrl: 'https://tribunalsontario.ca/en/tribunals-ontario-portal/',
    rulesCitation: 'Residential Tenancies Act, 2006 / Human Rights Code / SPPA',
    motionForms: 'LTB Forms (L1/L2/T2/T6) or HRTO Form 1 (1-year limit), Witness Statements, Chronological Evidence Package, and Certificate of Service.',
    responseForms: 'HRTO Form 2 Response (due 35 days from Tribunal delivery) or LTB Reply Evidence (due 5 days before hearing).',
    commissioningRule: 'LTB and HRTO generally accept signed Witness Statements and Certificates of Service without notarization; bring original receipts/photos/lease to the hearing.',
    serviceRule: 'LTB: serve opposing party AND upload evidence >=7 calendar days before hearing (Rule 19.2). HRTO: exchange document list, copies, and witness statements >=45 days before hearing (Rules 16–17).',
    filingRule: 'Upload searchable, indexed PDFs (<=25 MB/file) to the Tribunals Ontario Portal with SIN, OHIP, and bank account numbers permanently redacted.',
    aiCertificateRule: 'Verify all LTB/HRTO CanLII decisions and check strict 1-year limitation deadlines (HRTO s. 34 & LTB T2/T6).',
    dualCopyNote: null,
  },
};

function normalizeTrack(raw: unknown): ProceedingTrack {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_TRACKS.has(s as ProceedingTrack) ? (s as ProceedingTrack) : 'bring_motion';
}

function readManualSteps(matter: Matter): Record<string, boolean> {
  const raw = (matter.metadata as Record<string, unknown> | undefined)?.guideManualDone;
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export function buildMatterCaseGuide(
  userId: string,
  matterId: string,
  trackOverride?: string,
): CaseGuideResponse | null {
  const matter = getMatter(userId, matterId);
  if (!matter) return null;

  const profile = getUserLegalProfile(userId);
  const workspaceMode: LegalWorkspaceMode = profile.workspaceMode ?? matter.workspaceMode ?? 'lawyer';
  const isSrl = workspaceMode === 'srl';

  const savedTrack = normalizeTrack((matter.metadata as Record<string, unknown> | undefined)?.proceedingTrack);
  const proceedingTrack: ProceedingTrack = trackOverride ? normalizeTrack(trackOverride) : savedTrack;
  const trackMeta = PROCEEDING_TRACKS.find((t) => t.id === proceedingTrack) ?? PROCEEDING_TRACKS[0];

  const rulepack =
    getJurisdictionRulepack(matter.jurisdiction) ??
    listJurisdictionRulepacks()[0] ??
    null;
  const jurProfile =
    JURISDICTION_PROFILES[matter.jurisdiction] ?? JURISDICTION_PROFILES['ca-on-scj-civil'];

  const parties = listMatterParties(userId, matter.id);
  const evidence = listMatterEvidence(userId, matter.id);
  const mounts = listMatterDisclosureMounts(userId, matter.id);
  const deadlines = listMatterDeadlines(userId, matter.id);
  const citations = listMatterCitations(matter.id);
  const filings = listMatterFilingChecks(userId, matter.id);
  const manualDone = readManualSteps(matter);

  const nowMs = Date.now();
  const unOcrPdfs = evidence.filter(
    (e) =>
      (e.mimeType.toLowerCase() === 'application/pdf' || /\.pdf$/i.test(e.relPath)) &&
      !e.ocrTextPath,
  );
  const unscreenedRestricted = evidence.filter(
    (e) => isRestrictedDiscoveryOrigin(e.sourceOrigin) && !loadEvidenceQuarantineReport(matter.id, e.id),
  );
  const urgentDeadlines = deadlines.filter(
    (d) => d.status !== 'completed' && d.dueAt - nowMs <= 5 * 86_400_000,
  );
  const metadataOnlyCites = citations.filter((c) => c.verificationDepth === 'metadata_only');
  const blockedCites = citations.filter(
    (c) => c.verificationDepth === 'unverified' || c.treatmentStatus === 'overturned',
  );
  const blockedFilings = filings.filter((f) => f.verdict === 'block');
  const attestedFilings = filings.filter((f) => f.verdict !== 'block' && f.attestedByUserAt !== null);
  const latestFiling = filings[0] ?? null;

  const isQcCloudMissingPia =
    matter.jurisdiction === 'ca-qc-cs' &&
    matter.privacyTier !== 'strict_local' &&
    !matter.qcLaw25PiaAttestedAt;

  // Step 1: Matter Setup, Parties & Conflict / Privilege Gate
  const step1Notes: string[] = [];
  let step1Status: CaseGuideStepStatus = 'done';
  if (parties.length < 2) {
    step1Status = 'in_progress';
    step1Notes.push(`Add all parties (currently ${parties.length} recorded — need Applicant/Plaintiff & Respondent/Defendant for court captions).`);
  }
  if (!matter.courtFileNumber) {
    if (step1Status === 'done') step1Status = 'in_progress';
    step1Notes.push('Court file number is blank (fine if you are issuing a brand-new claim; add it once assigned).');
  }
  if (matter.conflictStatus === 'conflict_detected') {
    step1Status = 'blocked';
    step1Notes.push('Potential party conflict flagged — review before proceeding.');
  } else if (!isSrl && matter.conflictStatus === 'unchecked') {
    if (step1Status === 'done') step1Status = 'attention';
    step1Notes.push('Lawyer Mode: run a conflict check against existing matters.');
  }
  if (isQcCloudMissingPia) {
    step1Status = 'blocked';
    step1Notes.push('Quebec Law 25 PIA attestation is required before using cloud models (or switch to Strict Local).');
  }
  if (step1Notes.length === 0) {
    step1Notes.push(`${parties.length} parties recorded · Privacy tier: ${matter.privacyTier === 'strict_local' ? 'Strict Local' : matter.privacyTier}.`);
  }

  // Step 2: Upload, OCR & Screen Evidence
  const step2Notes: string[] = [];
  let step2Status: CaseGuideStepStatus = evidence.length > 0 || mounts.length > 0 ? 'done' : 'todo';
  if (evidence.length === 0 && mounts.length === 0) {
    step2Notes.push('No documents uploaded or linked yet. Upload exhibits (up to 500 MB) or link a read-only local disclosure folder.');
  } else {
    if (evidence.length > 0) {
      step2Notes.push(`${evidence.length} immutable exhibit${evidence.length === 1 ? '' : 's'} locked (0444 + SHA-256).`);
    }
    if (mounts.length > 0) {
      const mountFiles = mounts.reduce((acc, m) => acc + m.fileCount, 0);
      step2Notes.push(`${mounts.length} read-only disclosure folder${mounts.length === 1 ? '' : 's'} linked (${mountFiles.toLocaleString()} files).`);
    }
  }
  if (unOcrPdfs.length > 0) {
    step2Status = 'attention';
    step2Notes.push(`${unOcrPdfs.length} PDF exhibit${unOcrPdfs.length === 1 ? '' : 's'} need OCR / text extraction so the bots and search tools can read every page.`);
  }
  if (unscreenedRestricted.length > 0) {
    step2Status = 'attention';
    step2Notes.push(`${unscreenedRestricted.length} opposing-party / Crown document${unscreenedRestricted.length === 1 ? '' : 's'} should be screened via Quarantine Check.`);
  }

  // Step 3: Deadlines & Limitation Warnings
  const step3Notes: string[] = [];
  let step3Status: CaseGuideStepStatus = deadlines.length > 0 ? 'done' : 'todo';
  if (deadlines.length === 0) {
    step3Notes.push('No court deadlines logged yet. Enter your hearing or service date in the Deadline Calculator.');
  } else {
    step3Notes.push(`${deadlines.length} deadline${deadlines.length === 1 ? '' : 's'} tracked.`);
  }
  if (urgentDeadlines.length > 0) {
    step3Status = 'attention';
    step3Notes.push(`${urgentDeadlines.length} deadline${urgentDeadlines.length === 1 ? ' is' : 's are'} overdue or due within 5 days!`);
  }

  // Step 4: Research & Verify Authorities on CanLII
  const step4Notes: string[] = [];
  let step4Status: CaseGuideStepStatus = citations.length > 0 ? 'done' : 'todo';
  if (citations.length === 0) {
    step4Notes.push('No verified authorities logged yet. Ask CanLII Researcher to find & note up cases for your issues.');
  } else {
    step4Notes.push(`${citations.length} authority record${citations.length === 1 ? '' : 's'} logged.`);
  }
  if (blockedCites.length > 0) {
    step4Status = 'blocked';
    step4Notes.push(`${blockedCites.length} citation${blockedCites.length === 1 ? ' is' : 's are'} UNVERIFIED or OVERTURNED — remove or replace before filing.`);
  } else if (metadataOnlyCites.length > 0) {
    step4Status = 'attention';
    step4Notes.push(`${metadataOnlyCites.length} authority record${metadataOnlyCites.length === 1 ? ' is' : 's are'} METADATA_ONLY (e.g., ONSC/ONCJ) — upload the official CanLII PDF before quoting verbatim.`);
  }

  // Step 5: Draft & Assemble Court Documents / Motion Record
  const step5Notes: string[] = [];
  const step5Status: CaseGuideStepStatus = filings.length > 0 ? 'done' : 'todo';
  if (filings.length === 0) {
    step5Notes.push('No court documents assembled yet. Draft facts/arguments with the legal team, then assemble PDF/A + DOCX.');
  } else {
    step5Notes.push(`${filings.length} filing package${filings.length === 1 ? '' : 's'} assembled (latest: Form ${latestFiling?.formCode ?? 'DOC'}).`);
  }

  // Step 6: Run Pre-Filing Compliance Audit & Visual Inspection
  const step6Notes: string[] = [];
  let step6Status: CaseGuideStepStatus = 'todo';
  if (filings.length === 0) {
    step6Notes.push('Assemble a draft first to run the 3-layer pre-filing validator and visual page preview.');
  } else if (blockedFilings.length > 0 && latestFiling?.verdict === 'block') {
    step6Status = 'blocked';
    step6Notes.push(`Latest filing (Form ${latestFiling.formCode}) has BLOCK issues that must be fixed before export.`);
  } else if (latestFiling?.verdict === 'warn') {
    step6Status = 'attention';
    step6Notes.push(`Latest filing passed hard checks with warnings — inspect each page visually and review all warnings.`);
  } else {
    step6Status = 'done';
    step6Notes.push(`Latest filing (Form ${latestFiling?.formCode}) passed pre-filing compliance checks.`);
  }
  if (jurProfile.dualCopyNote) {
    step6Notes.push(jurProfile.dualCopyNote);
  }

  // Step 7: Human Verification & Authenticity Attestation
  const step7Notes: string[] = [];
  const step7Status: CaseGuideStepStatus =
    attestedFilings.length > 0 ? 'done' : filings.length > 0 ? 'attention' : 'todo';
  if (attestedFilings.length > 0) {
    step7Notes.push(`${attestedFilings.length} filing${attestedFilings.length === 1 ? '' : 's'} attested and unlocked for download.`);
  } else if (filings.length > 0) {
    step7Notes.push('Export stays locked until you inspect every page, verify citations/facts, and sign the human attestation.');
  } else {
    step7Notes.push('Once your document passes validation, you will review it line-by-line and sign the attestation to unlock export.');
  }

  // Step 8: Off-App Real-World Execution (Commission/Swear, Serve & E-File)
  const offAppAllDone = Boolean(manualDone.commission && manualDone.serve && manualDone.file_portal);
  const offAppSomeDone = Boolean(manualDone.commission || manualDone.serve || manualDone.file_portal);
  const step8Status: CaseGuideStepStatus = offAppAllDone
    ? 'done'
    : offAppSomeDone
      ? 'in_progress'
      : attestedFilings.length > 0
        ? 'attention'
        : 'todo';
  const step8Notes: string[] = [
    `${manualDone.commission ? '✓' : '○'} Commission / swear affidavit & exhibit cover sheets`,
    `${manualDone.serve ? '✓' : '○'} Serve opposing party & complete Proof / Affidavit of Service`,
    `${manualDone.file_portal ? '✓' : '○'} Upload final filing to ${jurProfile.portalName} & file confirmation`,
  ];

  const requiredFormsCopy =
    proceedingTrack === 'respond_motion'
      ? jurProfile.responseForms
      : proceedingTrack === 'judicial_review'
        ? matter.jurisdiction === 'ca-fc'
          ? 'Notice of Application for Judicial Review (strict 30-day statutory deadline under Federal Courts Act s. 18.1), Form 80A Affidavit, Application Record, and Memorandum of Fact and Law.'
          : jurProfile.motionForms
        : proceedingTrack === 'start_claim'
          ? 'Originating Claim / Notice of Application, verified factual chronology, limitation period check, and Proof of Service.'
          : jurProfile.motionForms;

  const modeHint = isSrl
    ? 'Remember: I am in Self-Rep Mode — explain in plain English, define legal terms, provide general legal information only (not legal advice), and walk me through ONE step at a time.'
    : 'I am in Lawyer Mode — keep it concise, cite the exact governing rules and practice directions, and surface any ethical wall or compliance blockers.';

  const steps: CaseGuideStep[] = [
    {
      id: 'intake_setup',
      order: 1,
      title: '1. Confirm Matter Setup, Court Venue & Parties',
      shortTitle: 'Matter & Parties',
      status: step1Status,
      scope: 'in_app',
      manualCheckable: false,
      manualDone: false,
      ruleRef: jurProfile.rulesCitation,
      summary: `Verify you are in the right court (${rulepack?.court_name ?? matter.jurisdiction}), all party names match the court title of proceeding, and privacy/conflict gates are clear.`,
      whyItMatters: isSrl
        ? 'Filing in the wrong court or with misspelled party names can get your papers rejected by the court clerk. Strict Local mode keeps your sensitive facts completely on your own computer.'
        : 'Establishes the matter ethical wall, party conflict clearance, caption metadata, and privacy tier before delegating any specialist work.',
      whatToDo: [
        'Confirm your Jurisdiction and Court File Number (leave blank only when issuing a brand-new claim).',
        'Verify the exact legal names of every Applicant/Plaintiff and Respondent/Defendant.',
        isSrl
          ? 'Keep Privacy Tier on Strict Local for sensitive family, criminal, or personal litigation facts.'
          : 'Run Conflict Check and confirm Privacy Tier (plus Law 25 PIA for Quebec cloud matters).',
      ],
      liveNotes: step1Notes,
      primaryAction: { kind: 'coach_chat', label: 'Coach me on Step 1' },
      coachPrompt: `Walk me through Step 1 (Matter Setup, Court Venue, Parties & Limitation Check) for my active matter "${matter.title}" (${rulepack?.short_name ?? matter.jurisdiction}, track: ${trackMeta.label}). Check what is already recorded and tell me what is missing. ${modeHint}`,
    },
    {
      id: 'upload_evidence',
      order: 2,
      title: '2. Upload, OCR & Screen Your Case Documents',
      shortTitle: 'Upload & OCR',
      status: step2Status,
      scope: 'in_app',
      manualCheckable: false,
      manualDone: false,
      ruleRef: 'Chain of Custody (0444 + SHA-256)',
      summary: 'Upload all court orders, motions, affidavits, emails, transcripts, and exhibits (up to 500 MB per file). Originals are locked read-only automatically.',
      whyItMatters: isSrl
        ? 'Never alter your original files. Uploading them here creates a tamper-proof fingerprint (SHA-256), extracts searchable text from scanned PDFs (OCR), and safely isolates opposing counsel’s filings so hidden text cannot confuse the AI.'
        : 'Preserves immutable 0444 originals with SHA-256 digests, runs local 300 DPI OCR on scans, and enforces Rule 30.1 / Crown disclosure taint & hostile-document quarantine.',
      whatToDo: [
        'Click "Upload Exhibits" and add your filings/evidence (multi-file & up to 500 MB per file supported).',
        'Tag documents from the other side as "Opposing Discovery / Filing" so quarantine screening protects your agents.',
        'If any large scanned PDF (>25 MB) deferred OCR, click "Run OCR" on that exhibit so every page is searchable.',
      ],
      liveNotes: step2Notes,
      primaryAction: {
        kind: evidence.length === 0 ? 'upload_evidence' : 'open_evidence',
        label: evidence.length === 0 ? 'Upload Documents' : 'Review Exhibits',
      },
      coachPrompt: `Walk me through Step 2 (Organizing, OCR-ing & Reviewing Evidence) for "${matter.title}". Inspect the evidence currently uploaded in this matter, tell me which key documents are still missing for "${trackMeta.label}", and tell me how to label exhibits A, B, C. ${modeHint}`,
    },
    {
      id: 'deadlines',
      order: 3,
      title: '3. Calculate Statutory Deadlines & Limitation Periods',
      shortTitle: 'Deadlines',
      status: step3Status,
      scope: 'hybrid',
      manualCheckable: false,
      manualDone: false,
      ruleRef: `${rulepack?.short_name ?? matter.jurisdiction} Time Rules`,
      summary: 'Compute exact service, filing, responding, and motion confirmation dates using the jurisdiction rulepack — never guess court days.',
      whyItMatters: isSrl
        ? 'Missing a court deadline or limitation period can permanently end your case or cause your motion to be thrown out. Always double-check statutory holiday rules and leave extra buffer days.'
        : 'Deterministic jurisdiction arithmetic accounts for business vs. calendar days, seasonal recesses, and cutoff times (e.g., 2:00 p.m. confirmation cutoffs) and exports anonymized .ics reminders.',
      whatToDo: [
        'Open the Deadlines tab and enter your hearing date or the date you were served.',
        'Save the computed service, response, and confirmation deadlines to this matter.',
        'Export the anonymized .ics calendar file so no client names leak into external calendars.',
      ],
      liveNotes: step3Notes,
      primaryAction: { kind: 'open_deadlines', label: 'Calculate Deadlines' },
      coachPrompt: `Walk me through Step 3 (Deadlines & Limitation Check) for "${matter.title}" under ${jurProfile.rulesCitation} (${trackMeta.label}). Ask me for my hearing date or date of service if not set, calculate the exact service/filing/confirmation deadlines, and warn me about any limitation or urgency traps. ${modeHint}`,
    },
    {
      id: 'research_citations',
      order: 4,
      title: '4. Research & Verify Every Case & Statute on CanLII',
      shortTitle: 'CanLII Research',
      status: step4Status,
      scope: 'in_app',
      manualCheckable: false,
      manualDone: false,
      ruleRef: jurProfile.aiCertificateRule,
      summary: 'Have CanLII Researcher find governing authorities, note them up for overturned/caution treatment, and verify verbatim quotes against full text.',
      whyItMatters: isSrl
        ? 'Judges sanction parties — including self-represented litigants — for fake or misquoted AI citations. Every case you rely on must be verified directly against CanLII or official court PDFs.'
        : 'Hard Citation Gate blocks unverified/overturned authorities and enforces fail-closed METADATA_ONLY checks for courts without A2AJ full text (ONSC/ONSCDC/ONCJ) until official CanLII PDFs are uploaded.',
      whatToDo: [
        'Ask CanLII Researcher to look up the legal test for your motion/claim using generic legal questions (zero client PII in external queries).',
        'Review the Citations tab: remove any OVERTURNED or UNVERIFIED case.',
        'If a key ONSC/ONCJ case shows METADATA_ONLY and you want to quote it verbatim, download its official PDF from CanLII and upload it to Evidence.',
      ],
      liveNotes: step4Notes,
      primaryAction: { kind: 'open_citations', label: 'Review Citations' },
      coachPrompt: `Walk me through Step 4 (CanLII Legal Research & Verification) for "${matter.title}" (${trackMeta.label}, ${rulepack?.short_name ?? matter.jurisdiction}). Identify the 2–3 core legal tests we must prove, delegate generic-query research to CanLII Researcher, and explain any METADATA_ONLY or treatment alerts. ${modeHint}`,
    },
    {
      id: 'draft_assemble',
      order: 5,
      title: '5. Draft & Assemble Court Forms & Motion Record',
      shortTitle: 'Draft & Assemble',
      status: step5Status,
      scope: 'in_app',
      manualCheckable: false,
      manualDone: false,
      ruleRef: `${rulepack?.short_name ?? matter.jurisdiction} Required Forms`,
      summary: `Required forms for this track: ${requiredFormsCopy}`,
      whyItMatters: isSrl
        ? 'Courts enforce strict margins, 12pt readable fonts, numbered paragraphs, page/word limits, and separating facts (Affidavit) from legal argument (Factum). The Filing Builder formats DOCX & PDF/A-2b automatically.'
        : 'Produces rulepack-compliant DOCX + PDF/A-2b filings with numbered paragraphs, exhibit cover sheets, Rule 4.06.1 Schedules A & B, and bookmarked Motion Record volumes under portal MB/page caps.',
      whatToDo: [
        'Work with Motion & Affidavit Drafter to draft your numbered factual paragraphs (personal knowledge only in affidavits) and legal arguments.',
        'Click "+ Assemble Filing / Motion Record" to pick your court form, attach exhibits, select verified citations, and render PDF/A-2b + DOCX.',
        'When ready, use the Motion Record Bundle tab to combine Notice of Motion + Affidavits + Exhibits with clickable TOC & PDF bookmarks.',
      ],
      liveNotes: step5Notes,
      primaryAction: { kind: 'open_builder', label: 'Open Filing Builder' },
      coachPrompt: `Walk me through Step 5 (Drafting & Assembling Court Forms) for "${matter.title}" (${trackMeta.label}, ${rulepack?.short_name ?? matter.jurisdiction}). Tell me the exact order of forms to prepare (${requiredFormsCopy}), what facts go into the Affidavit vs. the Factum/Notice, and help me outline the numbered paragraphs before assembling. ${modeHint}`,
    },
    {
      id: 'compliance_audit',
      order: 6,
      title: '6. Run 3-Layer Compliance Audit & Visual Inspection',
      shortTitle: 'Compliance Audit',
      status: step6Status,
      scope: 'in_app',
      manualCheckable: false,
      manualDone: false,
      ruleRef: '3-Layer Pre-Filing Validator',
      summary: 'Inspect every rendered page visually, confirm zero PII leaks (SIN, account numbers, minor names), and resolve every BLOCK error.',
      whyItMatters: isSrl
        ? 'Court clerks reject filings for missing AI/authenticity certificates, unredacted personal numbers, oversized PDFs, or missing bookmarks. Fixing every red BLOCK before you print/file saves days of delay.'
        : 'Independent Filing Compliance Auditor validates typography, length caps, portal file limits, citation gate, PII redaction (dual-copy R. 1.2(1) in ON Family), and PDF/A conformance.',
      whatToDo: [
        'Inspect every page in the inline Visual Page Viewer (check both FILING_COPY and SERVICE_COPY if ON Family).',
        'Resolve every red BLOCK finding and review every amber WARN item.',
        'Confirm sensitive SINs, full financial account numbers, and protected minor names are permanently removed (never just black boxes).',
      ],
      liveNotes: step6Notes,
      primaryAction: {
        kind: filings.length > 0 ? 'open_builder' : 'coach_chat',
        label: filings.length > 0 ? 'Inspect Filing Checks' : 'Ask Compliance Auditor',
      },
      coachPrompt: `Walk me through Step 6 (Pre-Filing Compliance Audit) for "${matter.title}". Review our latest assembled filing and validation results, explain any BLOCK or WARN items in plain language, and tell me exactly what to fix before signing. ${modeHint}`,
    },
    {
      id: 'human_attestation',
      order: 7,
      title: '7. Personal Verification & Authenticity Attestation',
      shortTitle: 'Attest & Unlock',
      status: step7Status,
      scope: 'hybrid',
      manualCheckable: false,
      manualDone: false,
      ruleRef: jurProfile.aiCertificateRule,
      summary: 'Read the entire assembled document word-for-word, verify every fact and citation yourself, and sign the in-app attestation to unlock export.',
      whyItMatters: isSrl
        ? 'You — not the AI — are legally responsible to the judge for every word in your filing. Export stays locked until you confirm you have personally checked every fact, quote, and authority.'
        : 'Creates an auditable human-in-the-loop attestation timestamp (`attested_by_user_at`) required to satisfy O. Reg. 275/26 / Rule 4.06.1 / FRCP Rule 11 and unlock final DOCX & PDF/A download.',
      whatToDo: [
        'Read every paragraph of your assembled Affidavit and Factum/Brief to confirm 100% factual accuracy.',
        'Click through CanLII links to verify every cited authority and quote.',
        'Complete the attestation checkboxes on the Filing Check card and download your unlocked PDF/A + DOCX package.',
      ],
      liveNotes: step7Notes,
      primaryAction: { kind: 'open_builder', label: 'Review & Attest' },
      coachPrompt: `Walk me through Step 7 (Human Verification & Authenticity Attestation) for "${matter.title}". Give me a focused line-by-line verification checklist tailored to ${rulepack?.short_name ?? matter.jurisdiction} before I sign and export. ${modeHint}`,
    },
    {
      id: 'commission_serve_file',
      order: 8,
      title: '8. Off-App Steps: Commission, Serve & Upload to Court Portal',
      shortTitle: 'Swear, Serve & File',
      status: step8Status,
      scope: 'off_app',
      manualCheckable: true,
      manualDone: offAppAllDone,
      ruleRef: jurProfile.portalName,
      summary: 'Complete the real-world legal steps that this app CANNOT do for you: swearing/commissioning affidavits, serving the other side, and uploading to the court portal.',
      whyItMatters: isSrl
        ? 'An unsworn affidavit or unserved motion will not be heard by the judge. Follow the exact commissioning, service, and portal confirmation rules for your court.'
        : 'Tracks off-app execution (commissioning, service + Proof of Service, e-filing portal upload, and motion confirmation deadlines).',
      whatToDo: [
        `Commission / Swear: ${jurProfile.commissioningRule}`,
        `Serve: ${jurProfile.serviceRule}`,
        `File & Confirm: ${jurProfile.filingRule}`,
      ],
      liveNotes: step8Notes,
      primaryAction: jurProfile.portalUrl
        ? { kind: 'open_portal', label: `Open ${jurProfile.portalName}`, url: jurProfile.portalUrl }
        : { kind: 'coach_chat', label: 'Coach me on Filing' },
      coachPrompt: `Walk me through Step 8 (Real-World Commissioning, Service & E-Filing) for "${matter.title}" in ${rulepack?.short_name ?? matter.jurisdiction}. Give me exact step-by-step instructions on how to swear/commission my affidavit, how to properly serve the other party (and fill out the Affidavit of Service), and how to upload to ${jurProfile.portalName}. ${modeHint}`,
    },
  ];

  const completedCount = steps.filter((s) => s.status === 'done').length;
  const totalCount = steps.length;
  const percentComplete = Math.round((completedCount / totalCount) * 100);
  const nextStep =
    steps.find((s) => s.status === 'blocked') ??
    steps.find((s) => s.status === 'attention') ??
    steps.find((s) => s.status === 'in_progress') ??
    steps.find((s) => s.status === 'todo') ??
    null;

  return {
    matterId: matter.id,
    matterTitle: matter.title,
    jurisdiction: matter.jurisdiction,
    jurisdictionName: rulepack?.name ?? matter.jurisdiction,
    courtName: matter.courtName || rulepack?.court_name || '',
    rulesCitation: jurProfile.rulesCitation,
    portalName: jurProfile.portalName,
    portalUrl: jurProfile.portalUrl,
    workspaceMode,
    proceedingTrack,
    proceedingTrackLabel: trackMeta.label,
    availableTracks: PROCEEDING_TRACKS,
    completedCount,
    totalCount,
    percentComplete,
    nextStepId: nextStep?.id ?? null,
    manualSteps: {
      commission: Boolean(manualDone.commission),
      serve: Boolean(manualDone.serve),
      file_portal: Boolean(manualDone.file_portal),
    },
    metrics: {
      partyCount: parties.length,
      evidenceCount: evidence.length,
      unOcrPdfCount: unOcrPdfs.length,
      unscreenedRestrictedCount: unscreenedRestricted.length,
      deadlineCount: deadlines.length,
      urgentDeadlineCount: urgentDeadlines.length,
      citationCount: citations.length,
      metadataOnlyCitationCount: metadataOnlyCites.length,
      blockedCitationCount: blockedCites.length,
      filingCount: filings.length,
      blockedFilingCount: blockedFilings.length,
      attestedFilingCount: attestedFilings.length,
    },
    steps,
    glossary: LEGAL_GLOSSARY,
  };
}

export function updateMatterGuideProgress(
  userId: string,
  matterId: string,
  patch: {
    proceedingTrack?: ProceedingTrack;
    manualSteps?: Record<string, boolean>;
  },
): CaseGuideResponse | null {
  const matter = getMatter(userId, matterId);
  if (!matter) return null;

  const existingMeta: Record<string, unknown> =
    matter.metadata && typeof matter.metadata === 'object' ? { ...matter.metadata } : {};

  if (patch.proceedingTrack && VALID_TRACKS.has(patch.proceedingTrack)) {
    existingMeta.proceedingTrack = patch.proceedingTrack;
  }

  if (patch.manualSteps && typeof patch.manualSteps === 'object') {
    const cur = readManualSteps(matter);
    for (const [k, v] of Object.entries(patch.manualSteps)) {
      if (['commission', 'serve', 'file_portal'].includes(k) && typeof v === 'boolean') {
        cur[k] = v;
      }
    }
    existingMeta.guideManualDone = cur;
  }

  updateMatter(userId, matterId, { metadata: existingMeta });
  return buildMatterCaseGuide(userId, matterId);
}

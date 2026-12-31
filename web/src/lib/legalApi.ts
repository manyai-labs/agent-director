import { ApiError, apiJson } from './http';
import { uploadBinaryWithProgress, type UploadProgress } from './upload';

// ---------------- Core Legal Workbench Types (self-contained) ----------------

export type WorkspaceMode = 'lawyer' | 'srl';

export type PrivacyTier = 'strict_local' | 'zero_retention_cloud' | 'standard_cloud';

export type JurisdictionId =
  | 'ca-on-scj-civil'
  | 'ca-on-scj-family'
  | 'ca-fc'
  | 'ca-bc-sc'
  | 'ca-ab-kb'
  | 'ca-qc-cs'
  | 'us-fed-frcp'
  | (string & {});

export type SourceOrigin =
  | 'client_provided'
  | 'opposing_discovery_r30_1'
  | 'crown_disclosure'
  | 'public_record';

export type VerificationDepth = 'full_text' | 'metadata_only' | 'unverified';

export type TreatmentStatus =
  | 'good_law'
  | 'caution'
  | 'distinguished'
  | 'overturned'
  | 'not_checked'
  | (string & {});

export type FilingVerdict = 'pass' | 'warn' | 'block';

export type FilingExportVariant = 'docx' | 'filing_copy' | 'service_copy';

export type PartyRole =
  | 'client'
  | 'applicant'
  | 'plaintiff'
  | 'moving_party'
  | 'respondent'
  | 'defendant'
  | 'opposing_party'
  | 'opposing_counsel'
  | 'witness'
  | 'third_party'
  | 'minor'
  | (string & {});

export interface UserLegalProfile {
  userId: string;
  workspaceMode: WorkspaceMode;
  defaultJurisdiction: string;
  firmName: string | null;
  barNumber: string | null;
  srlDisclaimerAckAt: number | null;
  srlDisclaimerVersion: string | null;
  updatedAt: number;
}

export interface Matter {
  id: string;
  userId: string;
  matterNumber: string | null;
  title: string;
  jurisdiction: string;
  courtName: string | null;
  courtFileNumber: string | null;
  practiceArea: string | null;
  workspaceMode: WorkspaceMode;
  privacyTier: PrivacyTier;
  qcLaw25PiaAttestedAt: number | null;
  status: string;
  conflictStatus: string;
  conflictCheckedAt: number | null;
  legalHold: boolean;
  spoolEnabled: boolean;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface MatterParty {
  id: string;
  matterId: string;
  role: PartyRole;
  fullName: string;
  normalizedName?: string;
  aliases?: string[];
  isMinor: boolean;
  redactInFilings: boolean;
  createdAt: number;
}

export interface PublicationBanInfo {
  active: boolean;
  statuteRef?: string;
  note?: string;
}

export interface EvidenceQuarantineFinding {
  rule?: string;
  kind?: string;
  severity?: 'low' | 'medium' | 'high' | 'critical' | (string & {});
  message?: string;
  detail?: string;
  snippet?: string;
}

export interface EvidenceQuarantineReport {
  screenedAt: number;
  sourceOrigin?: string;
  riskLevel: 'clean' | 'suspicious' | 'hostile';
  findings: EvidenceQuarantineFinding[];
  quarantinedSummary?: string | null;
  fencedExcerpt?: string | null;
}

export interface MatterEvidence {
  id: string;
  matterId: string;
  exhibitLabel: string | null;
  relPath: string;
  filename?: string;
  sha256: string;
  mimeType: string;
  byteSize: number;
  pageCount: number | null;
  ocrTextPath: string | null;
  ocrPdfPath?: string | null;
  ocrPerformed?: boolean;
  sourceOrigin: SourceOrigin;
  publicationBan: PublicationBanInfo | null;
  taintLevel: number;
  quarantine?: EvidenceQuarantineReport | null;
  quarantineRiskLevel?: 'clean' | 'suspicious' | 'hostile' | null;
  quarantineScreenedAt?: number | null;
  createdAt: number;
}

export interface MatterCitation {
  id: string;
  matterId: string;
  runId: string | null;
  stepId: string | null;
  rawCitation: string;
  canonicalCitation: string;
  citationType: string;
  sourceTool: string | null;
  canliiUrl: string | null;
  court: string | null;
  decisionDate: string | null;
  treatmentStatus: TreatmentStatus;
  verificationDepth: VerificationDepth;
  cachedTextPath: string | null;
  pinpointParagraphs: string[];
  payloadSha256: string | null;
  verifiedAt: number | null;
}

export interface FilingCheckItem {
  id: string;
  layer: 1 | 2;
  category?: string;
  label: string;
  status: FilingVerdict;
  ruleRef?: string;
  detail?: string;
}

export interface CitationAuditEntry {
  citation: string;
  canonicalCitation?: string;
  status: 'verified' | 'metadata_only' | 'unverified' | 'caution' | 'overturned';
  canliiUrl?: string | null;
  court?: string | null;
  note?: string;
}

export interface QuoteAuditEntry {
  citation: string;
  quotePreview: string;
  status: 'verified' | 'mismatch' | 'metadata_only_blocked' | 'unverified';
  pinpoint?: string;
  detail?: string;
}

export interface PiiFinding {
  kind: string;
  count: number;
  severity?: 'warn' | 'block';
  ruleRef?: string;
  location?: string;
}

export interface MatterFilingCheck {
  id: string;
  matterId: string;
  artifactPath: string;
  docxPath?: string | null;
  filingPdfPath?: string | null;
  servicePdfPath?: string | null;
  jurisdiction: string;
  formCode: string;
  verdict: FilingVerdict;
  checks: FilingCheckItem[];
  citationAudit: CitationAuditEntry[];
  quoteAudit: QuoteAuditEntry[];
  piiFindings: PiiFinding[];
  hasDualCopy?: boolean;
  attestedByUserAt: number | null;
  createdAt: number;
}

export interface MatterDeadline {
  id: string;
  matterId: string;
  title: string;
  ruleRef: string | null;
  dueAt: number;
  status: string;
  routineId: string | null;
  notes: string | null;
  createdAt: number;
}

export interface ComputedDeadline {
  title: string;
  ruleRef: string;
  dueAt: number;
  dueDateIso: string;
  notes?: string;
}

export interface MatterTimeEntry {
  id: string;
  matterId: string;
  userId: string;
  runId: string | null;
  durationMinutes: number;
  description: string;
  billable: boolean;
  createdAt: number;
}

export interface JurisdictionFormSummary {
  code: string;
  title: string;
  ruleRef?: string;
  maxPages?: number;
}

export interface JurisdictionSummary {
  id: string;
  name: string;
  shortName: string;
  country: string;
  courtName: string;
  rulesCitation?: string;
  aiPracticeDirection?: string;
  dualCopyRequired?: boolean;
  portalName?: string;
  portalUrl?: string;
  forms?: JurisdictionFormSummary[];
}

export interface DeployLegalTeamInput {
  includeOllama?: boolean;
  includeCanlaw?: boolean;
  createWarRoom?: boolean;
}

export interface DeployLegalTeamResult {
  ok: boolean;
  bots?: {
    id: string;
    name: string;
    slug?: string;
    avatarShape?: string;
    avatarColor?: string;
    kind?: string;
  }[];
  createdBots?: string[];
  reusedBots?: string[];
  skillsAttached?: number;
  warRoom?: { id: string; name: string; created?: boolean } | null;
  canlaw?: {
    ok?: boolean;
    created?: boolean;
    status?: string;
    toolCount?: number;
    message?: string;
  } | null;
  ollama?: {
    ok?: boolean;
    created?: boolean;
    credentialId?: string;
    baseUrl?: string;
    recommendedModel?: string;
    models?: string[];
  } | null;
  error?: string;
  message?: string;
}

export interface PdfInfoResponse {
  pageCount: number;
  title?: string | null;
  pdfVersion?: string | null;
  variant?: string;
}

export interface EvidenceScreenResult {
  ok?: boolean;
  report?: EvidenceQuarantineReport;
  quarantine?: EvidenceQuarantineReport;
  screenedAt?: number;
  sourceOrigin?: string;
  riskLevel?: 'clean' | 'suspicious' | 'hostile';
  findings?: EvidenceQuarantineFinding[];
  quarantinedSummary?: string | null;
  fencedExcerpt?: string | null;
}

export interface EvidenceOcrResult {
  ok?: boolean;
  ocrPerformed?: boolean;
  hasTextLayer?: boolean;
  textPath?: string | null;
  ocrPdfPath?: string | null;
  pageCount?: number | null;
  textChars?: number;
  warning?: string;
  evidence?: MatterEvidence;
}

export interface ScheduleAuthorityItem {
  citationId?: string;
  citation?: string;
  canonicalCitation?: string;
  rawCitation?: string;
  caseName?: string;
  title?: string;
  court?: string | null;
  decisionDate?: string | null;
  canliiUrl?: string | null;
  pinpointParagraphs?: string[];
  verificationDepth?: VerificationDepth | (string & {});
  badge?: string;
  treatmentStatus?: TreatmentStatus;
}

export interface ScheduleLegislationItem {
  citationId?: string;
  citation?: string;
  canonicalCitation?: string;
  title?: string;
  section?: string;
  canliiUrl?: string | null;
  text?: string | null;
  verificationDepth?: VerificationDepth | (string & {});
}

export interface Rule4061SchedulesResponse {
  ok?: boolean;
  matterId?: string;
  scheduleA?: ScheduleAuthorityItem[];
  scheduleB?: ScheduleLegislationItem[];
  scheduleAMarkdown?: string;
  scheduleBMarkdown?: string;
  markdown?: string;
  warnings?: string[];
  verifiedCount?: number;
  excludedUnverifiedCount?: number;
}

export interface BundleMotionRecordItem {
  tabLabel: string;
  evidenceId?: string;
  exhibitLetter?: string;
  filingCheckId?: string;
}

export interface BundleMotionRecordInput {
  title: string;
  includeSchedules?: boolean;
  includeBacksheet?: boolean;
  items: BundleMotionRecordItem[];
}

export interface BundledVolumeInfo {
  volumeNumber: number;
  totalVolumes: number;
  path: string;
  pageCount: number;
  byteSize: number;
  isPdfA?: boolean;
}

export interface BundleMotionRecordResult {
  ok: boolean;
  filingCheckId?: string;
  filingCheck?: MatterFilingCheck;
  volumes?: BundledVolumeInfo[];
  totalPages?: number;
  bookmarks?: { label: string; page: number }[];
  schedules?: Rule4061SchedulesResponse;
  validation?: Record<string, unknown>;
  error?: string;
}

export interface ConflictCheckMatch {
  matterId: string;
  matterTitle: string;
  matterNumber?: string | null;
  existingPartyName: string;
  existingPartyRole: string;
  queriedName: string;
  queriedRole?: string;
  matchType: 'exact' | 'alias' | 'fuzzy';
  severity: 'high' | 'medium';
}

export interface ConflictCheckResult {
  status: 'clear' | 'conflict_detected';
  checkedAt: number;
  matches: ConflictCheckMatch[];
  summary?: string;
}

export interface CourtDocumentSpecInput {
  jurisdiction: string;
  formCode: string;
  documentType?: string;
  caption: {
    courtName: string;
    courtFileNumber: string;
    courtLocation?: string;
    applicants: string[];
    respondents: string[];
    title: string;
  };
  paragraphs: {
    number?: number;
    heading?: string;
    text: string;
    knowledgeBasis?: 'personal' | 'info_and_belief' | 'submission';
    sourceExhibitIds?: string[];
    sourceCitationIds?: string[];
  }[];
  citations?: {
    citationId?: string;
    rawCitation: string;
    pinpoint?: string;
    verbatimQuotes?: string[];
  }[];
  exhibits?: {
    evidenceId?: string;
    label: string;
    description: string;
    relPath?: string;
    sha256?: string;
  }[];
  juratMode?: 'in_person' | 'remote';
  deponentName?: string;
  aiUsed?: boolean;
  redactPiiForFilingCopy?: boolean;
  dualCopy?: boolean;
}

// ---------------- Request Payload Types ----------------

export interface UpdateProfileInput {
  workspaceMode?: WorkspaceMode;
  defaultJurisdiction?: string;
  firmName?: string | null;
  barNumber?: string | null;
  acknowledgeSrlDisclaimer?: boolean;
  srlDisclaimerVersion?: string;
}

export interface CreateMatterPartyInput {
  role: PartyRole;
  fullName: string;
  aliases?: string[];
  isMinor?: boolean;
  redactInFilings?: boolean;
}

export interface CreateMatterInput {
  title: string;
  matterNumber?: string | null;
  jurisdiction: string;
  courtName?: string | null;
  courtFileNumber?: string | null;
  practiceArea?: string | null;
  workspaceMode: WorkspaceMode;
  privacyTier: PrivacyTier;
  qcLaw25PiaAttested?: boolean;
  legalHold?: boolean;
  parties?: CreateMatterPartyInput[];
  conflictStatus?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateMatterInput {
  title?: string;
  matterNumber?: string | null;
  jurisdiction?: string;
  courtName?: string | null;
  courtFileNumber?: string | null;
  practiceArea?: string | null;
  privacyTier?: PrivacyTier;
  qcLaw25PiaAttested?: boolean;
  status?: string;
  conflictStatus?: string;
  legalHold?: boolean;
  spoolEnabled?: boolean;
  metadata?: Record<string, unknown>;
}

export interface UploadEvidenceInput {
  file: File;
  sourceOrigin: SourceOrigin;
  exhibitLabel?: string;
  publicationBanNote?: string;
  publicationBanStatute?: string;
}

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

export interface OfficialFormField {
  id: string;
  label: string;
  type: 'text' | 'textarea' | 'date' | 'checkbox' | 'select';
  required?: boolean;
  placeholder?: string;
  options?: string[];
  defaultFromMatter?: 'courtName' | 'courtFileNumber' | 'applicants' | 'respondents' | 'today';
}

export interface OfficialFormTemplate {
  id: string;
  jurisdiction: string;
  formCode: string;
  title: string;
  ruleRef: string;
  documentType: string;
  officialSourceUrl: string;
  description: string;
  fields: OfficialFormField[];
}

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
  kind: 'amount_conflict' | 'date_conflict' | 'polarity_conflict' | 'missing_exhibit';
  severity: 'high' | 'medium';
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

export interface InspectedFormTemplate {
  ok: true;
  evidenceId: string;
  filename: string;
  format: 'acroform_pdf' | 'docx_template';
  fieldCount: number;
  fields: { id: string; label: string; type: 'text' | 'checkbox' | 'select'; currentValue: string }[];
}

export interface LegalPrecedent {
  id: string;
  userId: string;
  title: string;
  category: string;
  jurisdiction: string;
  formCode: string;
  sourceMatterId: string | null;
  sourceOrigin: SourceOrigin;
  bodyMarkdown: string;
  tags: string[];
  scrubbedCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface TimelineEvent {
  dateIso: string;
  dateDisplay: string;
  kind: 'evidence' | 'deadline';
  exhibitLabel: string;
  documentName: string;
  sourceOrigin: string;
  sha256Short: string;
  summary: string;
  evidenceId?: string;
}

export interface MatterTimelineResult {
  matterId: string;
  matterTitle: string;
  matterNumber: string;
  courtFileNumber: string;
  jurisdiction: string;
  generatedAt: number;
  events: TimelineEvent[];
  undatedExhibits: { evidenceId: string; exhibitLabel: string; documentName: string; sourceOrigin: string }[];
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
  workspaceMode: WorkspaceMode;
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

// ---------------- Canonical Canadian Jurisdiction Metadata ----------------

export const MAX_EVIDENCE_BYTES = 500 * 1024 * 1024; // 500 MB streaming upload cap

export const SRL_DISCLAIMER_VERSION = '2026-09-v1';

export const DEFAULT_JURISDICTIONS: JurisdictionSummary[] = [
  {
    id: 'ca-on-scj-civil',
    name: 'Ontario Superior Court of Justice — Civil',
    shortName: 'ON SCJ Civil',
    country: 'CA',
    courtName: 'Ontario Superior Court of Justice',
    rulesCitation: 'R.R.O. 1990, Reg. 194 (Rules of Civil Procedure)',
    aiPracticeDirection: 'Rule 4.06.1(2.1)–(2.2) / O. Reg. 275/26 (Authenticity & Verbatim Quotation Certificate)',
    dualCopyRequired: false,
    portalName: 'Justice Services Online (JSO) & Case Center',
    portalUrl: 'https://www.ontario.ca/page/file-civil-court-documents-online',
    forms: [
      { code: '37A', title: 'Notice of Motion', ruleRef: 'R. 37.06' },
      { code: '4D', title: 'Affidavit', ruleRef: 'R. 4.06' },
      { code: 'FACTUM', title: 'Factum', ruleRef: 'R. 4.06.1' },
      { code: '16B', title: 'Affidavit of Service', ruleRef: 'R. 16.09' },
      { code: '16B.1', title: "Lawyer's Certificate of Service", ruleRef: 'R. 16.09' },
      { code: '37B', title: 'Confirmation of Motion', ruleRef: 'R. 37.10.1' },
    ],
  },
  {
    id: 'ca-on-scj-family',
    name: 'Ontario Superior / Court of Justice — Family',
    shortName: 'ON Family',
    country: 'CA',
    courtName: 'Ontario Superior Court of Justice (Family Court)',
    rulesCitation: 'O. Reg. 114/99 (Family Law Rules)',
    aiPracticeDirection: 'Rule 1.2(1) Mandatory Dual-Copy Redaction + O. Reg. 275/26 Authenticity Certificate',
    dualCopyRequired: true,
    portalName: 'Justice Services Online — Family Submissions',
    portalUrl: 'https://www.ontario.ca/page/file-family-court-documents-online',
    forms: [
      { code: '14', title: 'Notice of Motion', ruleRef: 'FLR R. 14' },
      { code: '14A', title: 'Affidavit (General)', ruleRef: 'FLR R. 14' },
      { code: '14B', title: 'Motion Form (Procedural / Consent)', ruleRef: 'FLR R. 14' },
      { code: 'FACTUM', title: 'Factum (Long Motion / Summary Judgment)', ruleRef: 'FLR R. 14' },
      { code: '6B', title: 'Affidavit of Service', ruleRef: 'FLR R. 6' },
      { code: '14C', title: 'Confirmation of Motion', ruleRef: 'FLR R. 14(11)' },
    ],
  },
  {
    id: 'ca-fc',
    name: 'Federal Court of Canada',
    shortName: 'Federal Court',
    country: 'CA',
    courtName: 'Federal Court',
    rulesCitation: 'SOR/98-106 (Federal Courts Rules)',
    aiPracticeDirection: 'May 7, 2024 Notice to Parties & Profession — Mandatory First-Paragraph AI Declaration',
    dualCopyRequired: false,
    portalName: 'Federal Court E-Filing Portal',
    portalUrl: 'https://www.fct-cf.gc.ca/en/pages/representing-yourself/e-filing',
    forms: [
      { code: '359', title: 'Notice of Motion', ruleRef: 'FCR R. 359' },
      { code: '80A', title: 'Affidavit', ruleRef: 'FCR R. 80' },
      { code: 'MEMO', title: 'Memorandum of Fact and Law', ruleRef: 'FCR R. 70' },
      { code: '146A', title: 'Affidavit of Service', ruleRef: 'FCR R. 146' },
    ],
  },
  {
    id: 'ca-bc-sc',
    name: 'Supreme Court of British Columbia',
    shortName: 'BC SC',
    country: 'CA',
    courtName: 'Supreme Court of British Columbia',
    rulesCitation: 'B.C. Reg. 168/2009 (Supreme Court Civil Rules)',
    aiPracticeDirection: 'CJC / BC SC AI Guidance & Rule 22-2(6.1) Remote Commissioning',
    dualCopyRequired: false,
    portalName: 'Court Services Online (CSO)',
    portalUrl: 'https://justice.gov.bc.ca/cso/index.do',
    forms: [
      { code: '32', title: 'Notice of Application', ruleRef: 'SCCR R. 8-1' },
      { code: '33', title: 'Application Response', ruleRef: 'SCCR R. 8-1' },
      { code: '109', title: 'Affidavit', ruleRef: 'SCCR R. 22-2' },
      { code: '15', title: 'Affidavit of Personal Service', ruleRef: 'SCCR R. 4-6' },
    ],
  },
  {
    id: 'ca-ab-kb',
    name: "Court of King's Bench of Alberta",
    shortName: 'AB KB',
    country: 'CA',
    courtName: "Court of King's Bench of Alberta",
    rulesCitation: 'Alta Reg 124/2010 (Alberta Rules of Court)',
    aiPracticeDirection: "Alberta Courts AI & Candour Notice + Mandatory PDF/A & Hyperlinked Bookmarks",
    dualCopyRequired: false,
    portalName: "Alberta Court of King's Bench E-Filing",
    portalUrl: 'https://www.albertacourts.ca/kb',
    forms: [
      { code: '27', title: 'Application', ruleRef: 'ARC R. 6.3' },
      { code: '49', title: 'Affidavit', ruleRef: 'ARC R. 13.19' },
      { code: 'BRIEF', title: 'Brief of Law (Special Application)', ruleRef: 'CPN 2' },
    ],
  },
  {
    id: 'ca-qc-cs',
    name: 'Cour supérieure du Québec / Superior Court of Quebec',
    shortName: 'QC CS',
    country: 'CA',
    courtName: 'Cour supérieure du Québec / Superior Court of Quebec',
    rulesCitation: 'CQLR c. C-25.01 (Code de procédure civile)',
    aiPracticeDirection: 'Quebec Superior Court AI Candour Notice + Law 25 (s. 12.1 & s. 17 PIA)',
    dualCopyRequired: false,
    portalName: 'Greffe numérique judiciaire du Québec (GNJQ)',
    portalUrl: 'https://www.quebec.ca/justice-et-etat-civil/systeme-judiciaire',
    forms: [
      { code: 'DEMANDE', title: "Demande en cours d'instance / Motion", ruleRef: 'CPC art. 101' },
      { code: 'SERMENT', title: 'Déclaration sous serment / Sworn Statement', ruleRef: 'CPC art. 105' },
      { code: 'PLAN', title: "Plan d'argumentation / Argumentation Plan", ruleRef: 'R. CSQ' },
      { code: 'SIGNIFICATION', title: 'Attestation de signification / Proof of Service', ruleRef: 'CPC art. 134' },
    ],
  },
  {
    id: 'us-fed-frcp',
    name: 'U.S. Federal District & Appellate Courts (FRCP / FRAP)',
    shortName: 'US Federal',
    country: 'US',
    courtName: 'United States District Court',
    rulesCitation: 'FRCP / FRAP / CM-ECF Electronic Filing Rules',
    aiPracticeDirection: 'ABA Formal Opinion 512 AI Certification + FRCP 5.2 Mandatory PII Redaction',
    dualCopyRequired: false,
    portalName: 'CM/ECF & PACER',
    portalUrl: 'https://pacer.uscourts.gov',
    forms: [
      { code: 'FRCP-7B', title: 'Notice of Motion (FRCP 7(b))', ruleRef: 'FRCP 7(b)' },
      { code: '28USC1746', title: 'Declaration Under Penalty of Perjury (28 U.S.C. § 1746)', ruleRef: '28 U.S.C. § 1746' },
      { code: 'BRIEF', title: 'Memorandum of Law / Brief (FRAP 32(a))', ruleRef: 'FRAP 32(a)' },
      { code: 'CERT-SVC', title: 'Certificate of Service (FRCP 5(d))', ruleRef: 'FRCP 5(d)' },
    ],
  },
  {
    id: 'ca-criminal',
    name: 'Canadian Criminal Courts (Ontario Criminal Proceedings & Charter)',
    shortName: 'CA Criminal',
    country: 'CA',
    courtName: 'Ontario Superior Court of Justice (Criminal)',
    rulesCitation: 'Criminal Code, R.S.C. 1985, c. C-46 & CPR (SI/2012-7)',
    aiPracticeDirection: 'Strict Local Privacy + Crown Disclosure Lock + ss. 486.4/517/539 & YCJA s. 110 Publication Bans',
    dualCopyRequired: true,
    portalName: 'Ontario SCJ Case Center (Criminal)',
    portalUrl: 'https://www.ontariocourts.ca/scj/practice/provincial-practice-directions/criminal/',
    forms: [
      { code: 'FORM1', title: 'Notice of Charter / Pre-Trial Application', ruleRef: 'CPR R. 27.04' },
      { code: 'AFFIDAVIT', title: 'Affidavit in Support of Application', ruleRef: 'CPR R. 6.05' },
      { code: 'FACTUM', title: 'Criminal Application Factum', ruleRef: 'CPR R. 6.06' },
      { code: 'SERVICE', title: 'Proof of Service (Crown / AG)', ruleRef: 'CPR R. 5.01' },
      { code: 'CONFIRM', title: 'Confirmation of Hearing', ruleRef: 'SCJ Criminal PD' },
    ],
  },
  {
    id: 'ca-on-small-claims',
    name: 'Ontario Small Claims Court (O. Reg. 258/98)',
    shortName: 'ON Small Claims',
    country: 'CA',
    courtName: 'Ontario Superior Court of Justice — Small Claims Court',
    rulesCitation: 'O. Reg. 258/98 (Rules of the Small Claims Court)',
    aiPracticeDirection: 'SRL-Friendly Plain Language + CanLII Verification & PII Redaction',
    dualCopyRequired: false,
    portalName: 'Small Claims Court Submissions Online (JSO)',
    portalUrl: 'https://www.ontario.ca/page/file-small-claims-court-documents-online',
    forms: [
      { code: '7A', title: "Plaintiff's Claim", ruleRef: 'SCR R. 7.01' },
      { code: '9A', title: 'Defence', ruleRef: 'SCR R. 9.01' },
      { code: '15A', title: 'Notice of Motion & Supporting Affidavit', ruleRef: 'SCR R. 15.01' },
      { code: '8A', title: 'Affidavit of Service', ruleRef: 'SCR R. 8.09' },
      { code: '15B', title: "Request for Clerk's Order on Consent", ruleRef: 'SCR R. 11.2.01' },
    ],
  },
  {
    id: 'ca-on-tribunals',
    name: 'Ontario Tribunals — LTB & HRTO (Tribunals Ontario)',
    shortName: 'ON LTB/HRTO',
    country: 'CA',
    courtName: 'Tribunals Ontario (LTB / HRTO)',
    rulesCitation: 'RTA (S.O. 2006, c. 17) / Human Rights Code / SPPA',
    aiPracticeDirection: 'Tribunals Ontario 7-Day (LTB) & 45-Day (HRTO) Disclosure + PII Redaction',
    dualCopyRequired: false,
    portalName: 'Tribunals Ontario Portal (TOP)',
    portalUrl: 'https://tribunalsontario.ca/en/tribunals-ontario-portal/',
    forms: [
      { code: 'T2', title: 'LTB Tenant Rights Application (T2)', ruleRef: 'RTA s. 29' },
      { code: 'T6', title: 'LTB Maintenance & Disrepair Application (T6)', ruleRef: 'RTA s. 20' },
      { code: 'HRTO-F1', title: 'HRTO Form 1 — Human Rights Application', ruleRef: 'Code s. 34' },
      { code: 'STATEMENT', title: 'Witness Statement / Narrative of Facts', ruleRef: 'LTB R. 19 / HRTO R. 17' },
      { code: 'COS', title: 'Certificate of Service', ruleRef: 'LTB R. 3 / HRTO R. 1.18' },
    ],
  },
];

export const SOURCE_ORIGIN_META: Record<
  SourceOrigin,
  { label: string; shortLabel: string; restricted: boolean; hint: string }
> = {
  client_provided: {
    label: 'Client Provided',
    shortLabel: 'Client Provided',
    restricted: false,
    hint: 'Originals supplied directly by the client or self-represented party.',
  },
  opposing_discovery_r30_1: {
    label: 'Opposing Discovery (R. 30.1)',
    shortLabel: 'Discovery (R. 30.1)',
    restricted: true,
    hint: 'Subject to Deemed Undertaking (ON R. 30.1.01). Hard-blocked from Precedent Libraries, skills, and cross-matter export.',
  },
  crown_disclosure: {
    label: 'Crown Disclosure',
    shortLabel: 'Crown Disclosure',
    restricted: true,
    hint: 'Stinchcombe disclosure strictly restricted to this proceeding. Blocked from cloud sync and cross-matter reuse.',
  },
  public_record: {
    label: 'Public Record',
    shortLabel: 'Public Record',
    restricted: false,
    hint: 'Publicly filed court records, official CanLII PDFs, or statutory publications.',
  },
};

export function formatJurisdictionLabel(id: string, list: JurisdictionSummary[] = DEFAULT_JURISDICTIONS): string {
  const match = list.find((j) => j.id === id);
  return match ? match.shortName : id;
}

export function isSafeExternalUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

// ---------------- Typed REST Client ----------------

export type RedactCategory =
  | 'sin'
  | 'ohip'
  | 'credit_card'
  | 'account'
  | 'email'
  | 'phone'
  | 'dob'
  | 'postal_code';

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
  filingCheck: MatterFilingCheck;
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
  kind: 'amount_conflict' | 'date_conflict' | 'polarity_conflict' | 'missing_exhibit';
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
  workspaceMode: WorkspaceMode;
  timeBudgetMinutes: number;
  hasRestrictedDiscovery: boolean;
  hasPublicationBan: boolean;
  disclaimer: string;
  oralOutline: OralOutlineSection[];
  crossExamScripts: CrossExamSequence[];
  authorities: HearingAuthorityCard[];
  excludedUnverifiedCitationsCount: number;
  exhibits: HearingExhibitCard[];
  missingExhibits: MatterContradictionsReport['missingExhibits'];
  upcomingDeadlines: { title: string; ruleRef: string; dueDateIso: string; status: string }[];
  generatedAt: string;
}

export const legalApi = {
  getProfile: () => apiJson<{ profile: UserLegalProfile }>('GET', '/legal/profile'),

  updateProfile: (patch: UpdateProfileInput) =>
    apiJson<{ profile: UserLegalProfile }>('PATCH', '/legal/profile', patch),

  listJurisdictions: () =>
    apiJson<{ jurisdictions: JurisdictionSummary[] }>('GET', '/legal/jurisdictions'),

  listMatters: (opts?: { status?: string; workspaceMode?: WorkspaceMode }) => {
    const qs = new URLSearchParams();
    if (opts?.status) qs.set('status', opts.status);
    if (opts?.workspaceMode) qs.set('workspaceMode', opts.workspaceMode);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiJson<{ matters: Matter[] }>('GET', `/legal/matters${suffix}`);
  },

  createMatter: (body: CreateMatterInput) =>
    apiJson<{ matter: Matter; parties?: MatterParty[] }>('POST', '/legal/matters', body),

  updateMatter: (matterId: string, patch: UpdateMatterInput) =>
    apiJson<{ matter: Matter }>('PATCH', `/legal/matters/${encodeURIComponent(matterId)}`, patch),

  deleteMatter: (matterId: string) =>
    apiJson<{ ok: true }>('DELETE', `/legal/matters/${encodeURIComponent(matterId)}`),

  checkConflicts: (body: {
    parties: { fullName: string; role: string; aliases?: string[] }[];
    excludeMatterId?: string;
  }) => apiJson<ConflictCheckResult>('POST', '/legal/conflicts/check', body),

  listParties: (matterId: string) =>
    apiJson<{ parties: MatterParty[] }>('GET', `/legal/matters/${encodeURIComponent(matterId)}/parties`),

  addParty: (matterId: string, party: CreateMatterPartyInput) =>
    apiJson<{ party: MatterParty }>('POST', `/legal/matters/${encodeURIComponent(matterId)}/parties`, party),

  listEvidence: (matterId: string) =>
    apiJson<{ evidence: MatterEvidence[] }>('GET', `/legal/matters/${encodeURIComponent(matterId)}/evidence`),

  uploadEvidence: async (
    matterId: string,
    payload: UploadEvidenceInput,
    onProgress?: (p: UploadProgress) => void,
    signal?: AbortSignal,
  ): Promise<{ evidence: MatterEvidence; ocr?: { ocrPerformed?: boolean; hasTextLayer?: boolean; deferred?: boolean; warning?: string } | null }> => {
    if (payload.file.size > MAX_EVIDENCE_BYTES) {
      throw new ApiError(
        413,
        `File exceeds the 500 MB upload limit (${(payload.file.size / 1024 / 1024).toFixed(1)} MB).`,
      );
    }
    const headers: Record<string, string> = {
      'X-Source-Origin': encodeURIComponent(payload.sourceOrigin),
    };
    if (payload.exhibitLabel?.trim()) {
      headers['X-Exhibit-Label'] = encodeURIComponent(payload.exhibitLabel.trim());
    }
    if (payload.publicationBanNote?.trim() || payload.publicationBanStatute?.trim()) {
      headers['X-Publication-Ban'] = encodeURIComponent(
        JSON.stringify({
          active: true,
          statuteRef: payload.publicationBanStatute?.trim() || undefined,
          note: payload.publicationBanNote?.trim() || undefined,
        }),
      );
    }

    return uploadBinaryWithProgress<{
      evidence: MatterEvidence;
      ocr?: { ocrPerformed?: boolean; hasTextLayer?: boolean; deferred?: boolean; warning?: string } | null;
    }>(
      `/api/legal/matters/${encodeURIComponent(matterId)}/evidence`,
      payload.file,
      headers,
      onProgress,
      MAX_EVIDENCE_BYTES,
      signal,
    );
  },

  listCitations: (matterId: string) =>
    apiJson<{ citations: MatterCitation[] }>('GET', `/legal/matters/${encodeURIComponent(matterId)}/citations`),

  listDeadlines: (matterId: string) =>
    apiJson<{ deadlines: MatterDeadline[] }>('GET', `/legal/matters/${encodeURIComponent(matterId)}/deadlines`),

  createDeadline: (
    matterId: string,
    body: { title: string; dueAt: number; ruleRef?: string; notes?: string },
  ) =>
    apiJson<{ deadline: MatterDeadline }>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/deadlines`,
      body,
    ),

  computeDeadlines: (body: {
    jurisdiction: string;
    eventType: string;
    triggerDate: string;
    matterId?: string;
    save?: boolean;
  }) =>
    apiJson<{ deadlines: ComputedDeadline[]; saved?: MatterDeadline[] }>(
      'POST',
      '/legal/deadlines/compute',
      body,
    ),

  deadlinesIcsUrl: (matterId: string): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/deadlines.ics`,

  listFilingChecks: (matterId: string) =>
    apiJson<{ filingChecks: MatterFilingCheck[] }>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/filing-checks`,
    ),

  assembleDocument: (matterId: string, spec: CourtDocumentSpecInput) =>
    apiJson<{
      filingCheck: MatterFilingCheck;
      docxPath?: string;
      filingPdfPath?: string;
      servicePdfPath?: string;
    }>('POST', `/legal/matters/${encodeURIComponent(matterId)}/assemble`, spec),

  validateFiling: (
    matterId: string,
    body: {
      spec?: CourtDocumentSpecInput;
      artifactPath?: string;
      formCode?: string;
      jurisdiction?: string;
    },
  ) =>
    apiJson<{ filingCheck: MatterFilingCheck }>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/validate`,
      body,
    ),

  attestFilingCheck: (matterId: string, checkId: string, attested = true) =>
    apiJson<{ filingCheck: MatterFilingCheck }>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/filing-checks/${encodeURIComponent(checkId)}/attest`,
      { attested },
    ),

  exportFilingUrl: (matterId: string, checkId: string, variant: FilingExportVariant): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/filing-checks/${encodeURIComponent(checkId)}/export?variant=${encodeURIComponent(variant)}`,

  listTimeEntries: (matterId: string) =>
    apiJson<{ entries: MatterTimeEntry[]; totalMinutes?: number; billableMinutes?: number }>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/time`,
    ),

  addTimeEntry: (
    matterId: string,
    body: { durationMinutes: number; description: string; billable?: boolean; runId?: string },
  ) =>
    apiJson<{ entry: MatterTimeEntry }>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/time`,
      body,
    ),

  timeCsvUrl: (matterId: string): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/time.csv`,

  installCanlawPreset: () =>
    apiJson<{
      ok: boolean;
      created?: boolean;
      server?: { id: string; name: string; slug: string; status: string; toolCount?: number };
      testResult?: { ok: boolean; latencyMs?: number; error?: string };
      message?: string;
    }>('POST', '/mcp-servers/presets/canlaw', {}),

  installGraphitiPreset: () =>
    apiJson<{
      ok: boolean;
      created?: boolean;
      server?: { id: string; name: string; slug: string; status: string; toolCount?: number };
      testResult?: { ok: boolean; latencyMs?: number; error?: string };
      message?: string;
    }>('POST', '/mcp-servers/presets/graphiti-legal', {}),

  // ---------------- Wave 2 Legal Workbench Endpoints ----------------

  deployLegalTeam: (body?: DeployLegalTeamInput) =>
    apiJson<DeployLegalTeamResult>('POST', '/legal/deploy-team', body ?? {}),

  filingPdfInfo: (
    matterId: string,
    checkId: string,
    variant?: 'filing_copy' | 'service_copy',
  ) => {
    const qs = variant ? `?variant=${encodeURIComponent(variant)}` : '';
    return apiJson<PdfInfoResponse>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/filing-checks/${encodeURIComponent(checkId)}/pdf-info${qs}`,
    );
  },

  filingPdfPageUrl: (
    matterId: string,
    checkId: string,
    page: number,
    variant?: 'filing_copy' | 'service_copy',
  ): string => {
    const qs = variant ? `?variant=${encodeURIComponent(variant)}` : '';
    return `/api/legal/matters/${encodeURIComponent(matterId)}/filing-checks/${encodeURIComponent(checkId)}/page/${encodeURIComponent(String(page))}${qs}`;
  },

  evidencePdfInfo: (matterId: string, evidenceId: string) =>
    apiJson<PdfInfoResponse>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/evidence/${encodeURIComponent(evidenceId)}/pdf-info`,
    ),

  evidencePdfPageUrl: (matterId: string, evidenceId: string, page: number): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/evidence/${encodeURIComponent(evidenceId)}/page/${encodeURIComponent(String(page))}`,

  screenEvidence: (matterId: string, evidenceId: string) =>
    apiJson<EvidenceScreenResult>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/evidence/${encodeURIComponent(evidenceId)}/screen`,
      {},
    ),

  ocrEvidence: (matterId: string, evidenceId: string) =>
    apiJson<EvidenceOcrResult>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/evidence/${encodeURIComponent(evidenceId)}/ocr`,
      {},
    ),

  getSchedules: (matterId: string) =>
    apiJson<Rule4061SchedulesResponse>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/schedules`,
    ),

  bundleMotionRecord: (matterId: string, body: BundleMotionRecordInput) =>
    apiJson<BundleMotionRecordResult>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/bundle-record`,
      body,
    ),

  workspacePdfInfo: (botId: string, path: string) =>
    apiJson<PdfInfoResponse>(
      'GET',
      `/bots/${encodeURIComponent(botId)}/files/pdf-info?path=${encodeURIComponent(path)}`,
    ),

  workspacePdfPageUrl: (botId: string, path: string, page: number): string =>
    `/api/bots/${encodeURIComponent(botId)}/files/pdf-page?path=${encodeURIComponent(path)}&page=${encodeURIComponent(String(page))}`,

  // ---------------- Step 0: Interactive Case Coach Guide ----------------

  getCaseGuide: (matterId: string, track?: ProceedingTrack) => {
    const qs = track ? `?track=${encodeURIComponent(track)}` : '';
    return apiJson<{ ok: true; guide: CaseGuideResponse }>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/guide${qs}`,
    );
  },

  updateCaseGuide: (
    matterId: string,
    patch: { proceedingTrack?: ProceedingTrack; manualSteps?: Record<string, boolean> },
  ) =>
    apiJson<{ ok: true; guide: CaseGuideResponse }>(
      'PATCH',
      `/legal/matters/${encodeURIComponent(matterId)}/guide`,
      patch,
    ),

  // ---------------- Step 3: Official Fillable Government Court Forms ----------------

  listOfficialForms: (jurisdiction?: string) => {
    const qs = jurisdiction ? `?jurisdiction=${encodeURIComponent(jurisdiction)}` : '';
    return apiJson<{ ok: true; forms: OfficialFormTemplate[] }>('GET', `/legal/forms${qs}`);
  },

  inspectFormTemplate: (matterId: string, evidenceId: string) =>
    apiJson<InspectedFormTemplate>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/forms/inspect`,
      { evidenceId },
    ),

  fillOfficialForm: (
    matterId: string,
    body: {
      templateId?: string;
      evidenceId?: string;
      title?: string;
      values: Record<string, unknown>;
      aiUsed?: boolean;
    },
  ) =>
    apiJson<{
      ok: true;
      mode: 'builtin_template' | 'acroform_pdf' | 'docx_template';
      filingCheck: MatterFilingCheck;
      filledFields: string[];
      flattened?: boolean;
      isPdfA?: boolean;
    }>('POST', `/legal/matters/${encodeURIComponent(matterId)}/forms/fill`, body),

  // ---------------- Step 4: Firm Precedent Library & Chronological Evidence Timeline ----------------

  listPrecedents: (opts?: { jurisdiction?: string; category?: string; query?: string }) => {
    const sp = new URLSearchParams();
    if (opts?.jurisdiction) sp.set('jurisdiction', opts.jurisdiction);
    if (opts?.category) sp.set('category', opts.category);
    if (opts?.query) sp.set('q', opts.query);
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    return apiJson<{ ok: true; precedents: LegalPrecedent[] }>('GET', `/legal/precedents${qs}`);
  },

  promotePrecedent: (body: {
    title: string;
    category?: string;
    jurisdiction?: string;
    formCode?: string;
    matterId?: string | null;
    evidenceId?: string | null;
    sourceOrigin?: SourceOrigin;
    rawText?: string;
    tags?: string[];
  }) =>
    apiJson<{
      ok: true;
      precedent: LegalPrecedent;
      scrub: { scrubbedText: string; replacementsCount: number; redactedCategories: string[] };
    }>('POST', '/legal/precedents/promote', body),

  deletePrecedent: (precedentId: string) =>
    apiJson<{ ok: true }>('DELETE', `/legal/precedents/${encodeURIComponent(precedentId)}`),

  getMatterTimeline: (matterId: string) =>
    apiJson<{ ok: true; timeline: MatterTimelineResult }>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/timeline`,
    ),

  timelineCsvUrl: (matterId: string): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/timeline.csv`,

  timelineDocxUrl: (matterId: string): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/timeline.docx`,

  getMatterContradictions: (matterId: string) =>
    apiJson<{ ok: true; report: MatterContradictionsReport }>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/contradictions`,
    ),

  exportContradictionsDocxUrl: (matterId: string): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/contradictions.docx`,

  getMatterHearingPrep: (matterId: string, minutes = 30) =>
    apiJson<{ ok: true; pack: HearingPrepPack }>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/hearing-prep?minutes=${encodeURIComponent(String(minutes))}`,
    ),

  exportHearingPrepDocxUrl: (matterId: string, minutes = 30): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/hearing-prep.docx?minutes=${encodeURIComponent(String(minutes))}`,

  exportHearingPrepPdfUrl: (matterId: string, minutes = 30): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/hearing-prep.pdf?minutes=${encodeURIComponent(String(minutes))}`,

  // ---------------- Destructive PDF Redactor & 1-Click Court Portal Filing Package ZIP ----------------

  redactEvidencePdf: (
    matterId: string,
    evidenceId: string,
    body: {
      autoDetect?: RedactCategory[];
      customTerms?: string[];
      manualBoxes?: { page: number; x: number; y: number; width: number; height: number }[];
      includeMatterMinorsAndParties?: boolean;
      dpi?: number;
      makeSearchable?: boolean;
    } = {},
  ) =>
    apiJson<RedactExhibitResult>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/evidence/${encodeURIComponent(evidenceId)}/redact`,
      body,
    ),

  previewPortalPackage: (matterId: string, filingCheckIds?: string[]) => {
    const qs = filingCheckIds?.length
      ? `?filingCheckIds=${encodeURIComponent(filingCheckIds.join(','))}`
      : '';
    return apiJson<{ ok: true; preview: PortalPackagePreview }>(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/portal-package/preview${qs}`,
    );
  },

  downloadPortalPackageZip: async (
    matterId: string,
    filingCheckIds?: string[],
  ): Promise<{ filename: string; blob: Blob; sha256: string | null; fileCount: number }> => {
    const res = await fetch(
      `/api/legal/matters/${encodeURIComponent(matterId)}/portal-package.zip`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(filingCheckIds?.length ? { filingCheckIds } : {}),
      },
    );
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson?.error || `Portal package export failed (HTTP ${res.status})`);
    }
    const disp = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/i.exec(disp);
    const filename = m?.[1] || `${matterId}-portal-package.zip`;
    const blob = await res.blob();
    return {
      filename,
      blob,
      sha256: res.headers.get('X-Portal-Package-Sha256'),
      fileCount: Number(res.headers.get('X-Portal-Package-Files') || '0'),
    };
  },

  // ---------------- Bates Stamping & Production Index ----------------

  batesStampExhibits: (
    matterId: string,
    body: {
      evidenceIds?: string[];
      prefix?: string;
      startNumber?: number;
      padWidth?: number;
      position?: BatesPosition;
      includeMergedPdf?: boolean;
    } = {},
  ) =>
    apiJson<BatesBatchResult>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/evidence/bates-stamp`,
      body,
    ),

  batesDownloadUrl: (matterId: string, batchId: string, kind: 'zip' | 'pdf' | 'csv' = 'zip'): string =>
    `/api/legal/matters/${encodeURIComponent(matterId)}/bates/${encodeURIComponent(batchId)}/download?kind=${kind}`,

  // ---------------- Ontario Form 57B Costs Outline & Bill of Costs ----------------

  computeCostsOutline: (
    matterId: string,
    body: {
      hourlyRateCad?: number;
      scale?: CostsScale;
      hstRate?: number;
      partySeeking?: string;
      counselName?: string;
      yearOfCall?: string;
      offerToSettleNote?: string;
      disbursements?: CostsDisbursementInput[];
    } = {},
  ) =>
    apiJson<{ ok: true; outline: CostsOutlinePack }>(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/costs-outline`,
      body,
    ),

  downloadCostsOutline: async (
    matterId: string,
    format: 'docx' | 'pdf',
    body: {
      hourlyRateCad?: number;
      scale?: CostsScale;
      hstRate?: number;
      partySeeking?: string;
      counselName?: string;
      yearOfCall?: string;
      offerToSettleNote?: string;
      disbursements?: CostsDisbursementInput[];
    } = {},
  ): Promise<{ filename: string; blob: Blob }> => {
    const res = await fetch(
      `/api/legal/matters/${encodeURIComponent(matterId)}/costs-outline.${format}`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson?.error || `Costs Outline export failed (HTTP ${res.status})`);
    }
    const disp = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/i.exec(disp);
    const filename = m?.[1] || `${matterId}-form-57b-costs-outline.${format}`;
    return { filename, blob: await res.blob() };
  },

  // ---------------- Guided SRL Intake Wizard & Encrypted Matter Archive ----------------

  applySrlIntake: (body: {
    matterId?: string;
    situationCategory: SrlSituationCategory;
    jurisdictionId?: string;
    matterTitle?: string;
    courtFileNumber?: string;
    privacyTier?: PrivacyTier;
    myFullName: string;
    myRole?: string;
    opposingNames: string[];
    minorNames?: string[];
    summaryPlainEnglish: string;
    reliefSought: string;
    keyEvents?: { date: string; description: string }[];
    hearingDate?: string;
    serviceDate?: string;
  }) => apiJson<SrlIntakeResult>('POST', '/legal/intake/guided', body),

  exportEncryptedMatterArchive: async (
    matterId: string,
    passphrase: string,
  ): Promise<{ filename: string; blob: Blob; sha256: string | null }> => {
    const res = await fetch(
      `/api/legal/matters/${encodeURIComponent(matterId)}/export-archive`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passphrase }),
      },
    );
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson?.error || `Encrypted archive export failed (HTTP ${res.status})`);
    }
    const disp = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/i.exec(disp);
    return {
      filename: m?.[1] || `${matterId}.matter.enc`,
      blob: await res.blob(),
      sha256: res.headers.get('X-Archive-Sha256'),
    };
  },

  importEncryptedMatterArchive: async (
    file: File,
    passphrase: string,
    titleOverride?: string,
  ): Promise<ImportMatterArchiveResult> => {
    const form = new FormData();
    form.append('file', file);
    form.append('passphrase', passphrase);
    if (titleOverride?.trim()) form.append('titleOverride', titleOverride.trim());
    const res = await fetch('/api/legal/matters/import-archive', {
      method: 'POST',
      credentials: 'same-origin',
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Archive import failed (HTTP ${res.status})`);
    }
    return data as ImportMatterArchiveResult;
  },

  // Trust Retainer Ledger (LSO By-Law 9) & Legal Invoices
  getTrustLedger(matterId: string): Promise<{ ok: true; ledger: TrustLedgerSummary }> {
    return apiJson('GET', `/legal/matters/${encodeURIComponent(matterId)}/trust-ledger`);
  },
  recordTrustEntry(
    matterId: string,
    payload: {
      entryType: TrustEntryType;
      amountCad: number;
      referenceNumber?: string;
      payeeOrPayor?: string;
      description: string;
      entryDate?: string;
    },
  ): Promise<{ ok: true; entry: TrustLedgerEntry; ledger: TrustLedgerSummary }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/trust-ledger`, payload);
  },
  listInvoices(matterId: string): Promise<{ ok: true; invoices: MatterInvoice[] }> {
    return apiJson('GET', `/legal/matters/${encodeURIComponent(matterId)}/invoices`);
  },
  generateInvoice(
    matterId: string,
    payload: {
      hourlyRateCad?: number;
      hstRate?: number;
      clientName?: string;
      counselName?: string;
      dueDays?: number;
      applyFromTrust?: boolean;
      notes?: string;
      disbursements?: { description: string; amountCad: number; taxable?: boolean }[];
    },
  ): Promise<{ ok: true; invoice: MatterInvoice; ledger: TrustLedgerSummary }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/invoices`, payload);
  },
  exportInvoiceUrl(matterId: string, invoiceId: string, format: 'pdf' | 'docx' = 'pdf'): string {
    return `/api/legal/matters/${encodeURIComponent(matterId)}/invoices/${encodeURIComponent(invoiceId)}/export?format=${format}`;
  },

  // Multi-User Firm RBAC & MacDonald Estate Ethical-Wall Access List
  listMatterMembers(
    matterId: string,
  ): Promise<{ ok: true; myRole: MatterMemberRole; members: MatterMember[] }> {
    return apiJson('GET', `/legal/matters/${encodeURIComponent(matterId)}/members`);
  },
  upsertMatterMember(
    matterId: string,
    payload: {
      email: string;
      displayName?: string;
      role: MatterMemberRole;
      screenReason?: string;
    },
  ): Promise<{ ok: true; member: MatterMember }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/members`, payload);
  },
  removeMatterMember(matterId: string, memberId: string): Promise<{ ok: true }> {
    return apiJson(
      'DELETE',
      `/legal/matters/${encodeURIComponent(matterId)}/members/${encodeURIComponent(memberId)}`,
    );
  },
};

export type SrlSituationCategory =
  | 'small_claims'
  | 'landlord_tenant'
  | 'human_rights'
  | 'civil_motion'
  | 'family'
  | 'federal_jr'
  | 'criminal_charter';

export interface SrlIntakeResult {
  ok: true;
  matter: Matter;
  createdNewMatter: boolean;
  recommendedJurisdiction: string;
  recommendedFormId: string;
  recommendedTrack: ProceedingTrack;
  partiesAdded: number;
  deadlinesAdded: number;
  conflictMatches: number;
  starterDraftRelPath: string;
  nextSteps: string[];
}

export interface ImportMatterArchiveResult {
  ok: true;
  matter: Matter;
  partiesImported: number;
  deadlinesImported: number;
  citationsImported: number;
  timeEntriesImported: number;
  evidenceImported: number;
  restrictedOriginWarning: string | null;
  verifiedManifestCount: number;
}

export type BatesPosition = 'bottom-right' | 'bottom-center' | 'top-right';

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

export type CostsScale = 'partial' | 'substantial' | 'full';

export interface CostsDisbursementInput {
  description: string;
  amountCad: number;
  taxable?: boolean;
}

export interface CostsScaleTotals {
  scale: CostsScale;
  multiplier: number;
  feesCad: number;
  feesHstCad: number;
  taxableDisbursementsCad: number;
  disbursementsHstCad: number;
  nonTaxableDisbursementsCad: number;
  totalHstCad: number;
  grandTotalCad: number;
}

export interface CostsOutlinePack {
  matterId: string;
  matterTitle: string;
  courtFileNumber: string | null;
  jurisdictionId: string;
  courtName: string;
  formCode: string;
  generatedAt: string;
  partySeeking: string;
  counselName: string;
  yearOfCall: string;
  hourlyRateCad: number;
  selectedScale: CostsScale;
  hstRate: number;
  offerToSettleNote: string | null;
  totalMinutes: number;
  billableMinutes: number;
  billableHours: number;
  nonBillableHours: number;
  lineItems: {
    id: string;
    date: string;
    description: string;
    durationMinutes: number;
    hours: number;
    billable: boolean;
    fullFeeCad: number;
    substantialFeeCad: number;
    partialFeeCad: number;
  }[];
  disbursements: {
    description: string;
    amountCad: number;
    taxable: boolean;
    hstCad: number;
    totalCad: number;
  }[];
  scales: {
    partial: CostsScaleTotals;
    substantial: CostsScaleTotals;
    full: CostsScaleTotals;
  };
  rule57Factors: string[];
  disclaimer: string;
}

export type TrustEntryType =
  | 'retainer_deposit'
  | 'trust_disbursement'
  | 'trust_to_general_transfer'
  | 'refund_to_client';

export interface TrustLedgerEntry {
  id: string;
  matterId: string;
  userId: string;
  entryType: TrustEntryType;
  amountCents: number;
  amountCad: number;
  balanceAfterCents: number;
  balanceAfterCad: number;
  referenceNumber: string;
  payeeOrPayor: string;
  description: string;
  entryDate: string;
  createdAt: number;
}

export interface TrustLedgerSummary {
  matterId: string;
  currentBalanceCents: number;
  currentBalanceCad: number;
  totalDepositsCents: number;
  totalWithdrawalsCents: number;
  entries: TrustLedgerEntry[];
}

export interface MatterInvoice {
  id: string;
  matterId: string;
  userId: string;
  invoiceNumber: string;
  issueDate: string;
  dueDate: string;
  clientName: string;
  counselName: string;
  hourlyRateCents: number;
  feesCents: number;
  disbursementsCents: number;
  hstRate: number;
  hstCents: number;
  totalCents: number;
  trustAppliedCents: number;
  balanceDueCents: number;
  status: 'draft' | 'issued' | 'paid' | 'void';
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export type MatterMemberRole =
  | 'lead_counsel'
  | 'associate'
  | 'paralegal'
  | 'client_viewer'
  | 'screened_out';

export interface MatterMember {
  id: string;
  matterId: string;
  userId: string | null;
  email: string;
  displayName: string;
  role: MatterMemberRole;
  screenReason: string;
  grantedBy: string;
  createdAt: number;
  updatedAt: number;
}

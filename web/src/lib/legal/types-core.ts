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
  mediaEligibleForTranscription?: boolean;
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
  includeGraphiti?: boolean;
  createWarRoom?: boolean;
  syncPrompts?: boolean;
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
  promptsSynced?: number;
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

import type {
  Matter,
  MatterContradictionsReport,
  MatterFilingCheck,
  ProceedingTrack,
  WorkspaceMode,
} from './types-core';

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

import { ApiError, apiJson } from '../http';
import { uploadBinaryWithProgress, type UploadProgress } from '../upload';
import { MAX_EVIDENCE_BYTES } from './constants';
import type {
  BundleMotionRecordInput,
  BundleMotionRecordResult,
  CaseGuideResponse,
  ComputedDeadline,
  ConflictCheckResult,
  CourtDocumentSpecInput,
  CreateMatterInput,
  CreateMatterPartyInput,
  DeployLegalTeamInput,
  DeployLegalTeamResult,
  EvidenceOcrResult,
  EvidenceScreenResult,
  FilingExportVariant,
  InspectedFormTemplate,
  JurisdictionSummary,
  LegalPrecedent,
  Matter,
  MatterCitation,
  MatterContradictionsReport,
  MatterDeadline,
  MatterEvidence,
  MatterFilingCheck,
  MatterParty,
  MatterTimeEntry,
  MatterTimelineResult,
  OfficialFormTemplate,
  PdfInfoResponse,
  PrivacyTier,
  ProceedingTrack,
  Rule4061SchedulesResponse,
  SourceOrigin,
  UpdateMatterInput,
  UpdateProfileInput,
  UploadEvidenceInput,
  UserLegalProfile,
  WorkspaceMode,
} from './types-core';
import type {
  BatesBatchResult,
  BatesPosition,
  CostsDisbursementInput,
  CostsOutlinePack,
  CostsScale,
  HearingPrepPack,
  ImportMatterArchiveResult,
  MatterInvoice,
  MatterMember,
  MatterMemberRole,
  PortalPackagePreview,
  RedactCategory,
  RedactExhibitResult,
  SrlIntakeResult,
  SrlSituationCategory,
  TrustEntryType,
  TrustLedgerEntry,
  TrustLedgerSummary,
} from './types-litigation';

export const legalCoreApi = {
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

  updateDeadline: (
    matterId: string,
    deadlineId: string,
    patch: { title?: string; dueAt?: number; ruleRef?: string; status?: 'open' | 'completed' | 'missed'; notes?: string },
  ) =>
    apiJson<{ deadline: MatterDeadline }>(
      'PATCH',
      `/legal/matters/${encodeURIComponent(matterId)}/deadlines/${encodeURIComponent(deadlineId)}`,
      patch,
    ),

  deleteDeadline: (matterId: string, deadlineId: string) =>
    apiJson<{ ok: boolean }>(
      'DELETE',
      `/legal/matters/${encodeURIComponent(matterId)}/deadlines/${encodeURIComponent(deadlineId)}`,
    ),

  uploadAuthorityPdf: async (
    matterId: string,
    file: File,
    citation: string,
    canliiUrl?: string | null,
  ) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('isAuthorityPdf', 'true');
    fd.append('sourceOrigin', 'public_record');
    fd.append('citation', citation.trim());
    fd.append('exhibitLabel', `Authority — ${citation.trim().slice(0, 60)}`);
    if (canliiUrl) fd.append('canliiUrl', canliiUrl);
    const res = await fetch(`/api/legal/matters/${encodeURIComponent(matterId)}/evidence`, {
      method: 'POST',
      credentials: 'same-origin',
      body: fd,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `Authority PDF upload failed (HTTP ${res.status})`);
    return data as { evidence: MatterEvidence; authorityCitation?: MatterCitation | null };
  },

  computeDeadlines: (body: {
    jurisdiction: string;
    eventType: string;
    triggerDate: string;
    matterId?: string;
    save?: boolean;
  }) =>
    apiJson<{ deadlines: ComputedDeadline[]; saved?: MatterDeadline[]; warnings?: string[] }>(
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

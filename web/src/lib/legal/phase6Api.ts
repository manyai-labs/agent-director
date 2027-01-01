import { apiJson } from '../http';
import type { Matter, MatterEvidence, SourceOrigin } from './types-core';
import type { MatterMemberRole } from './types-litigation';

export interface MatterDisclosureMount {
  id: string;
  matterId: string;
  userId: string;
  label: string;
  hostPath: string;
  sourceOrigin: SourceOrigin;
  publicationBan: { active?: boolean; note?: string } | null;
  fileCount: number;
  totalBytes: number;
  available: boolean;
  createdAt: number;
  updatedAt: number;
}

export type MatterPermission =
  | 'read'
  | 'write_evidence'
  | 'draft_filing'
  | 'attest_export'
  | 'manage_billing'
  | 'manage_members'
  | 'delete_matter';

export interface DisclosureIndexStats {
  mountId: string;
  matterId: string;
  indexedFiles: number;
  indexedPages: number;
  totalChars: number;
  hostileFlaggedPages: number;
  lastIndexedAt: number | null;
}

export interface LegalJobRecord {
  id: string;
  matterId: string;
  userId: string;
  jobKind: 'index_disclosure' | 'ocr_exhibit' | 'bundle_motion_record' | 'bates_stamp' | 'transcribe_media';
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  progressPct: number;
  progressMessage: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface MatterDetailResponse {
  matter: Matter;
  myRole: MatterMemberRole | null;
  myPermissions: MatterPermission[];
}

export interface LegalMcpHealthResponse {
  ok: true;
  checkedAt: number;
  canlaw: {
    installed: boolean;
    active: boolean;
    status: string;
    toolCount: number;
    lastError: string | null;
  };
  graphiti: {
    installed: boolean;
    active: boolean;
    reachable: boolean;
    latencyMs: number | null;
    status: string;
    toolCount: number;
    lastError: string | null;
  };
  whisper: {
    available: boolean;
    binary: string | null;
    kind: 'whisper' | 'whisper-cli' | null;
  };
}

export interface UpcomingDeadlineAlert {
  deadlineId: string;
  matterId: string;
  matterCode: string;
  matterTitle: string;
  jurisdiction: string;
  privacyTier: string;
  title: string;
  ruleRef: string | null;
  dueDate: string;
  daysUntilDue: number;
  threshold: '14d' | '7d' | '48h' | '24h' | 'overdue' | 'upcoming';
  urgency: 'critical' | 'high' | 'normal';
  alreadyNotified: boolean;
}

export interface TrustReconciliationResult {
  matterId: string;
  matterTitle: string;
  asOfDate: string;
  bookBalanceCents: number;
  bookBalanceCad: number;
  bankStatementBalanceCents: number;
  outstandingDepositsCents: number;
  outstandingChequesCents: number;
  adjustedBankBalanceCents: number;
  clientTrustListingCents: number;
  varianceBookVsBankCents: number;
  varianceBookVsClientCents: number;
  reconciled: boolean;
  entryCountThroughDate: number;
  summaryNote: string;
}

export interface TranscribeMediaResult {
  ok: boolean;
  evidenceId: string;
  matterId: string;
  engine: 'local_whisper' | 'manual_transcript' | 'unavailable';
  ocrTextRelPath: string | null;
  transcriptChars: number;
  segmentCount: number;
  warning?: string;
}

export interface RedlineSegment {
  op: 'equal' | 'insert' | 'delete';
  text: string;
}

export interface RedlineLine {
  kind: 'equal' | 'added' | 'removed' | 'modified';
  oldLineNumber: number | null;
  newLineNumber: number | null;
  segments: RedlineSegment[];
}

export interface RedlineDiffResult {
  title: string;
  originalLabel: string;
  revisedLabel: string;
  stats: {
    totalLines: number;
    addedLines: number;
    removedLines: number;
    modifiedLines: number;
    unchangedLines: number;
    addedWords: number;
    removedWords: number;
  };
  lines: RedlineLine[];
}

export interface CourtInterestResult {
  jurisdiction: string;
  mode: 'prejudgment' | 'postjudgment';
  statuteRef: string;
  quarterUsed: string;
  annualRatePct: number;
  principalCad: number;
  daysElapsed: number;
  perDiemCad: number;
  interestAccruedCad: number;
  totalPayableCad: number;
  disclaimer: string;
}

export interface ChildSupportResult {
  province: string;
  numberOfChildren: number;
  payorTableMonthlyCad: number;
  recipientTableMonthlyCad: number;
  netMonthlyTableSupportCad: number;
  payorDirection: 'payor_to_recipient' | 'recipient_to_payor' | 'even';
  payorIncomeSharePct: number;
  monthlySection7PayorShareCad: number;
  totalEstimatedMonthlyCad: number;
  over150kNote: string | null;
  disclaimer: string;
}

export interface SpouseNfpBreakdown {
  name: string;
  valuationDateNetWorthCad: number;
  deductionsAndExclusionsCad: number;
  rawNfpCad: number;
  statutoryNfpCad: number;
  flooredAtZero: boolean;
}

export interface EqualizationResult {
  statuteRef: string;
  spouseA: SpouseNfpBreakdown;
  spouseB: SpouseNfpBreakdown;
  nfpDifferenceCad: number;
  equalizationPaymentCad: number;
  payorName: string | null;
  recipientName: string | null;
  summary: string;
  disclaimer: string;
}

export interface SpousalSupportSsagResult {
  formulaUsed: 'without_child_support' | 'with_child_support';
  grossIncomeDiffCad: number;
  lowMonthlyCad: number;
  midMonthlyCad: number;
  highMonthlyCad: number;
  durationMinYears: number;
  durationMaxYears: number | null;
  indefiniteDurationTriggered: boolean;
  indefiniteReason: string | null;
  summary: string;
  disclaimer: string;
}

export interface LtbNoticeFinding {
  code: string;
  severity: 'fatal_defect' | 'warning' | 'pass';
  rtaRef: string;
  message: string;
}

export interface LtbNoticeCheckResult {
  noticeType: 'N4' | 'N5' | 'N12' | 'N13';
  verdict: 'defective_void' | 'warnings_only' | 'prima_facie_valid';
  effectiveServiceDate: string;
  daysGiven: number;
  minimumDaysRequired: number;
  fatalDefectCount: number;
  warningCount: number;
  findings: LtbNoticeFinding[];
  plainEnglishSummary: string;
  disclaimer: string;
}

export interface ServedTriageResult {
  detectedKind: string;
  detectedLabel: string;
  jurisdiction: string;
  servedDate: string;
  responseDueDateIso: string;
  responseDaysCount: number;
  responseRuleRef: string;
  urgencyLevel: 'critical' | 'high' | 'normal';
  defaultRiskWarning: string;
  recommendedFormTemplateId: string | null;
  recommendedFormTitle: string;
  immediateChecklist: string[];
  savedDeadlineId: string | null;
  disclaimer: string;
}

export const legalPhase6Api = {
  getMatterDetail(matterId: string): Promise<MatterDetailResponse> {
    return apiJson('GET', `/legal/matters/${encodeURIComponent(matterId)}`);
  },

  getMcpHealth(): Promise<LegalMcpHealthResponse> {
    return apiJson('GET', '/legal/mcp-health');
  },

  getUpcomingDeadlines(
    horizonDays = 30,
  ): Promise<{ ok: true; alerts: UpcomingDeadlineAlert[]; criticalCount: number; highCount: number }> {
    return apiJson('GET', `/legal/deadlines/upcoming?horizonDays=${encodeURIComponent(String(horizonDays))}`);
  },

  checkDeadlineAlerts(): Promise<{
    ok: true;
    checked: number;
    triggered: number;
    externalChannelsSent: number;
    alerts: UpcomingDeadlineAlert[];
  }> {
    return apiJson('POST', '/legal/deadlines/check-alerts', {});
  },

  trustLedgerExportUrl(matterId: string, format: 'csv' | 'pdf' = 'pdf'): string {
    return `/api/legal/matters/${encodeURIComponent(matterId)}/trust-ledger.${format}`;
  },

  computeTrustReconciliation(
    matterId: string,
    payload: {
      asOfDate?: string;
      bankStatementBalanceCad: number;
      outstandingDepositsCad?: number;
      outstandingChequesCad?: number;
    },
  ): Promise<{ ok: true; reconciliation: TrustReconciliationResult }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/trust-reconciliation`, payload);
  },

  transcribeEvidence(
    matterId: string,
    evidenceId: string,
    payload: { language?: string; model?: string; manualTranscript?: string } = {},
  ): Promise<TranscribeMediaResult> {
    return apiJson(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/evidence/${encodeURIComponent(evidenceId)}/transcribe`,
      payload,
    );
  },

  computeRedline(
    matterId: string,
    payload: {
      title?: string;
      originalLabel?: string;
      revisedLabel?: string;
      originalText: string;
      revisedText: string;
    },
  ): Promise<{ ok: true; diff: RedlineDiffResult }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/redline`, payload);
  },

  downloadRedline: async (
    matterId: string,
    format: 'docx' | 'pdf',
    payload: {
      title?: string;
      originalLabel?: string;
      revisedLabel?: string;
      originalText: string;
      revisedText: string;
    },
  ): Promise<{ filename: string; blob: Blob }> => {
    const res = await fetch(
      `/api/legal/matters/${encodeURIComponent(matterId)}/redline.${format}`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson?.error || `Redline export failed (HTTP ${res.status})`);
    }
    const disp = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/i.exec(disp);
    return { filename: m?.[1] || `${matterId}-redline.${format}`, blob: await res.blob() };
  },

  calculateInterest(payload: {
    principalCad: number;
    startDate: string;
    endDate: string;
    jurisdiction?: string;
    mode: 'prejudgment' | 'postjudgment';
    nonPecuniaryPersonalInjury?: boolean;
    customAnnualRatePct?: number;
  }): Promise<{ ok: true; result: CourtInterestResult }> {
    return apiJson('POST', '/legal/calculators/interest', payload);
  },

  calculateChildSupport(payload: {
    payorAnnualIncomeCad: number;
    recipientAnnualIncomeCad?: number;
    numberOfChildren: number;
    province?: 'ON' | 'BC' | 'AB' | 'QC';
    sharedParenting?: boolean;
    annualSection7ExpensesCad?: number;
  }): Promise<{ ok: true; result: ChildSupportResult }> {
    return apiJson('POST', '/legal/calculators/child-support', payload);
  },

  calculateEqualization(payload: {
    spouseA: {
      name: string;
      valuationDateAssetsCad: number;
      valuationDateDebtsCad: number;
      dateOfMarriageNetAssetsExclMatrimonialHomeCad: number;
      excludedPropertyCad: number;
    };
    spouseB: {
      name: string;
      valuationDateAssetsCad: number;
      valuationDateDebtsCad: number;
      dateOfMarriageNetAssetsExclMatrimonialHomeCad: number;
      excludedPropertyCad: number;
    };
  }): Promise<{ ok: true; result: EqualizationResult }> {
    return apiJson('POST', '/legal/calculators/equalization', payload);
  },

  listDisclosureMounts(matterId: string): Promise<{ mounts: MatterDisclosureMount[] }> {
    return apiJson('GET', `/legal/matters/${encodeURIComponent(matterId)}/disclosure-mounts`);
  },

  attachDisclosureMount(
    matterId: string,
    payload: {
      hostPath: string;
      label?: string;
      sourceOrigin?: SourceOrigin;
      publicationBanNote?: string;
    },
  ): Promise<{ ok: true; mount: MatterDisclosureMount }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/disclosure-mounts`, payload);
  },

  detachDisclosureMount(matterId: string, mountId: string): Promise<{ ok: true }> {
    return apiJson(
      'DELETE',
      `/legal/matters/${encodeURIComponent(matterId)}/disclosure-mounts/${encodeURIComponent(mountId)}`,
    );
  },

  promoteDisclosureFile(
    matterId: string,
    mountId: string,
    payload: { relPath: string; exhibitLabel?: string },
  ): Promise<{ ok: true; evidence: MatterEvidence }> {
    return apiJson(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/disclosure-mounts/${encodeURIComponent(mountId)}/promote`,
      payload,
    );
  },

  listDisclosureFiles(
    matterId: string,
    mountId: string,
    subPath = '',
    limit = 120,
  ): Promise<{
    ok: true;
    mount: MatterDisclosureMount;
    subPath: string;
    entries: { name: string; relPath: string; kind: 'dir' | 'file'; sizeBytes?: number }[];
    truncated: boolean;
  }> {
    const qs = new URLSearchParams();
    if (subPath) qs.set('subPath', subPath);
    qs.set('limit', String(limit));
    return apiJson(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/disclosure-mounts/${encodeURIComponent(mountId)}/files?${qs.toString()}`,
    );
  },

  browseLocalFolders(dir?: string): Promise<{
    ok: true;
    currentDir: string;
    parentDir: string | null;
    canMountCurrent: boolean;
    quickRoots: { label: string; path: string }[];
    folders: { name: string; path: string; canMount: boolean }[];
  }> {
    const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
    return apiJson('GET', `/legal/local-folders${qs}`);
  },

  researchCitation(
    matterId: string,
    payload: {
      action:
        | 'verify_citation'
        | 'read_case'
        | 'note_up'
        | 'case_treatment'
        | 'search_case_law'
        | 'verify_authorities';
      citation?: string;
      query?: string;
      court?: string;
      text?: string;
    },
  ): Promise<{
    ok: boolean;
    action: string;
    result: unknown;
    capturedCount: number;
    citations: import('./types-core').MatterCitation[];
  }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/citations/research`, payload);
  },

  getCanlawUsage(): Promise<{ ok: true; available: boolean; usage: Record<string, unknown> | null }> {
    return apiJson('GET', '/legal/canlaw-usage');
  },

  listMatterDrafts(
    matterId: string,
  ): Promise<{ ok: true; drafts: { name: string; relPath: string; size: number; modifiedAt: number }[] }> {
    return apiJson('GET', `/legal/matters/${encodeURIComponent(matterId)}/drafts`);
  },

  readMatterDraft(
    matterId: string,
    filename: string,
  ): Promise<{ ok: true; filename: string; path: string; size: number; truncated: boolean; content: string }> {
    return apiJson(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/drafts/${encodeURIComponent(filename)}`,
    );
  },

  getAlertsSummary(): Promise<{
    ok: true;
    totalCount: number;
    overdueCount: number;
    criticalCount: number;
    deadlines: {
      id: string;
      matterId: string;
      matterTitle: string;
      title: string;
      dueAt: number;
      ruleRef: string;
      daysUntil: number;
      severity: 'overdue' | 'critical' | 'upcoming';
    }[];
    pendingAttestations: {
      checkId: string;
      matterId: string;
      matterTitle: string;
      formCode: string;
      verdict: string;
      createdAt: number;
    }[];
    dueRechecks: {
      id: string;
      matterId: string | null;
      leadId: string | null;
      recheckKind: string;
      reason: string;
      runAfterMs: number;
    }[];
  }> {
    return apiJson('GET', '/legal/alerts-summary');
  },

  async uploadClientPortalDocument(
    matterId: string,
    file: File,
    label?: string,
  ): Promise<{ ok: true; evidence: MatterEvidence }> {
    const res = await fetch(`/api/legal/matters/${encodeURIComponent(matterId)}/client-upload`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Legal-Filename': encodeURIComponent(file.name),
        'X-Legal-Mime-Type': file.type || 'application/octet-stream',
        ...(label ? { 'X-Legal-Exhibit-Label': encodeURIComponent(label) } : {}),
      },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `Upload failed (HTTP ${res.status})`);
    return data;
  },

  getDisclosureIndexStats(
    matterId: string,
    mountId: string,
  ): Promise<{ ok: true; stats: DisclosureIndexStats | null }> {
    return apiJson(
      'GET',
      `/legal/matters/${encodeURIComponent(matterId)}/disclosure-mounts/${encodeURIComponent(mountId)}/index-stats`,
    );
  },

  startDisclosureIndex(
    matterId: string,
    mountId: string,
    payload: { maxFiles?: number } = {},
  ): Promise<{ ok: true; job: LegalJobRecord }> {
    return apiJson(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/disclosure-mounts/${encodeURIComponent(mountId)}/index`,
      payload,
    );
  },

  listLegalJobs(matterId: string): Promise<{ ok: true; jobs: LegalJobRecord[] }> {
    return apiJson('GET', `/legal/matters/${encodeURIComponent(matterId)}/jobs`);
  },

  enqueueLegalJob(
    matterId: string,
    payload: { jobKind: LegalJobRecord['jobKind']; payload: Record<string, unknown> },
  ): Promise<{ ok: true; job: LegalJobRecord }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/jobs`, payload);
  },

  cancelLegalJob(matterId: string, jobId: string): Promise<{ ok: true; job: LegalJobRecord }> {
    return apiJson(
      'POST',
      `/legal/matters/${encodeURIComponent(matterId)}/jobs/${encodeURIComponent(jobId)}/cancel`,
      {},
    );
  },

  assembleBookOfAuthorities(
    matterId: string,
    payload: {
      title?: string;
      citationIds?: string[];
      includeMetadataOnlyStubs?: boolean;
      includeBacksheet?: boolean;
    } = {},
  ): Promise<{
    ok: true;
    title: string;
    includedCount: number;
    fullTextCount: number;
    metadataOnlyCount: number;
    excludedUnverifiedCount: number;
    totalPages: number;
    filingCheckId: string;
    filingCheck: { id: string; verdict: string; formCode: string };
    warnings: string[];
  }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/boa`, payload);
  },

  calculateSpousalSupport(payload: {
    payorAnnualIncomeCad: number;
    recipientAnnualIncomeCad: number;
    yearsOfCohabitation: number;
    recipientAgeAtSeparation: number;
    numberOfChildren?: number;
    province?: 'ON' | 'BC' | 'AB' | 'QC';
  }): Promise<{ ok: true; result: SpousalSupportSsagResult }> {
    return apiJson('POST', '/legal/calculators/spousal-support', payload);
  },

  validateLtbNotice(payload: {
    noticeType: 'N4' | 'N5' | 'N12' | 'N13';
    servedDate: string;
    terminationDate: string;
    rentPeriod?: 'monthly' | 'weekly' | 'daily';
    rentDueDay?: number;
    fixedTermEndDate?: string;
    claimedArrearsCad?: number;
    verifiedRentOwedCad?: number;
    isSecondN5WithinSixMonths?: boolean;
    compensationPaidOrOffered?: boolean;
    complexUnitCount?: number;
    landlordIsCorporation?: boolean;
    servedByMail?: boolean;
  }): Promise<{ ok: true; result: LtbNoticeCheckResult }> {
    return apiJson('POST', '/legal/calculators/ltb-notice', payload);
  },

  triageServedDocument(
    matterId: string,
    payload: {
      servedDate: string;
      hearingDate?: string;
      documentKind?: string;
      pastedText?: string;
      saveDeadline?: boolean;
    },
  ): Promise<{ ok: true; result: ServedTriageResult }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/served-triage`, payload);
  },

  adjournDeadlines(
    matterId: string,
    payload: { oldHearingDate: string; newHearingDate: string; reason?: string },
  ): Promise<{
    ok: true;
    deltaDays: number;
    updatedDeadlines: unknown[];
    skippedCompletedCount: number;
  }> {
    return apiJson('POST', `/legal/matters/${encodeURIComponent(matterId)}/deadlines/adjourn`, payload);
  },

  async downloadAffidavitOfDocuments(
    matterId: string,
    format: 'docx' | 'pdf',
  ): Promise<{ filename: string; blob: Blob }> {
    const res = await fetch(
      `/api/legal/matters/${encodeURIComponent(matterId)}/affidavit-of-documents.${format}`,
      {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson?.error || `Form 30A export failed (HTTP ${res.status})`);
    }
    const disp = res.headers.get('Content-Disposition') || '';
    const m = /filename="([^"]+)"/i.exec(disp);
    return {
      filename: m?.[1] || `${matterId}-form-30a-affidavit-of-documents.${format}`,
      blob: await res.blob(),
    };
  },
};

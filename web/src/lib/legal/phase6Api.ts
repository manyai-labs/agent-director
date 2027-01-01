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
};

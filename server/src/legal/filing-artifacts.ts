import type { MatterFilingCheck } from '../types.js';

/**
 * Pure, cycle-free filing-check artifact extraction & API serialization helpers.
 * Kept separate from `legal/tools.ts` so standalone legal modules (`redactor.ts`,
 * `portal-zip.ts`, etc.) never trigger ESM circular imports via `store.ts` -> `agent/tools.ts`.
 */

export interface StoredFilingArtifactsMeta {
  docxRelPath: string | null;
  filingPdfRelPath: string | null;
  servicePdfRelPath: string | null;
  serviceDocxRelPath: string | null;
  dualCopy: boolean;
}

export function extractArtifactsMeta(check: MatterFilingCheck): StoredFilingArtifactsMeta {
  const ca = (check.citationAudit ?? {}) as Record<string, any>;
  const qa = (check.quoteAudit ?? {}) as Record<string, any>;
  const meta = (ca._artifacts ?? qa._artifacts ?? null) as Partial<StoredFilingArtifactsMeta> | null;
  const fallbackArtifact = check.artifactPath || null;
  return {
    docxRelPath: typeof meta?.docxRelPath === 'string' ? meta.docxRelPath : null,
    filingPdfRelPath:
      typeof meta?.filingPdfRelPath === 'string'
        ? meta.filingPdfRelPath
        : fallbackArtifact && fallbackArtifact.endsWith('.pdf')
          ? fallbackArtifact
          : null,
    servicePdfRelPath: typeof meta?.servicePdfRelPath === 'string' ? meta.servicePdfRelPath : null,
    serviceDocxRelPath: typeof meta?.serviceDocxRelPath === 'string' ? meta.serviceDocxRelPath : null,
    dualCopy: Boolean(meta?.dualCopy || meta?.servicePdfRelPath),
  };
}

export function serializeFilingCheckForApi(check: MatterFilingCheck) {
  const arts = extractArtifactsMeta(check);
  const ca = (check.citationAudit ?? {}) as Record<string, any>;
  const qa = (check.quoteAudit ?? {}) as Record<string, any>;

  const citationEntries = Array.isArray(ca.entries)
    ? ca.entries
    : Array.isArray(ca.citations)
      ? ca.citations
      : [];
  const quoteEntries = Array.isArray(qa.entries)
    ? qa.entries
    : Array.isArray(qa.quotes)
      ? qa.quotes
      : [];

  return {
    id: check.id,
    matterId: check.matterId,
    artifactPath: check.artifactPath,
    docxPath: arts.docxRelPath,
    filingPdfPath: arts.filingPdfRelPath,
    servicePdfPath: arts.servicePdfRelPath,
    hasDualCopy: arts.dualCopy,
    jurisdiction: check.jurisdiction,
    formCode: check.formCode,
    verdict: check.verdict,
    checks: check.checks.map((c) => ({
      ...c,
      status: c.severity,
      label: c.message,
    })),
    citationAudit: citationEntries,
    quoteAudit: quoteEntries,
    piiFindings: check.piiFindings.map((p) => ({
      ...p,
      kind: p.category,
      severity: check.verdict === 'block' ? ('block' as const) : ('warn' as const),
    })),
    attestedByUserAt: check.attestedByUserAt,
    createdAt: check.createdAt,
  };
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileCheck2,
  ShieldAlert,
  ShieldCheck,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  formatJurisdictionLabel,
  isSafeExternalUrl,
  legalApi,
  type CitationAuditEntry,
  type FilingCheckItem,
  type FilingExportVariant,
  type FilingVerdict,
  type MatterFilingCheck,
  type PiiFinding,
  type QuoteAuditEntry,
} from '../../lib/legalApi';
import { PdfPageViewer } from './PdfPageViewer';

export interface FilingCheckItemInput {
  id: string;
  layer: 1 | 2 | 3;
  category?: string;
  label?: string;
  message?: string;
  status?: FilingVerdict;
  severity?: FilingVerdict;
  ruleRef?: string;
  detail?: string;
}

export interface PiiFindingInput {
  kind?: string;
  category?: string;
  count: number;
  severity?: 'warn' | 'block';
  ruleRef?: string;
  location?: string;
}

export interface FilingCheckCardBody {
  card?: 'filing_check';
  checkId: string;
  matterId: string;
  jurisdiction: string;
  jurisdictionName?: string;
  formCode: string;
  documentTitle?: string;
  artifactPath?: string;
  docxPath?: string | null;
  pdfPath?: string | null;
  serviceCopyPath?: string | null;
  verdict: FilingVerdict;
  checks: FilingCheckItemInput[];
  citationAudit?: CitationAuditEntry[] | Record<string, unknown>;
  quoteAudit?: QuoteAuditEntry[] | Record<string, unknown>;
  piiFindings?: PiiFindingInput[];
  metadataOnlyWarnings?: string[];
  hasDualCopy?: boolean;
  hasDocx?: boolean;
  hasFilingPdf?: boolean;
  hasServicePdf?: boolean;
  attestedByUserAt?: number | null;
  summary?: string;
  status?: 'pending' | 'attested' | 'blocked';
}

export interface FilingCheckCardProps {
  body: FilingCheckCardBody;
  onAttested?: (updated: MatterFilingCheck) => void;
  onUploadAuthorityPdf?: () => void;
  defaultShowPreview?: boolean;
  hideInlinePreview?: boolean;
}

export function filingCheckToCardBody(
  check: MatterFilingCheck,
  opts?: { documentTitle?: string; jurisdictionName?: string; summary?: string },
): FilingCheckCardBody {
  const isMotionRecord = check.formCode.toUpperCase() === 'MOTION_RECORD';
  return {
    card: 'filing_check',
    checkId: check.id,
    matterId: check.matterId,
    jurisdiction: check.jurisdiction,
    jurisdictionName: opts?.jurisdictionName,
    formCode: check.formCode,
    documentTitle:
      opts?.documentTitle ??
      (isMotionRecord ? 'Motion Record Bundle' : `Form ${check.formCode} Court Filing`),
    artifactPath: check.artifactPath,
    docxPath: check.docxPath ?? null,
    pdfPath: check.filingPdfPath ?? null,
    serviceCopyPath: check.servicePdfPath ?? null,
    verdict: check.verdict,
    checks: check.checks ?? [],
    citationAudit: check.citationAudit ?? [],
    quoteAudit: check.quoteAudit ?? [],
    piiFindings: check.piiFindings ?? [],
    hasDualCopy: check.hasDualCopy ?? Boolean(check.servicePdfPath),
    hasDocx: check.docxPath !== null && (!isMotionRecord || Boolean(check.docxPath)),
    hasFilingPdf: check.filingPdfPath !== null || Boolean(check.artifactPath),
    hasServicePdf: Boolean(check.servicePdfPath),
    attestedByUserAt: check.attestedByUserAt ?? null,
    summary: opts?.summary,
  };
}

function verdictPillClass(verdict: FilingVerdict): string {
  if (verdict === 'pass') return 'wb-pill wb-pill--ok';
  if (verdict === 'warn') return 'wb-pill wb-pill--warn';
  return 'wb-pill wb-pill--danger';
}

function StatusGlyph({ status }: { status: FilingVerdict }) {
  if (status === 'pass') return <CheckCircle2 size={14} className="shrink-0 text-[var(--wb-ok-ink)]" />;
  if (status === 'warn') return <AlertTriangle size={14} className="shrink-0 text-[var(--wb-warn-ink)]" />;
  return <XCircle size={14} className="shrink-0 text-[var(--wb-danger-ink)]" />;
}

function summarizeLayer(items: FilingCheckItem[]): { pass: number; warn: number; block: number } {
  let pass = 0;
  let warn = 0;
  let block = 0;
  for (const item of items) {
    if (item.status === 'pass') pass++;
    else if (item.status === 'warn') warn++;
    else block++;
  }
  return { pass, warn, block };
}

function triggerFileDownload(url: string) {
  const a = document.createElement('a');
  a.href = url;
  a.rel = 'noopener';
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function normalizeCheck(c: FilingCheckItemInput): FilingCheckItem {
  const status: FilingVerdict = c.status ?? c.severity ?? 'pass';
  const layer: 1 | 2 = c.layer === 1 ? 1 : 2;
  return {
    id: c.id,
    layer,
    category: c.category,
    label: c.label ?? c.message ?? c.id,
    status,
    ruleRef: c.ruleRef,
    detail: c.detail,
  };
}

function normalizeCitationAudit(input: FilingCheckCardBody['citationAudit']): CitationAuditEntry[] {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  const arr = (input.entries ?? input.citations ?? input.items) as unknown;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    .map((x) => {
      const rawStatus = String(x.status ?? 'unverified');
      const status: CitationAuditEntry['status'] =
        rawStatus === 'verified' || rawStatus === 'verified_full_text'
          ? 'verified'
          : rawStatus === 'metadata_only'
            ? 'metadata_only'
            : rawStatus === 'caution'
              ? 'caution'
              : rawStatus === 'overturned'
                ? 'overturned'
                : 'unverified';
      return {
        citation: String(x.citation ?? x.raw ?? x.canonical ?? ''),
        canonicalCitation: typeof x.canonicalCitation === 'string'
          ? x.canonicalCitation
          : typeof x.canonical === 'string'
            ? x.canonical
            : undefined,
        status,
        canliiUrl: typeof x.canliiUrl === 'string' ? x.canliiUrl : null,
        court: typeof x.court === 'string' ? x.court : null,
        note: typeof x.note === 'string' ? x.note : undefined,
      };
    })
    .filter((x) => x.citation.length > 0);
}

function normalizeQuoteAudit(input: FilingCheckCardBody['quoteAudit']): QuoteAuditEntry[] {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  const arr = (input.entries ?? input.quotes ?? input.items) as unknown;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    .map((x) => {
      const rawStatus = String(x.status ?? 'unverified');
      const status: QuoteAuditEntry['status'] =
        rawStatus === 'verified'
          ? 'verified'
          : rawStatus === 'mismatch'
            ? 'mismatch'
            : rawStatus === 'metadata_only_blocked' || rawStatus === 'metadata_only'
              ? 'metadata_only_blocked'
              : 'unverified';
      return {
        citation: String(x.citation ?? ''),
        quotePreview: String(x.quotePreview ?? x.quote ?? ''),
        status,
        pinpoint: typeof x.pinpoint === 'string' ? x.pinpoint : undefined,
        detail: typeof x.detail === 'string' ? x.detail : undefined,
      };
    });
}

function normalizePiiFindings(input: PiiFindingInput[] | undefined): PiiFinding[] {
  if (!Array.isArray(input)) return [];
  return input.map((p) => ({
    kind: p.kind ?? p.category ?? 'PII',
    count: p.count,
    severity: p.severity,
    ruleRef: p.ruleRef,
    location: p.location,
  }));
}

export function FilingCheckCard({
  body,
  onAttested,
  onUploadAuthorityPdf,
  defaultShowPreview = false,
  hideInlinePreview = false,
}: FilingCheckCardProps) {
  const normalizedChecks = useMemo(
    () => (body.checks ?? []).map(normalizeCheck),
    [body.checks],
  );
  const layer1Checks = useMemo(
    () => normalizedChecks.filter((c) => c.layer === 1),
    [normalizedChecks],
  );
  const layer2Checks = useMemo(
    () => normalizedChecks.filter((c) => c.layer === 2),
    [normalizedChecks],
  );
  const citationAudit = useMemo(() => normalizeCitationAudit(body.citationAudit), [body.citationAudit]);
  const quoteAudit = useMemo(() => normalizeQuoteAudit(body.quoteAudit), [body.quoteAudit]);
  const piiFindings = useMemo(() => normalizePiiFindings(body.piiFindings), [body.piiFindings]);
  const metadataOnlyWarnings = body.metadataOnlyWarnings ?? [];

  const layer1Summary = useMemo(() => summarizeLayer(layer1Checks), [layer1Checks]);
  const layer2Summary = useMemo(() => summarizeLayer(layer2Checks), [layer2Checks]);

  const metadataOnlyCitations = useMemo(
    () => citationAudit.filter((c) => c.status === 'metadata_only'),
    [citationAudit],
  );
  const metadataOnlyQuotes = useMemo(
    () => quoteAudit.filter((q) => q.status === 'metadata_only_blocked'),
    [quoteAudit],
  );
  const hasMetadataOnlyWarning =
    metadataOnlyCitations.length > 0 ||
    metadataOnlyQuotes.length > 0 ||
    metadataOnlyWarnings.length > 0;

  const [layer1Open, setLayer1Open] = useState(
    () => layer1Summary.block > 0 || layer1Summary.warn > 0 || piiFindings.length > 0,
  );
  const [layer2Open, setLayer2Open] = useState(
    () =>
      layer2Summary.block > 0 ||
      layer2Summary.warn > 0 ||
      hasMetadataOnlyWarning ||
      quoteAudit.some((q) => q.status !== 'verified'),
  );

  const [attestedAt, setAttestedAt] = useState<number | null>(body.attestedByUserAt ?? null);
  const [attesting, setAttesting] = useState(false);
  const [attestError, setAttestError] = useState<string | null>(null);
  const [showPdfPreview, setShowPdfPreview] = useState(defaultShowPreview);
  const [previewVariant, setPreviewVariant] = useState<'filing_copy' | 'service_copy'>('filing_copy');

  useEffect(() => {
    setAttestedAt(body.attestedByUserAt ?? null);
  }, [body.attestedByUserAt, body.checkId]);

  useEffect(() => {
    setPreviewVariant('filing_copy');
  }, [body.checkId]);

  const isBlocked = body.verdict === 'block';
  const downloadsUnlocked = !isBlocked && attestedAt !== null && !attesting;
  const showServiceCopy =
    body.hasDualCopy === true ||
    body.hasServicePdf === true ||
    Boolean(body.serviceCopyPath) ||
    body.jurisdiction === 'ca-on-scj-family';
  const canPreviewPdf = !hideInlinePreview && body.hasFilingPdf !== false;

  const fetchFilingPdfInfo = useCallback(
    () => legalApi.filingPdfInfo(body.matterId, body.checkId, previewVariant),
    [body.matterId, body.checkId, previewVariant],
  );

  const filingPdfPageUrl = useCallback(
    (page: number) => legalApi.filingPdfPageUrl(body.matterId, body.checkId, page, previewVariant),
    [body.matterId, body.checkId, previewVariant],
  );

  const handleToggleAttestation = async (checked: boolean) => {
    if (isBlocked || attesting) return;
    if (!checked) {
      // Once recorded on the server, keep attestation explicit; allow unchecking only before persisted.
      if (attestedAt !== null) {
        setAttesting(true);
        setAttestError(null);
        try {
          const { filingCheck } = await legalApi.attestFilingCheck(body.matterId, body.checkId, false);
          setAttestedAt(filingCheck.attestedByUserAt ?? null);
          onAttested?.(filingCheck);
        } catch (err) {
          setAttestError((err as Error).message || 'Could not update attestation.');
        } finally {
          setAttesting(false);
        }
      }
      return;
    }

    setAttesting(true);
    setAttestError(null);
    try {
      const { filingCheck } = await legalApi.attestFilingCheck(body.matterId, body.checkId, true);
      setAttestedAt(filingCheck.attestedByUserAt ?? Date.now());
      onAttested?.(filingCheck);
    } catch (err) {
      setAttestError((err as Error).message || 'Could not record human attestation.');
    } finally {
      setAttesting(false);
    }
  };

  const handleDownload = (variant: FilingExportVariant) => {
    if (!downloadsUnlocked) return;
    triggerFileDownload(legalApi.exportFilingUrl(body.matterId, body.checkId, variant));
  };

  const jurisdictionDisplay = body.jurisdictionName || formatJurisdictionLabel(body.jurisdiction);

  return (
    <div className="card w-[560px] max-w-full">
      {/* Header */}
      <div className="card__head">
        <div
          className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${
            body.verdict === 'pass'
              ? 'bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)]'
              : body.verdict === 'warn'
                ? 'bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)]'
                : 'bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)]'
          }`}
        >
          {body.verdict === 'pass' ? (
            <ShieldCheck size={20} />
          ) : body.verdict === 'warn' ? (
            <AlertTriangle size={20} />
          ) : (
            <ShieldAlert size={20} />
          )}
        </div>
        <div className="card__titles">
          <div className="card__title flex items-center gap-2 flex-wrap">
            <span>{body.documentTitle || 'Court-Readiness Pre-Filing Check'}</span>
            <span className={verdictPillClass(body.verdict)}>{body.verdict.toUpperCase()}</span>
          </div>
          <div className="card__sub flex items-center gap-1.5 flex-wrap mt-0.5 text-xs">
            <span className="wb-pill">{jurisdictionDisplay}</span>
            <span className="wb-pill font-mono">{body.formCode}</span>
            {showServiceCopy && <span className="wb-pill">Dual-Copy Redaction</span>}
          </div>
        </div>
      </div>

      {body.summary && (
        <div className="px-4 pt-2 text-xs text-[var(--wb-ink-muted)] leading-relaxed">
          {body.summary}
        </div>
      )}

      {/* ONSC / ONSCDC / ONCJ METADATA_ONLY Warning */}
      {hasMetadataOnlyWarning && (
        <div className="mx-4 mt-3 rounded-xl border border-[var(--wb-warn-ink)]/30 bg-[var(--wb-warn-bg)] p-3 text-xs space-y-2">
          <div className="flex items-start gap-2 text-[var(--wb-warn-ink)]">
            <AlertTriangle size={15} className="shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="font-semibold">
                METADATA_ONLY Authority Notice (ONSC / ONSCDC / ONCJ — Ontario Rule 4.06.1)
              </div>
              <p className="leading-relaxed">
                Neither CanLII API nor A2AJ provides full text for Ontario Superior Court,
                Divisional Court, or Ontario Court of Justice decisions. Upload the official CanLII
                PDF to verify verbatim quotes and pinpoint paragraphs, or verify manually before
                filing.
              </p>
            </div>
          </div>
          {metadataOnlyCitations.length > 0 && (
            <div className="flex flex-wrap gap-1.5 pl-5">
              {metadataOnlyCitations.map((c, idx) =>
                isSafeExternalUrl(c.canliiUrl) ? (
                  <a
                    key={`${c.citation}-${idx}`}
                    href={c.canliiUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="wb-pill bg-[var(--wb-panel)] text-[var(--wb-ink)] no-underline hover:border-[var(--wb-ink)]"
                  >
                    <span>{c.canonicalCitation || c.citation}</span>
                    <ExternalLink size={10} />
                  </a>
                ) : (
                  <span key={`${c.citation}-${idx}`} className="wb-pill bg-[var(--wb-panel)]">
                    {c.canonicalCitation || c.citation}
                  </span>
                ),
              )}
            </div>
          )}
          {metadataOnlyWarnings.length > 0 && (
            <ul className="pl-5 list-disc space-y-0.5 text-[11px] text-[var(--wb-warn-ink)]">
              {metadataOnlyWarnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
          {onUploadAuthorityPdf && (
            <div className="pl-5">
              <button
                type="button"
                className="btn btn--secondary btn--sm text-xs"
                onClick={onUploadAuthorityPdf}
              >
                <Upload size={12} />
                <span>Upload Official CanLII PDF</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Expandable Layer 1 & Layer 2 Checks */}
      <div className="px-4 pt-3 space-y-2 text-xs">
        {/* Layer 1 */}
        <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-surface)] overflow-hidden">
          <button
            type="button"
            className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--wb-panel-muted)] transition-colors"
            onClick={() => setLayer1Open((v) => !v)}
            aria-expanded={layer1Open}
          >
            <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--wb-ink)]">
              {layer1Open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>Layer 1 · Layout, PDF/A, Bookmarks &amp; PII Linter</span>
            </span>
            <span className="flex items-center gap-1 shrink-0">
              {layer1Summary.block > 0 && (
                <span className="wb-pill wb-pill--danger">{layer1Summary.block} block</span>
              )}
              {layer1Summary.warn > 0 && (
                <span className="wb-pill wb-pill--warn">{layer1Summary.warn} warn</span>
              )}
              <span className="wb-pill wb-pill--ok">{layer1Summary.pass} pass</span>
            </span>
          </button>
          {layer1Open && (
            <div className="border-t border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)]">
              {layer1Checks.length === 0 ? (
                <div className="px-3 py-2 text-[var(--wb-ink-subtle)]">No Layer 1 checks recorded.</div>
              ) : (
                layer1Checks.map((item) => (
                  <div key={item.id} className="px-3 py-2 space-y-0.5">
                    <div className="flex items-start justify-between gap-2">
                      <span className="inline-flex items-start gap-1.5 font-medium text-[var(--wb-ink)]">
                        <StatusGlyph status={item.status} />
                        <span>{item.label}</span>
                      </span>
                      {item.ruleRef && (
                        <span className="cfg-code shrink-0 rounded bg-[var(--wb-panel-muted)] px-1.5 py-0.5">
                          {item.ruleRef}
                        </span>
                      )}
                    </div>
                    {item.detail && (
                      <div className="pl-5 text-[11px] text-[var(--wb-ink-subtle)] leading-relaxed">
                        {item.detail}
                      </div>
                    )}
                  </div>
                ))
              )}
              {piiFindings.length > 0 && (
                <div className="px-3 py-2 bg-[var(--wb-danger-bg)]/50 space-y-1">
                  <div className="font-semibold text-[var(--wb-danger-ink)]">
                    Redaction / PII Findings (counts only — zero raw values logged)
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {piiFindings.map((f, i) => (
                      <span
                        key={`${f.kind}-${i}`}
                        className={`wb-pill ${f.severity === 'block' ? 'wb-pill--danger' : 'wb-pill--warn'}`}
                      >
                        {f.kind}: {f.count}
                        {f.ruleRef ? ` (${f.ruleRef})` : ''}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Layer 2 */}
        <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-surface)] overflow-hidden">
          <button
            type="button"
            className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--wb-panel-muted)] transition-colors"
            onClick={() => setLayer2Open((v) => !v)}
            aria-expanded={layer2Open}
          >
            <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--wb-ink)]">
              {layer2Open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span>Layer 2 · Citations, Verbatim Quotes &amp; Affidavit Audit</span>
            </span>
            <span className="flex items-center gap-1 shrink-0">
              {layer2Summary.block > 0 && (
                <span className="wb-pill wb-pill--danger">{layer2Summary.block} block</span>
              )}
              {layer2Summary.warn > 0 && (
                <span className="wb-pill wb-pill--warn">{layer2Summary.warn} warn</span>
              )}
              <span className="wb-pill wb-pill--ok">{layer2Summary.pass} pass</span>
            </span>
          </button>
          {layer2Open && (
            <div className="border-t border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)]">
              {layer2Checks.map((item) => (
                <div key={item.id} className="px-3 py-2 space-y-0.5">
                  <div className="flex items-start justify-between gap-2">
                    <span className="inline-flex items-start gap-1.5 font-medium text-[var(--wb-ink)]">
                      <StatusGlyph status={item.status} />
                      <span>{item.label}</span>
                    </span>
                    {item.ruleRef && (
                      <span className="cfg-code shrink-0 rounded bg-[var(--wb-panel-muted)] px-1.5 py-0.5">
                        {item.ruleRef}
                      </span>
                    )}
                  </div>
                  {item.detail && (
                    <div className="pl-5 text-[11px] text-[var(--wb-ink-subtle)] leading-relaxed">
                      {item.detail}
                    </div>
                  )}
                </div>
              ))}

              {citationAudit.length > 0 && (
                <div className="px-3 py-2 space-y-1.5">
                  <div className="text-[11px] font-semibold text-[var(--wb-ink-muted)]">
                    Cited Authorities ({citationAudit.length})
                  </div>
                  <div className="space-y-1">
                    {citationAudit.map((c, idx) => {
                      const pill =
                        c.status === 'verified'
                          ? 'wb-pill--ok'
                          : c.status === 'metadata_only' || c.status === 'caution'
                            ? 'wb-pill--warn'
                            : 'wb-pill--danger';
                      return (
                        <div
                          key={`${c.citation}-${idx}`}
                          className="flex items-center justify-between gap-2 text-[11.5px]"
                        >
                          <div className="min-w-0 truncate">
                            {isSafeExternalUrl(c.canliiUrl) ? (
                              <a
                                href={c.canliiUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-[var(--wb-ok-ink)] hover:underline"
                              >
                                <span className="truncate">{c.canonicalCitation || c.citation}</span>
                                <ExternalLink size={10} className="shrink-0" />
                              </a>
                            ) : (
                              <span className="text-[var(--wb-ink)]">{c.canonicalCitation || c.citation}</span>
                            )}
                          </div>
                          <span className={`wb-pill shrink-0 ${pill}`}>
                            {c.status.replace(/_/g, ' ').toUpperCase()}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {quoteAudit.length > 0 && (
                <div className="px-3 py-2 space-y-1.5">
                  <div className="text-[11px] font-semibold text-[var(--wb-ink-muted)]">
                    Verbatim Quotation Checks ({quoteAudit.length})
                  </div>
                  <div className="space-y-1">
                    {quoteAudit.map((q, idx) => (
                      <div key={`${q.citation}-${idx}`} className="text-[11px] space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[var(--wb-ink)] truncate">
                            {q.citation}
                            {q.pinpoint ? ` at ${q.pinpoint}` : ''}
                          </span>
                          <span
                            className={`wb-pill shrink-0 ${
                              q.status === 'verified'
                                ? 'wb-pill--ok'
                                : q.status === 'metadata_only_blocked'
                                  ? 'wb-pill--warn'
                                  : 'wb-pill--danger'
                            }`}
                          >
                            {q.status.replace(/_/g, ' ')}
                          </span>
                        </div>
                        <div className="text-[var(--wb-ink-subtle)] italic truncate">
                          “{q.quotePreview}”
                        </div>
                        {q.detail && (
                          <div className="text-[var(--wb-danger-ink)]">{q.detail}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {layer2Checks.length === 0 && citationAudit.length === 0 && quoteAudit.length === 0 && (
                <div className="px-3 py-2 text-[var(--wb-ink-subtle)]">
                  No citations, quotes, or evidentiary issues flagged.
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Inline Visual PDF Preview (before Layer 3 human attestation) */}
      {canPreviewPdf && (
        <div className="px-4 pt-3 space-y-2 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-testid="filing-preview-pdf-btn"
              className="btn btn--secondary btn--sm text-xs"
              onClick={() => setShowPdfPreview((v) => !v)}
              aria-expanded={showPdfPreview}
            >
              {showPdfPreview ? <EyeOff size={13} /> : <Eye size={13} />}
              <span>{showPdfPreview ? 'Hide PDF Preview' : 'Preview PDF'}</span>
            </button>

            {showPdfPreview && showServiceCopy && (
              <div
                className="inline-flex rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] overflow-hidden text-[11px]"
                role="group"
                aria-label="PDF copy variant"
              >
                <button
                  type="button"
                  aria-pressed={previewVariant === 'filing_copy'}
                  onClick={() => setPreviewVariant('filing_copy')}
                  className={`px-2.5 py-1 cursor-pointer transition-colors ${
                    previewVariant === 'filing_copy'
                      ? 'bg-[var(--wb-accent)] text-[var(--wb-accent-fg)] font-semibold'
                      : 'text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)] hover:bg-[var(--wb-panel-muted)]'
                  }`}
                >
                  Filing Copy
                </button>
                <button
                  type="button"
                  aria-pressed={previewVariant === 'service_copy'}
                  onClick={() => setPreviewVariant('service_copy')}
                  className={`px-2.5 py-1 cursor-pointer transition-colors ${
                    previewVariant === 'service_copy'
                      ? 'bg-[var(--wb-accent)] text-[var(--wb-accent-fg)] font-semibold'
                      : 'text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)] hover:bg-[var(--wb-panel-muted)]'
                  }`}
                >
                  Service Copy
                </button>
              </div>
            )}
          </div>

          {showPdfPreview && (
            <PdfPageViewer
              title={`${body.documentTitle || `Form ${body.formCode}`} (${
                previewVariant === 'service_copy' ? 'SERVICE_COPY' : 'FILING_COPY'
              })`}
              fetchInfo={fetchFilingPdfInfo}
              pageUrl={filingPdfPageUrl}
              downloadUrl={
                downloadsUnlocked
                  ? legalApi.exportFilingUrl(body.matterId, body.checkId, previewVariant)
                  : undefined
              }
              maxHeightClass="max-h-[46vh]"
            />
          )}
        </div>
      )}

      {/* Layer 3: Mandatory Human Review & Attestation Gate */}
      <div className="mx-4 mt-3 mb-4 rounded-xl border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] p-3 space-y-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
            <FileCheck2 size={14} />
            <span>Layer 3 · Mandatory Human Review &amp; Attestation</span>
          </span>
          {attestedAt && !isBlocked && (
            <span className="wb-pill wb-pill--ok">
              Attested {new Date(attestedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
            </span>
          )}
        </div>

        {isBlocked ? (
          <div className="rounded-lg bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)] px-2.5 py-2 leading-relaxed">
            <strong>Export hard-blocked:</strong> Resolve all <code>BLOCK</code> findings in Layer 1
            or Layer 2 and re-run validation before attesting or downloading court documents.
          </div>
        ) : (
          <label className="flex items-start gap-2.5 cursor-pointer leading-relaxed text-[var(--wb-ink)]">
            <input
              type="checkbox"
              checked={attestedAt !== null}
              disabled={isBlocked || attesting}
              onChange={(e) => void handleToggleAttestation(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--wb-accent)]"
            />
            <span>
              I have personally reviewed this document, verified every authority citation and
              verbatim quote (including applicable Rule 4.06.1 / AI declarations), confirmed all
              personal-knowledge facts, and acknowledge that I must personally swear/commission
              affidavits and serve/file with the court.
              {attesting && (
                <span className="ml-1.5 text-[var(--wb-ink-subtle)]">Recording attestation…</span>
              )}
            </span>
          </label>
        )}

        {attestError && <div className="cfg-error text-xs">{attestError}</div>}

        <div className="flex flex-wrap gap-2 pt-0.5">
          {body.hasDocx !== false && (
            <button
              type="button"
              className="btn btn--primary btn--sm text-xs flex-1 min-w-[130px]"
              disabled={!downloadsUnlocked}
              onClick={() => handleDownload('docx')}
              title={
                isBlocked
                  ? 'Resolve BLOCK errors first'
                  : !attestedAt
                    ? 'Complete human attestation checkbox to unlock download'
                    : 'Download editable Word (.docx) draft'
              }
            >
              <Download size={13} />
              <span>Download .docx</span>
            </button>
          )}
          {body.hasFilingPdf !== false && (
            <button
              type="button"
              className="btn btn--secondary btn--sm text-xs flex-1 min-w-[155px]"
              disabled={!downloadsUnlocked}
              onClick={() => handleDownload('filing_copy')}
              title={
                isBlocked
                  ? 'Resolve BLOCK errors first'
                  : !attestedAt
                    ? 'Complete human attestation checkbox to unlock download'
                    : 'Download permanently redacted archival Filing PDF'
              }
            >
              <Download size={13} />
              <span>Filing PDF (FILING_COPY)</span>
            </button>
          )}
          {showServiceCopy && (
            <button
              type="button"
              className="btn btn--secondary btn--sm text-xs flex-1 min-w-[155px]"
              disabled={!downloadsUnlocked}
              onClick={() => handleDownload('service_copy')}
              title={
                isBlocked
                  ? 'Resolve BLOCK errors first'
                  : !attestedAt
                    ? 'Complete human attestation checkbox to unlock download'
                    : 'Download unredacted Service Copy for opposing party only'
              }
            >
              <Download size={13} />
              <span>Service Copy (SERVICE_COPY)</span>
            </button>
          )}
        </div>

        <div className="text-[11px] text-[var(--wb-ink-subtle)] leading-snug">
          Affidavits include an <code>UNSWORN DRAFT</code> watermark and blank jurat — they must be
          sworn or affirmed before an authorized commissioner or notary before filing.
        </div>
      </div>
    </div>
  );
}

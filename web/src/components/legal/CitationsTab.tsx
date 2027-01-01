import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  RefreshCw,
  Search,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import {
  isSafeExternalUrl,
  legalApi,
  type MatterCitation,
  type Rule4061SchedulesResponse,
} from '../../lib/legalApi';

export interface CitationsTabProps {
  matterId: string;
  citations: MatterCitation[] | null;
  citationsError: string | null;
  onRefresh: () => Promise<void> | void;
}

export function CitationsTab({
  matterId,
  citations,
  citationsError,
  onRefresh,
}: CitationsTabProps) {
  const [citationFilter, setCitationFilter] = useState<'all' | 'full_text' | 'metadata_only' | 'alerts'>('all');
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [schedulesLoading, setSchedulesLoading] = useState(false);
  const [schedulesData, setSchedulesData] = useState<Rule4061SchedulesResponse | null>(null);
  const [schedulesError, setSchedulesError] = useState<string | null>(null);
  const [copiedSchedules, setCopiedSchedules] = useState(false);
  const [installingCanlaw, setInstallingCanlaw] = useState(false);
  const [canlawNotice, setCanlawNotice] = useState<string | null>(null);
  const [researchInput, setResearchInput] = useState('');
  const [researchBusy, setResearchBusy] = useState(false);
  const [researchNote, setResearchNote] = useState<string | null>(null);
  const [boaBusy, setBoaBusy] = useState(false);
  const [uploadingCite, setUploadingCite] = useState<string | null>(null);
  const authorityInputRef = useRef<HTMLInputElement>(null);
  const pendingUploadRef = useRef<{ citation: string; canliiUrl?: string | null } | null>(null);

  useEffect(() => {
    setSchedulesOpen(false);
    setSchedulesData(null);
    setSchedulesError(null);
    setCanlawNotice(null);
    setResearchNote(null);
  }, [matterId]);

  const handleResearch = async (
    action: 'verify_citation' | 'read_case' | 'note_up' | 'search_case_law',
    explicitCitation?: string,
  ) => {
    const val = (explicitCitation ?? researchInput).trim();
    if (!val || researchBusy) return;
    setResearchBusy(true);
    setResearchNote(null);
    try {
      const res = await legalApi.researchCitation(matterId, {
        action,
        ...(action === 'search_case_law' ? { query: val } : { citation: val }),
      });
      setResearchNote(
        res.capturedCount > 0
          ? `CanLaw (${action}): captured ${res.capturedCount} authority record(s).`
          : res.ok
            ? `CanLaw (${action}) completed.`
            : 'CanLaw returned no verified authority.',
      );
      await onRefresh();
    } catch (err) {
      setResearchNote((err as Error).message || 'CanLaw citation research failed.');
    } finally {
      setResearchBusy(false);
    }
  };

  const triggerAuthorityPdfUpload = (citation: string, canliiUrl?: string | null) => {
    pendingUploadRef.current = { citation, canliiUrl };
    authorityInputRef.current?.click();
  };

  const handleAuthorityPdfChosen = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const target = pendingUploadRef.current;
    pendingUploadRef.current = null;
    if (!file || !target) return;
    const cite = target.citation.trim() || file.name.replace(/\.pdf$/i, '');
    setUploadingCite(cite);
    setResearchNote(null);
    try {
      await legalApi.uploadAuthorityPdf(matterId, file, cite, target.canliiUrl);
      setResearchNote(`Uploaded official PDF for "${cite}" — upgraded to FULL_TEXT verification.`);
      await onRefresh();
    } catch (err) {
      setResearchNote((err as Error).message || 'Could not upload official CanLII PDF.');
    } finally {
      setUploadingCite(null);
    }
  };

  const loadSchedules = useCallback(async () => {
    setSchedulesLoading(true);
    setSchedulesError(null);
    try {
      const res = await legalApi.getSchedules(matterId);
      setSchedulesData(res);
    } catch (err) {
      setSchedulesError((err as Error).message || 'Could not generate Rule 4.06.1 Schedules A & B.');
    } finally {
      setSchedulesLoading(false);
    }
  }, [matterId]);

  const handleToggleSchedules = () => {
    const next = !schedulesOpen;
    setSchedulesOpen(next);
    if (next && !schedulesData && !schedulesLoading) {
      void loadSchedules();
    }
  };

  const copySchedulesMarkdown = async () => {
    if (!schedulesData) return;
    const text =
      schedulesData.markdown ||
      [schedulesData.scheduleAMarkdown, schedulesData.scheduleBMarkdown].filter(Boolean).join('\n\n') ||
      JSON.stringify({ scheduleA: schedulesData.scheduleA ?? [], scheduleB: schedulesData.scheduleB ?? [] }, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedSchedules(true);
      setTimeout(() => setCopiedSchedules(false), 1400);
    } catch {
      // clipboard unavailable
    }
  };

  const handleAssembleBoa = async () => {
    if (boaBusy) return;
    setBoaBusy(true);
    setResearchNote(null);
    try {
      const res = await legalApi.assembleBookOfAuthorities(matterId);
      setResearchNote(
        `Assembled Book of Authorities (${res.includedCount} verified tab${res.includedCount === 1 ? '' : 's'}, ${res.totalPages} pp, verdict: ${res.filingCheck.verdict.toUpperCase()}). Open Filing Builder → review & attest to export PDF/A-2b.`,
      );
      await onRefresh();
    } catch (err) {
      setResearchNote((err as Error).message || 'Could not assemble Book of Authorities.');
    } finally {
      setBoaBusy(false);
    }
  };

  const handleInstallCanlaw = async () => {
    if (installingCanlaw) return;
    setInstallingCanlaw(true);
    setCanlawNotice(null);
    try {
      const res = await legalApi.installCanlawPreset();
      setCanlawNotice(
        res.message ||
          (res.created
            ? 'Local CanLaw MCP preset installed and ready.'
            : 'Local CanLaw MCP preset is already configured.'),
      );
    } catch (err) {
      setCanlawNotice((err as Error).message || 'Could not install CanLaw MCP preset.');
    } finally {
      setInstallingCanlaw(false);
    }
  };

  const filteredCitations = useMemo(() => {
    const list = citations ?? [];
    if (citationFilter === 'full_text') return list.filter((c) => c.verificationDepth === 'full_text');
    if (citationFilter === 'metadata_only') return list.filter((c) => c.verificationDepth === 'metadata_only');
    if (citationFilter === 'alerts') {
      return list.filter(
        (c) =>
          c.verificationDepth === 'unverified' ||
          c.treatmentStatus === 'caution' ||
          c.treatmentStatus === 'overturned' ||
          c.treatmentStatus === 'distinguished',
      );
    }
    return list;
  }, [citations, citationFilter]);

  return (
    <div className="details__sections space-y-3">
      <section className="space-y-2">
        <div className="section-label section-label--row">
          <span>Verified Authorities</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="assemble-boa-btn"
              disabled={boaBusy || !citations || citations.length === 0}
              className="link-btn link-btn--small inline-flex items-center gap-1"
              onClick={() => void handleAssembleBoa()}
              title="Compile verified authorities into a bookmarked PDF/A-2b Book of Authorities"
            >
              <BookOpen size={12} />
              <span>{boaBusy ? 'Building BOA…' : 'Book of Authorities'}</span>
            </button>
            <button
              type="button"
              data-testid="preview-schedules-btn"
              className="link-btn link-btn--small inline-flex items-center gap-1"
              onClick={handleToggleSchedules}
              aria-expanded={schedulesOpen}
            >
              <span>{schedulesOpen ? 'Hide Schedules' : 'Schedules A & B'}</span>
            </button>
            <button
              type="button"
              className="link-btn link-btn--small"
              onClick={() => void onRefresh()}
              aria-label="Refresh citations"
            >
              <RefreshCw size={12} />
            </button>
          </div>
        </div>

        {schedulesOpen && (
          <div className="panel-card p-3 space-y-2.5 text-xs" data-testid="schedules-preview-panel">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[var(--wb-ink)]">
                Rule 4.06.1 Schedules A &amp; B (Verified Only)
              </span>
              <div className="flex items-center gap-1.5">
                {schedulesData && (
                  <button
                    type="button"
                    className="wb-pill cursor-pointer hover:border-[var(--wb-ink)]"
                    onClick={() => void copySchedulesMarkdown()}
                  >
                    {copiedSchedules ? <Check size={10} /> : <Copy size={10} />}
                    <span>{copiedSchedules ? 'Copied' : 'Copy'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="cfg-icon-btn !w-6 !h-6"
                  disabled={schedulesLoading}
                  onClick={() => void loadSchedules()}
                  aria-label="Reload Schedules A & B"
                  title="Refresh Schedules"
                >
                  <RefreshCw size={11} />
                </button>
              </div>
            </div>

            {schedulesLoading ? (
              <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                Building Rule 4.06.1 Schedules A &amp; B from verified matter citations…
              </div>
            ) : schedulesError ? (
              <div className="cfg-error text-xs">{schedulesError}</div>
            ) : schedulesData ? (
              <div className="space-y-3">
                {typeof schedulesData.excludedUnverifiedCount === 'number' &&
                  schedulesData.excludedUnverifiedCount > 0 && (
                    <div className="rounded-md bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2 py-1 text-[11px]">
                      Excluded {schedulesData.excludedUnverifiedCount} unverified citation(s) — only
                      verified authorities are included in Schedules A &amp; B.
                    </div>
                  )}

                {schedulesData.warnings && schedulesData.warnings.length > 0 && (
                  <div className="rounded-md bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2 py-1 text-[11px] space-y-0.5">
                    {schedulesData.warnings.map((w, i) => (
                      <div key={i}>{w}</div>
                    ))}
                  </div>
                )}

                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--wb-ink-muted)]">
                    Schedule A — List of Authorities ({schedulesData.scheduleA?.length ?? 0})
                  </div>
                  {schedulesData.scheduleA && schedulesData.scheduleA.length > 0 ? (
                    <div className="space-y-1.5">
                      {schedulesData.scheduleA.map((a, idx) => {
                        const label =
                          a.canonicalCitation || a.citation || a.rawCitation || a.caseName || a.title || `Authority ${idx + 1}`;
                        const isFull = a.verificationDepth === 'full_text';
                        return (
                          <div
                            key={`${label}-${idx}`}
                            className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2.5 py-1.5 space-y-1"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                {isSafeExternalUrl(a.canliiUrl) ? (
                                  <a
                                    href={a.canliiUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center gap-1 font-medium text-[var(--wb-ok-ink)] hover:underline break-words"
                                  >
                                    <span>{label}</span>
                                    <ExternalLink size={10} className="shrink-0" />
                                  </a>
                                ) : (
                                  <span className="font-medium text-[var(--wb-ink)] break-words">
                                    {label}
                                  </span>
                                )}
                                {a.caseName && a.caseName !== label && (
                                  <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                                    {a.caseName}
                                  </div>
                                )}
                              </div>
                              <span className={`wb-pill shrink-0 ${isFull ? 'wb-pill--ok' : 'wb-pill--warn'}`}>
                                {a.badge || (isFull ? 'FULL_TEXT' : 'METADATA_ONLY')}
                              </span>
                            </div>
                            {a.pinpointParagraphs && a.pinpointParagraphs.length > 0 && (
                              <div className="text-[10.5px] font-mono text-[var(--wb-ink-subtle)]">
                                Pinpoints: {a.pinpointParagraphs.join(', ')}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : schedulesData.scheduleAMarkdown ? (
                    <pre className="wb-code-block !max-h-40 whitespace-pre-wrap">
                      {schedulesData.scheduleAMarkdown}
                    </pre>
                  ) : (
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                      No verified case authorities in Schedule A yet.
                    </div>
                  )}
                </div>

                <div className="space-y-1.5 pt-2 border-t border-[var(--wb-border)]">
                  <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--wb-ink-muted)]">
                    Schedule B — Statutes, Regulations &amp; Rules ({schedulesData.scheduleB?.length ?? 0})
                  </div>
                  {schedulesData.scheduleB && schedulesData.scheduleB.length > 0 ? (
                    <div className="space-y-1.5">
                      {schedulesData.scheduleB.map((leg, idx) => (
                        <div
                          key={`${leg.canonicalCitation || leg.title || idx}`}
                          className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2.5 py-1.5 space-y-1"
                        >
                          <div className="font-medium text-[var(--wb-ink)]">
                            {leg.title || leg.canonicalCitation || leg.citation}
                            {leg.section ? ` — ${leg.section}` : ''}
                          </div>
                          {leg.text && (
                            <div className="text-[11px] text-[var(--wb-ink-muted)] whitespace-pre-wrap line-clamp-4">
                              {leg.text}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : schedulesData.scheduleBMarkdown ? (
                    <pre className="wb-code-block !max-h-40 whitespace-pre-wrap">
                      {schedulesData.scheduleBMarkdown}
                    </pre>
                  ) : (
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                      No verified legislation excerpts in Schedule B yet.
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        )}

        <div className="panel-card p-2.5 space-y-2 text-xs" data-testid="canlaw-direct-research-bar">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
              <Search size={12} />
              <span>1-Click CanLII / A2AJ Research &amp; PDF Upgrade</span>
            </span>
            <button
              type="button"
              className="link-btn link-btn--small inline-flex items-center gap-1"
              disabled={Boolean(uploadingCite)}
              onClick={() => triggerAuthorityPdfUpload(researchInput.trim() || 'Uploaded Authority')}
              title="Upload an official CanLII PDF judgment to unlock full-text quote verification"
            >
              <Upload size={11} />
              <span>Upload CanLII PDF</span>
            </button>
          </div>
          <input
            ref={authorityInputRef}
            type="file"
            accept="application/pdf,.pdf"
            className="hidden"
            onChange={(e) => void handleAuthorityPdfChosen(e)}
          />
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              className="text-input flex-1 text-xs"
              placeholder="Citation or query (e.g., 2019 SCC 65 or 2024 ONSC 1234)"
              value={researchInput}
              onChange={(e) => setResearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleResearch('verify_citation');
                }
              }}
            />
          </div>
          <div className="flex flex-wrap gap-1">
            <button
              type="button"
              className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
              disabled={researchBusy || !researchInput.trim()}
              onClick={() => void handleResearch('verify_citation')}
            >
              Verify
            </button>
            <button
              type="button"
              className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
              disabled={researchBusy || !researchInput.trim()}
              onClick={() => void handleResearch('read_case')}
            >
              Full Text
            </button>
            <button
              type="button"
              className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
              disabled={researchBusy || !researchInput.trim()}
              onClick={() => void handleResearch('note_up')}
            >
              Note-Up
            </button>
            <button
              type="button"
              className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
              disabled={researchBusy || !researchInput.trim()}
              onClick={() => void handleResearch('search_case_law')}
            >
              Search
            </button>
          </div>
          {researchNote && (
            <div className="text-[11px] text-[var(--wb-ink-muted)]">{researchNote}</div>
          )}
        </div>

        <div className="flex flex-wrap gap-1 px-1">
          {(
            [
              ['all', 'All'],
              ['full_text', 'Full Text'],
              ['metadata_only', 'Metadata Only'],
              ['alerts', 'Alerts'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`wb-pill cursor-pointer ${
                citationFilter === key ? 'font-semibold border-[var(--wb-ink)] text-[var(--wb-ink)]' : ''
              }`}
              onClick={() => setCitationFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {citationsError && <div className="cfg-error text-xs">{citationsError}</div>}

        <div className="panel-card divide-y divide-[var(--wb-border)]">
          {citations === null ? (
            <div className="panel-empty">Loading citations…</div>
          ) : filteredCitations.length === 0 ? (
            <div className="panel-empty panel-empty--center space-y-2.5">
              <div>
                {citations.length === 0
                  ? 'No authorities verified for this matter yet. Use the CanLII Researcher bot to ground case law and statutes.'
                  : 'No citations match this filter.'}
              </div>
              {citations.length === 0 && (
                <div className="space-y-1.5">
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm text-xs"
                    disabled={installingCanlaw}
                    onClick={() => void handleInstallCanlaw()}
                  >
                    <BookOpen size={12} />
                    <span>{installingCanlaw ? 'Configuring CanLaw MCP…' : 'Enable Local CanLaw MCP'}</span>
                  </button>
                  {canlawNotice && (
                    <div className="text-[11px] text-[var(--wb-ink-muted)]">{canlawNotice}</div>
                  )}
                </div>
              )}
            </div>
          ) : (
            filteredCitations.map((c) => {
              const isOverturned = c.treatmentStatus === 'overturned';
              const isCaution = c.treatmentStatus === 'caution' || c.treatmentStatus === 'distinguished';
              const isMetadataOnly = c.verificationDepth === 'metadata_only';
              const isUnverified = c.verificationDepth === 'unverified';
              const isVerifiedGreen = c.verificationDepth === 'full_text' && !isOverturned && !isCaution;

              return (
                <div key={c.id} className="p-2.5 text-xs space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      {isSafeExternalUrl(c.canliiUrl) ? (
                        <a
                          href={c.canliiUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={`inline-flex items-center gap-1 font-semibold hover:underline ${
                            isOverturned
                              ? 'text-[var(--wb-danger-ink)]'
                              : isVerifiedGreen
                                ? 'text-[var(--wb-ok-ink)]'
                                : 'text-[var(--wb-ink)]'
                          }`}
                        >
                          <span className="break-words">{c.canonicalCitation || c.rawCitation}</span>
                          <ExternalLink size={11} className="shrink-0" />
                        </a>
                      ) : (
                        <div className="font-semibold text-[var(--wb-ink)] break-words">
                          {c.canonicalCitation || c.rawCitation}
                        </div>
                      )}
                      <div className="text-[11px] text-[var(--wb-ink-subtle)] flex items-center gap-1.5 flex-wrap mt-0.5">
                        {c.court && <span>{c.court}</span>}
                        {c.decisionDate && (
                          <>
                            <span>·</span>
                            <span>{c.decisionDate}</span>
                          </>
                        )}
                        {c.citationType && (
                          <>
                            <span>·</span>
                            <span>{c.citationType}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1">
                    {c.verificationDepth === 'full_text' && (
                      <span className="wb-pill wb-pill--ok">
                        <CheckCircle2 size={10} />
                        <span>Verified Full Text</span>
                      </span>
                    )}
                    {isMetadataOnly && (
                      <span
                        className="wb-pill wb-pill--warn"
                        title="Metadata only — upload official CanLII PDF to auto-verify verbatim quotes"
                      >
                        <AlertTriangle size={10} />
                        <span>METADATA_ONLY</span>
                      </span>
                    )}
                    {isUnverified && (
                      <span className="wb-pill wb-pill--danger">
                        <ShieldAlert size={10} />
                        <span>UNVERIFIED</span>
                      </span>
                    )}
                    {isOverturned && (
                      <span className="wb-pill wb-pill--danger font-semibold">OVERTURNED</span>
                    )}
                    {isCaution && (
                      <span className="wb-pill wb-pill--warn font-semibold">
                        {c.treatmentStatus.toUpperCase()}
                      </span>
                    )}
                    {(isMetadataOnly || isUnverified) && (
                      <button
                        type="button"
                        className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
                        disabled={Boolean(uploadingCite)}
                        onClick={() =>
                          triggerAuthorityPdfUpload(
                            c.canonicalCitation || c.rawCitation,
                            c.canliiUrl,
                          )
                        }
                        title="Upload official CanLII PDF to upgrade this authority to FULL_TEXT"
                      >
                        <Upload size={10} />
                        <span>
                          {uploadingCite === (c.canonicalCitation || c.rawCitation)
                            ? 'Uploading…'
                            : 'Upload CanLII PDF'}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink-muted)]"
                      disabled={researchBusy}
                      onClick={() =>
                        void handleResearch('note_up', c.canonicalCitation || c.rawCitation)
                      }
                      title="Re-check subsequent judicial treatment via CanLaw"
                    >
                      Note-Up
                    </button>
                  </div>

                  {c.pinpointParagraphs?.length > 0 && (
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                      Pinpoints: <span className="font-mono">{c.pinpointParagraphs.join(', ')}</span>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}

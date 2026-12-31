import type { FormEvent } from 'react';
import { AlertTriangle, ArrowDown, ArrowUp, BookOpen, Trash2 } from 'lucide-react';
import type { MatterEvidence, MatterFilingCheck } from '../../../lib/legalApi';
import { formatBytes, shortDate } from '../../config/ui';
import type { BundleTabDraft } from './helpers';

export interface MotionBundleTabProps {
  bundleTitle: string;
  onBundleTitleChange: (val: string) => void;
  pdfEligibleFilings: MatterFilingCheck[];
  evidence: MatterEvidence[];
  bundleTabs: BundleTabDraft[];
  isFilingInBundle: (checkId: string) => boolean;
  isEvidenceInBundle: (evidenceId: string) => boolean;
  onToggleFiling: (fc: MatterFilingCheck) => void;
  onToggleEvidence: (ev: MatterEvidence, idx: number) => void;
  onUpdateTab: (key: string, patch: Partial<BundleTabDraft>) => void;
  onMoveTab: (idx: number, dir: -1 | 1) => void;
  onRemoveTab: (key: string) => void;
  includeSchedules: boolean;
  onIncludeSchedulesChange: (val: boolean) => void;
  includeBacksheet: boolean;
  onIncludeBacksheetChange: (val: boolean) => void;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onSubmit: (e: FormEvent) => void;
}

export function MotionBundleTab({
  bundleTitle,
  onBundleTitleChange,
  pdfEligibleFilings,
  evidence,
  bundleTabs,
  isFilingInBundle,
  isEvidenceInBundle,
  onToggleFiling,
  onToggleEvidence,
  onUpdateTab,
  onMoveTab,
  onRemoveTab,
  includeSchedules,
  onIncludeSchedulesChange,
  includeBacksheet,
  onIncludeBacksheetChange,
  error,
  busy,
  onClose,
  onSubmit,
}: MotionBundleTabProps) {
  return (
    <form onSubmit={onSubmit} className="flex-1 min-h-0 flex flex-col">
      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-xs">
        <div className="cfg-field">
          <label className="cfg-field__label" htmlFor="fb-bundle-title">
            Motion Record Title
          </label>
          <input
            id="fb-bundle-title"
            className="text-input"
            value={bundleTitle}
            onChange={(e) => onBundleTitleChange(e.target.value)}
            placeholder="Motion Record of the Moving Party"
            required
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {/* Assembled Filings */}
          <section className="space-y-2">
            <div className="cfg-section__label">
              1. Select Assembled Filings &amp; Official Forms ({pdfEligibleFilings.length})
            </div>
            <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)] max-h-52 overflow-y-auto">
              {pdfEligibleFilings.length === 0 ? (
                <div className="p-3 text-[11px] text-[var(--wb-ink-subtle)]">
                  No assembled PDFs yet. Assemble a Single Court Document first or bundle exhibits
                  directly.
                </div>
              ) : (
                pdfEligibleFilings.map((fc) => {
                  const checked = isFilingInBundle(fc.id);
                  return (
                    <label
                      key={fc.id}
                      className="flex items-start gap-2 p-2.5 cursor-pointer hover:bg-[var(--wb-panel-muted)]/50"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => onToggleFiling(fc)}
                        className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-semibold text-[var(--wb-ink)]">
                            {(fc.quoteAudit as any)?._artifacts?.documentTitle || `Form ${fc.formCode}`}
                          </span>
                          <span className="wb-pill font-mono">{fc.formCode}</span>
                          <span
                            className={`wb-pill ${
                              fc.verdict === 'pass'
                                ? 'wb-pill--ok'
                                : fc.verdict === 'warn'
                                  ? 'wb-pill--warn'
                                  : 'wb-pill--danger'
                            }`}
                          >
                            {fc.verdict.toUpperCase()}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--wb-ink-subtle)] truncate">
                          {shortDate(fc.createdAt)} ·{' '}
                          {(fc.filingPdfPath || fc.artifactPath).split('/').pop()}
                        </div>
                      </div>
                    </label>
                  );
                })
              )}
            </div>
          </section>

          {/* Exhibits */}
          <section className="space-y-2">
            <div className="cfg-section__label">2. Select Exhibits ({evidence.length})</div>
            <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)] max-h-52 overflow-y-auto">
              {evidence.length === 0 ? (
                <div className="p-3 text-[11px] text-[var(--wb-ink-subtle)]">
                  No exhibits uploaded to this matter yet.
                </div>
              ) : (
                evidence.map((ev, idx) => {
                  const checked = isEvidenceInBundle(ev.id);
                  const fname = ev.filename || ev.relPath.split('/').pop() || ev.relPath;
                  return (
                    <label
                      key={ev.id}
                      className="flex items-start gap-2 p-2.5 cursor-pointer hover:bg-[var(--wb-panel-muted)]/50"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => onToggleEvidence(ev, idx)}
                        className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {ev.exhibitLabel && (
                            <span className="wb-pill font-semibold">{ev.exhibitLabel}</span>
                          )}
                          <span className="font-medium text-[var(--wb-ink)] truncate">{fname}</span>
                        </div>
                        <div className="text-[11px] text-[var(--wb-ink-subtle)] flex items-center gap-1.5 flex-wrap">
                          <span>{formatBytes(ev.byteSize)}</span>
                          {ev.ocrTextPath || ev.ocrPdfPath ? (
                            <span className="wb-pill wb-pill--ok">OCR Searchable</span>
                          ) : null}
                        </div>
                      </div>
                    </label>
                  );
                })
              )}
            </div>
          </section>
        </div>

        {/* Ordered Tab Index */}
        <section className="space-y-2">
          <div className="cfg-section__label">
            3. Table of Contents &amp; Tab Order ({bundleTabs.length} selected)
          </div>
          <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] divide-y divide-[var(--wb-border)]">
            {bundleTabs.length === 0 ? (
              <div className="p-3 text-[11px] text-[var(--wb-ink-subtle)] text-center">
                Check filings or exhibits above to build your bookmarked Motion Record tabs.
              </div>
            ) : (
              bundleTabs.map((t, idx) => (
                <div key={t.key} className="p-2.5 flex flex-wrap items-center gap-2">
                  <span className="wb-pill font-mono font-semibold shrink-0">Tab {idx + 1}</span>
                  {t.kind === 'evidence' && (
                    <input
                      className="text-input !py-0.5 w-14 font-mono text-center uppercase text-xs"
                      maxLength={2}
                      value={t.exhibitLetter ?? ''}
                      onChange={(e) =>
                        onUpdateTab(t.key, {
                          exhibitLetter: e.target.value.toUpperCase(),
                        })
                      }
                      aria-label={`Tab ${idx + 1} exhibit letter`}
                      title="Exhibit cover sheet letter"
                    />
                  )}
                  <input
                    className="text-input !py-0.5 flex-1 min-w-[180px] text-xs"
                    value={t.tabLabel}
                    onChange={(e) => onUpdateTab(t.key, { tabLabel: e.target.value })}
                    aria-label={`Tab ${idx + 1} label`}
                  />
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      className="cfg-icon-btn !w-6 !h-6"
                      disabled={idx === 0}
                      onClick={() => onMoveTab(idx, -1)}
                      aria-label={`Move Tab ${idx + 1} up`}
                    >
                      <ArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      className="cfg-icon-btn !w-6 !h-6"
                      disabled={idx === bundleTabs.length - 1}
                      onClick={() => onMoveTab(idx, 1)}
                      aria-label={`Move Tab ${idx + 1} down`}
                    >
                      <ArrowDown size={12} />
                    </button>
                    <button
                      type="button"
                      className="cfg-icon-btn !w-6 !h-6"
                      onClick={() => onRemoveTab(t.key)}
                      aria-label={`Remove Tab ${idx + 1}`}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Schedules & Backsheet Toggles */}
        <section className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-2">
          <div className="cfg-section__label">4. Automated Appendices &amp; Court Formatting</div>
          <label className="flex items-start gap-2 cursor-pointer text-[var(--wb-ink)]">
            <input
              type="checkbox"
              checked={includeSchedules}
              onChange={(e) => onIncludeSchedulesChange(e.target.checked)}
              className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
            />
            <span>
              <strong>Include Rule 4.06.1 Schedules A &amp; B</strong> — Appends verified
              authorities (Schedule A with clickable CanLII URLs) and verified statutes / rules
              (Schedule B). Unverified citations are automatically excluded.
            </span>
          </label>
          <label className="flex items-start gap-2 cursor-pointer text-[var(--wb-ink)]">
            <input
              type="checkbox"
              checked={includeBacksheet}
              onChange={(e) => onIncludeBacksheetChange(e.target.checked)}
              className="mt-0.5 cursor-pointer accent-[var(--wb-accent)]"
            />
            <span>
              <strong>Include Court Backsheet (Form 4C)</strong> — Generates court-styled closing
              backsheet, clickable TOC, PDF/A-2b archival bookmarks, and automatic volume splitting
              when Case Center / JSO limits are exceeded.
            </span>
          </label>
        </section>

        {error && (
          <div className="cfg-error flex items-center gap-2" role="alert">
            <AlertTriangle size={14} className="shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>

      <div className="modal__footer">
        <button type="button" className="btn btn--secondary btn--sm" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button
          type="submit"
          className="btn btn--primary btn--sm"
          disabled={busy || bundleTabs.length === 0}
          data-testid="assemble-bundle-btn"
        >
          <BookOpen size={13} />
          <span>{busy ? 'Bundling Motion Record…' : 'Assemble Motion Record Bundle'}</span>
        </button>
      </div>
    </form>
  );
}

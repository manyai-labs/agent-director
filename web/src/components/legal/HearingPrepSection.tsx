import { useCallback, useEffect, useRef, useState } from 'react';
import { BookOpen, Clock, Download, Gavel, RefreshCw, ShieldAlert } from 'lucide-react';
import { legalApi, type HearingPrepPack, type Matter } from '../../lib/legalApi';

export interface HearingPrepSectionProps {
  matter: Matter;
  evidenceCount: number;
}

const TIME_BUDGET_OPTIONS = [15, 30, 60, 90];

export function HearingPrepSection({ matter, evidenceCount }: HearingPrepSectionProps) {
  const [minutes, setMinutes] = useState(30);
  const [pack, setPack] = useState<HearingPrepPack | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [activeSubtab, setActiveSubtab] = useState<'outline' | 'crossexam' | 'authorities'>('outline');

  const activeMatterRef = useRef(matter.id);
  const seqRef = useRef(0);
  activeMatterRef.current = matter.id;

  const load = useCallback(async () => {
    const targetMatterId = matter.id;
    const seq = ++seqRef.current;
    setLoading(true);
    setErr(null);
    try {
      const res = await legalApi.getMatterHearingPrep(targetMatterId, minutes);
      if (activeMatterRef.current !== targetMatterId || seqRef.current !== seq) return;
      setPack(res.pack);
    } catch (e) {
      if (activeMatterRef.current !== targetMatterId || seqRef.current !== seq) return;
      setErr((e as Error).message || 'Could not generate Hearing Prep Pack.');
    } finally {
      if (activeMatterRef.current === targetMatterId && seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [matter.id, minutes]);

  useEffect(() => {
    setPack(null);
  }, [matter.id]);

  useEffect(() => {
    void load();
  }, [load, evidenceCount]);

  return (
    <section
      className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-2.5"
      data-testid="hearing-prep-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
            <Gavel size={13} />
            <span>Hearing Prep &amp; Cross-Examination Pack</span>
            {pack && (
              <span className="wb-pill">
                {pack.crossExamScripts.length} impeachment{pack.crossExamScripts.length === 1 ? '' : 's'} ·{' '}
                {pack.authorities.length} authorit{pack.authorities.length === 1 ? 'y' : 'ies'}
              </span>
            )}
          </div>
          <p className="text-[11px] text-[var(--wb-ink-subtle)] mt-0.5">
            Turns verified Timeline events, CanLII holdings, and Contradiction Matrix hits into a time-boxed oral argument roadmap and Commit→Confront cross-exam script.
          </p>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <label className="inline-flex items-center gap-1 text-[11px] text-[var(--wb-ink-subtle)]">
            <Clock size={11} />
            <select
              aria-label="Oral argument time budget"
              className="text-input !py-0.5 !px-1.5 text-[11px]"
              value={minutes}
              onChange={(e) => setMinutes(Number(e.target.value))}
            >
              {TIME_BUDGET_OPTIONS.map((m) => (
                <option key={m} value={m}>
                  {m} min
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn--secondary btn--sm text-[11px]"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
            <span>Refresh</span>
          </button>
          <a
            href={legalApi.exportHearingPrepDocxUrl(matter.id, minutes)}
            className="btn btn--secondary btn--sm text-[11px]"
            download
            data-testid="hearing-prep-docx-link"
          >
            <Download size={11} />
            <span>DOCX</span>
          </a>
          <a
            href={legalApi.exportHearingPrepPdfUrl(matter.id, minutes)}
            className="btn btn--secondary btn--sm text-[11px]"
            download
            data-testid="hearing-prep-pdf-link"
          >
            <Download size={11} />
            <span>PDF</span>
          </a>
        </div>
      </div>

      {err && (
        <div className="cfg-error text-[11px]" role="alert">
          {err}
        </div>
      )}

      {pack && (
        <>
          <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2.5 py-1.5 text-[10.5px] text-[var(--wb-ink-subtle)]">
            {pack.disclaimer}
          </div>

          {(pack.hasPublicationBan || pack.hasRestrictedDiscovery) && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-[var(--wb-ink)] inline-flex items-center gap-1.5">
              <ShieldAlert size={12} className="shrink-0" />
              <span>
                {pack.hasPublicationBan
                  ? 'Active Publication Ban detected — anonymize protected identifiers during oral submissions.'
                  : 'Contains Rule 30.1 / Crown disclosure evidence — use strictly within this proceeding.'}
              </span>
            </div>
          )}

          <div className="segmented" role="tablist" aria-label="Hearing prep views">
            <button
              type="button"
              role="tab"
              aria-selected={activeSubtab === 'outline'}
              className={activeSubtab === 'outline' ? 'is-active' : ''}
              onClick={() => setActiveSubtab('outline')}
            >
              Oral Roadmap ({pack.timeBudgetMinutes}m)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubtab === 'crossexam'}
              className={activeSubtab === 'crossexam' ? 'is-active' : ''}
              onClick={() => setActiveSubtab('crossexam')}
            >
              Cross-Exam ({pack.crossExamScripts.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubtab === 'authorities'}
              className={activeSubtab === 'authorities' ? 'is-active' : ''}
              onClick={() => setActiveSubtab('authorities')}
            >
              Bench Card ({pack.authorities.length})
            </button>
          </div>

          {activeSubtab === 'outline' && (
            <div className="space-y-2 text-[11px]">
              {pack.oralOutline.map((sec) => (
                <div
                  key={sec.stepNumber}
                  className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2.5 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--wb-ink)]">
                      {sec.stepNumber}. {sec.title}
                    </span>
                    <span className="wb-pill font-mono">~{sec.allocatedMinutes} min</span>
                  </div>
                  <div className="text-[var(--wb-ink-subtle)]">{sec.objective}</div>
                  <ul className="list-disc pl-4 space-y-0.5 text-[var(--wb-ink-muted)]">
                    {sec.talkingPoints.map((tp, i) => (
                      <li key={i}>{tp}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}

          {activeSubtab === 'crossexam' && (
            <div className="space-y-2 text-[11px]">
              {pack.crossExamScripts.length === 0 ? (
                <div className="text-[var(--wb-ink-subtle)] p-2">
                  No cross-document contradictions detected yet to generate impeachment sequences.
                </div>
              ) : (
                pack.crossExamScripts.map((seq, idx) => (
                  <div
                    key={seq.id}
                    className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2.5 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`wb-pill ${
                          seq.priority === 'high' ? 'wb-pill--danger' : 'wb-pill--warn'
                        }`}
                      >
                        #{idx + 1} · {seq.crossSide ? 'CROSS-SIDE' : 'INTERNAL'}
                      </span>
                      <span className="font-semibold text-[var(--wb-ink)]">{seq.topic}</span>
                    </div>
                    <div className="space-y-1 text-[var(--wb-ink-muted)] leading-snug">
                      <div>
                        <strong className="text-[var(--wb-ink)]">1. Setup:</strong> {seq.setupQuestion}
                      </div>
                      <div>
                        <strong className="text-[var(--wb-ink)]">2. Commit:</strong> {seq.commitQuestion}
                      </div>
                      <div>
                        <strong className="text-[var(--wb-ink)]">3. Confront:</strong> {seq.confrontScript}
                      </div>
                      <div className="text-[var(--wb-ink-subtle)] italic">{seq.closingSubmission}</div>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {activeSubtab === 'authorities' && (
            <div className="space-y-2 text-[11px]">
              {pack.excludedUnverifiedCitationsCount > 0 && (
                <div className="rounded-md bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2 py-1">
                  {pack.excludedUnverifiedCitationsCount} unverified citation(s) automatically excluded from bench card.
                </div>
              )}
              {pack.authorities.length === 0 ? (
                <div className="text-[var(--wb-ink-subtle)] p-2 inline-flex items-center gap-1.5">
                  <BookOpen size={12} />
                  <span>No verified CanLII authorities recorded yet for this matter.</span>
                </div>
              ) : (
                pack.authorities.map((a) => (
                  <div
                    key={a.id}
                    className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2 space-y-0.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-[var(--wb-ink)]">{a.citation}</span>
                      <span className="wb-pill font-mono">{a.pinpoints}</span>
                      <span
                        className={`wb-pill ${
                          a.verificationDepth === 'full_text' ? 'wb-pill--ok' : 'wb-pill--warn'
                        }`}
                      >
                        {a.verificationDepth === 'full_text' ? 'FULL TEXT' : 'METADATA ONLY'}
                      </span>
                    </div>
                    {a.cautionNote && (
                      <div className="text-[var(--wb-warn-ink)]">{a.cautionNote}</div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

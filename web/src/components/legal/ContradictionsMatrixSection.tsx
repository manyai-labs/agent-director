import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Download, FileWarning, RefreshCw, Scale } from 'lucide-react';
import { legalApi, type Matter, type MatterContradictionsReport } from '../../lib/legalApi';

export interface ContradictionsMatrixSectionProps {
  matter: Matter;
  evidenceCount: number;
}

export function ContradictionsMatrixSection({ matter, evidenceCount }: ContradictionsMatrixSectionProps) {
  const [report, setReport] = useState<MatterContradictionsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const activeMatterRef = useRef(matter.id);
  const seqRef = useRef(0);
  activeMatterRef.current = matter.id;

  const load = useCallback(async () => {
    const targetMatterId = matter.id;
    const seq = ++seqRef.current;
    setLoading(true);
    setErr(null);
    try {
      const res = await legalApi.getMatterContradictions(targetMatterId);
      if (activeMatterRef.current !== targetMatterId || seqRef.current !== seq) return;
      setReport(res.report);
    } catch (e) {
      if (activeMatterRef.current !== targetMatterId || seqRef.current !== seq) return;
      setErr((e as Error).message || 'Could not analyze cross-document contradictions.');
    } finally {
      if (activeMatterRef.current === targetMatterId && seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [matter.id]);

  useEffect(() => {
    setReport(null);
  }, [matter.id]);

  useEffect(() => {
    void load();
  }, [load, evidenceCount]);

  return (
    <section
      className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-2.5"
      data-testid="contradictions-matrix-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
            <Scale size={13} />
            <span>Contradiction &amp; Impeachment Matrix</span>
            {report && (
              <span className={`wb-pill ${report.summary.totalFindings > 0 ? 'wb-pill--warn' : 'wb-pill--ok'}`}>
                {report.summary.totalFindings} conflict{report.summary.totalFindings === 1 ? '' : 's'}
                {report.summary.missingExhibitCount > 0
                  ? ` · ${report.summary.missingExhibitCount} missing exhibit${report.summary.missingExhibitCount === 1 ? '' : 's'}`
                  : ''}
              </span>
            )}
          </div>
          <p className="text-[11px] text-[var(--wb-ink-subtle)] mt-0.5">
            Deterministically cross-checks dollar figures, dates, denials vs documentary proof, and referenced-but-missing exhibits strictly inside this matter.
          </p>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            className="btn btn--secondary btn--sm text-[11px]"
            onClick={() => void load()}
            disabled={loading}
          >
            <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
            <span>Scan</span>
          </button>
          <a
            href={legalApi.exportContradictionsDocxUrl(matter.id)}
            className="btn btn--secondary btn--sm text-[11px]"
            download
          >
            <Download size={11} />
            <span>Matrix DOCX</span>
          </a>
        </div>
      </div>

      {err && (
        <div className="cfg-error text-[11px]" role="alert">
          {err}
        </div>
      )}

      {report?.hasRestrictedDiscovery && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-[var(--wb-ink)]">
          Includes Rule 30.1 deemed-undertaking / Crown disclosure evidence — matrix is restricted strictly to this proceeding.
        </div>
      )}

      {loading && !report ? (
        <div className="text-[11px] text-[var(--wb-ink-subtle)]">Scanning extracted matter evidence…</div>
      ) : report && report.findings.length === 0 && report.missingExhibits.length === 0 ? (
        <div className="text-[11px] text-[var(--wb-ink-subtle)]">
          No cross-document contradictions or unattached exhibits detected across {report.evidenceScanned} file
          {report.evidenceScanned === 1 ? '' : 's'}.
        </div>
      ) : (
        <div className="space-y-2.5">
          {report?.findings.map((f) => (
            <div
              key={f.id}
              className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2.5 space-y-1.5 text-[11px]"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={`wb-pill ${f.severity === 'high' ? 'wb-pill--danger' : 'wb-pill--warn'}`}>
                  <AlertTriangle size={10} className="inline mr-1" />
                  {f.crossSide ? 'CROSS-SIDE' : 'INTERNAL'} · {f.kind.replace(/_/g, ' ')}
                </span>
                <span className="font-semibold text-[var(--wb-ink)]">{f.summary}</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                <div className="rounded border border-[var(--wb-border)] bg-[var(--wb-panel)] p-2 space-y-0.5">
                  <div className="font-medium text-[var(--wb-ink)]">
                    {f.sourceA.filename}
                    {f.sourceA.exhibitLabel ? ` (${f.sourceA.exhibitLabel})` : ''}
                    {f.sourceA.page ? ` · p.${f.sourceA.page}` : ''}
                    <span className="wb-pill ml-1.5">{f.sourceA.value}</span>
                  </div>
                  <div className="text-[var(--wb-ink-muted)] leading-snug">“{f.sourceA.excerpt}”</div>
                </div>
                {f.sourceB && (
                  <div className="rounded border border-[var(--wb-border)] bg-[var(--wb-panel)] p-2 space-y-0.5">
                    <div className="font-medium text-[var(--wb-ink)]">
                      {f.sourceB.filename}
                      {f.sourceB.exhibitLabel ? ` (${f.sourceB.exhibitLabel})` : ''}
                      {f.sourceB.page ? ` · p.${f.sourceB.page}` : ''}
                      <span className="wb-pill ml-1.5">{f.sourceB.value}</span>
                    </div>
                    <div className="text-[var(--wb-ink-muted)] leading-snug">“{f.sourceB.excerpt}”</div>
                  </div>
                )}
              </div>
              <div className="text-[var(--wb-ink-subtle)]">{f.impeachmentNote}</div>
            </div>
          ))}

          {report && report.missingExhibits.length > 0 && (
            <div className="rounded-lg border border-amber-500/40 bg-[var(--wb-surface)] p-2.5 space-y-1.5 text-[11px]">
              <div className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
                <FileWarning size={12} />
                <span>Missing Referenced Exhibits ({report.missingExhibits.length})</span>
              </div>
              <div className="space-y-1">
                {report.missingExhibits.map((gap) => (
                  <div key={gap.normalizedLetter} className="text-[var(--wb-ink-muted)]">
                    <strong className="text-[var(--wb-ink)]">{gap.refLabel}</strong> — cited in{' '}
                    {gap.citedIn
                      .map((c) => `${c.filename}${c.page ? ` (p.${c.page})` : ''}`)
                      .join(', ')}
                    , but no uploaded evidence carries Exhibit label <code>{gap.normalizedLetter}</code>.
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

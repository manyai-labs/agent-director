import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookMarked,
  CalendarClock,
  Check,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  legalApi,
  type LegalPrecedent,
  type Matter,
  type MatterEvidence,
  type MatterTimelineResult,
} from '../../lib/legalApi';
import { ContradictionsMatrixSection } from './ContradictionsMatrixSection';
import { HearingPrepSection } from './HearingPrepSection';

export interface TimelineAndPrecedentsPanelProps {
  matter: Matter;
  evidence: MatterEvidence[];
}

export function TimelineAndPrecedentsPanel({ matter, evidence }: TimelineAndPrecedentsPanelProps) {
  const [timeline, setTimeline] = useState<MatterTimelineResult | null>(null);
  const [loadingTimeline, setLoadingTimeline] = useState(false);
  const [timelineErr, setTimelineErr] = useState<string | null>(null);

  const [precedents, setPrecedents] = useState<LegalPrecedent[] | null>(null);
  const [precedentErr, setPrecedentErr] = useState<string | null>(null);
  const [showPromote, setShowPromote] = useState(false);
  const [pTitle, setPTitle] = useState('');
  const [pCategory, setPCategory] = useState('motion');
  const [pFormCode, setPFormCode] = useState('');
  const [pEvidenceId, setPEvidenceId] = useState('');
  const [pRawText, setPRawText] = useState('');
  const [promoting, setPromoting] = useState(false);
  const [promoteNotice, setPromoteNotice] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const activeMatterRef = useRef(matter.id);
  const timelineSeqRef = useRef(0);
  activeMatterRef.current = matter.id;

  const loadTimeline = useCallback(async () => {
    const targetMatterId = matter.id;
    const seq = ++timelineSeqRef.current;
    setLoadingTimeline(true);
    setTimelineErr(null);
    try {
      const res = await legalApi.getMatterTimeline(targetMatterId);
      if (activeMatterRef.current !== targetMatterId || timelineSeqRef.current !== seq) return;
      setTimeline(res.timeline);
    } catch (err) {
      if (activeMatterRef.current !== targetMatterId || timelineSeqRef.current !== seq) return;
      setTimelineErr((err as Error).message || 'Could not generate evidence timeline.');
    } finally {
      if (activeMatterRef.current === targetMatterId && timelineSeqRef.current === seq) {
        setLoadingTimeline(false);
      }
    }
  }, [matter.id]);

  // Clear per-matter draft state & timeline strictly on matter switch (ethical wall UX)
  useEffect(() => {
    setTimeline(null);
    setPTitle('');
    setPFormCode('');
    setPEvidenceId('');
    setPRawText('');
    setShowPromote(false);
    setPromoteNotice(null);
  }, [matter.id]);

  const loadPrecedents = useCallback(async () => {
    setPrecedentErr(null);
    try {
      const res = await legalApi.listPrecedents();
      setPrecedents(res.precedents);
    } catch (err) {
      setPrecedents([]);
      setPrecedentErr((err as Error).message || 'Could not load firm precedents.');
    }
  }, []);

  useEffect(() => {
    void loadTimeline();
    void loadPrecedents();
  }, [loadTimeline, loadPrecedents]);

  const safeEvidence = evidence.filter(
    (ev) => ev.sourceOrigin !== 'opposing_discovery_r30_1' && ev.sourceOrigin !== 'crown_disclosure',
  );

  const handlePromote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pTitle.trim() || promoting) return;
    setPromoting(true);
    setPrecedentErr(null);
    setPromoteNotice(null);
    try {
      const res = await legalApi.promotePrecedent({
        title: pTitle.trim(),
        category: pCategory,
        jurisdiction: matter.jurisdiction,
        formCode: pFormCode.trim() || undefined,
        matterId: matter.id,
        evidenceId: pEvidenceId || undefined,
        rawText: pRawText.trim() || undefined,
      });
      setPromoteNotice(
        `Saved scrubbed precedent (${res.scrub.replacementsCount} identifier${
          res.scrub.replacementsCount === 1 ? '' : 's'
        } automatically redacted).`,
      );
      setPTitle('');
      setPFormCode('');
      setPEvidenceId('');
      setPRawText('');
      setShowPromote(false);
      await loadPrecedents();
    } catch (err) {
      setPrecedentErr((err as Error).message || 'Could not promote precedent.');
    } finally {
      setPromoting(false);
    }
  };

  const handleDeletePrecedent = async (id: string) => {
    try {
      await legalApi.deletePrecedent(id);
      await loadPrecedents();
    } catch (err) {
      setPrecedentErr((err as Error).message || 'Could not delete precedent.');
    }
  };

  const copyBody = async (p: LegalPrecedent) => {
    try {
      await navigator.clipboard.writeText(p.bodyMarkdown);
      setCopiedId(p.id);
      setTimeout(() => setCopiedId((cur) => (cur === p.id ? null : cur)), 1400);
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="details__sections space-y-4">
      <section className="space-y-2">
        <div className="section-label section-label--row">
          <span className="inline-flex items-center gap-1.5">
            <CalendarClock size={12} />
            <span>Chronological Evidence Timeline</span>
          </span>
          <div className="flex items-center gap-2">
            <a
              href={legalApi.timelineDocxUrl(matter.id)}
              download
              className="link-btn link-btn--small inline-flex items-center gap-1 no-underline"
              title="Download courtroom-ready chronological table (.docx)"
            >
              <FileText size={11} />
              <span>DOCX</span>
            </a>
            <a
              href={legalApi.timelineCsvUrl(matter.id)}
              download
              className="link-btn link-btn--small inline-flex items-center gap-1 no-underline"
              title="Download timeline spreadsheet (.csv)"
            >
              <FileSpreadsheet size={11} />
              <span>CSV</span>
            </a>
            <button
              type="button"
              className="link-btn link-btn--small"
              onClick={() => void loadTimeline()}
              aria-label="Refresh timeline"
            >
              <RefreshCw size={12} />
            </button>
          </div>
        </div>

        {timelineErr && <div className="cfg-error text-xs">{timelineErr}</div>}

        <div className="panel-card divide-y divide-[var(--wb-border)]">
          {loadingTimeline && !timeline ? (
            <div className="panel-empty">Scanning exhibits &amp; OCR text for dates…</div>
          ) : !timeline || timeline.events.length === 0 ? (
            <div className="panel-empty panel-empty--center">
              No dated events extracted yet. Upload OCR/text exhibits or add deadlines, then refresh
              to generate a courtroom chronology.
            </div>
          ) : (
            timeline.events.slice(0, 25).map((ev, i) => (
              <div key={`${ev.dateIso}-${i}`} className="p-2.5 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-semibold text-[var(--wb-ink)]">{ev.dateIso}</span>
                  <span className={`wb-pill ${ev.kind === 'deadline' ? 'wb-pill--warn' : ''}`}>
                    {ev.exhibitLabel}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--wb-ink-muted)] leading-snug">{ev.summary}</div>
                <div className="text-[10.5px] text-[var(--wb-ink-subtle)] truncate">
                  {ev.documentName} · {ev.sourceOrigin}
                </div>
              </div>
            ))
          )}
        </div>
        {timeline && timeline.events.length > 25 && (
          <div className="text-[11px] text-[var(--wb-ink-subtle)] px-1 flex items-center justify-between">
            <span>Showing first 25 of {timeline.events.length} dated events.</span>
            <a href={legalApi.timelineDocxUrl(matter.id)} download className="link-btn link-btn--small inline-flex items-center gap-1">
              <Download size={10} />
              <span>Export all to DOCX</span>
            </a>
          </div>
        )}
      </section>

      <ContradictionsMatrixSection matter={matter} evidenceCount={evidence.length} />

      <HearingPrepSection matter={matter} evidenceCount={evidence.length} />

      <section className="space-y-2">
        <div className="section-label section-label--row">
          <span className="inline-flex items-center gap-1.5">
            <BookMarked size={12} />
            <span>Firm Precedent Library ({precedents?.length ?? 0})</span>
          </span>
          <button
            type="button"
            className="link-btn link-btn--small inline-flex items-center gap-1"
            onClick={() => setShowPromote((v) => !v)}
          >
            <Plus size={12} />
            <span>{showPromote ? 'Close' : 'Promote Draft'}</span>
          </button>
        </div>

        <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2.5 py-2 text-[11px] text-[var(--wb-ink-muted)] flex items-start gap-2">
          <ShieldCheck size={14} className="shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
          <span>
            Automatically scrubs party names, court file numbers, SINs, emails, and account digits.{' '}
            <strong>Opposing discovery (Rule 30.1)</strong>, <strong>Crown disclosure</strong>, and
            publication-banned exhibits are hard-blocked from promotion.
          </span>
        </div>

        {showPromote && (
          <form onSubmit={handlePromote} className="panel-card p-3 space-y-2 text-xs">
            <input
              className="text-input"
              placeholder="Precedent title (e.g., ONSC Set-Aside Injunction Skeleton)"
              value={pTitle}
              onChange={(e) => setPTitle(e.target.value)}
              required
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                className="text-input"
                aria-label="Precedent category"
                value={pCategory}
                onChange={(e) => setPCategory(e.target.value)}
              >
                <option value="motion">Motion / Notice</option>
                <option value="affidavit">Affidavit Template</option>
                <option value="factum">Factum / Argument</option>
                <option value="clause">Standard Clause / Order</option>
              </select>
              <input
                className="text-input font-mono"
                placeholder="Form code (e.g., 37A)"
                value={pFormCode}
                onChange={(e) => setPFormCode(e.target.value)}
              />
            </div>

            {safeEvidence.length > 0 && (
              <select
                className="text-input"
                aria-label="Optional client exhibit source"
                value={pEvidenceId}
                onChange={(e) => setPEvidenceId(e.target.value)}
              >
                <option value="">Or paste draft text below (optional client exhibit source)…</option>
                {safeEvidence.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.exhibitLabel ? `[${ev.exhibitLabel}] ` : ''}
                    {ev.filename || ev.relPath.split('/').pop()}
                  </option>
                ))}
              </select>
            )}

            <textarea
              rows={4}
              className="text-input"
              placeholder="Paste winning lawyer/client draft text to scrub and save to your reusable precedent library…"
              value={pRawText}
              onChange={(e) => setPRawText(e.target.value)}
            />

            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn btn--secondary btn--sm text-xs"
                onClick={() => setShowPromote(false)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn--primary btn--sm text-xs"
                disabled={promoting || !pTitle.trim() || (!pRawText.trim() && !pEvidenceId)}
              >
                {promoting ? 'Scrubbing & Saving…' : 'Scrub PII & Promote'}
              </button>
            </div>
          </form>
        )}

        {promoteNotice && (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
            {promoteNotice}
          </div>
        )}
        {precedentErr && <div className="cfg-error text-xs">{precedentErr}</div>}

        <div className="panel-card divide-y divide-[var(--wb-border)]">
          {precedents === null ? (
            <div className="panel-empty">Loading precedents…</div>
          ) : precedents.length === 0 ? (
            <div className="panel-empty panel-empty--center">
              No saved firm precedents yet. Promote any scrubbed client/counsel draft above to reuse
              across future matters.
            </div>
          ) : (
            precedents.map((p) => (
              <div key={p.id} className="p-2.5 text-xs space-y-1">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-[var(--wb-ink)] truncate">{p.title}</div>
                    <div className="text-[10.5px] text-[var(--wb-ink-subtle)] flex items-center gap-1.5 flex-wrap">
                      <span>{p.jurisdiction}</span>
                      {p.formCode && <span>· Form {p.formCode}</span>}
                      <span>· {p.scrubbedCount} redacted</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      className="link-btn link-btn--small"
                      onClick={() => void copyBody(p)}
                      title="Copy scrubbed precedent markdown"
                    >
                      {copiedId === p.id ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                    <button
                      type="button"
                      className="link-btn link-btn--small text-red-600 dark:text-red-400"
                      onClick={() => void handleDeletePrecedent(p.id)}
                      title="Delete precedent"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                <div className="text-[11px] text-[var(--wb-ink-muted)] line-clamp-2 whitespace-pre-wrap">
                  {p.bodyMarkdown}
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}

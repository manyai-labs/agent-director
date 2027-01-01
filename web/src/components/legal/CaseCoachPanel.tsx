import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  ExternalLink,
  Gavel,
  HelpCircle,
  MessageSquare,
  RefreshCw,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { useLegalStore } from '../../legalStore';
import { SrlIntakeWizardModal } from '../modals/SrlIntakeWizardModal';
import { MatterAccessSection } from './MatterAccessSection';
import { MatterArchiveSection } from './MatterArchiveSection';
import { McpHealthStrip } from './McpHealthStrip';
import { RedlineDiffSection } from './RedlineDiffSection';
import {
  isSafeExternalUrl,
  legalApi,
  type CaseGuideActionKind,
  type CaseGuideResponse,
  type CaseGuideStep,
  type CaseGuideStepStatus,
  type Matter,
  type ProceedingTrack,
  type ServedTriageResult,
  type WorkspaceMode,
} from '../../lib/legalApi';

export interface CaseCoachPanelProps {
  matter: Matter;
  workspaceMode: WorkspaceMode;
  refreshTrigger?: number;
  onAction: (kind: CaseGuideActionKind, step: CaseGuideStep) => void;
  onCoachInChat: (step: CaseGuideStep) => Promise<void> | void;
}

const STATUS_META: Record<CaseGuideStepStatus, { label: string; pill: string }> = {
  done: { label: 'Done', pill: 'wb-pill--ok' },
  in_progress: { label: 'In Progress', pill: 'wb-pill--warn' },
  attention: { label: 'Needs Action', pill: 'wb-pill--warn' },
  blocked: { label: 'Blocked', pill: 'wb-pill--danger' },
  todo: { label: 'Up Next', pill: '' },
};

const SCOPE_LABELS: Record<CaseGuideStep['scope'], string> = {
  in_app: 'In App',
  hybrid: 'App + You',
  off_app: 'Off-App (Real World)',
};

function offAppSubstepsForJurisdiction(
  jurisdiction: string,
): { key: 'commission' | 'serve' | 'file_portal'; label: string }[] {
  if (jurisdiction === 'ca-on-tribunals') {
    return [
      { key: 'commission', label: 'Signed Tribunal Declaration / Statement of Truth (no commissioner required for standard LTB/HRTO forms)' },
      { key: 'serve', label: 'Served opposing party per LTB/HRTO rules & completed Certificate of Service' },
      { key: 'file_portal', label: 'Submitted application & evidence on Tribunals Ontario Portal and saved confirmation' },
    ];
  }
  if (jurisdiction === 'us-fed-frcp') {
    return [
      { key: 'commission', label: 'Signed unsworn declaration under penalty of perjury (28 U.S.C. § 1746) — no notary required' },
      { key: 'serve', label: 'Served opposing counsel/party per FRCP Rule 5 & completed Certificate of Service' },
      { key: 'file_portal', label: 'Filed final PDF via CM/ECF or Clerk of Court and saved NEF receipt' },
    ];
  }
  return [
    { key: 'commission', label: 'Affidavit sworn/affirmed before commissioner/notary & exhibits endorsed' },
    { key: 'serve', label: 'Served opposing party per court rules & completed Proof / Affidavit of Service' },
    { key: 'file_portal', label: 'Uploaded final filing to court e-filing portal & filed confirmation' },
  ];
}

export function CaseCoachPanel({
  matter,
  workspaceMode,
  refreshTrigger = 0,
  onAction,
  onCoachInChat,
}: CaseCoachPanelProps) {
  const [guide, setGuide] = useState<CaseGuideResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [savingTrack, setSavingTrack] = useState(false);
  const [coachingStepId, setCoachingStepId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showGlossary, setShowGlossary] = useState(workspaceMode === 'srl');
  const [intakeOpen, setIntakeOpen] = useState(false);
  const [servedOpen, setServedOpen] = useState(false);
  const [servedDate, setServedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [servedText, setServedText] = useState('');
  const [servedSaveDl, setServedSaveDl] = useState(true);
  const [servedBusy, setServedBusy] = useState(false);
  const [servedRes, setServedRes] = useState<ServedTriageResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeMatterRef = useRef(matter.id);
  const reqSeqRef = useRef(0);
  activeMatterRef.current = matter.id;

  const loadGuide = useCallback(async () => {
    const targetMatterId = matter.id;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await legalApi.getCaseGuide(targetMatterId);
      if (activeMatterRef.current !== targetMatterId || reqSeqRef.current !== seq) return;
      setGuide(res.guide);
      setExpandedId((prev) => prev ?? res.guide.nextStepId ?? res.guide.steps[0]?.id ?? null);
    } catch (err) {
      if (activeMatterRef.current !== targetMatterId || reqSeqRef.current !== seq) return;
      setError((err as Error).message || 'Could not load step-by-step case guide.');
    } finally {
      if (activeMatterRef.current === targetMatterId && reqSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [matter.id]);

  // Reset guide & expanded card ONLY when switching matters (not on refreshTrigger)
  useEffect(() => {
    setGuide(null);
    setExpandedId(null);
  }, [matter.id]);

  useEffect(() => {
    void loadGuide();
  }, [matter.id, workspaceMode, refreshTrigger, loadGuide]);

  const handleTrackChange = async (track: ProceedingTrack) => {
    if (savingTrack) return;
    const targetMatterId = matter.id;
    const seq = ++reqSeqRef.current;
    setSavingTrack(true);
    setError(null);
    try {
      const res = await legalApi.updateCaseGuide(targetMatterId, { proceedingTrack: track });
      if (activeMatterRef.current !== targetMatterId || reqSeqRef.current !== seq) return;
      setGuide(res.guide);
    } catch (err) {
      if (activeMatterRef.current === targetMatterId) {
        setError((err as Error).message || 'Could not update proceeding track.');
      }
    } finally {
      if (activeMatterRef.current === targetMatterId) setSavingTrack(false);
    }
  };

  const handleToggleManualStep = async (key: 'commission' | 'serve' | 'file_portal') => {
    if (!guide) return;
    const targetMatterId = matter.id;
    const seq = ++reqSeqRef.current;
    const nextVal = !guide.manualSteps[key];
    try {
      const res = await legalApi.updateCaseGuide(targetMatterId, {
        manualSteps: { [key]: nextVal },
      });
      if (activeMatterRef.current !== targetMatterId || reqSeqRef.current !== seq) return;
      setGuide(res.guide);
    } catch (err) {
      if (activeMatterRef.current === targetMatterId) {
        setError((err as Error).message || 'Could not save step progress.');
      }
    }
  };

  const handleServedTriage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!servedDate || servedBusy) return;
    setServedBusy(true);
    setError(null);
    try {
      const res = await legalApi.triageServedDocument(matter.id, {
        servedDate,
        pastedText: servedText.trim() || undefined,
        saveDeadline: servedSaveDl,
      });
      setServedRes(res.result);
      if (res.result.savedDeadlineId) void loadGuide();
    } catch (err) {
      setError((err as Error).message || 'Could not triage served document.');
    } finally {
      setServedBusy(false);
    }
  };

  const handleCoachClick = async (step: CaseGuideStep) => {
    if (coachingStepId) return;
    setCoachingStepId(step.id);
    setError(null);
    try {
      await onCoachInChat(step);
    } catch (err) {
      setError((err as Error).message || 'Could not send coaching prompt to Legal Director.');
    } finally {
      setCoachingStepId(null);
    }
  };

  const nextStep = useMemo(() => {
    if (!guide) return null;
    return guide.steps.find((s) => s.id === guide.nextStepId) ?? null;
  }, [guide]);

  if (loading && !guide) {
    return (
      <div className="details__sections">
        <div className="panel-card p-4 text-center text-xs text-[var(--wb-ink-subtle)]">
          Building live step-by-step guide…
        </div>
      </div>
    );
  }

  if (error && !guide) {
    return (
      <div className="details__sections space-y-2">
        <div className="cfg-error text-xs">{error}</div>
        <button type="button" className="btn btn--secondary btn--sm text-xs" onClick={() => void loadGuide()}>
          Retry
        </button>
      </div>
    );
  }

  if (!guide) return null;

  return (
    <div className="details__sections space-y-3" data-testid="case-coach-panel">
      {/* Live Legal MCP & Court-Deadline Alert Status Strip (Lawyer Mode) */}
      {workspaceMode === 'lawyer' && <McpHealthStrip />}

      {/* Header: Proceeding Track + Live Progress */}
      <section className="panel-card p-3 space-y-2.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
            <Compass size={14} />
            <span>Step-by-Step Case Coach</span>
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
              onClick={() => setIntakeOpen(true)}
              data-testid="open-srl-intake-wizard-btn"
              title="Run plain-English 4-step Guided Case Setup Wizard"
            >
              <Sparkles size={10} />
              <span>Guided Intake</span>
            </button>
            <button
              type="button"
              className="wb-pill cursor-pointer hover:border-[var(--wb-danger-ink)] text-[var(--wb-danger-ink)]"
              onClick={() => setServedOpen((v) => !v)}
              data-testid="open-served-triage-btn"
              title="Just got served court or LTB papers? Compute exact response deadline & defense steps"
            >
              <AlertTriangle size={10} />
              <span>Just Served?</span>
            </button>
            <span className="wb-pill wb-pill--ok">
              {guide.completedCount}/{guide.totalCount} ({guide.percentComplete}%)
            </span>
            <button
              type="button"
              className="link-btn link-btn--small"
              onClick={() => void loadGuide()}
              aria-label="Refresh case guide"
              title="Refresh live progress"
            >
              <RefreshCw size={12} />
            </button>
          </div>
        </div>

        {/* Progress Bar */}
        {servedOpen && (
          <form onSubmit={handleServedTriage} className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2.5 space-y-2 text-[11px]" data-testid="served-triage-panel">
            <div className="font-semibold text-[var(--wb-ink)]">
              I Just Got Served — Instant Response Triage
            </div>
            <div className="grid grid-cols-2 gap-1.5 items-center">
              <label className="text-[10.5px] text-[var(--wb-ink-muted)]">Date Served:</label>
              <input type="date" className="text-input !py-1 text-[11px]" value={servedDate} onChange={(e) => setServedDate(e.target.value)} required />
            </div>
            <textarea
              rows={2}
              className="text-input w-full text-[11px]"
              placeholder="Paste the top heading or form name (e.g., Form 7A Plaintiff's Claim, N12 Notice, Form 37A Notice of Motion)…"
              value={servedText}
              onChange={(e) => setServedText(e.target.value)}
            />
            <div className="flex items-center justify-between gap-2">
              <label className="inline-flex items-center gap-1 cursor-pointer text-[10.5px]">
                <input type="checkbox" checked={servedSaveDl} onChange={(e) => setServedSaveDl(e.target.checked)} />
                <span>Save deadline to matter</span>
              </label>
              <button type="submit" className="btn btn--primary btn--sm text-[11px]" disabled={servedBusy}>
                {servedBusy ? 'Triaging…' : 'Calculate Deadline & Plan'}
              </button>
            </div>
            {servedRes && (
              <div className="rounded-md bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] p-2 space-y-1">
                <div className="font-semibold">
                  {servedRes.detectedLabel} · Response Due: {servedRes.responseDueDateIso} ({servedRes.responseDaysCount}d)
                </div>
                <div className="text-[10.5px]">{servedRes.defaultRiskWarning}</div>
                <div className="text-[10.5px] font-medium">Recommended: {servedRes.recommendedFormTitle}</div>
                <ul className="list-disc pl-4 space-y-0.5 text-[10.5px]">
                  {servedRes.immediateChecklist.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
          </form>
        )}

        <div className="h-1.5 w-full rounded-full bg-[var(--wb-panel-muted)] overflow-hidden">
          <div
            className="h-full bg-[var(--wb-accent)] transition-all duration-300"
            style={{ width: `${guide.percentComplete}%` }}
          />
        </div>

        {/* Proceeding Track Selector */}
        <div className="space-y-1">
          <label htmlFor="case-guide-track" className="text-[11px] font-medium text-[var(--wb-ink-subtle)] block">
            What are you trying to do in {guide.jurisdictionName}?
          </label>
          <select
            id="case-guide-track"
            className="text-input text-xs"
            value={guide.proceedingTrack}
            disabled={savingTrack}
            onChange={(e) => void handleTrackChange(e.target.value as ProceedingTrack)}
          >
            {guide.availableTracks.map((tr) => (
              <option key={tr.id} value={tr.id}>
                {tr.label}
              </option>
            ))}
          </select>
        </div>

        {guide.portalUrl && isSafeExternalUrl(guide.portalUrl) && (
          <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--wb-border)] text-[11px]">
            <div className="min-w-0">
              <div className="font-medium text-[var(--wb-ink)] truncate">{guide.portalName}</div>
              <div className="text-[var(--wb-ink-subtle)] truncate">{guide.rulesCitation}</div>
            </div>
            <a
              href={guide.portalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn--secondary btn--sm text-[11px] shrink-0 no-underline"
            >
              <span>Portal</span>
              <ExternalLink size={10} />
            </a>
          </div>
        )}
      </section>

      {error && <div className="cfg-error text-xs">{error}</div>}

      {/* Recommended Next Step Spotlight */}
      {nextStep && (
        <section className="rounded-xl border border-[var(--wb-accent)]/40 bg-[var(--wb-panel)] p-3 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--wb-ink)]">
              <Sparkles size={13} />
              <span>Recommended Next Step</span>
            </span>
            <span className={`wb-pill ${STATUS_META[nextStep.status].pill}`}>
              {STATUS_META[nextStep.status].label}
            </span>
          </div>
          <div className="font-semibold text-[var(--wb-ink)]">{nextStep.title}</div>
          <p className="text-[11.5px] text-[var(--wb-ink-muted)] leading-relaxed">{nextStep.summary}</p>
          {nextStep.liveNotes.length > 0 && (
            <div className="rounded-lg bg-[var(--wb-panel-muted)] px-2.5 py-1.5 text-[11px] text-[var(--wb-ink)] space-y-0.5">
              {nextStep.liveNotes.map((note, idx) => (
                <div key={idx}>• {note}</div>
              ))}
            </div>
          )}
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {nextStep.primaryAction.kind === 'open_portal' && nextStep.primaryAction.url && isSafeExternalUrl(nextStep.primaryAction.url) ? (
              <a
                href={nextStep.primaryAction.url}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn--primary btn--sm text-xs no-underline"
              >
                <span>{nextStep.primaryAction.label}</span>
                <ExternalLink size={11} />
              </a>
            ) : nextStep.primaryAction.kind !== 'coach_chat' ? (
              <button
                type="button"
                className="btn btn--primary btn--sm text-xs"
                onClick={() => onAction(nextStep.primaryAction.kind, nextStep)}
              >
                <span>{nextStep.primaryAction.label}</span>
              </button>
            ) : null}
            <button
              type="button"
              data-testid="coach-next-step-chat-btn"
              className="btn btn--secondary btn--sm text-xs"
              disabled={coachingStepId !== null}
              onClick={() => void handleCoachClick(nextStep)}
            >
              <MessageSquare size={12} />
              <span>
                {coachingStepId === nextStep.id ? 'Starting Coach…' : 'Coach me through this step'}
              </span>
            </button>
          </div>
        </section>
      )}

      {/* Full 8-Step Interactive Accordion */}
      <section className="space-y-1.5">
        <div className="section-label">All 8 Steps ({workspaceMode === 'srl' ? 'Self-Rep Walkthrough' : 'Litigation Workflow'})</div>
        <div className="panel-card divide-y divide-[var(--wb-border)]">
          {guide.steps.map((step) => {
            const expanded = expandedId === step.id;
            const meta = STATUS_META[step.status];
            return (
              <div key={step.id} className="text-xs">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpandedId(expanded ? null : step.id)}
                  className="w-full flex items-start justify-between gap-2 p-2.5 text-left hover:bg-[var(--wb-panel-muted)]/50 transition-colors cursor-pointer"
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <span className="mt-0.5 shrink-0 text-[var(--wb-ink-subtle)]">
                      {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </span>
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--wb-ink)] leading-snug flex items-center gap-1.5 flex-wrap">
                        {step.status === 'done' && <CheckCircle2 size={12} className="shrink-0 text-emerald-600 dark:text-emerald-400" />}
                        {step.status === 'blocked' && <ShieldAlert size={12} className="shrink-0 text-red-600 dark:text-red-400" />}
                        {step.status === 'attention' && <AlertTriangle size={12} className="shrink-0 text-amber-600 dark:text-amber-400" />}
                        <span>{step.title}</span>
                      </div>
                      <div className="text-[10.5px] text-[var(--wb-ink-subtle)] mt-0.5 flex items-center gap-1.5 flex-wrap">
                        <span>{SCOPE_LABELS[step.scope]}</span>
                        <span>·</span>
                        <span className="truncate max-w-[190px]">{step.ruleRef}</span>
                      </div>
                    </div>
                  </div>
                  <span className={`wb-pill shrink-0 ${meta.pill}`}>{meta.label}</span>
                </button>

                {expanded && (
                  <div className="px-3 pb-3 pt-1 space-y-2.5 bg-[var(--wb-surface)]/60 border-t border-[var(--wb-border)]/60">
                    <p className="text-[11.5px] text-[var(--wb-ink)] leading-relaxed">{step.summary}</p>

                    <div className="rounded-lg bg-[var(--wb-panel)] border border-[var(--wb-border)] p-2 text-[11px] text-[var(--wb-ink-muted)] leading-relaxed">
                      <strong className="text-[var(--wb-ink)]">Why this matters: </strong>
                      {step.whyItMatters}
                    </div>

                    {step.liveNotes.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--wb-ink-subtle)]">
                          Current Status on This Matter
                        </div>
                        <ul className="space-y-0.5 text-[11px] text-[var(--wb-ink)] pl-3 list-disc">
                          {step.liveNotes.map((n, i) => (
                            <li key={i}>{n}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <div className="space-y-1">
                      <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--wb-ink-subtle)]">
                        What To Do
                      </div>
                      <ol className="space-y-1 text-[11px] text-[var(--wb-ink-muted)] pl-4 list-decimal leading-relaxed">
                        {step.whatToDo.map((item, i) => (
                          <li key={i}>{item}</li>
                        ))}
                      </ol>
                    </div>

                    {step.manualCheckable && (
                      <div className="space-y-1.5 pt-1 border-t border-[var(--wb-border)]">
                        <div className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--wb-ink-subtle)]">
                          Track Off-App Completion
                        </div>
                        {offAppSubstepsForJurisdiction(matter.jurisdiction).map((sub) => {
                          const checked = Boolean(guide.manualSteps[sub.key]);
                          return (
                            <label
                              key={sub.key}
                              className="flex items-start gap-2 text-[11px] cursor-pointer text-[var(--wb-ink)]"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => void handleToggleManualStep(sub.key)}
                                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--wb-accent)]"
                              />
                              <span className={checked ? 'line-through text-[var(--wb-ink-subtle)]' : ''}>
                                {sub.label}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      {step.primaryAction.kind === 'open_portal' && step.primaryAction.url && isSafeExternalUrl(step.primaryAction.url) ? (
                        <a
                          href={step.primaryAction.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn--primary btn--sm text-[11px] no-underline"
                        >
                          <span>{step.primaryAction.label}</span>
                          <ExternalLink size={10} />
                        </a>
                      ) : step.primaryAction.kind !== 'coach_chat' ? (
                        <button
                          type="button"
                          className="btn btn--primary btn--sm text-[11px]"
                          onClick={() => onAction(step.primaryAction.kind, step)}
                        >
                          <span>{step.primaryAction.label}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm text-[11px]"
                        disabled={coachingStepId !== null}
                        onClick={() => void handleCoachClick(step)}
                      >
                        <MessageSquare size={11} />
                        <span>{coachingStepId === step.id ? 'Sending…' : 'Coach me in chat'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Plain-English Legal Terms Glossary */}
      <section className="panel-card text-xs overflow-hidden">
        <button
          type="button"
          onClick={() => setShowGlossary((v) => !v)}
          className="w-full flex items-center justify-between gap-2 p-2.5 text-left font-medium text-[var(--wb-ink)] hover:bg-[var(--wb-panel-muted)]/50 cursor-pointer"
        >
          <span className="inline-flex items-center gap-1.5">
            <HelpCircle size={13} />
            <span>Plain-English Court Terms Glossary ({guide.glossary.length})</span>
          </span>
          {showGlossary ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        {showGlossary && (
          <div className="divide-y divide-[var(--wb-border)] border-t border-[var(--wb-border)]">
            {guide.glossary.map((item) => (
              <div key={item.term} className="p-2.5 space-y-0.5">
                <div className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1">
                  <BookOpen size={11} className="opacity-65" />
                  <span>{item.term}</span>
                </div>
                <div className="text-[11px] text-[var(--wb-ink-muted)] leading-relaxed">
                  {item.plainEnglish}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Portable Encrypted Single-Matter Export (.matter.enc — share cleanly with duty counsel / lawyer) */}
      <MatterArchiveSection
        matterId={matter.id}
        matterTitle={matter.title}
        onImportedMatter={(res) => {
          useLegalStore.getState().addMatter(res.matter, true);
        }}
      />

      {/* Lawyer Mode: Redline Diff & Multi-User RBAC */}
      {workspaceMode === 'lawyer' && (
        <>
          <RedlineDiffSection matterId={matter.id} />
          <MatterAccessSection matterId={matter.id} />
        </>
      )}

      <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2.5 text-[11px] text-[var(--wb-ink-muted)] flex items-start gap-2">
        <Gavel size={14} className="shrink-0 mt-0.5" />
        <span>
          {workspaceMode === 'srl'
            ? 'General court-procedure information only — not legal advice. This app cannot commission affidavits, sign certificates, or file documents for you.'
            : 'Procedural workflow tracker synced to live matter records. Final authority verification, privilege review, and court filing remain counsel’s responsibility.'}
        </span>
      </div>

      {intakeOpen && (
        <SrlIntakeWizardModal
          matter={matter}
          onClose={() => setIntakeOpen(false)}
          onCompleted={(res) => {
            useLegalStore.getState().addMatter(res.matter, true);
            void loadGuide();
          }}
          onLaunchAction={(action) => {
            if (nextStep) onAction(action, nextStep);
            else if (guide.steps[0]) onAction(action, guide.steps[0]);
          }}
        />
      )}
    </div>
  );
}

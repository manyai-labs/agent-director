import { useEffect, useState } from 'react';
import { AlertTriangle, Calendar, Check, Download, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react';
import {
  formatJurisdictionLabel,
  legalApi,
  type ComputedDeadline,
  type Matter,
  type MatterDeadline,
} from '../../lib/legalApi';
import { shortDate } from '../config/ui';

const DEADLINE_EVENT_TYPES = [
  { value: 'motion_hearing', label: 'Motion / Application Hearing Date' },
  { value: 'family_motion', label: 'Family Motion Hearing Date' },
  { value: 'statement_of_claim', label: 'Originating Process / Claim Served' },
  { value: 'response_service_date', label: 'Opposing Response Served (Reply)' },
  { value: 'summary_judgment', label: 'Summary Judgment Motion Date' },
  { value: 'judicial_review', label: 'Decision Received (Judicial Review)' },
];

function formatDueRelative(dueAt: number): { label: string; pill: string } {
  const diffDays = Math.ceil((dueAt - Date.now()) / 86_400_000);
  if (diffDays < 0) return { label: `${Math.abs(diffDays)}d overdue`, pill: 'wb-pill--danger' };
  if (diffDays === 0) return { label: 'Due today', pill: 'wb-pill--danger' };
  if (diffDays <= 5) return { label: `In ${diffDays}d`, pill: 'wb-pill--warn' };
  return { label: `In ${diffDays}d`, pill: '' };
}

function formatDueDateAndTime(dueAt: number, cutoffTime?: string | null): string {
  const d = shortDate(dueAt);
  if (cutoffTime) return `${d} · ${cutoffTime}`;
  const dt = new Date(dueAt);
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return hh === '00' && mm === '00' ? d : `${d} · ${hh}:${mm}`;
}

export interface DeadlinesTabProps {
  matter: Matter;
  deadlines: MatterDeadline[] | null;
  deadlinesError: string | null;
  onChanged: () => Promise<void> | void;
}

export function DeadlinesTab({
  matter,
  deadlines,
  deadlinesError,
  onChanged,
}: DeadlinesTabProps) {
  const [calcEventType, setCalcEventType] = useState('motion_hearing');
  const [calcTriggerDate, setCalcTriggerDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [calcBusy, setCalcBusy] = useState(false);
  const [computedDeadlines, setComputedDeadlines] = useState<ComputedDeadline[]>([]);
  const [computedWarnings, setComputedWarnings] = useState<string[]>([]);
  const [addingAll, setAddingAll] = useState(false);
  const [customTitle, setCustomTitle] = useState('');
  const [customDueDate, setCustomDueDate] = useState('');
  const [customRuleRef, setCustomRuleRef] = useState('');
  const [savingDeadline, setSavingDeadline] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDueDate, setEditDueDate] = useState('');
  const [editRuleRef, setEditRuleRef] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [adjournOpen, setAdjournOpen] = useState(false);
  const [adjOldDate, setAdjOldDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [adjNewDate, setAdjNewDate] = useState('');
  const [adjReason, setAdjReason] = useState('');
  const [adjBusy, setAdjBusy] = useState(false);
  const [adjNotice, setAdjNotice] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setComputedDeadlines([]);
    setComputedWarnings([]);
    setCustomTitle('');
    setCustomDueDate('');
    setCustomRuleRef('');
    setEditingId(null);
    setLocalError(null);
  }, [matter.id]);

  const handleComputeDeadlines = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!calcTriggerDate || calcBusy) return;
    setCalcBusy(true);
    setLocalError(null);
    try {
      const res = await legalApi.computeDeadlines({
        jurisdiction: matter.jurisdiction,
        eventType: calcEventType,
        triggerDate: calcTriggerDate,
        matterId: matter.id,
        save: false,
      });
      setComputedDeadlines(res.deadlines);
      setComputedWarnings(res.warnings ?? []);
    } catch (err) {
      setLocalError((err as Error).message || 'Could not calculate court deadlines.');
    } finally {
      setCalcBusy(false);
    }
  };

  const handleSaveComputedDeadline = async (d: ComputedDeadline) => {
    setLocalError(null);
    try {
      await legalApi.createDeadline(matter.id, {
        title: d.title,
        dueAt: d.dueAt,
        ruleRef: d.ruleRef,
        notes: d.notes,
      });
      setComputedDeadlines((prev) => prev.filter((item) => item.title !== d.title || item.dueAt !== d.dueAt));
      await onChanged();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not save deadline.');
    }
  };

  const handleSaveAllComputed = async () => {
    if (!computedDeadlines.length || addingAll) return;
    setAddingAll(true);
    setLocalError(null);
    try {
      for (const d of computedDeadlines) {
        await legalApi.createDeadline(matter.id, {
          title: d.title,
          dueAt: d.dueAt,
          ruleRef: d.ruleRef,
          notes: d.notes,
        });
      }
      setComputedDeadlines([]);
      await onChanged();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not save all computed deadlines.');
    } finally {
      setAddingAll(false);
    }
  };

  const handleAdjournHearing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjOldDate || !adjNewDate || adjBusy) return;
    setAdjBusy(true);
    setLocalError(null);
    setAdjNotice(null);
    try {
      const res = await legalApi.adjournDeadlines(matter.id, {
        oldHearingDate: adjOldDate,
        newHearingDate: adjNewDate,
        reason: adjReason.trim() || undefined,
      });
      setAdjNotice(
        `Shifted ${res.updatedDeadlines.length} open deadline(s) by ${res.deltaDays > 0 ? '+' : ''}${res.deltaDays} day(s) (${res.skippedCompletedCount} completed kept unchanged).`,
      );
      setAdjournOpen(false);
      setAdjReason('');
      await onChanged();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not adjourn hearing deadlines.');
    } finally {
      setAdjBusy(false);
    }
  };

  const handleCreateCustomDeadline = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customTitle.trim() || !customDueDate || savingDeadline) return;
    setSavingDeadline(true);
    setLocalError(null);
    try {
      const dueAt = new Date(`${customDueDate}T14:00:00`).getTime();
      await legalApi.createDeadline(matter.id, {
        title: customTitle.trim(),
        dueAt,
        ruleRef: customRuleRef.trim() || undefined,
      });
      setCustomTitle('');
      setCustomDueDate('');
      setCustomRuleRef('');
      await onChanged();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not add deadline.');
    } finally {
      setSavingDeadline(false);
    }
  };

  const handleToggleStatus = async (d: MatterDeadline) => {
    if (busyId) return;
    setBusyId(d.id);
    setLocalError(null);
    try {
      await legalApi.updateDeadline(matter.id, d.id, {
        status: d.status === 'completed' ? 'open' : 'completed',
      });
      await onChanged();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not update deadline status.');
    } finally {
      setBusyId(null);
    }
  };

  const startEdit = (d: MatterDeadline) => {
    setEditingId(d.id);
    setEditTitle(d.title);
    setEditDueDate(new Date(d.dueAt).toISOString().slice(0, 10));
    setEditRuleRef(d.ruleRef || '');
  };

  const handleSaveEdit = async (d: MatterDeadline) => {
    if (!editTitle.trim() || !editDueDate || busyId) return;
    setBusyId(d.id);
    setLocalError(null);
    try {
      await legalApi.updateDeadline(matter.id, d.id, {
        title: editTitle.trim(),
        dueAt: new Date(`${editDueDate}T14:00:00`).getTime(),
        ruleRef: editRuleRef.trim(),
      });
      setEditingId(null);
      await onChanged();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not update deadline.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (d: MatterDeadline) => {
    if (busyId) return;
    setBusyId(d.id);
    setLocalError(null);
    try {
      await legalApi.deleteDeadline(matter.id, d.id);
      if (editingId === d.id) setEditingId(null);
      await onChanged();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not delete deadline.');
    } finally {
      setBusyId(null);
    }
  };

  const errMsg = localError || deadlinesError;

  return (
    <div className="details__sections space-y-3">
      <section className="space-y-2">
        <div className="section-label section-label--row">
          <span>Court Deadlines</span>
          <a
            href={legalApi.deadlinesIcsUrl(matter.id)}
            download
            className="link-btn link-btn--small inline-flex items-center gap-1 no-underline"
            title="Export anonymized matter-code-only calendar (.ics) — zero client names included"
          >
            <Download size={12} />
            <span>Export .ics</span>
          </a>
        </div>

        <form onSubmit={handleComputeDeadlines} className="panel-card p-3 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
              <Calendar size={13} />
              <span>Deterministic Deadline Calculator</span>
            </span>
            <span className="wb-pill">{formatJurisdictionLabel(matter.jurisdiction)}</span>
          </div>

          <div className="grid grid-cols-1 gap-2">
            <select
              aria-label="Court event type"
              className="text-input"
              value={calcEventType}
              onChange={(e) => setCalcEventType(e.target.value)}
            >
              {DEADLINE_EVENT_TYPES.map((ev) => (
                <option key={ev.value} value={ev.value}>
                  {ev.label}
                </option>
              ))}
            </select>
            <div className="flex items-center gap-2">
              <input
                type="date"
                aria-label="Trigger or hearing date"
                className="text-input flex-1"
                value={calcTriggerDate}
                onChange={(e) => setCalcTriggerDate(e.target.value)}
                required
              />
              <button
                type="submit"
                className="btn btn--secondary btn--sm text-xs shrink-0"
                disabled={calcBusy}
              >
                {calcBusy ? 'Computing…' : 'Calculate'}
              </button>
            </div>
          </div>

          {computedWarnings.length > 0 && (
            <div className="rounded-lg bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2.5 py-1.5 text-[11px] space-y-0.5">
              {computedWarnings.map((w, idx) => (
                <div key={idx} className="flex items-start gap-1.5">
                  <AlertTriangle size={11} className="shrink-0 mt-0.5" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {computedDeadlines.length > 0 && (
            <div className="border-t border-[var(--wb-border)] pt-2 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[var(--wb-ink-subtle)]">
                  Computed Statutory / Rule Deadlines ({computedDeadlines.length})
                </span>
                <button
                  type="button"
                  className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] font-medium"
                  disabled={addingAll}
                  onClick={() => void handleSaveAllComputed()}
                >
                  <Plus size={10} />
                  <span>{addingAll ? 'Adding…' : 'Add All Computed'}</span>
                </button>
              </div>
              {computedDeadlines.map((cd, i) => (
                <div
                  key={`${cd.title}-${cd.dueAt}-${i}`}
                  className="flex items-start justify-between gap-2 rounded-lg bg-[var(--wb-panel-muted)] px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-[var(--wb-ink)]">{cd.title}</div>
                    <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                      {formatDueDateAndTime(cd.dueAt, (cd as { cutoffTime?: string | null }).cutoffTime)} ·{' '}
                      <span className="font-mono">{cd.ruleRef}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] shrink-0"
                    onClick={() => void handleSaveComputedDeadline(cd)}
                  >
                    <Plus size={10} />
                    <span>Add</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </form>

        <form onSubmit={handleCreateCustomDeadline} className="panel-card p-3 space-y-2 text-xs">
          <div className="font-medium text-[var(--wb-ink-muted)]">Add Custom Deadline</div>
          <input
            className="text-input"
            placeholder="Deadline title (e.g., Serve Responding Motion Record)"
            value={customTitle}
            onChange={(e) => setCustomTitle(e.target.value)}
            required
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              type="date"
              aria-label="Custom deadline date"
              className="text-input"
              value={customDueDate}
              onChange={(e) => setCustomDueDate(e.target.value)}
              required
            />
            <input
              className="text-input font-mono"
              placeholder="Rule ref (e.g., R. 37.07)"
              value={customRuleRef}
              onChange={(e) => setCustomRuleRef(e.target.value)}
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              className="btn btn--primary btn--sm text-xs"
              disabled={savingDeadline || !customTitle.trim() || !customDueDate}
            >
              {savingDeadline ? 'Saving…' : 'Add Deadline'}
            </button>
          </div>
        </form>

        {errMsg && <div className="cfg-error text-xs">{errMsg}</div>}

        <div className="panel-card divide-y divide-[var(--wb-border)]">
          {deadlines === null ? (
            <div className="panel-empty">Loading deadlines…</div>
          ) : deadlines.length === 0 ? (
            <div className="panel-empty panel-empty--center">
              No court deadlines tracked yet. Use the calculator above or add a filing date.
            </div>
          ) : (
            [...deadlines]
              .sort((a, b) => a.dueAt - b.dueAt)
              .map((d) => {
                const rel = formatDueRelative(d.dueAt);
                const isEditing = editingId === d.id;
                const isBusy = busyId === d.id;
                return (
                  <div key={d.id} className="p-2.5 text-xs space-y-1.5">
                    {isEditing ? (
                      <div className="space-y-1.5">
                        <input
                          className="text-input text-xs"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                        />
                        <div className="grid grid-cols-2 gap-1.5">
                          <input
                            type="date"
                            className="text-input text-xs"
                            value={editDueDate}
                            onChange={(e) => setEditDueDate(e.target.value)}
                          />
                          <input
                            className="text-input text-xs font-mono"
                            placeholder="Rule ref"
                            value={editRuleRef}
                            onChange={(e) => setEditRuleRef(e.target.value)}
                          />
                        </div>
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm text-[11px]"
                            onClick={() => setEditingId(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="btn btn--primary btn--sm text-[11px]"
                            disabled={isBusy}
                            onClick={() => void handleSaveEdit(d)}
                          >
                            Save
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="flex items-start justify-between gap-2">
                          <span
                            className={`font-medium ${
                              d.status === 'completed'
                                ? 'line-through text-[var(--wb-ink-subtle)]'
                                : 'text-[var(--wb-ink)]'
                            }`}
                          >
                            {d.title}
                          </span>
                          <span
                            className={`wb-pill shrink-0 ${
                              d.status === 'completed' ? 'wb-pill--ok' : rel.pill
                            }`}
                          >
                            {d.status === 'completed' ? 'Done' : rel.label}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--wb-ink-subtle)] flex items-center gap-1.5 flex-wrap">
                          <span>{formatDueDateAndTime(d.dueAt)}</span>
                          {d.ruleRef && (
                            <>
                              <span>·</span>
                              <span className="font-mono">{d.ruleRef}</span>
                            </>
                          )}
                        </div>
                        {d.notes && (
                          <div className="text-[11px] text-[var(--wb-ink-muted)]">{d.notes}</div>
                        )}
                        <div className="flex items-center gap-1.5 pt-0.5">
                          <button
                            type="button"
                            className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
                            disabled={isBusy}
                            onClick={() => void handleToggleStatus(d)}
                          >
                            {d.status === 'completed' ? <RotateCcw size={10} /> : <Check size={10} />}
                            <span>{d.status === 'completed' ? 'Reopen' : 'Mark Done'}</span>
                          </button>
                          <button
                            type="button"
                            className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink-muted)]"
                            disabled={isBusy}
                            onClick={() => startEdit(d)}
                          >
                            <Pencil size={10} />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            className="wb-pill cursor-pointer hover:border-[var(--wb-danger-ink)] text-[var(--wb-danger-ink)]"
                            disabled={isBusy}
                            onClick={() => void handleDelete(d)}
                          >
                            <Trash2 size={10} />
                            <span>Delete</span>
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })
          )}
        </div>
        <div className="px-1 flex items-center justify-between gap-2 flex-wrap">
          <button
            type="button"
            className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] text-[11px]"
            onClick={() => setAdjournOpen((v) => !v)}
            data-testid="adjourn-hearing-toggle-btn"
          >
            <Calendar size={10} />
            <span>{adjournOpen ? 'Close Adjourn Cascade' : 'Adjourn Hearing Date…'}</span>
          </button>
          <span className="text-[11px] text-[var(--wb-ink-subtle)]">
            Exported <code>.ics</code> files contain matter codes only — zero client names.
          </span>
        </div>
        {adjNotice && (
          <div className="rounded-lg bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] px-2.5 py-1.5 text-[11px]">
            {adjNotice}
          </div>
        )}
        {adjournOpen && (
          <form onSubmit={handleAdjournHearing} className="panel-card p-2.5 space-y-2 text-[11px]" data-testid="adjourn-hearing-form">
            <div className="font-semibold text-[var(--wb-ink)]">
              1-Click Adjourn Hearing Date (Cascade All Open Deadlines)
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <label className="space-y-0.5">
                <span className="text-[10px] text-[var(--wb-ink-subtle)]">Old Hearing Date</span>
                <input type="date" className="text-input !py-1 text-[11px] w-full" value={adjOldDate} onChange={(e) => setAdjOldDate(e.target.value)} required />
              </label>
              <label className="space-y-0.5">
                <span className="text-[10px] text-[var(--wb-ink-subtle)]">New Hearing Date</span>
                <input type="date" className="text-input !py-1 text-[11px] w-full" value={adjNewDate} onChange={(e) => setAdjNewDate(e.target.value)} required />
              </label>
            </div>
            <input
              type="text"
              className="text-input !py-1 text-[11px] w-full"
              placeholder="Optional reason (e.g., Adjourned on consent per endorsement)"
              value={adjReason}
              onChange={(e) => setAdjReason(e.target.value)}
            />
            <button type="submit" className="btn btn--primary btn--sm text-[11px]" disabled={adjBusy}>
              {adjBusy ? 'Shifting Deadlines…' : 'Cascade Open Deadlines'}
            </button>
          </form>
        )}
      </section>
    </div>
  );
}

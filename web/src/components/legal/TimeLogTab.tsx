import { useEffect, useMemo, useState } from 'react';
import { Clock, Download, FileText } from 'lucide-react';
import { legalApi, type MatterTimeEntry } from '../../lib/legalApi';
import { shortDate } from '../config/ui';
import { CostsOutlineSection } from './CostsOutlineSection';
import { LegalCalculatorsSection } from './LegalCalculatorsSection';
import { TrustBillingSection } from './TrustBillingSection';

const TIME_PRESETS_MIN = [6, 12, 18, 30, 60];

export interface TimeLogTabProps {
  matterId: string;
  jurisdiction?: string;
  timeEntries: MatterTimeEntry[] | null;
  timeError: string | null;
  onChanged: () => Promise<void> | void;
}

export function TimeLogTab({ matterId, jurisdiction, timeEntries, timeError, onChanged }: TimeLogTabProps) {
  const [durationMinutes, setDurationMinutes] = useState(18);
  const [timeDescription, setTimeDescription] = useState('');
  const [timeBillable, setTimeBillable] = useState(true);
  const [savingTime, setSavingTime] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    setTimeDescription('');
    setLocalError(null);
  }, [matterId]);

  const timeTotals = useMemo(() => {
    const list = timeEntries ?? [];
    let total = 0;
    let billable = 0;
    for (const t of list) {
      total += t.durationMinutes;
      if (t.billable) billable += t.durationMinutes;
    }
    return { total, billable };
  }, [timeEntries]);

  const handleAddTimeEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!timeDescription.trim() || durationMinutes <= 0 || savingTime) return;
    setSavingTime(true);
    setLocalError(null);
    try {
      await legalApi.addTimeEntry(matterId, {
        durationMinutes,
        description: timeDescription.trim(),
        billable: timeBillable,
      });
      setTimeDescription('');
      await onChanged();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not log time entry.');
    } finally {
      setSavingTime(false);
    }
  };

  const errMsg = localError || timeError;

  return (
    <div className="details__sections space-y-3">
      <section className="space-y-2">
        <div className="section-label section-label--row">
          <span>Time Log</span>
          <a
            href={legalApi.timeCsvUrl(matterId)}
            download
            className="link-btn link-btn--small inline-flex items-center gap-1 no-underline"
            title="Export matter time log as CSV"
          >
            <Download size={12} />
            <span>Export CSV</span>
          </a>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="panel-card p-2.5 text-xs">
            <div className="text-[11px] text-[var(--wb-ink-subtle)]">Total Logged</div>
            <div className="text-sm font-semibold text-[var(--wb-ink)] mt-0.5">
              {(timeTotals.total / 60).toFixed(1)} h{' '}
              <span className="text-[11px] font-normal text-[var(--wb-ink-subtle)]">
                ({timeTotals.total}m)
              </span>
            </div>
          </div>
          <div className="panel-card p-2.5 text-xs">
            <div className="text-[11px] text-[var(--wb-ink-subtle)]">Billable</div>
            <div className="text-sm font-semibold text-[var(--wb-ink)] mt-0.5">
              {(timeTotals.billable / 60).toFixed(1)} h{' '}
              <span className="text-[11px] font-normal text-[var(--wb-ink-subtle)]">
                ({timeTotals.billable}m)
              </span>
            </div>
          </div>
        </div>

        <form onSubmit={handleAddTimeEntry} className="panel-card p-3 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
              <Clock size={13} />
              <span>Log Time Entry</span>
            </span>
            <span className="text-[11px] text-[var(--wb-ink-subtle)]">
              {(durationMinutes / 60).toFixed(1)} hrs
            </span>
          </div>

          <div className="flex flex-wrap gap-1">
            {TIME_PRESETS_MIN.map((m) => (
              <button
                key={m}
                type="button"
                className={`wb-pill cursor-pointer ${
                  durationMinutes === m ? 'font-semibold border-[var(--wb-ink)] text-[var(--wb-ink)]' : ''
                }`}
                onClick={() => setDurationMinutes(m)}
              >
                {m}m ({(m / 60).toFixed(1)}h)
              </button>
            ))}
          </div>

          <div className="grid grid-cols-3 gap-2 items-center">
            <input
              type="number"
              min={1}
              max={1440}
              aria-label="Duration in minutes"
              className="text-input font-mono"
              value={durationMinutes}
              onChange={(e) => setDurationMinutes(Math.max(1, Number(e.target.value) || 0))}
              required
            />
            <label className="col-span-2 inline-flex items-center gap-1.5 cursor-pointer text-[var(--wb-ink)]">
              <input
                type="checkbox"
                checked={timeBillable}
                onChange={(e) => setTimeBillable(e.target.checked)}
              />
              <span>Billable time</span>
            </label>
          </div>

          <textarea
            rows={2}
            className="text-input"
            placeholder="Work performed (e.g., Review opposing affidavit; verify CanLII authorities for factum)"
            value={timeDescription}
            onChange={(e) => setTimeDescription(e.target.value)}
            required
          />

          <div className="flex justify-end">
            <button
              type="submit"
              className="btn btn--primary btn--sm text-xs"
              disabled={savingTime || !timeDescription.trim() || durationMinutes <= 0}
            >
              {savingTime ? 'Logging…' : 'Log Time'}
            </button>
          </div>
        </form>

        {errMsg && <div className="cfg-error text-xs">{errMsg}</div>}

        <div className="panel-card divide-y divide-[var(--wb-border)]">
          {timeEntries === null ? (
            <div className="panel-empty">Loading time log…</div>
          ) : timeEntries.length === 0 ? (
            <div className="panel-empty panel-empty--center">
              No time entries logged for this matter yet.
            </div>
          ) : (
            timeEntries.map((entry) => (
              <div key={entry.id} className="p-2.5 text-xs space-y-1">
                <div className="flex items-start justify-between gap-2">
                  <span className="font-medium text-[var(--wb-ink)] leading-snug">
                    {entry.description}
                  </span>
                  <span className="font-mono font-semibold text-[var(--wb-ink)] shrink-0">
                    {(entry.durationMinutes / 60).toFixed(1)}h
                  </span>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap text-[11px] text-[var(--wb-ink-subtle)]">
                  <span>{shortDate(entry.createdAt)}</span>
                  <span>·</span>
                  <span>{entry.durationMinutes} min</span>
                  <span className={`wb-pill ${entry.billable ? 'wb-pill--ok' : ''}`}>
                    {entry.billable ? 'Billable' : 'Non-billable'}
                  </span>
                  {entry.runId && (
                    <span className="wb-pill font-mono">
                      <FileText size={10} />
                      <span>run {entry.runId.slice(-6)}</span>
                    </span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
      </section>

      <CostsOutlineSection matterId={matterId} refreshTrigger={timeEntries?.length ?? 0} />
      <TrustBillingSection matterId={matterId} refreshTrigger={timeEntries?.length ?? 0} />
      <LegalCalculatorsSection jurisdiction={jurisdiction || 'ca-on-scj-civil'} />
    </div>
  );
}

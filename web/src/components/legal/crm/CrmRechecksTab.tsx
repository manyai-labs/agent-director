import { useState } from 'react';
import { Check, Clock, Play, Send, X } from 'lucide-react';
import {
  legalApi,
  type CrmLead,
  type CrmRecheckItem,
  type CrmRecheckKind,
  type Matter,
} from '../../../lib/legalApi';

export interface CrmRechecksTabProps {
  rechecks: CrmRecheckItem[];
  leads: CrmLead[];
  matters: Matter[];
  onChanged: () => Promise<void>;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}

export function CrmRechecksTab({
  rechecks,
  leads,
  matters,
  onChanged,
  onNotice,
  onError,
}: CrmRechecksTabProps) {
  const [kind, setKind] = useState<CrmRecheckKind>('client_status_update');
  const [reason, setReason] = useState('');
  const [matterId, setMatterId] = useState('');
  const [leadId, setLeadId] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const schedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (reason.trim().length < 5 || busy) return;
    setBusy('schedule');
    onError(null);
    onNotice(null);
    try {
      await legalApi.scheduleCrmRecheck({
        recheckKind: kind,
        reason: reason.trim(),
        matterId: matterId || null,
        leadId: leadId || null,
        runAfterMs: Date.now(),
      });
      setReason('');
      onNotice('Offline SQLite agent recheck scheduled with audit rationale.');
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not schedule recheck.');
    } finally {
      setBusy(null);
    }
  };

  const sweepNow = async () => {
    setBusy('sweep');
    onError(null);
    onNotice(null);
    try {
      const res = await legalApi.sweepCrmRechecks();
      onNotice(
        `Sweep complete: ${res.enqueuedAuto} auto-detected (14d anti-ghosting / 30d limitations), ` +
          `${res.dueChecked} due checked, ${res.autoResolved} auto-resolved.`,
      );
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Recheck sweep failed.');
    } finally {
      setBusy(null);
    }
  };

  const setStatus = async (id: string, status: 'completed' | 'dismissed') => {
    setBusy(`${status}:${id}`);
    onError(null);
    try {
      await legalApi.updateCrmRecheckStatus(id, status);
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not update recheck status.');
    } finally {
      setBusy(null);
    }
  };

  const approveAndPostPortalUpdate = async (item: CrmRecheckItem) => {
    if (!item.matterId) return;
    setBusy(`post:${item.id}`);
    onError(null);
    onNotice(null);
    try {
      await legalApi.addCrmTouchpoint({
        matterId: item.matterId,
        contactId: item.contactId,
        channel: 'portal',
        direction: 'outbound',
        subject: 'Counsel Status Update',
        summary: `Approved status update: ${item.reason}`,
        clientVisible: true,
      });
      await legalApi.updateCrmRecheckStatus(item.id, 'completed');
      onNotice('Client-visible status update published to Client Portal and 14-day cadence clock reset.');
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not post client update.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <section className="cfg-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-semibold text-[var(--wb-ink)]">
            Offline Self-Scheduling Agent Recheck Queue (100% strict_local Safe)
          </div>
          <button
            type="button"
            data-testid="crm-sweep-rechecks-btn"
            className="cfg-btn cfg-btn--secondary text-xs"
            disabled={busy !== null}
            onClick={sweepNow}
          >
            <Play size={12} />
            <span>{busy === 'sweep' ? 'Sweeping…' : 'Sweep Now'}</span>
          </button>
        </div>

        <form onSubmit={schedule} className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <select
            className="text-input"
            aria-label="Recheck kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as CrmRecheckKind)}
          >
            <option value="client_status_update">14-Day Client Status Update</option>
            <option value="unsigned_engagement">Unsigned Engagement Follow-Up</option>
            <option value="pending_kyc">Pending By-Law 7.1 KYC</option>
            <option value="low_trust_retainer">Evergreen Trust Top-Up</option>
            <option value="limitation_warning">Statutory Limitation Warning</option>
            <option value="custom">Custom Legal Follow-Up</option>
          </select>
          <select
            className="text-input"
            aria-label="Recheck matter"
            value={matterId}
            onChange={(e) => setMatterId(e.target.value)}
          >
            <option value="">Matter (optional)</option>
            {matters.map((m) => (
              <option key={m.id} value={m.id}>
                {m.title}
              </option>
            ))}
          </select>
          <select
            className="text-input"
            aria-label="Recheck lead"
            value={leadId}
            onChange={(e) => setLeadId(e.target.value)}
          >
            <option value="">Lead (optional)</option>
            {leads.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title}
              </option>
            ))}
          </select>
          <input
            className="text-input sm:col-span-2"
            placeholder="Mandatory human-visible reason (e.g. Confirm signed joint retainer & KYC ID before trust deposit)"
            aria-label="Recheck reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            minLength={5}
            required
          />
          <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy !== null || reason.trim().length < 5}>
            {busy === 'schedule' ? 'Scheduling…' : 'Schedule Recheck'}
          </button>
        </form>
      </section>

      <section className="space-y-2">
        {rechecks.length === 0 ? (
          <div className="cfg-card p-6 text-center text-xs text-[var(--wb-ink-subtle)]">
            No rechecks queued. Click Sweep Now to check 14-day client contact cadence and 30-day statutory limitations.
          </div>
        ) : (
          rechecks.map((item) => {
            const isDue = item.status === 'pending' && item.runAfterMs <= Date.now();
            return (
              <div key={item.id} className="cfg-card p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Clock size={12} className="shrink-0 text-[var(--wb-ink-subtle)]" />
                    <span className="font-semibold text-[var(--wb-ink)]">
                      {item.recheckKind.replace(/_/g, ' ')}
                    </span>
                    <span className={`wb-pill text-[10px] ${isDue ? 'wb-pill--warn' : item.status === 'completed' ? 'wb-pill--ok' : ''}`}>
                      {isDue ? 'DUE NOW' : item.status}
                    </span>
                    <span className="text-[11px] font-mono text-[var(--wb-ink-subtle)]">
                      {new Date(item.runAfterMs).toLocaleDateString()}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--wb-ink-muted)] break-words">{item.reason}</div>
                </div>

                {item.status === 'pending' && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.matterId && (
                      <button
                        type="button"
                        className="cfg-btn cfg-btn--primary text-xs"
                        disabled={busy !== null}
                        onClick={() => approveAndPostPortalUpdate(item)}
                      >
                        <Send size={11} />
                        <span>Approve &amp; Post Portal Update</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--secondary text-xs"
                      disabled={busy !== null}
                      onClick={() => setStatus(item.id, 'completed')}
                    >
                      <Check size={11} />
                      <span>Done</span>
                    </button>
                    <button
                      type="button"
                      className="cfg-btn cfg-btn--secondary text-xs"
                      disabled={busy !== null}
                      onClick={() => setStatus(item.id, 'dismissed')}
                    >
                      <X size={11} />
                      <span>Dismiss</span>
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}

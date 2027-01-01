import { useState } from 'react';
import { AlertTriangle, ArrowRight, Ban, CheckCircle2, ShieldCheck } from 'lucide-react';
import { useLegalStore } from '../../../legalStore';
import {
  legalApi,
  type CrmContact,
  type CrmLead,
  type CrmOrganization,
  type ShortNoticeFlag,
} from '../../../lib/legalApi';

export interface CrmPipelineTabProps {
  leads: CrmLead[];
  contacts: CrmContact[];
  organizations: CrmOrganization[];
  onChanged: () => Promise<void>;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}

const CONFLICT_BADGE: Record<CrmLead['conflictStatus'], { label: string; cls: string }> = {
  unchecked: { label: 'Conflict Unchecked', cls: 'wb-pill--warn' },
  clear: { label: 'Conflict Clear', cls: 'wb-pill--ok' },
  potential_match: { label: 'Potential Match', cls: 'wb-pill--warn' },
  conflict_detected: { label: 'Conflict Detected', cls: 'bg-red-500/15 text-red-700 dark:text-red-300' },
  blind_escalated: { label: 'Blind Escalation', cls: 'bg-red-500/15 text-red-700 dark:text-red-300' },
};

export function CrmPipelineTab({
  leads,
  contacts,
  organizations,
  onChanged,
  onNotice,
  onError,
}: CrmPipelineTabProps) {
  const [title, setTitle] = useState('');
  const [jurisdiction, setJurisdiction] = useState('ca-on-scj-civil');
  const [practiceArea, setPracticeArea] = useState('Civil Litigation');
  const [contactId, setContactId] = useState('');
  const [organizationId, setOrganizationId] = useState('');
  const [adverseName, setAdverseName] = useState('');
  const [incidentDateIso, setIncidentDateIso] = useState('');
  const [shortNoticeFlag, setShortNoticeFlag] = useState<ShortNoticeFlag>('none');
  const [busy, setBusy] = useState<string | null>(null);
  const [summaryDrafts, setSummaryDrafts] = useState<Record<string, string>>({});
  const [lastConflictDetail, setLastConflictDetail] = useState<Record<string, string>>({});

  const createLead = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || busy) return;
    setBusy('create');
    onError(null);
    onNotice(null);
    try {
      const adverseParties = adverseName
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean)
        .map((fullName) => ({ fullName, role: 'opposing_party' }));
      await legalApi.createCrmLead({
        title: title.trim(),
        jurisdiction,
        practiceArea: practiceArea.trim(),
        contactId: contactId || null,
        organizationId: organizationId || null,
        adverseParties,
        incidentDateIso: incidentDateIso || undefined,
        shortNoticeFlag,
      });
      setTitle('');
      setAdverseName('');
      setIncidentDateIso('');
      setShortNoticeFlag('none');
      onNotice('Stage 1 lead opened (names & adverse parties only). Run Firm-Wide Blind Conflict Check before recording confidential facts.');
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not create lead.');
    } finally {
      setBusy(null);
    }
  };

  const runConflict = async (leadId: string) => {
    setBusy(`conflict:${leadId}`);
    onError(null);
    onNotice(null);
    try {
      const res = await legalApi.runCrmLeadConflictCheck(leadId);
      const hits = res.conflict.matches.length;
      const summary =
        hits === 0
          ? 'Clear — zero conflicts across all firm matters, declined leads, and corporate affiliate trees.'
          : `${res.conflict.status.toUpperCase()} (${hits} match${hits === 1 ? '' : 'es'}): ${res.conflict.matches
              .map((m) => (m.blindRedacted ? `[REDACTED — ${m.reason}]` : `${m.matchedPartyName} in ${m.matchedMatterTitle}`))
              .join('; ')}`;
      setLastConflictDetail((prev) => ({ ...prev, [leadId]: summary }));
      onNotice(`Conflict screening complete: ${res.conflict.status}.`);
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Conflict check failed.');
    } finally {
      setBusy(null);
    }
  };

  const saveSummary = async (leadId: string) => {
    const text = (summaryDrafts[leadId] ?? '').trim();
    if (!text) return;
    setBusy(`summary:${leadId}`);
    onError(null);
    onNotice(null);
    try {
      await legalApi.updateCrmLead(leadId, { substantiveSummary: text });
      onNotice('Stage 2 confidential intake summary saved.');
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not save summary.');
    } finally {
      setBusy(null);
    }
  };

  const declineLead = async (lead: CrmLead) => {
    setBusy(`decline:${lead.id}`);
    onError(null);
    onNotice(null);
    try {
      await legalApi.updateCrmLead(lead.id, {
        stage: 'declined',
        declineReason: lead.conflictStatus === 'clear' ? 'Outside firm capacity' : `Declined (${lead.conflictStatus})`,
      });
      await legalApi.createCrmEngagement({
        leadId: lead.id,
        contactId: lead.contactId,
        letterType: 'non_engagement',
        scopeSummary: `Declined inquiry "${lead.title}". Statutory limitation warning included.`,
      });
      onNotice('Lead declined, kept permanently in conflict index, and Non-Engagement Letter generated in Engagements & KYC tab.');
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not decline lead.');
    } finally {
      setBusy(null);
    }
  };

  const convertLead = async (lead: CrmLead) => {
    setBusy(`convert:${lead.id}`);
    onError(null);
    onNotice(null);
    try {
      const res = await legalApi.convertCrmLeadToMatter(lead.id, {
        privacyTier: 'strict_local',
        provisionClientPortal: true,
      });
      useLegalStore.getState().addMatter(res.matter, true);
      onNotice(`Converted "${lead.title}" to active Matter "${res.matter.title}" (strict_local) with Client Portal seat ready.`);
      await onChanged();
    } catch (err) {
      onError((err as Error).message || 'Could not convert lead.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <section className="cfg-card p-4 space-y-3">
        <div className="text-xs font-semibold text-[var(--wb-ink)]">
          Stage 1: Conflict-First Prospect Intake (Names &amp; Adverse Parties Only — No Confidential Facts Yet)
        </div>
        <form onSubmit={createLead} className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="crm-create-lead-form">
          <input
            className="text-input"
            placeholder="Inquiry title (e.g. Commercial Lease Dispute — Maple Tech)"
            aria-label="Lead title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
          />
          <select
            className="text-input"
            aria-label="Jurisdiction"
            value={jurisdiction}
            onChange={(e) => setJurisdiction(e.target.value)}
          >
            <option value="ca-on-scj-civil">Ontario SCJ Civil (2-yr limitation)</option>
            <option value="ca-on-scj-family">Ontario SCJ Family</option>
            <option value="ca-bc-sc">BC Supreme Court (2-yr limitation)</option>
            <option value="ca-ab-kb">Alberta King&apos;s Bench (2-yr limitation)</option>
            <option value="ca-qc-cs">Quebec Superior Court (3-yr CCQ)</option>
            <option value="ca-fc">Federal Court (2-yr / 30-day JR)</option>
            <option value="ca-criminal">Canadian Criminal</option>
            <option value="us-fed-frcp">US Federal Civil</option>
          </select>
          <select
            className="text-input"
            aria-label="Prospective client contact"
            value={contactId}
            onChange={(e) => setContactId(e.target.value)}
          >
            <option value="">Link Contact (optional)</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.fullName} ({c.contactRole})
              </option>
            ))}
          </select>
          <select
            className="text-input"
            aria-label="Prospective client organization"
            value={organizationId}
            onChange={(e) => setOrganizationId(e.target.value)}
          >
            <option value="">Link Corporate Organization (optional)</option>
            {organizations.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} ({o.orgType})
              </option>
            ))}
          </select>
          <input
            className="text-input"
            placeholder="Adverse parties (comma-separated names)"
            aria-label="Adverse party names"
            value={adverseName}
            onChange={(e) => setAdverseName(e.target.value)}
          />
          <input
            className="text-input"
            placeholder="Practice area (e.g. Civil Litigation, Family)"
            aria-label="Practice area"
            value={practiceArea}
            onChange={(e) => setPracticeArea(e.target.value)}
          />
          <div className="flex items-center gap-2 min-w-0">
            <label className="text-[11px] text-[var(--wb-ink-subtle)] shrink-0" htmlFor="crm-incident-date">
              Incident date:
            </label>
            <input
              id="crm-incident-date"
              type="date"
              className="text-input flex-1 min-w-0"
              value={incidentDateIso}
              onChange={(e) => setIncidentDateIso(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2 min-w-0">
            <select
              className="text-input flex-1 min-w-0"
              aria-label="Short statutory notice flag"
              value={shortNoticeFlag}
              onChange={(e) => setShortNoticeFlag(e.target.value as ShortNoticeFlag)}
            >
              <option value="none">Standard statutory limitation</option>
              <option value="municipal_10d">10-Day Municipal Notice Warning</option>
              <option value="crown_60d">60-Day Crown Notice Warning</option>
              <option value="statutory_appeal">30-Day Appeal / JR Deadline</option>
            </select>
            <button
              type="submit"
              className="cfg-btn cfg-btn--primary shrink-0"
              disabled={busy !== null || !title.trim()}
            >
              {busy === 'create' ? 'Opening…' : 'Open Stage 1 Lead'}
            </button>
          </div>
        </form>
      </section>

      <section className="space-y-2.5">
        {leads.length === 0 ? (
          <div className="cfg-card p-6 text-center text-xs text-[var(--wb-ink-subtle)]">
            No intake inquiries yet. Open a Stage 1 lead above to run a firm-wide blind conflict check.
          </div>
        ) : (
          leads.map((lead) => {
            const badge = CONFLICT_BADGE[lead.conflictStatus];
            const canRecordFacts = lead.conflictStatus !== 'unchecked';
            const canConvert =
              !lead.convertedMatterId &&
              lead.stage !== 'declined' &&
              (lead.conflictStatus === 'clear' || Boolean(lead.conflictWaiverNote));
            return (
              <div key={lead.id} className="cfg-card p-3.5 space-y-2.5" data-testid="crm-lead-card">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-semibold text-[var(--wb-ink)] break-words">
                        {lead.title}
                      </span>
                      <span className={`wb-pill text-[11px] ${badge.cls}`}>{badge.label}</span>
                      <span className="wb-pill text-[11px]">{lead.stage}</span>
                      <span className="wb-pill text-[11px] font-mono">{lead.jurisdiction}</span>
                      {lead.limitationDateIso && (
                        <span className="wb-pill wb-pill--warn text-[11px] font-mono">
                          Limitation: {lead.limitationDateIso}
                        </span>
                      )}
                    </div>
                    {lead.adverseParties.length > 0 && (
                      <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                        Adverse: {lead.adverseParties.map((p) => p.fullName).join(', ')}
                      </div>
                    )}
                    {lastConflictDetail[lead.id] && (
                      <div className="text-[11px] text-[var(--wb-ink-muted)] break-words">
                        {lastConflictDetail[lead.id]}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="crm-run-conflict-btn"
                      className="cfg-btn cfg-btn--secondary text-xs"
                      disabled={busy !== null}
                      onClick={() => runConflict(lead.id)}
                    >
                      <ShieldCheck size={12} />
                      <span>{busy === `conflict:${lead.id}` ? 'Checking…' : 'Run Conflict Check'}</span>
                    </button>
                    {lead.stage !== 'declined' && !lead.convertedMatterId && (
                      <button
                        type="button"
                        className="cfg-btn cfg-btn--secondary text-xs"
                        disabled={busy !== null}
                        onClick={() => declineLead(lead)}
                      >
                        <Ban size={12} />
                        <span>Decline + Non-Engagement</span>
                      </button>
                    )}
                    {canConvert && (
                      <button
                        type="button"
                        data-testid="crm-convert-lead-btn"
                        className="cfg-btn cfg-btn--primary text-xs"
                        disabled={busy !== null}
                        onClick={() => convertLead(lead)}
                      >
                        <ArrowRight size={12} />
                        <span>Convert to Matter</span>
                      </button>
                    )}
                    {lead.convertedMatterId && (
                      <span className="wb-pill wb-pill--ok text-[11px] inline-flex items-center gap-1">
                        <CheckCircle2 size={11} />
                        <span>Converted ({lead.convertedMatterId})</span>
                      </span>
                    )}
                  </div>
                </div>

                {canRecordFacts ? (
                  <div className="border-t border-[var(--wb-border)] pt-2 space-y-1.5">
                    <div className="text-[11px] font-medium text-[var(--wb-ink-subtle)]">
                      Stage 2 Confidential Summary (unlocked post-conflict check):
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <input
                        className="text-input flex-1 min-w-[200px]"
                        placeholder="Record substantive intake notes (never paste ON R. 30.1 discovery)…"
                        aria-label={`Substantive summary for ${lead.title}`}
                        value={summaryDrafts[lead.id] ?? lead.substantiveSummary}
                        onChange={(e) =>
                          setSummaryDrafts((prev) => ({ ...prev, [lead.id]: e.target.value }))
                        }
                      />
                      <button
                        type="button"
                        className="cfg-btn cfg-btn--secondary text-xs"
                        disabled={busy !== null}
                        onClick={() => saveSummary(lead.id)}
                      >
                        Save Notes
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-300 border-t border-[var(--wb-border)] pt-2">
                    <AlertTriangle size={12} className="shrink-0" />
                    <span>
                      Stage 2 confidential notes are locked until Firm-Wide Blind Conflict Check is run (MacDonald Estate safeguard).
                    </span>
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

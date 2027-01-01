import { useEffect, useState } from 'react';
import { Calendar, Download, FileCheck2, FileSignature, Landmark, MessageSquare, ShieldCheck } from 'lucide-react';
import {
  formatJurisdictionLabel,
  legalApi,
  type CrmEngagementKyc,
  type CrmTouchpoint,
  type Matter,
  type MatterDeadline,
  type MatterFilingCheck,
  type MatterInvoice,
  type TrustLedgerSummary,
} from '../../lib/legalApi';
import { shortDate } from '../config/ui';

export interface ClientPortalViewProps {
  matter: Matter;
}

function fmtCad(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Dedicated Read-Only Client Portal View (`client_viewer` RBAC role).
 * Exposes ONLY client-appropriate matter status, upcoming court dates, attested filings,
 * trust retainer balance, and downloadable Statements of Account — zero internal strategy notes
 * or mutating controls.
 */
export function ClientPortalView({ matter }: ClientPortalViewProps) {
  const [deadlines, setDeadlines] = useState<MatterDeadline[]>([]);
  const [filings, setFilings] = useState<MatterFilingCheck[]>([]);
  const [ledger, setLedger] = useState<TrustLedgerSummary | null>(null);
  const [invoices, setInvoices] = useState<MatterInvoice[]>([]);
  const [engagements, setEngagements] = useState<CrmEngagementKyc[]>([]);
  const [updates, setUpdates] = useState<CrmTouchpoint[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([
      legalApi.listDeadlines(matter.id).catch(() => ({ deadlines: [] })),
      legalApi.listFilingChecks(matter.id).catch(() => ({ filingChecks: [] })),
      legalApi.getTrustLedger(matter.id).catch(() => ({ ledger: null })),
      legalApi.listInvoices(matter.id).catch(() => ({ invoices: [] })),
      legalApi.listCrmEngagements({ matterId: matter.id }).catch(() => ({ engagements: [] })),
      legalApi.listCrmTouchpoints({ matterId: matter.id }).catch(() => ({ touchpoints: [] })),
    ])
      .then(([d, f, t, i, e, tp]) => {
        if (!alive) return;
        setDeadlines(d.deadlines);
        setFilings(f.filingChecks.filter((fc) => fc.attestedByUserAt && fc.verdict !== 'block'));
        setLedger(t.ledger);
        setInvoices(i.invoices);
        setEngagements(e.engagements);
        setUpdates(tp.touchpoints.filter((u) => u.clientVisible));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [matter.id]);

  return (
    <div className="details__sections space-y-3" data-testid="client-portal-view">
      <div className="rounded-lg border border-sky-500/40 bg-sky-500/10 p-3 space-y-1 text-xs">
        <div className="flex items-center gap-1.5 font-semibold text-sky-900 dark:text-sky-200">
          <ShieldCheck size={14} />
          <span>Client Portal (Read-Only Access)</span>
        </div>
        <div className="text-[11px] text-[var(--wb-ink-muted)]">
          {matter.title} · {formatJurisdictionLabel(matter.jurisdiction)}
          {matter.courtFileNumber ? ` · Court File #${matter.courtFileNumber}` : ''}
        </div>
      </div>

      {loading ? (
        <div className="panel-empty">Loading client portal…</div>
      ) : (
        <>
          <section className="space-y-1.5">
            <div className="section-label inline-flex items-center gap-1.5">
              <Calendar size={12} />
              <span>Upcoming Court Dates ({deadlines.filter((d) => d.status === 'open').length})</span>
            </div>
            <div className="panel-card divide-y divide-[var(--wb-border)] text-xs">
              {deadlines.length === 0 ? (
                <div className="panel-empty">No upcoming court dates scheduled.</div>
              ) : (
                deadlines.map((d) => (
                  <div key={d.id} className="p-2.5 flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink)]">{d.title}</span>
                    <span className="wb-pill font-mono">{shortDate(d.dueAt)}</span>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="space-y-1.5">
            <div className="section-label inline-flex items-center gap-1.5">
              <FileCheck2 size={12} />
              <span>Attested Court Filings ({filings.length})</span>
            </div>
            <div className="panel-card divide-y divide-[var(--wb-border)] text-xs">
              {filings.length === 0 ? (
                <div className="panel-empty">No finalized court filings published yet.</div>
              ) : (
                filings.map((fc) => (
                  <div key={fc.id} className="p-2.5 flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink)] truncate">
                      {fc.formCode || 'Court Filing'}
                    </span>
                    <a
                      href={legalApi.exportFilingUrl(matter.id, fc.id, 'filing_copy')}
                      download
                      className="btn btn--secondary btn--sm text-[11px] no-underline"
                    >
                      <Download size={11} />
                      <span>Download PDF</span>
                    </a>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="space-y-1.5">
            <div className="section-label inline-flex items-center gap-1.5">
              <FileSignature size={12} />
              <span>Engagement &amp; Retainer Letters ({engagements.length})</span>
            </div>
            <div className="panel-card divide-y divide-[var(--wb-border)] text-xs">
              {engagements.length === 0 ? (
                <div className="panel-empty">No retainer agreements attached yet.</div>
              ) : (
                engagements.map((eng) => (
                  <div key={eng.id} className="p-2.5 flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--wb-ink)] truncate">
                      {eng.letterType.replace(/_/g, ' ')} ({eng.status})
                    </span>
                    <a
                      href={legalApi.engagementLetterUrl(eng.id, 'pdf')}
                      download
                      className="btn btn--secondary btn--sm text-[11px] no-underline"
                    >
                      <Download size={11} />
                      <span>Download PDF</span>
                    </a>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="space-y-1.5">
            <div className="section-label inline-flex items-center gap-1.5">
              <MessageSquare size={12} />
              <span>Counsel-Approved Case Updates ({updates.length})</span>
            </div>
            <div className="panel-card divide-y divide-[var(--wb-border)] text-xs">
              {updates.length === 0 ? (
                <div className="panel-empty">No status updates published yet.</div>
              ) : (
                updates.map((u) => (
                  <div key={u.id} className="p-2.5 space-y-0.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-[var(--wb-ink)]">{u.subject}</span>
                      <span className="text-[10px] font-mono text-[var(--wb-ink-subtle)]">{shortDate(u.createdAt)}</span>
                    </div>
                    <div className="text-[11px] text-[var(--wb-ink-muted)] break-words">{u.summary}</div>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className="space-y-1.5">
            <div className="section-label section-label--row">
              <span className="inline-flex items-center gap-1.5">
                <Landmark size={12} />
                <span>Trust Retainer &amp; Statements of Account</span>
              </span>
              <span className="wb-pill wb-pill--ok font-mono">
                Balance: {fmtCad(ledger?.currentBalanceCents ?? 0)}
              </span>
            </div>
            <div className="panel-card divide-y divide-[var(--wb-border)] text-xs">
              {invoices.length === 0 ? (
                <div className="panel-empty">No statements of account issued yet.</div>
              ) : (
                invoices.map((inv) => (
                  <div key={inv.id} className="p-2.5 flex items-center justify-between gap-2">
                    <div>
                      <div className="font-mono font-semibold text-[var(--wb-ink)]">{inv.invoiceNumber}</div>
                      <div className="text-[11px] text-[var(--wb-ink-subtle)]">
                        Issued {inv.issueDate} · Due {fmtCad(inv.balanceDueCents)}
                      </div>
                    </div>
                    <a
                      href={legalApi.exportInvoiceUrl(matter.id, inv.id, 'pdf')}
                      download
                      className="btn btn--secondary btn--sm text-[11px] no-underline"
                    >
                      <Download size={11} />
                      <span>PDF</span>
                    </a>
                  </div>
                ))
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Download,
  FileCheck2,
  FileSignature,
  Landmark,
  MessageSquare,
  ShieldCheck,
  Upload,
} from 'lucide-react';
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
 * Dedicated Client Portal View (`client_viewer` RBAC role).
 * Exposes client-appropriate matter status, upcoming court dates, attested filings,
 * engagement letters, counsel-approved updates, trust retainer balance, Statements of Account,
 * and a secure immutable Client Document Upload Inbox — zero internal strategy notes.
 */
export function ClientPortalView({ matter }: ClientPortalViewProps) {
  const [deadlines, setDeadlines] = useState<MatterDeadline[]>([]);
  const [filings, setFilings] = useState<MatterFilingCheck[]>([]);
  const [ledger, setLedger] = useState<TrustLedgerSummary | null>(null);
  const [invoices, setInvoices] = useState<MatterInvoice[]>([]);
  const [engagements, setEngagements] = useState<CrmEngagementKyc[]>([]);
  const [updates, setUpdates] = useState<CrmTouchpoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadWarnings, setLoadWarnings] = useState<string[]>([]);
  const [uploadLabel, setUploadLabel] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadWarnings([]);
    const warns: string[] = [];
    const safe = <T, F>(p: Promise<T>, label: string, fallback: F): Promise<T | F> =>
      p.catch(() => {
        warns.push(label);
        return fallback;
      });
    Promise.all([
      safe(legalApi.listDeadlines(matter.id), 'court dates', { deadlines: [] as MatterDeadline[] }),
      safe(legalApi.listFilingChecks(matter.id), 'filings', { filingChecks: [] as MatterFilingCheck[] }),
      safe(legalApi.getTrustLedger(matter.id), 'trust balance', { ledger: null as TrustLedgerSummary | null }),
      safe(legalApi.listInvoices(matter.id), 'statements of account', { invoices: [] as MatterInvoice[] }),
      safe(legalApi.listCrmEngagements({ matterId: matter.id }), 'engagement letters', {
        engagements: [] as CrmEngagementKyc[],
      }),
      safe(legalApi.listCrmTouchpoints({ matterId: matter.id }), 'case updates', {
        touchpoints: [] as CrmTouchpoint[],
      }),
    ])
      .then(([d, f, t, i, e, tp]) => {
        if (!alive) return;
        setDeadlines(d.deadlines);
        setFilings(f.filingChecks.filter((fc) => fc.attestedByUserAt && fc.verdict !== 'block'));
        setLedger(t.ledger);
        setInvoices(i.invoices);
        setEngagements(e.engagements);
        setUpdates(tp.touchpoints.filter((u) => u.clientVisible));
        if (warns.length) setLoadWarnings(warns);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [matter.id]);

  const handleClientUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || uploading) return;
    setUploading(true);
    setUploadError(null);
    setUploadNotice(null);
    try {
      const res = await legalApi.uploadClientPortalDocument(
        matter.id,
        file,
        uploadLabel.trim() || `Client Upload — ${file.name}`,
      );
      setUploadNotice(
        `Securely delivered "${file.name}" to your legal team (SHA-256 ${res.evidence.sha256.slice(0, 10)}…).`,
      );
      setUploadLabel('');
    } catch (err) {
      setUploadError((err as Error).message || 'Could not upload document.');
    } finally {
      setUploading(false);
    }
  };

  const completedDeadlines = deadlines.filter((d) => d.status === 'completed').length;
  const openDeadlines = deadlines.filter((d) => d.status === 'open').length;
  const progressPct =
    deadlines.length > 0 ? Math.round((completedDeadlines / deadlines.length) * 100) : filings.length > 0 ? 50 : 15;

  return (
    <div className="details__sections space-y-3" data-testid="client-portal-view">
      <div className="rounded-lg border border-sky-500/40 bg-sky-500/10 p-3 space-y-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-semibold text-sky-900 dark:text-sky-200">
            <ShieldCheck size={14} />
            <span>Client Portal</span>
          </div>
          <span className="wb-pill wb-pill--ok">{matter.status || 'Active'}</span>
        </div>
        <div className="text-[11px] text-[var(--wb-ink-muted)]">
          {matter.title} · {formatJurisdictionLabel(matter.jurisdiction)}
          {matter.courtFileNumber ? ` · Court File #${matter.courtFileNumber}` : ''}
        </div>
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[10.5px] text-[var(--wb-ink-subtle)]">
            <span>Matter Milestones</span>
            <span>
              {completedDeadlines}/{deadlines.length || 0} completed · {filings.length} published filing
              {filings.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-[var(--wb-panel-muted)] overflow-hidden">
            <div className="h-full bg-sky-500 transition-all" style={{ width: `${progressPct}%` }} />
          </div>
        </div>
      </div>

      {loadWarnings.length > 0 && (
        <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2.5 py-1.5 text-[11px] flex items-center gap-1.5">
          <AlertTriangle size={12} className="shrink-0" />
          <span>Some portal sections could not be loaded: {loadWarnings.join(', ')}.</span>
        </div>
      )}

      {/* Secure Client Document Upload Inbox */}
      <section className="panel-card p-3 space-y-2 text-xs" data-testid="client-portal-upload-box">
        <div className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
          <Upload size={12} />
          <span>Send Documents Securely to Your Counsel (≤50 MB)</span>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="text"
            className="text-input flex-1 text-xs"
            placeholder="Optional description (e.g., Signed Affidavit, Bank Statement)"
            value={uploadLabel}
            onChange={(e) => setUploadLabel(e.target.value)}
          />
          <input ref={fileRef} type="file" className="hidden" onChange={(e) => void handleClientUpload(e)} />
          <button
            type="button"
            className="btn btn--primary btn--sm text-xs shrink-0"
            disabled={uploading}
            onClick={() => fileRef.current?.click()}
          >
            {uploading ? 'Uploading…' : 'Upload File'}
          </button>
        </div>
        {uploadNotice && (
          <div className="rounded bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] px-2 py-1 text-[11px]">
            {uploadNotice}
          </div>
        )}
        {uploadError && <div className="cfg-error text-[11px]">{uploadError}</div>}
      </section>

      {loading ? (
        <div className="panel-empty">Loading client portal…</div>
      ) : (
        <>
          <section className="space-y-1.5">
            <div className="section-label inline-flex items-center gap-1.5">
              <Calendar size={12} />
              <span>Upcoming Court Dates ({openDeadlines})</span>
            </div>
            <div className="panel-card divide-y divide-[var(--wb-border)] text-xs">
              {deadlines.length === 0 ? (
                <div className="panel-empty">No upcoming court dates scheduled.</div>
              ) : (
                deadlines.map((d) => (
                  <div key={d.id} className="p-2.5 flex items-center justify-between gap-2">
                    <span
                      className={`font-medium ${
                        d.status === 'completed'
                          ? 'line-through text-[var(--wb-ink-subtle)]'
                          : 'text-[var(--wb-ink)]'
                      }`}
                    >
                      {d.title}
                    </span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className={`wb-pill ${d.status === 'completed' ? 'wb-pill--ok' : ''}`}>
                        {d.status === 'completed' ? 'Done' : 'Scheduled'}
                      </span>
                      <span className="wb-pill font-mono">{shortDate(d.dueAt)}</span>
                    </div>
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
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="font-medium text-[var(--wb-ink)] truncate">
                        {eng.letterType.replace(/_/g, ' ')}
                      </span>
                      <span
                        className={`wb-pill shrink-0 ${
                          eng.status === 'signed' ? 'wb-pill--ok' : 'wb-pill--warn'
                        }`}
                      >
                        {eng.status}
                      </span>
                    </div>
                    <a
                      href={legalApi.engagementLetterUrl(eng.id, 'pdf')}
                      download
                      className="btn btn--secondary btn--sm text-[11px] no-underline shrink-0"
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

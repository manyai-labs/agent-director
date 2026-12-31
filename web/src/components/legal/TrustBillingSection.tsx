import { useCallback, useEffect, useState } from 'react';
import { Download, FileText, Landmark, Plus, Receipt } from 'lucide-react';
import {
  legalApi,
  type MatterInvoice,
  type TrustEntryType,
  type TrustLedgerSummary,
  type TrustReconciliationResult,
} from '../../lib/legalApi';

export interface TrustBillingSectionProps {
  matterId: string;
  refreshTrigger?: number;
}

function fmtCad(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

const ENTRY_TYPE_LABELS: Record<TrustEntryType, string> = {
  retainer_deposit: 'Retainer Deposit (+)',
  trust_disbursement: 'Trust Disbursement (-)',
  trust_to_general_transfer: 'Trust → General Transfer (-)',
  refund_to_client: 'Refund to Client (-)',
};

export function TrustBillingSection({ matterId, refreshTrigger = 0 }: TrustBillingSectionProps) {
  const [ledger, setLedger] = useState<TrustLedgerSummary | null>(null);
  const [invoices, setInvoices] = useState<MatterInvoice[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Trust entry form
  const [entryType, setEntryType] = useState<TrustEntryType>('retainer_deposit');
  const [amountCad, setAmountCad] = useState('2500');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [payeeOrPayor, setPayeeOrPayor] = useState('');
  const [description, setDescription] = useState('');
  const [savingEntry, setSavingEntry] = useState(false);

  // Invoice generator form
  const [hourlyRate, setHourlyRate] = useState('350');
  const [applyFromTrust, setApplyFromTrust] = useState(true);
  const [issuingInvoice, setIssuingInvoice] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [reconResult, setReconResult] = useState<TrustReconciliationResult | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [lRes, iRes] = await Promise.all([
        legalApi.getTrustLedger(matterId),
        legalApi.listInvoices(matterId),
      ]);
      setLedger(lRes.ledger);
      setInvoices(iRes.invoices);
    } catch (err) {
      setError((err as Error).message || 'Could not load trust ledger & invoices.');
    } finally {
      setLoading(false);
    }
  }, [matterId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, refreshTrigger]);

  const handleAddTrustEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingEntry) return;
    const amt = Number(amountCad);
    if (!Number.isFinite(amt) || amt <= 0) {
      setError('Enter a valid CAD amount greater than $0.00.');
      return;
    }
    setSavingEntry(true);
    setError(null);
    try {
      const res = await legalApi.recordTrustEntry(matterId, {
        entryType,
        amountCad: amt,
        referenceNumber: referenceNumber.trim() || undefined,
        payeeOrPayor: payeeOrPayor.trim() || undefined,
        description: description.trim() || ENTRY_TYPE_LABELS[entryType],
      });
      setLedger(res.ledger);
      setDescription('');
      setReferenceNumber('');
    } catch (err) {
      setError((err as Error).message || 'Could not record trust entry.');
    } finally {
      setSavingEntry(false);
    }
  };

  const handleGenerateInvoice = async () => {
    if (issuingInvoice) return;
    setIssuingInvoice(true);
    setError(null);
    try {
      const res = await legalApi.generateInvoice(matterId, {
        hourlyRateCad: Number(hourlyRate) || 350,
        applyFromTrust,
      });
      setLedger(res.ledger);
      setInvoices((prev) => [res.invoice, ...prev]);
    } catch (err) {
      setError((err as Error).message || 'Could not issue legal invoice.');
    } finally {
      setIssuingInvoice(false);
    }
  };

  const handleQuickReconcile = async () => {
    if (reconciling) return;
    setReconciling(true);
    setError(null);
    try {
      const bankCad = Number(((ledger?.currentBalanceCents ?? 0) / 100).toFixed(2));
      const res = await legalApi.computeTrustReconciliation(matterId, {
        bankStatementBalanceCad: bankCad,
      });
      setReconResult(res.reconciliation);
    } catch (err) {
      setError((err as Error).message || 'Could not compute By-Law 9 reconciliation.');
    } finally {
      setReconciling(false);
    }
  };

  return (
    <section
      className="space-y-2.5 pt-2 border-t border-[var(--wb-border)]"
      data-testid="trust-billing-section"
    >
      <div className="section-label section-label--row">
        <span className="inline-flex items-center gap-1.5">
          <Landmark size={12} />
          <span>Trust Retainer (By-Law 9) &amp; Client Invoices</span>
        </span>
        <div className="flex items-center gap-1.5 flex-wrap">
          <a
            href={legalApi.trustLedgerExportUrl(matterId, 'csv')}
            className="wb-pill no-underline hover:border-[var(--wb-ink)]"
            title="Download By-Law 9 Trust Journal CSV"
          >
            CSV
          </a>
          <a
            href={legalApi.trustLedgerExportUrl(matterId, 'pdf')}
            className="wb-pill no-underline hover:border-[var(--wb-ink)]"
            title="Download By-Law 9 Trust Journal PDF"
          >
            PDF
          </a>
          <button
            type="button"
            className="wb-pill cursor-pointer hover:border-[var(--wb-ink)]"
            disabled={reconciling}
            onClick={() => void handleQuickReconcile()}
            data-testid="trust-reconcile-btn"
          >
            {reconciling ? 'Checking…' : '3-Way Recon'}
          </button>
          <span className="wb-pill wb-pill--ok font-mono" data-testid="trust-balance-pill">
            Trust: {fmtCad(ledger?.currentBalanceCents ?? 0)}
          </span>
        </div>
      </div>

      {reconResult && (
        <div
          className={`rounded-md px-2.5 py-1.5 text-[11px] ${
            reconResult.reconciled
              ? 'bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)]'
              : 'bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)]'
          }`}
          data-testid="trust-reconcile-result"
        >
          {reconResult.summaryNote}
        </div>
      )}

      {error && (
        <div className="cfg-error text-[11px]" role="alert">
          {error}
        </div>
      )}

      {/* Trust Ledger Entry Form */}
      <form
        onSubmit={handleAddTrustEntry}
        className="panel-card p-2.5 space-y-2 text-[11px]"
      >
        <div className="grid grid-cols-2 gap-1.5">
          <select
            className="text-input !py-1 text-[11px]"
            aria-label="Trust entry type"
            value={entryType}
            onChange={(e) => setEntryType(e.target.value as TrustEntryType)}
          >
            {(Object.keys(ENTRY_TYPE_LABELS) as TrustEntryType[]).map((k) => (
              <option key={k} value={k}>
                {ENTRY_TYPE_LABELS[k]}
              </option>
            ))}
          </select>
          <input
            type="number"
            min="0.01"
            step="0.01"
            className="text-input !py-1 text-[11px] font-mono"
            aria-label="Trust amount CAD"
            placeholder="Amount CAD"
            value={amountCad}
            onChange={(e) => setAmountCad(e.target.value)}
            required
          />
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <input
            type="text"
            className="text-input !py-1 text-[11px]"
            placeholder="Payor / Payee"
            value={payeeOrPayor}
            onChange={(e) => setPayeeOrPayor(e.target.value)}
          />
          <input
            type="text"
            className="text-input !py-1 text-[11px] font-mono"
            placeholder="Ref / Cheque # (e.g., EFT-01)"
            value={referenceNumber}
            onChange={(e) => setReferenceNumber(e.target.value)}
          />
        </div>
        <input
          type="text"
          className="text-input !py-1 w-full text-[11px]"
          placeholder="Trust ledger memo (zero-overdraft enforced)"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          required
        />
        <div className="flex justify-end">
          <button
            type="submit"
            className="btn btn--secondary btn--sm text-[11px]"
            disabled={savingEntry || loading}
            data-testid="record-trust-entry-btn"
          >
            <Plus size={11} />
            <span>{savingEntry ? 'Recording…' : 'Record Trust Entry'}</span>
          </button>
        </div>
      </form>

      {/* Issue Statement of Account / Invoice */}
      <div className="panel-card p-2.5 space-y-2 text-[11px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1">
            <Receipt size={12} />
            <span>Generate Statement of Account / Invoice</span>
          </span>
          <div className="flex items-center gap-1.5">
            <span className="text-[var(--wb-ink-subtle)]">Rate $/h:</span>
            <input
              type="number"
              min="0"
              step="25"
              className="text-input !py-0.5 w-16 text-[11px] font-mono"
              value={hourlyRate}
              onChange={(e) => setHourlyRate(e.target.value)}
              aria-label="Invoice hourly rate CAD"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="inline-flex items-center gap-1.5 cursor-pointer text-[var(--wb-ink-muted)]">
            <input
              type="checkbox"
              checked={applyFromTrust}
              onChange={(e) => setApplyFromTrust(e.target.checked)}
              className="accent-[var(--wb-accent)]"
            />
            <span>Apply available trust retainer toward balance</span>
          </label>
          <button
            type="button"
            className="btn btn--primary btn--sm text-[11px]"
            disabled={issuingInvoice}
            onClick={() => void handleGenerateInvoice()}
            data-testid="generate-invoice-btn"
          >
            <FileText size={11} />
            <span>{issuingInvoice ? 'Issuing…' : 'Issue Invoice'}</span>
          </button>
        </div>

        {invoices.length > 0 && (
          <div className="divide-y divide-[var(--wb-border)] border-t border-[var(--wb-border)] pt-1.5">
            {invoices.slice(0, 5).map((inv) => (
              <div key={inv.id} className="py-1.5 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-mono font-semibold text-[var(--wb-ink)] truncate">
                    {inv.invoiceNumber} · {fmtCad(inv.totalCents)}
                  </div>
                  <div className="text-[10.5px] text-[var(--wb-ink-subtle)]">
                    Due {inv.dueDate} · Trust -{fmtCad(inv.trustAppliedCents)} · Bal{' '}
                    <strong>{fmtCad(inv.balanceDueCents)}</strong> ({inv.status.toUpperCase()})
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <a
                    href={legalApi.exportInvoiceUrl(matterId, inv.id, 'pdf')}
                    className="wb-pill hover:border-[var(--wb-ink)] no-underline"
                    data-testid={`invoice-pdf-link-${inv.id}`}
                  >
                    <Download size={10} />
                    <span>PDF</span>
                  </a>
                  <a
                    href={legalApi.exportInvoiceUrl(matterId, inv.id, 'docx')}
                    className="wb-pill hover:border-[var(--wb-ink)] no-underline"
                    data-testid={`invoice-docx-link-${inv.id}`}
                  >
                    <Download size={10} />
                    <span>DOCX</span>
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

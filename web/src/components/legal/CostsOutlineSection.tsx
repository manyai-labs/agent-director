import { useCallback, useEffect, useState } from 'react';
import { Calculator, Download, Plus, Trash2 } from 'lucide-react';
import {
  legalApi,
  type CostsDisbursementInput,
  type CostsOutlinePack,
  type CostsScale,
} from '../../lib/legalApi';

export interface CostsOutlineSectionProps {
  matterId: string;
  refreshTrigger?: number;
}

function fmtCad(n: number): string {
  return `$${n.toFixed(2)}`;
}

export function CostsOutlineSection({ matterId, refreshTrigger = 0 }: CostsOutlineSectionProps) {
  const [hourlyRateCad, setHourlyRateCad] = useState(350);
  const [scale, setScale] = useState<CostsScale>('partial');
  const [hstRate, setHstRate] = useState(13);
  const [partySeeking, setPartySeeking] = useState('Moving Party');
  const [counselName, setCounselName] = useState('');
  const [yearOfCall, setYearOfCall] = useState('');
  const [offerToSettleNote, setOfferToSettleNote] = useState('');
  const [disbursements, setDisbursements] = useState<CostsDisbursementInput[]>([]);
  const [newDisbDesc, setNewDisbDesc] = useState('');
  const [newDisbAmt, setNewDisbAmt] = useState('');
  const [newDisbTaxable, setNewDisbTaxable] = useState(true);

  const [outline, setOutline] = useState<CostsOutlinePack | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState<'docx' | 'pdf' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const buildPayload = useCallback(
    () => ({
      hourlyRateCad,
      scale,
      hstRate: hstRate / 100,
      partySeeking: partySeeking.trim() || undefined,
      counselName: counselName.trim() || undefined,
      yearOfCall: yearOfCall.trim() || undefined,
      offerToSettleNote: offerToSettleNote.trim() || undefined,
      disbursements,
    }),
    [hourlyRateCad, scale, hstRate, partySeeking, counselName, yearOfCall, offerToSettleNote, disbursements],
  );

  const loadOutline = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await legalApi.computeCostsOutline(matterId, buildPayload());
      setOutline(res.outline);
    } catch (err) {
      setError((err as Error).message || 'Could not compute Form 57B Costs Outline.');
    } finally {
      setLoading(false);
    }
  }, [matterId, buildPayload]);

  useEffect(() => {
    void loadOutline();
  }, [matterId, refreshTrigger]);

  const handleAddDisbursement = () => {
    const desc = newDisbDesc.trim();
    const amt = Number(newDisbAmt);
    if (!desc || !Number.isFinite(amt) || amt <= 0) return;
    setDisbursements((prev) => [...prev, { description: desc, amountCad: amt, taxable: newDisbTaxable }]);
    setNewDisbDesc('');
    setNewDisbAmt('');
  };

  const handleExport = async (format: 'docx' | 'pdf') => {
    setExporting(format);
    setError(null);
    try {
      const file = await legalApi.downloadCostsOutline(matterId, format, buildPayload());
      const url = URL.createObjectURL(file.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
    } catch (err) {
      setError((err as Error).message || `Could not export Costs Outline (${format.toUpperCase()}).`);
    } finally {
      setExporting(null);
    }
  };

  return (
    <section className="space-y-2 pt-2 border-t border-[var(--wb-border)]" data-testid="costs-outline-section">
      <div className="section-label section-label--row">
        <span className="inline-flex items-center gap-1.5">
          <Calculator size={12} />
          <span>Form 57B Costs Outline (Rule 57.01)</span>
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="link-btn link-btn--small inline-flex items-center gap-1"
            onClick={() => void handleExport('docx')}
            disabled={exporting !== null}
            data-testid="costs-outline-docx-btn"
          >
            <Download size={11} />
            <span>{exporting === 'docx' ? '…' : 'DOCX'}</span>
          </button>
          <button
            type="button"
            className="link-btn link-btn--small inline-flex items-center gap-1"
            onClick={() => void handleExport('pdf')}
            disabled={exporting !== null}
            data-testid="costs-outline-pdf-btn"
          >
            <Download size={11} />
            <span>{exporting === 'pdf' ? '…' : 'PDF'}</span>
          </button>
        </div>
      </div>

      <div className="panel-card p-3 space-y-2.5 text-xs">
        <div className="grid grid-cols-3 gap-2">
          <div className="cfg-field">
            <label className="cfg-field__label text-[11px]" htmlFor="costs-rate">
              Full Rate ($/hr)
            </label>
            <input
              id="costs-rate"
              type="number"
              min={0}
              max={5000}
              className="text-input !py-1 text-xs font-mono"
              value={hourlyRateCad}
              onChange={(e) => setHourlyRateCad(Math.max(0, Number(e.target.value) || 0))}
            />
          </div>
          <div className="cfg-field">
            <label className="cfg-field__label text-[11px]" htmlFor="costs-scale">
              Indemnity Scale
            </label>
            <select
              id="costs-scale"
              className="text-input !py-1 text-xs"
              value={scale}
              onChange={(e) => setScale(e.target.value as CostsScale)}
            >
              <option value="partial">Partial (60%)</option>
              <option value="substantial">Substantial (90%)</option>
              <option value="full">Full (100%)</option>
            </select>
          </div>
          <div className="cfg-field">
            <label className="cfg-field__label text-[11px]" htmlFor="costs-hst">
              HST (%)
            </label>
            <input
              id="costs-hst"
              type="number"
              min={0}
              max={25}
              step={0.5}
              className="text-input !py-1 text-xs font-mono"
              value={hstRate}
              onChange={(e) => setHstRate(Math.max(0, Math.min(25, Number(e.target.value) || 0)))}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <input
            className="text-input !py-1 text-xs"
            placeholder="Party seeking (e.g. Moving Party)"
            value={partySeeking}
            onChange={(e) => setPartySeeking(e.target.value)}
          />
          <input
            className="text-input !py-1 text-xs"
            placeholder="Counsel / Party name"
            value={counselName}
            onChange={(e) => setCounselName(e.target.value)}
          />
          <input
            className="text-input !py-1 text-xs"
            placeholder="Year of Call (or SRL)"
            value={yearOfCall}
            onChange={(e) => setYearOfCall(e.target.value)}
          />
        </div>

        <input
          className="text-input !py-1 text-xs w-full"
          placeholder="Rule 49 Offer to Settle note (optional)"
          value={offerToSettleNote}
          onChange={(e) => setOfferToSettleNote(e.target.value)}
        />

        {/* Disbursements */}
        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-[var(--wb-ink-muted)]">Disbursements</div>
          <div className="flex flex-wrap gap-1.5 items-center">
            <input
              className="text-input !py-1 text-xs flex-1 min-w-[140px]"
              placeholder="e.g., Motion filing fee / process server"
              value={newDisbDesc}
              onChange={(e) => setNewDisbDesc(e.target.value)}
            />
            <input
              type="number"
              min={0}
              step="0.01"
              className="text-input !py-1 text-xs w-24 font-mono"
              placeholder="Amount $"
              value={newDisbAmt}
              onChange={(e) => setNewDisbAmt(e.target.value)}
            />
            <label className="inline-flex items-center gap-1 text-[11px] cursor-pointer">
              <input
                type="checkbox"
                checked={newDisbTaxable}
                onChange={(e) => setNewDisbTaxable(e.target.checked)}
              />
              <span>HST</span>
            </label>
            <button
              type="button"
              className="btn btn--secondary btn--sm text-[11px]"
              onClick={handleAddDisbursement}
            >
              <Plus size={11} />
              <span>Add</span>
            </button>
          </div>
          {disbursements.length > 0 && (
            <div className="space-y-1">
              {disbursements.map((d, idx) => (
                <div
                  key={`${d.description}-${idx}`}
                  className="flex items-center justify-between gap-2 rounded bg-[var(--wb-panel-muted)] px-2 py-1 text-[11px]"
                >
                  <span className="truncate">
                    {d.description} — <strong>{fmtCad(d.amountCad)}</strong>{' '}
                    <span className="text-[var(--wb-ink-subtle)]">
                      ({d.taxable === false ? 'HST-exempt' : '+HST'})
                    </span>
                  </span>
                  <button
                    type="button"
                    className="text-[var(--wb-ink-subtle)] hover:text-[var(--wb-danger-ink)] cursor-pointer"
                    onClick={() => setDisbursements((prev) => prev.filter((_, i) => i !== idx))}
                    aria-label={`Remove disbursement ${d.description}`}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            className="btn btn--primary btn--sm text-[11px]"
            onClick={() => void loadOutline()}
            disabled={loading}
          >
            {loading ? 'Calculating…' : 'Recalculate Form 57B Totals'}
          </button>
        </div>

        {error && <div className="cfg-error text-xs">{error}</div>}

        {outline && (
          <div className="grid grid-cols-3 gap-1.5 pt-1 text-center" data-testid="costs-outline-totals">
            {(['partial', 'substantial', 'full'] as CostsScale[]).map((s) => {
              const tot = outline.scales[s];
              const active = s === scale;
              return (
                <div
                  key={s}
                  className={`rounded-lg border p-2 ${
                    active
                      ? 'border-[var(--wb-ink)] bg-[var(--wb-panel-muted)]'
                      : 'border-[var(--wb-border)]'
                  }`}
                >
                  <div className="text-[10px] uppercase tracking-wide text-[var(--wb-ink-subtle)]">
                    {s} ({Math.round(tot.multiplier * 100)}%)
                  </div>
                  <div className="text-xs font-semibold font-mono text-[var(--wb-ink)] mt-0.5">
                    {fmtCad(tot.grandTotalCad)}
                  </div>
                  <div className="text-[10px] text-[var(--wb-ink-subtle)]">
                    Fees {fmtCad(tot.feesCad)} · HST {fmtCad(tot.totalHstCad)}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

import { useState } from 'react';
import { Download, Hash, X } from 'lucide-react';
import {
  legalApi,
  type BatesBatchResult,
  type BatesPosition,
  type MatterEvidence,
} from '../../lib/legalApi';

export interface BatesStampDrawerProps {
  matterId: string;
  pdfExhibits: MatterEvidence[];
  onClose: () => void;
}

export function BatesStampDrawer({ matterId, pdfExhibits, onClose }: BatesStampDrawerProps) {
  const [prefix, setPrefix] = useState('BATES-');
  const [startNumber, setStartNumber] = useState(1);
  const [padWidth, setPadWidth] = useState(4);
  const [position, setPosition] = useState<BatesPosition>('bottom-right');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<BatesBatchResult | null>(null);

  const handleRunBates = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || pdfExhibits.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const res = await legalApi.batesStampExhibits(matterId, {
        prefix: prefix.trim() || 'BATES-',
        startNumber,
        padWidth,
        position,
        includeMergedPdf: true,
      });
      setResult(res);
    } catch (err) {
      setError((err as Error).message || 'Bates stamping failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="panel-card p-3 space-y-2.5 text-xs"
      data-testid="bates-stamp-drawer"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
          <Hash size={13} />
          <span>Bates Stamping &amp; Production Index ({pdfExhibits.length} PDF{pdfExhibits.length === 1 ? '' : 's'})</span>
        </span>
        <button
          type="button"
          className="cfg-icon-btn !w-6 !h-6"
          onClick={onClose}
          aria-label="Close Bates stamper"
        >
          <X size={13} />
        </button>
      </div>

      <div className="text-[11px] text-[var(--wb-ink-subtle)] leading-snug">
        Stamps sequential Bates labels onto copies of every PDF exhibit in this matter and generates{' '}
        <code>00_Bates_Index.csv</code> + a merged PDF/A production. Immutable <code>0444</code> originals
        stay untouched.
      </div>

      <form onSubmit={handleRunBates} className="space-y-2">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div className="cfg-field">
            <label className="cfg-field__label text-[11px]" htmlFor="bates-prefix">
              Prefix
            </label>
            <input
              id="bates-prefix"
              className="text-input !py-1 text-xs font-mono"
              value={prefix}
              onChange={(e) => setPrefix(e.target.value)}
              placeholder="BATES-"
            />
          </div>
          <div className="cfg-field">
            <label className="cfg-field__label text-[11px]" htmlFor="bates-start">
              Start #
            </label>
            <input
              id="bates-start"
              type="number"
              min={1}
              max={9999999}
              className="text-input !py-1 text-xs font-mono"
              value={startNumber}
              onChange={(e) => setStartNumber(Math.max(1, Number(e.target.value) || 1))}
            />
          </div>
          <div className="cfg-field">
            <label className="cfg-field__label text-[11px]" htmlFor="bates-pad">
              Digits
            </label>
            <input
              id="bates-pad"
              type="number"
              min={2}
              max={8}
              className="text-input !py-1 text-xs font-mono"
              value={padWidth}
              onChange={(e) => setPadWidth(Math.max(2, Math.min(8, Number(e.target.value) || 4)))}
            />
          </div>
          <div className="cfg-field">
            <label className="cfg-field__label text-[11px]" htmlFor="bates-pos">
              Placement
            </label>
            <select
              id="bates-pos"
              className="text-input !py-1 text-xs"
              value={position}
              onChange={(e) => setPosition(e.target.value as BatesPosition)}
            >
              <option value="bottom-right">Bottom Right</option>
              <option value="bottom-center">Bottom Center</option>
              <option value="top-right">Top Right</option>
            </select>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-mono text-[var(--wb-ink-subtle)]">
            Preview: {(prefix.trim() || 'BATES-').replace(/([^_\-\s])$/, '$1-')}{String(startNumber).padStart(padWidth, '0')}
          </span>
          <button
            type="submit"
            className="btn btn--primary btn--sm text-xs"
            disabled={busy || pdfExhibits.length === 0}
            data-testid="run-bates-stamp-btn"
          >
            {busy ? 'Stamping PDFs…' : 'Stamp & Build Bates Package'}
          </button>
        </div>
      </form>

      {error && <div className="cfg-error text-xs">{error}</div>}

      {result && (
        <div
          className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] p-2.5 space-y-2 text-[11px]"
          data-testid="bates-stamp-result"
        >
          <div className="font-semibold">
            Stamped {result.startBates} → {result.endBates} ({result.totalPages} pp across {result.exhibitCount}{' '}
            exhibit{result.exhibitCount === 1 ? '' : 's'})
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <a
              href={legalApi.batesDownloadUrl(matterId, result.batchId, 'zip')}
              download
              className="btn btn--secondary btn--sm text-[11px] no-underline"
            >
              <Download size={11} />
              <span>ZIP Package</span>
            </a>
            {result.mergedPdfRelPath && (
              <a
                href={legalApi.batesDownloadUrl(matterId, result.batchId, 'pdf')}
                download
                className="btn btn--secondary btn--sm text-[11px] no-underline"
              >
                <Download size={11} />
                <span>Merged PDF</span>
              </a>
            )}
            <a
              href={legalApi.batesDownloadUrl(matterId, result.batchId, 'csv')}
              download
              className="btn btn--secondary btn--sm text-[11px] no-underline"
            >
              <Download size={11} />
              <span>Index CSV</span>
            </a>
          </div>
        </div>
      )}
    </div>
  );
}

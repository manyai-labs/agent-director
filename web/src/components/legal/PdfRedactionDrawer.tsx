import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Download, Eye } from 'lucide-react';
import {
  legalApi,
  type MatterEvidence,
  type RedactCategory,
  type RedactExhibitResult,
} from '../../lib/legalApi';
import { PdfPageViewer, type PdfRedactionBox } from './PdfPageViewer';

export function InlineEvidencePdfPreview({
  matterId,
  evidenceId,
  title,
  redactionEnabled = false,
  redactionBoxes,
  onRedactionBoxesChange,
}: {
  matterId: string;
  evidenceId: string;
  title: string;
  redactionEnabled?: boolean;
  redactionBoxes?: PdfRedactionBox[];
  onRedactionBoxesChange?: (boxes: PdfRedactionBox[]) => void;
}) {
  const fetchInfo = useCallback(
    () => legalApi.evidencePdfInfo(matterId, evidenceId),
    [matterId, evidenceId],
  );
  const pageUrl = useCallback(
    (page: number) => legalApi.evidencePdfPageUrl(matterId, evidenceId, page),
    [matterId, evidenceId],
  );
  return (
    <PdfPageViewer
      title={title}
      fetchInfo={fetchInfo}
      pageUrl={pageUrl}
      maxHeightClass="max-h-[42vh]"
      redactionEnabled={redactionEnabled}
      redactionBoxes={redactionBoxes}
      onRedactionBoxesChange={onRedactionBoxesChange}
    />
  );
}

export interface PdfRedactionDrawerProps {
  matterId: string;
  item: MatterEvidence;
  displayName: string;
  onError: (msg: string | null) => void;
  onBumpGuide: () => void;
}

const REDACT_CATEGORY_OPTIONS: [RedactCategory, string][] = [
  ['sin', 'SIN'],
  ['ohip', 'OHIP'],
  ['account', 'Bank/Acct #'],
  ['credit_card', 'Card #'],
  ['email', 'Email'],
  ['phone', 'Phone'],
  ['dob', 'DOB'],
  ['postal_code', 'Postal Code'],
];

export function PdfRedactionDrawer({
  matterId,
  item,
  displayName,
  onError,
  onBumpGuide,
}: PdfRedactionDrawerProps) {
  const activeKeyRef = useRef(`${matterId}:${item.id}`);
  activeKeyRef.current = `${matterId}:${item.id}`;

  const [busy, setBusy] = useState(false);
  const [attesting, setAttesting] = useState(false);
  const [customTerms, setCustomTerms] = useState('');
  const [categories, setCategories] = useState<RedactCategory[]>([
    'sin',
    'ohip',
    'credit_card',
    'account',
    'email',
    'phone',
    'dob',
  ]);
  const [manualBoxes, setManualBoxes] = useState<PdfRedactionBox[]>([]);
  const [visualPickerOpen, setVisualPickerOpen] = useState(false);
  const [result, setResult] = useState<RedactExhibitResult | null>(null);

  useEffect(() => {
    setBusy(false);
    setAttesting(false);
    setCustomTerms('');
    setManualBoxes([]);
    setVisualPickerOpen(false);
    setResult(null);
  }, [matterId, item.id]);

  const fetchPdfInfo = useCallback(
    () => legalApi.evidencePdfInfo(matterId, item.id),
    [matterId, item.id],
  );
  const pdfPageUrl = useCallback(
    (page: number) => legalApi.evidencePdfPageUrl(matterId, item.id, page),
    [matterId, item.id],
  );

  const toggleCategory = (cat: RedactCategory) => {
    setCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat],
    );
  };

  const handleRunRedact = async () => {
    if (busy) return;
    const key = `${matterId}:${item.id}`;
    setBusy(true);
    onError(null);
    try {
      const terms = customTerms
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);
      const res = await legalApi.redactEvidencePdf(matterId, item.id, {
        autoDetect: categories,
        customTerms: terms,
        manualBoxes,
        includeMatterMinorsAndParties: true,
        makeSearchable: true,
      });
      if (activeKeyRef.current !== key) return;
      setResult(res);
      onBumpGuide();
    } catch (err) {
      if (activeKeyRef.current !== key) return;
      onError((err as Error).message || 'Destructive PDF redaction failed.');
    } finally {
      if (activeKeyRef.current === key) setBusy(false);
    }
  };

  const handleAttest = async () => {
    if (!result || attesting) return;
    const key = `${matterId}:${item.id}`;
    setAttesting(true);
    onError(null);
    try {
      const updated = await legalApi.attestFilingCheck(matterId, result.filingCheckId);
      if (activeKeyRef.current !== key) return;
      setResult({ ...result, filingCheck: updated.filingCheck });
      onBumpGuide();
    } catch (err) {
      if (activeKeyRef.current !== key) return;
      onError((err as Error).message || 'Could not attest redacted exhibit.');
    } finally {
      if (activeKeyRef.current === key) setAttesting(false);
    }
  };

  return (
    <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel-muted)] p-2.5 space-y-2 text-[11px]">
      <div className="font-semibold text-[var(--wb-ink)]">
        Permanent Burn-In PDF Redaction (Rule 1.2(1) / Publication Ban)
      </div>
      <div className="text-[var(--wb-ink-subtle)] leading-snug">
        Rasterizes pages, permanently blacks out matched PII, minor party names &amp; drawn boxes,
        rebuilds PDF/A-2b <code>FILING_COPY</code>, and verifies zero surviving text via{' '}
        <code>pdftotext</code>.
      </div>
      <div className="flex flex-wrap gap-2">
        {REDACT_CATEGORY_OPTIONS.map(([cat, label]) => (
          <label key={cat} className="inline-flex items-center gap-1 cursor-pointer">
            <input
              type="checkbox"
              checked={categories.includes(cat)}
              onChange={() => toggleCategory(cat)}
            />
            <span>{label}</span>
          </label>
        ))}
      </div>
      <input
        type="text"
        className="text-input !py-1 w-full text-[11px]"
        placeholder="Extra custom terms to permanently black out (comma-separated, e.g., minor names, account numbers)…"
        value={customTerms}
        onChange={(e) => setCustomTerms(e.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn btn--secondary btn--sm text-[11px]"
          onClick={() => setVisualPickerOpen((v) => !v)}
          data-testid={`toggle-visual-redactor-btn-${item.id}`}
        >
          <Eye size={11} />
          <span>
            {visualPickerOpen
              ? 'Hide Visual Box Picker'
              : `Draw Blackout Boxes${manualBoxes.length > 0 ? ` (${manualBoxes.length})` : ''}`}
          </span>
        </button>
        <button
          type="button"
          className="btn btn--primary btn--sm text-[11px]"
          disabled={busy}
          onClick={() => void handleRunRedact()}
          data-testid={`run-redact-exhibit-btn-${item.id}`}
        >
          {busy
            ? 'Burning In Redactions & Verifying…'
            : `Burn-In Redact → FILING_COPY${
                manualBoxes.length > 0
                  ? ` (+${manualBoxes.length} box${manualBoxes.length === 1 ? '' : 'es'})`
                  : ''
              }`}
        </button>
      </div>
      {visualPickerOpen && (
        <PdfPageViewer
          title={`Visual Redactor — ${displayName}`}
          fetchInfo={fetchPdfInfo}
          pageUrl={pdfPageUrl}
          maxHeightClass="max-h-[42vh]"
          redactionEnabled
          redactionBoxes={manualBoxes}
          onRedactionBoxesChange={setManualBoxes}
        />
      )}
      {result && (
        <div className="rounded-md bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] p-2 space-y-1.5">
          <div className="font-semibold">
            Zero-Leak Verified · {result.receipt.redactionCount} redaction(s) across{' '}
            {result.receipt.pagesRedacted.length} page(s) ·{' '}
            {result.receipt.isPdfA ? 'PDF/A-2b' : 'Flattened PDF'}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {result.filingCheck.attestedByUserAt ? (
              <a
                href={legalApi.exportFilingUrl(matterId, result.filingCheckId, 'filing_copy')}
                className="btn btn--secondary btn--sm text-[11px]"
              >
                <Download size={11} />
                <span>Download Redacted FILING_COPY</span>
              </a>
            ) : (
              <button
                type="button"
                className="btn btn--secondary btn--sm text-[11px]"
                disabled={attesting}
                onClick={() => void handleAttest()}
              >
                <CheckCircle2 size={11} />
                <span>{attesting ? 'Attesting…' : 'Attest & Unlock FILING_COPY'}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

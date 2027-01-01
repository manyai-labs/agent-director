import { useCallback, useState } from 'react';
import { ArrowLeft, CheckCircle2, FileText, FolderArchive } from 'lucide-react';
import {
  legalApi,
  type BundleMotionRecordResult,
  type MatterFilingCheck,
} from '../../../lib/legalApi';
import { formatBytes } from '../../config/ui';
import { FilingCheckCard, type FilingCheckCardBody } from '../../legal/FilingCheckCard';
import { PdfPageViewer } from '../../legal/PdfPageViewer';

export interface PostAssemblyViewProps {
  matterId: string;
  assembledCard: FilingCheckCardBody;
  bundleMeta: BundleMotionRecordResult | null;
  previewVariant: 'filing_copy' | 'service_copy';
  onPreviewVariantChange: (v: 'filing_copy' | 'service_copy') => void;
  onBack: () => void;
  onAddCheckToBundle: (checkId: string) => void;
  onAttested: (updated: MatterFilingCheck) => void;
  onError: (msg: string | null) => void;
  onClose: () => void;
}

export function PostAssemblyView({
  matterId,
  assembledCard,
  bundleMeta,
  previewVariant,
  onPreviewVariantChange,
  onBack,
  onAddCheckToBundle,
  onAttested,
  onError,
  onClose,
}: PostAssemblyViewProps) {
  const [portalZipBusy, setPortalZipBusy] = useState(false);

  const resultHasDualCopy = Boolean(
    assembledCard.hasDualCopy ||
      assembledCard.hasServicePdf ||
      assembledCard.serviceCopyPath ||
      assembledCard.jurisdiction === 'ca-on-scj-family',
  );

  const fetchResultPdfInfo = useCallback(
    () => legalApi.filingPdfInfo(assembledCard.matterId, assembledCard.checkId, previewVariant),
    [assembledCard, previewVariant],
  );

  const resultPdfPageUrl = useCallback(
    (page: number) =>
      legalApi.filingPdfPageUrl(assembledCard.matterId, assembledCard.checkId, page, previewVariant),
    [assembledCard, previewVariant],
  );

  const resultUnlocked =
    assembledCard.verdict !== 'block' && assembledCard.attestedByUserAt !== null;

  return (
    <>
      <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn btn--secondary btn--sm text-xs"
              onClick={onBack}
            >
              <ArrowLeft size={13} />
              <span>Back to Builder</span>
            </button>
            {!bundleMeta && assembledCard.formCode !== 'MOTION_RECORD' && (
              <button
                type="button"
                className="btn btn--primary btn--sm text-xs"
                onClick={() => onAddCheckToBundle(assembledCard.checkId)}
                data-testid="add-filing-to-bundle-btn"
              >
                <FolderArchive size={13} />
                <span>Add to Motion Record Bundle</span>
              </button>
            )}
          </div>

          {resultHasDualCopy && (
            <div
              className="inline-flex rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] overflow-hidden text-[11px]"
              role="group"
              aria-label="Preview copy variant"
            >
              <button
                type="button"
                aria-pressed={previewVariant === 'filing_copy'}
                onClick={() => onPreviewVariantChange('filing_copy')}
                className={`px-2.5 py-1 cursor-pointer transition-colors ${
                  previewVariant === 'filing_copy'
                    ? 'bg-[var(--wb-accent)] text-[var(--wb-accent-fg)] font-semibold'
                    : 'text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)]'
                }`}
              >
                Filing Copy (Redacted)
              </button>
              <button
                type="button"
                aria-pressed={previewVariant === 'service_copy'}
                onClick={() => onPreviewVariantChange('service_copy')}
                className={`px-2.5 py-1 cursor-pointer transition-colors ${
                  previewVariant === 'service_copy'
                    ? 'bg-[var(--wb-accent)] text-[var(--wb-accent-fg)] font-semibold'
                    : 'text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)]'
                }`}
              >
                Service Copy
              </button>
            </div>
          )}
        </div>

        {bundleMeta?.volumes && bundleMeta.volumes.length > 0 && (
          <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
                <FolderArchive size={14} />
                <span>
                  Motion Record Package · {bundleMeta.volumes.length} Volume
                  {bundleMeta.volumes.length === 1 ? '' : 's'} ({bundleMeta.totalPages ?? 0} pages)
                </span>
              </span>
              {bundleMeta.volumes.every((v) => v.isPdfA !== false) && (
                <span className="wb-pill wb-pill--ok">PDF/A-2b + Bookmarks</span>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {bundleMeta.volumes.map((v) => (
                <span key={v.volumeNumber} className="wb-pill font-mono">
                  Vol {v.volumeNumber}/{v.totalVolumes} · {v.pageCount} pp ·{' '}
                  {formatBytes(v.byteSize)}
                </span>
              ))}
            </div>
            {bundleMeta.bookmarks && bundleMeta.bookmarks.length > 0 && (
              <div className="text-[11px] text-[var(--wb-ink-subtle)] flex flex-wrap gap-1.5 pt-1 border-t border-[var(--wb-border)]">
                {bundleMeta.bookmarks.map((bm, i) => (
                  <span key={`${bm.label}-${i}`} className="wb-pill">
                    p.{bm.page} {bm.label}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
          <div className="space-y-2 min-w-0">
            <div className="cfg-section__label">Visual Page Inspection</div>
            <PdfPageViewer
              title={`${assembledCard.documentTitle || `Form ${assembledCard.formCode}`} (${
                previewVariant === 'service_copy' ? 'SERVICE_COPY' : 'FILING_COPY'
              })`}
              fetchInfo={fetchResultPdfInfo}
              pageUrl={resultPdfPageUrl}
              downloadUrl={
                resultUnlocked
                  ? legalApi.exportFilingUrl(
                      assembledCard.matterId,
                      assembledCard.checkId,
                      previewVariant,
                    )
                  : undefined
              }
              maxHeightClass="max-h-[56vh]"
            />
          </div>

          <div className="space-y-2 min-w-0">
            <div className="cfg-section__label">Pre-Filing Compliance &amp; Export Gate</div>
            <FilingCheckCard
              body={assembledCard}
              hideInlinePreview
              onAttested={onAttested}
              onUploadAuthorityPdf={() => {
                const input = document.createElement('input');
                input.type = 'file';
                input.accept = 'application/pdf,.pdf';
                input.onchange = async () => {
                  const file = input.files?.[0];
                  if (!file) return;
                  const metaCite =
                    Array.isArray(assembledCard.citationAudit)
                      ? assembledCard.citationAudit.find((c) => c.status === 'metadata_only')
                      : null;
                  const cite =
                    metaCite?.canonicalCitation ||
                    metaCite?.citation ||
                    file.name.replace(/\.pdf$/i, '');
                  try {
                    await legalApi.uploadAuthorityPdf(matterId, file, cite, metaCite?.canliiUrl);
                    onError(null);
                  } catch (err) {
                    onError((err as Error).message || 'Could not upload CanLII PDF.');
                  }
                };
                input.click();
              }}
            />
          </div>
        </div>
      </div>

      <div className="modal__footer">
        <div className="text-[11px] text-[var(--wb-ink-subtle)] mr-auto inline-flex items-center gap-1.5">
          {resultUnlocked ? (
            <>
              <CheckCircle2 size={13} className="text-[var(--wb-ok-ink)]" />
              <span>Human attestation recorded — exports unlocked.</span>
            </>
          ) : (
            <>
              <FileText size={13} />
              <span>Inspect every PDF page on the left before checking attestation.</span>
            </>
          )}
        </div>
        {resultUnlocked && (
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={portalZipBusy}
            data-testid="download-portal-zip-btn"
            onClick={async () => {
              setPortalZipBusy(true);
              onError(null);
              try {
                const pkg = await legalApi.downloadPortalPackageZip(matterId, [assembledCard.checkId]);
                const url = URL.createObjectURL(pkg.blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = pkg.filename;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 5_000);
              } catch (err) {
                onError((err as Error).message || 'Could not export Court Portal ZIP.');
              } finally {
                setPortalZipBusy(false);
              }
            }}
          >
            <FolderArchive size={13} />
            <span>{portalZipBusy ? 'Building Portal ZIP…' : 'Download Court Portal ZIP'}</span>
          </button>
        )}
        <button type="button" className="btn btn--primary btn--sm" onClick={onClose}>
          Done
        </button>
      </div>
    </>
  );
}

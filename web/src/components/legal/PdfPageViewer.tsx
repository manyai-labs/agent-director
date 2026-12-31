import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  RefreshCw,
  Square,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';

export interface PdfRedactionBox {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PdfPageViewerProps {
  title: string;
  fetchInfo: () => Promise<{ pageCount: number; title?: string | null; pdfVersion?: string | null }>;
  pageUrl: (page: number) => string;
  downloadUrl?: string;
  className?: string;
  maxHeightClass?: string;
  /** Enable click-and-drag visual redaction blackout box drawing on rendered PDF pages. */
  redactionEnabled?: boolean;
  redactionBoxes?: PdfRedactionBox[];
  onRedactionBoxesChange?: (boxes: PdfRedactionBox[]) => void;
}

type ZoomLevel = 'fit' | '125' | '150';

const ZOOM_OPTIONS: { value: ZoomLevel; label: string; imgClass: string }[] = [
  { value: 'fit', label: 'Fit', imgClass: 'w-full max-w-full h-auto' },
  { value: '125', label: '125%', imgClass: 'w-[125%] max-w-none h-auto' },
  { value: '150', label: '150%', imgClass: 'w-[150%] max-w-none h-auto' },
];

/**
 * Strictly CSP-safe visual PDF page viewer (`<img>` only — zero `<iframe>`, `<object>`, `<embed>`, or `eval`).
 * Lets lawyers and self-represented litigants inspect margins, court captions, exhibit stamps,
 * and `UNSWORN DRAFT` watermarks page-by-page before attesting or exporting.
 */
export function PdfPageViewer({
  title,
  fetchInfo,
  pageUrl,
  downloadUrl,
  className = '',
  maxHeightClass = 'max-h-[54vh]',
  redactionEnabled = false,
  redactionBoxes = [],
  onRedactionBoxesChange,
}: PdfPageViewerProps) {
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [pdfVersion, setPdfVersion] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [zoom, setZoom] = useState<ZoomLevel>('fit');
  const [infoLoading, setInfoLoading] = useState(true);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [imgLoading, setImgLoading] = useState(true);
  const [imgError, setImgError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const [draftBox, setDraftBox] = useState<{ x: number; y: number; width: number; height: number } | null>(null);

  const canDrawBoxes = Boolean(redactionEnabled && onRedactionBoxesChange);
  const pageBoxes = redactionBoxes
    .map((box, index) => ({ box, index }))
    .filter((entry) => entry.box.page === page);

  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

  const getNormalizedPoint = (clientX: number, clientY: number) => {
    const el = imgRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp01((clientX - rect.left) / rect.width),
      y: clamp01((clientY - rect.top) / rect.height),
    };
  };

  const handleOverlayPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canDrawBoxes || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
    const pt = getNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartRef.current = pt;
    setDraftBox({ x: pt.x, y: pt.y, width: 0, height: 0 });
  };

  const handleOverlayPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start || !canDrawBoxes) return;
    const pt = getNormalizedPoint(e.clientX, e.clientY);
    if (!pt) return;
    const x = Math.min(start.x, pt.x);
    const y = Math.min(start.y, pt.y);
    const width = Math.abs(pt.x - start.x);
    const height = Math.abs(pt.y - start.y);
    setDraftBox({ x, y, width, height });
  };

  const finishDraftBox = (e: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    dragStartRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const pt = getNormalizedPoint(e.clientX, e.clientY);
    setDraftBox(null);
    if (!pt || !onRedactionBoxesChange) return;
    const x = Math.min(start.x, pt.x);
    const y = Math.min(start.y, pt.y);
    const width = Math.abs(pt.x - start.x);
    const height = Math.abs(pt.y - start.y);
    if (width < 0.012 || height < 0.012) return;
    const next: PdfRedactionBox = {
      page,
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      width: Number(width.toFixed(4)),
      height: Number(height.toFixed(4)),
    };
    onRedactionBoxesChange([...redactionBoxes, next]);
  };

  const handleRemoveBox = (idx: number) => {
    if (!onRedactionBoxesChange) return;
    onRedactionBoxesChange(redactionBoxes.filter((_, i) => i !== idx));
  };

  const handleUndoBox = () => {
    if (!onRedactionBoxesChange || redactionBoxes.length === 0) return;
    onRedactionBoxesChange(redactionBoxes.slice(0, -1));
  };

  const handleClearPageBoxes = () => {
    if (!onRedactionBoxesChange) return;
    onRedactionBoxesChange(redactionBoxes.filter((b) => b.page !== page));
  };

  const handleClearAllBoxes = () => {
    if (!onRedactionBoxesChange) return;
    onRedactionBoxesChange([]);
  };

  const loadInfo = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let alive = true;
    setInfoLoading(true);
    setInfoError(null);
    setPageCount(null);
    setPdfVersion(null);
    setPage(1);
    setImgError(null);

    fetchInfo()
      .then((info) => {
        if (!alive) return;
        const total = Math.max(0, Number(info?.pageCount ?? 0));
        setPageCount(total);
        setPdfVersion(info?.pdfVersion ?? null);
        setPage(1);
        setImgLoading(total > 0);
      })
      .catch((err) => {
        if (!alive) return;
        setInfoError((err as Error).message || 'Could not inspect PDF document.');
      })
      .finally(() => {
        if (alive) setInfoLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [fetchInfo, reloadNonce]);

  const currentSrc = pageCount && pageCount > 0 ? pageUrl(page) : null;

  useEffect(() => {
    if (!currentSrc) return;
    setImgLoading(true);
    setImgError(null);
  }, [currentSrc]);

  const canPrev = page > 1;
  const canNext = pageCount !== null && page < pageCount;

  const goPrev = useCallback(() => {
    setPage((p) => Math.max(1, p - 1));
  }, []);

  const goNext = useCallback(() => {
    setPage((p) => (pageCount ? Math.min(pageCount, p + 1) : p));
  }, [pageCount]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      if (canPrev) {
        e.preventDefault();
        goPrev();
      }
    } else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
      if (canNext) {
        e.preventDefault();
        goNext();
      }
    } else if (e.key === 'Home' && pageCount && pageCount > 0) {
      e.preventDefault();
      setPage(1);
    } else if (e.key === 'End' && pageCount && pageCount > 0) {
      e.preventDefault();
      setPage(pageCount);
    }
  };

  const activeZoom = ZOOM_OPTIONS.find((z) => z.value === zoom) ?? ZOOM_OPTIONS[0];

  return (
    <div
      tabIndex={0}
      onKeyDown={handleKeyDown}
      role="region"
      aria-label={`PDF visual preview: ${title}`}
      className={`rounded-xl border border-[var(--wb-border)] bg-[var(--wb-surface)] overflow-hidden focus:outline-none focus:ring-2 focus:ring-[var(--wb-accent)]/40 ${className}`}
      data-testid="pdf-page-viewer"
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-[var(--wb-border)] bg-[var(--wb-panel-muted)] text-xs">
        <div className="flex items-center gap-1.5 min-w-0">
          <FileText size={13} className="shrink-0 text-[var(--wb-ink-muted)]" />
          <span className="font-semibold text-[var(--wb-ink)] truncate max-w-[200px] sm:max-w-[260px]" title={title}>
            {title}
          </span>
          {pdfVersion && (
            <span className="wb-pill font-mono text-[10px]">PDF {pdfVersion}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {/* Page navigation */}
          <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] px-1 py-0.5">
            <button
              type="button"
              className="cfg-icon-btn !w-6 !h-6 disabled:opacity-40"
              disabled={!canPrev || infoLoading}
              onClick={goPrev}
              aria-label="Previous PDF page"
              title="Previous page (Left arrow)"
            >
              <ChevronLeft size={13} />
            </button>
            <span
              className="px-1.5 font-mono text-[11px] text-[var(--wb-ink)] select-none"
              aria-live="polite"
            >
              {pageCount !== null ? `Page ${pageCount === 0 ? 0 : page} / ${pageCount}` : 'Page …'}
            </span>
            <button
              type="button"
              className="cfg-icon-btn !w-6 !h-6 disabled:opacity-40"
              disabled={!canNext || infoLoading}
              onClick={goNext}
              aria-label="Next PDF page"
              title="Next page (Right arrow)"
            >
              <ChevronRight size={13} />
            </button>
          </div>

          {/* Zoom selector */}
          <div
            className="inline-flex rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] overflow-hidden text-[11px]"
            role="group"
            aria-label="PDF zoom level"
          >
            {ZOOM_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={zoom === opt.value}
                onClick={() => setZoom(opt.value)}
                className={`px-2 py-0.5 cursor-pointer transition-colors ${
                  zoom === opt.value
                    ? 'bg-[var(--wb-accent)] text-[var(--wb-accent-fg)] font-semibold'
                    : 'text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)] hover:bg-[var(--wb-panel-muted)]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {downloadUrl && (
            <a
              href={downloadUrl}
              download
              rel="noopener"
              className="wb-pill no-underline text-[var(--wb-ink)] hover:border-[var(--wb-ink)] inline-flex items-center gap-1"
              title="Download PDF"
            >
              <Download size={11} />
              <span>PDF</span>
            </a>
          )}
        </div>
      </div>

      {/* Visual Redaction Box Picker Strip */}
      {canDrawBoxes && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--wb-border)] bg-[var(--wb-warn-bg)]/60 text-[11px] text-[var(--wb-ink)]"
          data-testid="pdf-redaction-toolbar"
        >
          <div className="inline-flex items-center gap-1.5">
            <Square size={12} className="shrink-0 fill-black text-black" />
            <span>
              Drag on page to draw permanent blackout boxes ·{' '}
              <strong>{pageBoxes.length}</strong> on page {page} (<strong>{redactionBoxes.length}</strong> total)
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="wb-pill cursor-pointer disabled:opacity-40"
              disabled={redactionBoxes.length === 0}
              onClick={handleUndoBox}
              title="Undo last drawn redaction box"
            >
              <Undo2 size={10} />
              <span>Undo</span>
            </button>
            {pageBoxes.length > 0 && (
              <button
                type="button"
                className="wb-pill cursor-pointer"
                onClick={handleClearPageBoxes}
                title={`Remove all redaction boxes on page ${page}`}
              >
                <span>Clear p.{page}</span>
              </button>
            )}
            <button
              type="button"
              className="wb-pill cursor-pointer disabled:opacity-40"
              disabled={redactionBoxes.length === 0}
              onClick={handleClearAllBoxes}
              data-testid="pdf-redaction-clear-btn"
              title="Clear all drawn redaction boxes"
            >
              <Trash2 size={10} />
              <span>Clear all</span>
            </button>
          </div>
        </div>
      )}

      {/* Viewport */}
      <div className={`overflow-auto p-3 bg-[var(--wb-panel-muted)]/60 ${maxHeightClass}`}>
        {infoLoading ? (
          <div className="mx-auto max-w-[520px] rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] p-6 space-y-3 animate-pulse">
            <div className="h-3 w-2/3 rounded bg-[var(--wb-border)]" />
            <div className="h-64 w-full rounded bg-[var(--wb-border)]/60" />
            <div className="h-2.5 w-1/2 rounded bg-[var(--wb-border)]" />
          </div>
        ) : infoError ? (
          <div className="rounded-lg border border-[var(--wb-danger-ink)]/30 bg-[var(--wb-danger-bg)] p-3 text-xs text-[var(--wb-danger-ink)] flex items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle size={14} className="shrink-0 mt-0.5" />
              <span>{infoError}</span>
            </div>
            <button
              type="button"
              className="btn btn--secondary btn--sm text-xs shrink-0"
              onClick={loadInfo}
            >
              <RefreshCw size={11} />
              <span>Retry</span>
            </button>
          </div>
        ) : pageCount === 0 ? (
          <div className="py-8 text-center text-xs text-[var(--wb-ink-subtle)]">
            This PDF contains 0 pages.
          </div>
        ) : (
          <div className="relative mx-auto flex flex-col items-center">
            {imgLoading && !imgError && (
              <div
                aria-label="Rendering PDF page"
                className="w-full max-w-[520px] rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] p-6 space-y-3 animate-pulse mb-2"
              >
                <div className="h-3 w-1/3 rounded bg-[var(--wb-border)]" />
                <div className="h-72 w-full rounded bg-[var(--wb-border)]/60" />
                <div className="text-[11px] text-[var(--wb-ink-subtle)] text-center">
                  Rendering page {page} of {pageCount}…
                </div>
              </div>
            )}

            {imgError ? (
              <div className="w-full rounded-lg border border-[var(--wb-danger-ink)]/30 bg-[var(--wb-danger-bg)] p-3 text-xs text-[var(--wb-danger-ink)] flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertTriangle size={14} className="shrink-0" />
                  <span>{imgError}</span>
                </div>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm text-xs shrink-0"
                  onClick={() => {
                    setImgError(null);
                    setImgLoading(true);
                    setReloadNonce((n) => n + 1);
                  }}
                >
                  <RefreshCw size={11} />
                  <span>Retry</span>
                </button>
              </div>
            ) : (
              currentSrc && (
                <div className={zoom === 'fit' ? 'w-full flex justify-center' : 'w-full overflow-x-auto'}>
                  <div
                    className={`relative inline-block ${zoom === 'fit' ? 'w-full' : ''} ${
                      canDrawBoxes && !imgLoading ? 'cursor-crosshair select-none touch-none' : ''
                    }`}
                    onPointerDown={handleOverlayPointerDown}
                    onPointerMove={handleOverlayPointerMove}
                    onPointerUp={finishDraftBox}
                    onPointerCancel={() => {
                      dragStartRef.current = null;
                      setDraftBox(null);
                    }}
                    data-testid={canDrawBoxes ? 'pdf-redaction-canvas' : undefined}
                  >
                    <img
                      ref={imgRef}
                      key={`${currentSrc}#${reloadNonce}`}
                      src={currentSrc}
                      alt={`${title} — Page ${page} of ${pageCount}`}
                      draggable={false}
                      onLoad={() => {
                        setImgLoading(false);
                        setImgError(null);
                      }}
                      onError={() => {
                        setImgLoading(false);
                        setImgError(`Could not render page ${page}. Check that the PDF artifact exists.`);
                      }}
                      className={`${activeZoom.imgClass} rounded border border-[var(--wb-border-strong)] bg-white shadow-sm ${
                        imgLoading ? 'hidden' : 'block'
                      }`}
                    />

                    {canDrawBoxes && !imgLoading && (
                      <>
                        {pageBoxes.map(({ box, index }, localIdx) => (
                          <div
                            key={`${box.page}-${index}`}
                            data-testid="pdf-redaction-box"
                            style={{
                              left: `${box.x * 100}%`,
                              top: `${box.y * 100}%`,
                              width: `${box.width * 100}%`,
                              height: `${box.height * 100}%`,
                            }}
                            className="absolute bg-black/85 border border-red-500 shadow-sm group"
                          >
                            <button
                              type="button"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                handleRemoveBox(index);
                              }}
                              aria-label={`Remove redaction box ${localIdx + 1} on page ${page}`}
                              title="Remove redaction box"
                              className="absolute -top-2 -right-2 h-4 w-4 rounded-full bg-red-600 text-white flex items-center justify-center shadow cursor-pointer opacity-90 hover:opacity-100"
                            >
                              <X size={10} />
                            </button>
                          </div>
                        ))}
                        {draftBox && draftBox.width > 0 && draftBox.height > 0 && (
                          <div
                            data-testid="pdf-redaction-draft-box"
                            style={{
                              left: `${draftBox.x * 100}%`,
                              top: `${draftBox.y * 100}%`,
                              width: `${draftBox.width * 100}%`,
                              height: `${draftBox.height * 100}%`,
                            }}
                            className="absolute bg-black/50 border-2 border-dashed border-red-500 pointer-events-none"
                          />
                        )}
                      </>
                    )}
                  </div>
                </div>
              )
            )}
          </div>
        )}
      </div>

      {/* Subtle footer tip */}
      {pageCount !== null && pageCount > 1 && !infoError && (
        <div className="px-3 py-1 border-t border-[var(--wb-border)] bg-[var(--wb-panel)] text-[10.5px] text-[var(--wb-ink-subtle)] flex items-center justify-between">
          <span>Use Left / Right arrow keys to flip pages</span>
          <span>Inspect margins, captions, stamps &amp; watermarks</span>
        </div>
      )}
    </div>
  );
}

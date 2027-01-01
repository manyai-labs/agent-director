import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileSearch,
  FileText,
  Mic,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from 'lucide-react';
import {
  MAX_EVIDENCE_BYTES,
  SOURCE_ORIGIN_META,
  legalApi,
  type EvidenceQuarantineReport,
  type EvidenceScreenResult,
  type Matter,
  type MatterEvidence,
  type SourceOrigin,
} from '../../lib/legalApi';
import { formatBytes } from '../config/ui';
import { BatesStampDrawer } from './BatesStampDrawer';
import { DisclosureMountsSection } from './DisclosureMountsSection';
import { MediaTranscribeDrawer } from './MediaTranscribeDrawer';
import { InlineEvidencePdfPreview, PdfRedactionDrawer } from './PdfRedactionDrawer';

function nextExhibitLabel(count: number): string {
  const letter =
    count < 26
      ? String.fromCharCode(65 + count)
      : `${Math.floor(count / 26)}${String.fromCharCode(65 + (count % 26))}`;
  return `Exhibit ${letter}`;
}

function normalizeQuarantineReport(res: EvidenceScreenResult): EvidenceQuarantineReport {
  const inner = res.report ?? res.quarantine;
  if (inner) return inner;
  return {
    screenedAt: res.screenedAt ?? Date.now(),
    sourceOrigin: res.sourceOrigin,
    riskLevel: res.riskLevel ?? 'clean',
    findings: res.findings ?? [],
    quarantinedSummary: res.quarantinedSummary ?? null,
    fencedExcerpt: res.fencedExcerpt ?? null,
  };
}

export interface EvidenceTabProps {
  matter: Matter;
  evidence: MatterEvidence[] | null;
  evidenceError: string | null;
  showUpload: boolean;
  onShowUploadChange: (open: boolean) => void;
  onPreviewArtifact?: (relPath: string) => void;
  onEvidenceChanged: () => Promise<void> | void;
  onBumpGuide: () => void;
}

export function EvidenceTab({
  matter,
  evidence,
  evidenceError,
  showUpload,
  onShowUploadChange,
  onPreviewArtifact,
  onEvidenceChanged,
  onBumpGuide,
}: EvidenceTabProps) {
  const matterId = matter.id;
  const activeMatterRef = useRef(matterId);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  activeMatterRef.current = matterId;

  const [localError, setLocalError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgressText, setUploadProgressText] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [sourceOrigin, setSourceOrigin] = useState<SourceOrigin>('client_provided');
  const [exhibitLabel, setExhibitLabel] = useState('');
  const [pubBanNote, setPubBanNote] = useState('');
  const [draggingFile, setDraggingFile] = useState(false);
  const [copiedHashId, setCopiedHashId] = useState<string | null>(null);
  const [previewEvidenceId, setPreviewEvidenceId] = useState<string | null>(null);
  const [ocrBusyId, setOcrBusyId] = useState<string | null>(null);
  const [ocrNotes, setOcrNotes] = useState<
    Record<string, { searchable: boolean; note: string; isWarn?: boolean }>
  >({});
  const [screenBusyId, setScreenBusyId] = useState<string | null>(null);
  const [quarantineById, setQuarantineById] = useState<Record<string, EvidenceQuarantineReport>>({});
  const [redactOpenId, setRedactOpenId] = useState<string | null>(null);
  const [transcribeOpenId, setTranscribeOpenId] = useState<string | null>(null);
  const [portalZipBusy, setPortalZipBusy] = useState(false);
  const [portalZipNotice, setPortalZipNotice] = useState<string | null>(null);
  const [aodBusy, setAodBusy] = useState(false);
  const [batesOpen, setBatesOpen] = useState(false);

  useEffect(() => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    setLocalError(null);
    setSelectedFiles([]);
    setExhibitLabel('');
    setPubBanNote('');
    setUploadProgressText(null);
    setUploadNotice(null);
    setSourceOrigin('client_provided');
    setRedactOpenId(null);
    setTranscribeOpenId(null);
    setPortalZipNotice(null);
    setBatesOpen(false);
    setPreviewEvidenceId(null);
    setOcrBusyId(null);
    setOcrNotes({});
    setScreenBusyId(null);
    setQuarantineById({});
  }, [matterId]);

  useEffect(() => {
    if (evidence && !exhibitLabel) {
      setExhibitLabel(nextExhibitLabel(evidence.length));
    }
  }, [evidence, exhibitLabel]);

  const handleDownloadAffidavitOfDocuments = async (format: 'docx' | 'pdf') => {
    if (aodBusy) return;
    setAodBusy(true);
    setLocalError(null);
    setPortalZipNotice(null);
    try {
      const { filename, blob } = await legalApi.downloadAffidavitOfDocuments(matterId, format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setPortalZipNotice(`Downloaded Form 30A Affidavit of Documents & Privilege Log (${filename}).`);
    } catch (err) {
      setLocalError((err as Error).message || 'Could not export Form 30A Affidavit of Documents.');
    } finally {
      setAodBusy(false);
    }
  };

  const handleFilesSelected = (files: FileList | File[] | null) => {
    const arr = files ? Array.from(files) : [];
    if (!arr.length) return;
    const oversized = arr.find((f) => f.size > MAX_EVIDENCE_BYTES);
    if (oversized) {
      setLocalError(`"${oversized.name}" exceeds the 500 MB limit (${formatBytes(oversized.size)}).`);
      return;
    }
    setLocalError(null);
    setUploadNotice(null);
    setSelectedFiles(arr);
    onShowUploadChange(true);
    if (!exhibitLabel.trim()) {
      setExhibitLabel(nextExhibitLabel(evidence?.length ?? 0));
    }
  };

  const handleUploadEvidence = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedFiles.length === 0 || uploading) return;
    const targetMatterId = matterId;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setUploading(true);
    setLocalError(null);
    setUploadNotice(null);
    const warnings: string[] = [];
    const baseCount = evidence?.length ?? 0;
    const queue = [...selectedFiles];
    try {
      for (let i = 0; i < queue.length; i++) {
        if (controller.signal.aborted || activeMatterRef.current !== targetMatterId) return;
        const file = queue[i];
        const label =
          queue.length === 1
            ? exhibitLabel.trim() || undefined
            : i === 0 && exhibitLabel.trim()
              ? exhibitLabel.trim()
              : nextExhibitLabel(baseCount + i);
        const prefix = queue.length > 1 ? `(${i + 1}/${queue.length}) ` : '';
        setUploadProgressText(`${prefix}Uploading ${file.name} · 0%`);
        const res = await legalApi.uploadEvidence(
          targetMatterId,
          {
            file,
            sourceOrigin,
            exhibitLabel: label,
            publicationBanNote: pubBanNote.trim() || undefined,
          },
          (p) => {
            if (activeMatterRef.current !== targetMatterId) return;
            setUploadProgressText(
              `${prefix}Uploading ${file.name} · ${p.percent}% (${formatBytes(p.loaded)} / ${formatBytes(p.total)})`,
            );
          },
          controller.signal,
        );
        if (res.ocr?.warning) warnings.push(`${file.name}: ${res.ocr.warning}`);
        if (activeMatterRef.current === targetMatterId) {
          setSelectedFiles((prev) => prev.filter((f) => f !== file));
        }
      }
      if (activeMatterRef.current !== targetMatterId) return;
      setSelectedFiles([]);
      setPubBanNote('');
      setExhibitLabel('');
      onShowUploadChange(false);
      if (warnings.length) setUploadNotice(warnings.join(' · '));
      await onEvidenceChanged();
      onBumpGuide();
    } catch (err) {
      if ((err as Error).name === 'AbortError' || activeMatterRef.current !== targetMatterId) return;
      setLocalError((err as Error).message || 'Could not upload exhibit.');
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (activeMatterRef.current === targetMatterId) {
        setUploading(false);
        setUploadProgressText(null);
      }
    }
  };

  const copySha256 = async (id: string, hash: string) => {
    try {
      await navigator.clipboard.writeText(hash);
      setCopiedHashId(id);
      setTimeout(() => setCopiedHashId((cur) => (cur === id ? null : cur)), 1400);
    } catch {
      // clipboard unavailable
    }
  };

  const handleDownloadPortalZip = async () => {
    if (portalZipBusy) return;
    const targetId = matterId;
    setPortalZipBusy(true);
    setPortalZipNotice(null);
    setBatesOpen(false);
    setLocalError(null);
    try {
      const pkg = await legalApi.downloadPortalPackageZip(targetId);
      if (activeMatterRef.current !== targetId) return;
      const url = URL.createObjectURL(pkg.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = pkg.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
      setPortalZipNotice(
        `Exported ${pkg.filename} (${pkg.fileCount} files${pkg.sha256 ? ` · SHA-256 ${pkg.sha256.slice(0, 10)}…` : ''}).`,
      );
    } catch (err) {
      if (activeMatterRef.current !== targetId) return;
      setLocalError((err as Error).message || 'Could not export Court Portal ZIP.');
    } finally {
      if (activeMatterRef.current === targetId) setPortalZipBusy(false);
    }
  };

  const handleRunOcr = async (item: MatterEvidence) => {
    if (ocrBusyId) return;
    setOcrBusyId(item.id);
    setLocalError(null);
    try {
      const res = await legalApi.ocrEvidence(matterId, item.id);
      const searchable = Boolean(res.ocrPerformed || res.hasTextLayer || res.textPath || res.ocrPdfPath);
      const summaryNote = res.warning
        ? res.warning
        : res.ocrPerformed
          ? `300 DPI OCR complete${res.pageCount ? ` (${res.pageCount} pp)` : ''}${
              typeof res.textChars === 'number' ? ` · ${res.textChars.toLocaleString()} chars` : ''
            }`
          : res.hasTextLayer
            ? `Selectable text extracted${
                typeof res.textChars === 'number' ? ` (${res.textChars.toLocaleString()} chars)` : ''
              }`
            : 'OCR completed.';
      setOcrNotes((prev) => ({
        ...prev,
        [item.id]: { searchable, note: summaryNote, isWarn: Boolean(res.warning) },
      }));
      await onEvidenceChanged();
      onBumpGuide();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not run OCR on exhibit.');
    } finally {
      setOcrBusyId(null);
    }
  };

  const handleScreenEvidence = async (item: MatterEvidence) => {
    if (screenBusyId) return;
    setScreenBusyId(item.id);
    setLocalError(null);
    try {
      const res = await legalApi.screenEvidence(matterId, item.id);
      const report = normalizeQuarantineReport(res);
      setQuarantineById((prev) => ({ ...prev, [item.id]: report }));
      onBumpGuide();
    } catch (err) {
      setLocalError((err as Error).message || 'Could not screen exhibit for prompt-injection / hostile content.');
    } finally {
      setScreenBusyId(null);
    }
  };

  const errMsg = localError || evidenceError;

  return (
    <div className="details__sections space-y-3">
      <DisclosureMountsSection
        matterId={matter.id}
        jurisdiction={matter.jurisdiction}
        onChanged={onBumpGuide}
      />

      <section className="space-y-2">
        <div className="section-label section-label--row">
          <span>Evidence &amp; Exhibits (≤500 MB)</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="link-btn link-btn--small inline-flex items-center gap-1"
              onClick={() => void handleDownloadAffidavitOfDocuments('docx')}
              disabled={aodBusy}
              data-testid="evidence-form30a-btn"
              title="Generate Ontario Form 30A Affidavit of Documents & Schedule B Privilege Log (.docx)"
            >
              <FileText size={12} />
              <span>{aodBusy ? 'Form 30A…' : 'Form 30A'}</span>
            </button>
            <button
              type="button"
              className="link-btn link-btn--small inline-flex items-center gap-1"
              onClick={() => setBatesOpen((v) => !v)}
              data-testid="evidence-bates-btn"
              title="Stamp sequential Bates numbers onto PDF exhibits and build index CSV"
            >
              <FileText size={12} />
              <span>{batesOpen ? 'Close Bates' : 'Bates Stamp'}</span>
            </button>
            <button
              type="button"
              className="link-btn link-btn--small inline-flex items-center gap-1"
              onClick={() => void handleDownloadPortalZip()}
              disabled={portalZipBusy}
              data-testid="evidence-portal-zip-btn"
              title="Download attested court filings & redacted exhibits as a court-portal ZIP"
            >
              <Download size={12} />
              <span>{portalZipBusy ? 'Packing…' : 'Portal ZIP'}</span>
            </button>
            <button
              type="button"
              className="link-btn link-btn--small inline-flex items-center gap-1"
              onClick={() => onShowUploadChange(!showUpload)}
            >
              <Upload size={12} />
              <span>{showUpload ? 'Close' : 'Upload Exhibit'}</span>
            </button>
            <button
              type="button"
              className="link-btn link-btn--small"
              onClick={() => void onEvidenceChanged()}
              aria-label="Refresh exhibits"
            >
              <RefreshCw size={12} />
            </button>
          </div>
        </div>

        {portalZipNotice && (
          <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] px-2.5 py-1.5 text-[11px]">
            {portalZipNotice}
          </div>
        )}

        {batesOpen && (
          <BatesStampDrawer
            matterId={matter.id}
            pdfExhibits={(evidence ?? []).filter(
              (e) => e.mimeType === 'application/pdf' || /\.pdf$/i.test(e.relPath),
            )}
            onClose={() => setBatesOpen(false)}
          />
        )}

        {showUpload && (
          <form
            onSubmit={handleUploadEvidence}
            className={`panel-card p-3 space-y-2.5 text-xs lib-dropzone${draggingFile ? ' is-drag' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              if (!draggingFile) setDraggingFile(true);
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              setDraggingFile(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDraggingFile(false);
              if (e.dataTransfer.files?.length) handleFilesSelected(e.dataTransfer.files);
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              aria-label="Choose exhibit files (up to 500 MB each)"
              onChange={(e) => {
                handleFilesSelected(e.target.files);
                e.target.value = '';
              }}
            />

            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                className="btn btn--secondary btn--sm text-xs"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={12} />
                <span>{selectedFiles.length ? 'Change Files' : 'Choose Files (≤500 MB)'}</span>
              </button>
              {selectedFiles.length === 1 ? (
                <span className="truncate text-[11px] text-[var(--wb-ink)]">
                  {selectedFiles[0].name} ({formatBytes(selectedFiles[0].size)})
                </span>
              ) : selectedFiles.length > 1 ? (
                <span className="truncate text-[11px] text-[var(--wb-ink)]">
                  {selectedFiles.length} files (
                  {formatBytes(selectedFiles.reduce((acc, f) => acc + f.size, 0))})
                </span>
              ) : (
                <span className="text-[11px] text-[var(--wb-ink-subtle)]">
                  PDF, DOCX, images, .eml/.msg, WhatsApp/SMS — drag &amp; drop
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="cfg-field">
                <label className="cfg-field__label text-xs" htmlFor="evidence-origin">
                  Source Origin
                </label>
                <select
                  id="evidence-origin"
                  className="text-input"
                  value={sourceOrigin}
                  onChange={(e) => setSourceOrigin(e.target.value as SourceOrigin)}
                >
                  {(Object.keys(SOURCE_ORIGIN_META) as SourceOrigin[]).map((key) => (
                    <option key={key} value={key}>
                      {SOURCE_ORIGIN_META[key].label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="cfg-field">
                <label className="cfg-field__label text-xs" htmlFor="evidence-label">
                  Exhibit Badge
                </label>
                <input
                  id="evidence-label"
                  className="text-input"
                  placeholder="Exhibit A"
                  value={exhibitLabel}
                  onChange={(e) => setExhibitLabel(e.target.value)}
                />
              </div>
            </div>

            {SOURCE_ORIGIN_META[sourceOrigin].restricted && (
              <div className="rounded-lg bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2.5 py-1.5 text-[11px] leading-snug">
                {SOURCE_ORIGIN_META[sourceOrigin].hint}
              </div>
            )}

            <div className="cfg-field">
              <label className="cfg-field__label text-xs" htmlFor="evidence-pub-ban">
                Publication Ban / Sealing Note (optional)
              </label>
              <input
                id="evidence-pub-ban"
                className="text-input"
                placeholder="e.g., Criminal Code s. 486.4 / YCJA s. 110 ban"
                value={pubBanNote}
                onChange={(e) => setPubBanNote(e.target.value)}
              />
            </div>

            {uploadProgressText && (
              <div className="rounded-lg bg-[var(--wb-panel-muted)] px-2.5 py-1.5 text-[11px] text-[var(--wb-ink)]">
                {uploadProgressText}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn btn--secondary btn--sm text-xs"
                onClick={() => onShowUploadChange(false)}
                disabled={uploading}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn--primary btn--sm text-xs"
                disabled={selectedFiles.length === 0 || uploading}
              >
                {uploading
                  ? 'Streaming & Hashing…'
                  : selectedFiles.length > 1
                    ? `Store ${selectedFiles.length} Immutable Exhibits`
                    : 'Store Immutable Exhibit'}
              </button>
            </div>
          </form>
        )}

        {uploadNotice && (
          <div className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2.5 py-1.5 text-[11px]">
            {uploadNotice}
          </div>
        )}
        {errMsg && <div className="cfg-error text-xs">{errMsg}</div>}

        <div className="panel-card divide-y divide-[var(--wb-border)]">
          {evidence === null ? (
            <div className="panel-empty">Loading exhibits…</div>
          ) : evidence.length === 0 ? (
            <div className="panel-empty panel-empty--center">
              No exhibits uploaded yet. Originals are stored append-only (0444) with SHA-256
              chain-of-custody hashes.
            </div>
          ) : (
            evidence.map((item) => {
              const origin = SOURCE_ORIGIN_META[item.sourceOrigin] ?? {
                label: item.sourceOrigin,
                shortLabel: item.sourceOrigin,
                restricted: false,
                hint: '',
              };
              const name = item.filename || item.relPath.split('/').pop() || item.relPath;
              const hasBan = Boolean(item.publicationBan?.active || item.publicationBan?.note);
              const isPdfExhibit =
                item.mimeType === 'application/pdf' ||
                item.relPath.toLowerCase().endsWith('.pdf') ||
                Boolean(item.ocrPdfPath);
              const isImageExhibit =
                item.mimeType.startsWith('image/') ||
                /\.(png|jpe?g|tiff?|webp)$/i.test(item.relPath);
              const isMediaExhibit =
                item.mimeType.startsWith('audio/') ||
                item.mimeType.startsWith('video/') ||
                /\.(mp3|wav|m4a|ogg|opus|flac|aac|webm|mp4|mov|mkv)$/i.test(item.relPath);
              const isOcrEligible = isPdfExhibit || isImageExhibit;
              const localOcr = ocrNotes[item.id];
              const isOcrSearchable = Boolean(
                item.ocrTextPath || item.ocrPdfPath || item.ocrPerformed || localOcr?.searchable,
              );
              const quarantineReport =
                quarantineById[item.id] ??
                item.quarantine ??
                (item.quarantineRiskLevel
                  ? {
                      screenedAt: item.quarantineScreenedAt ?? item.createdAt,
                      riskLevel: item.quarantineRiskLevel,
                      findings: [],
                    }
                  : null);
              const isRestrictedDiscovery =
                item.sourceOrigin === 'opposing_discovery_r30_1' ||
                item.sourceOrigin === 'crown_disclosure';
              const isPreviewingPdf = previewEvidenceId === item.id;

              return (
                <div key={item.id} className="p-2.5 text-xs space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {item.exhibitLabel && (
                          <span className="wb-pill font-semibold border-[var(--wb-ink)] text-[var(--wb-ink)]">
                            {item.exhibitLabel}
                          </span>
                        )}
                        {onPreviewArtifact ? (
                          <button
                            type="button"
                            className="font-medium text-[var(--wb-ink)] hover:underline truncate max-w-[200px]"
                            onClick={() => onPreviewArtifact(item.relPath)}
                            title={item.relPath}
                          >
                            {name}
                          </button>
                        ) : (
                          <span
                            className="font-medium text-[var(--wb-ink)] truncate max-w-[200px]"
                            title={item.relPath}
                          >
                            {name}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap text-[11px] text-[var(--wb-ink-subtle)]">
                        <span>{formatBytes(item.byteSize)}</span>
                        {item.pageCount ? (
                          <>
                            <span>·</span>
                            <span>{item.pageCount} pp</span>
                          </>
                        ) : null}
                        <span>·</span>
                        <span className={`wb-pill ${origin.restricted ? 'wb-pill--warn' : ''}`}>
                          {origin.shortLabel}
                        </span>
                        {isOcrSearchable && (
                          <span className="wb-pill wb-pill--ok">
                            <FileSearch size={10} />
                            <span>OCR Searchable</span>
                          </span>
                        )}
                        {quarantineReport && (
                          <span
                            className={`wb-pill ${
                              quarantineReport.riskLevel === 'clean'
                                ? 'wb-pill--ok'
                                : quarantineReport.riskLevel === 'suspicious'
                                  ? 'wb-pill--warn'
                                  : 'wb-pill--danger font-semibold'
                            }`}
                          >
                            {quarantineReport.riskLevel === 'clean' ? (
                              <ShieldCheck size={10} />
                            ) : (
                              <ShieldAlert size={10} />
                            )}
                            <span>
                              {quarantineReport.riskLevel === 'clean'
                                ? 'Clean'
                                : quarantineReport.riskLevel === 'suspicious'
                                  ? 'Suspicious'
                                  : 'Hostile'}
                            </span>
                          </span>
                        )}
                        {hasBan && (
                          <span className="wb-pill wb-pill--danger">
                            Pub Ban
                            {item.publicationBan?.statuteRef ? `: ${item.publicationBan.statuteRef}` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {(isOcrEligible || isRestrictedDiscovery || isPdfExhibit || isMediaExhibit) && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isMediaExhibit && (
                        <button
                          type="button"
                          className={`wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] ${
                            transcribeOpenId === item.id ? 'font-semibold border-[var(--wb-ink)]' : ''
                          }`}
                          onClick={() =>
                            setTranscribeOpenId((cur) => (cur === item.id ? null : item.id))
                          }
                          data-testid={`transcribe-exhibit-btn-${item.id}`}
                        >
                          <Mic size={10} />
                          <span>
                            {transcribeOpenId === item.id ? 'Close Transcript' : 'Transcribe / Paste Transcript'}
                          </span>
                        </button>
                      )}
                      {isOcrEligible && !isOcrSearchable && (
                        <button
                          type="button"
                          className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
                          disabled={ocrBusyId !== null}
                          onClick={() => void handleRunOcr(item)}
                        >
                          <FileSearch size={10} />
                          <span>{ocrBusyId === item.id ? 'Running OCR…' : 'Run OCR'}</span>
                        </button>
                      )}
                      {isRestrictedDiscovery && (
                        <button
                          type="button"
                          className="wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)]"
                          disabled={screenBusyId !== null}
                          onClick={() => void handleScreenEvidence(item)}
                        >
                          <ShieldAlert size={10} />
                          <span>
                            {screenBusyId === item.id
                              ? 'Screening…'
                              : quarantineReport
                                ? 'Re-screen'
                                : 'Screen'}
                          </span>
                        </button>
                      )}
                      {isPdfExhibit && (
                        <>
                          <button
                            type="button"
                            className={`wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] ${
                              isPreviewingPdf ? 'font-semibold border-[var(--wb-ink)]' : ''
                            }`}
                            onClick={() =>
                              setPreviewEvidenceId((cur) => (cur === item.id ? null : item.id))
                            }
                            aria-expanded={isPreviewingPdf}
                          >
                            {isPreviewingPdf ? <EyeOff size={10} /> : <Eye size={10} />}
                            <span>{isPreviewingPdf ? 'Hide PDF' : 'Preview PDF'}</span>
                          </button>
                          <button
                            type="button"
                            className={`wb-pill cursor-pointer hover:border-[var(--wb-ink)] text-[var(--wb-ink)] ${
                              redactOpenId === item.id ? 'font-semibold border-[var(--wb-ink)]' : ''
                            }`}
                            onClick={() =>
                              setRedactOpenId((cur) => (cur === item.id ? null : item.id))
                            }
                            data-testid={`redact-exhibit-btn-${item.id}`}
                          >
                            <ShieldCheck size={10} />
                            <span>{redactOpenId === item.id ? 'Close Redactor' : 'Redact PDF'}</span>
                          </button>
                        </>
                      )}
                    </div>
                  )}

                  {transcribeOpenId === item.id && isMediaExhibit && (
                    <MediaTranscribeDrawer
                      matterId={matter.id}
                      evidenceId={item.id}
                      filename={name}
                      onTranscribed={async () => {
                        await onEvidenceChanged();
                        onBumpGuide();
                      }}
                    />
                  )}

                  {redactOpenId === item.id && isPdfExhibit && (
                    <PdfRedactionDrawer
                      matterId={matter.id}
                      item={item}
                      displayName={name}
                      onError={setLocalError}
                      onBumpGuide={onBumpGuide}
                    />
                  )}

                  {localOcr && (
                    <div
                      className={`rounded-md px-2 py-1 text-[11px] ${
                        localOcr.isWarn
                          ? 'bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)]'
                          : 'bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)]'
                      }`}
                    >
                      {localOcr.note}
                    </div>
                  )}

                  {quarantineReport &&
                    (quarantineReport.riskLevel !== 'clean' ||
                      quarantineReport.quarantinedSummary ||
                      quarantineReport.findings.length > 0) && (
                      <div
                        className={`rounded-md px-2 py-1.5 text-[11px] space-y-1 ${
                          quarantineReport.riskLevel === 'hostile'
                            ? 'bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)]'
                            : quarantineReport.riskLevel === 'suspicious'
                              ? 'bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)]'
                              : 'bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)]'
                        }`}
                      >
                        <div className="font-semibold">
                          Quarantine Screen: {quarantineReport.riskLevel.toUpperCase()}
                          {quarantineReport.findings.length > 0
                            ? ` (${quarantineReport.findings.length} finding${
                                quarantineReport.findings.length === 1 ? '' : 's'
                              })`
                            : ''}
                        </div>
                        {quarantineReport.quarantinedSummary && (
                          <div className="leading-snug">{quarantineReport.quarantinedSummary}</div>
                        )}
                        {quarantineReport.findings.length > 0 && (
                          <ul className="list-disc pl-4 space-y-0.5">
                            {quarantineReport.findings.slice(0, 5).map((f, idx) => (
                              <li key={idx}>
                                {f.rule || f.kind ? <strong>{f.rule || f.kind}: </strong> : null}
                                {f.message || f.detail || 'Flagged untrusted pattern'}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}

                  {isPreviewingPdf && (
                    <InlineEvidencePdfPreview
                      matterId={matter.id}
                      evidenceId={item.id}
                      title={item.exhibitLabel ? `${item.exhibitLabel} — ${name}` : name}
                    />
                  )}

                  {item.publicationBan?.note && (
                    <div className="rounded-md bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)] px-2 py-1 text-[11px]">
                      <strong>Publication Ban:</strong> {item.publicationBan.note}
                    </div>
                  )}

                  <div className="flex items-center gap-1.5 rounded-lg bg-[var(--wb-panel-muted)] border border-[var(--wb-border)] px-2 py-1">
                    <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--wb-ink-subtle)] shrink-0">
                      SHA-256
                    </span>
                    <input
                      type="text"
                      readOnly
                      aria-label={`SHA-256 hash for ${name}`}
                      value={item.sha256}
                      className="w-full min-w-0 bg-transparent border-0 outline-none font-mono text-[10.5px] text-[var(--wb-ink-muted)] select-all"
                    />
                    <button
                      type="button"
                      className="cfg-icon-btn !w-5 !h-5"
                      onClick={() => void copySha256(item.id, item.sha256)}
                      title={copiedHashId === item.id ? 'Copied' : 'Copy SHA-256'}
                      aria-label="Copy SHA-256 hash"
                    >
                      {copiedHashId === item.id ? <Check size={11} /> : <Copy size={11} />}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}

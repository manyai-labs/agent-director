import { useRef, useState } from 'react';
import { Download, Lock, Upload } from 'lucide-react';
import { legalApi, type ImportMatterArchiveResult } from '../../lib/legalApi';

export interface MatterArchiveSectionProps {
  matterId: string;
  matterTitle: string;
  onImportedMatter?: (res: ImportMatterArchiveResult) => void;
}

export function MatterArchiveSection({
  matterId,
  matterTitle,
  onImportedMatter,
}: MatterArchiveSectionProps) {
  const [exportPass, setExportPass] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const [importPass, setImportPass] = useState('');
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<ImportMatterArchiveResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const handleExport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (exportBusy || exportPass.trim().length < 12) return;
    setExportBusy(true);
    setError(null);
    setExportNotice(null);
    try {
      const res = await legalApi.exportEncryptedMatterArchive(matterId, exportPass.trim());
      const url = URL.createObjectURL(res.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
      setExportPass('');
      setExportNotice(
        `Exported encrypted ${res.filename}${res.sha256 ? ` (SHA-256 ${res.sha256.slice(0, 10)}…)` : ''}. Share the passphrase separately.`,
      );
    } catch (err) {
      setError((err as Error).message || 'Encrypted matter export failed.');
    } finally {
      setExportBusy(false);
    }
  };

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (importBusy || !importFile || importPass.trim().length < 12) return;
    setImportBusy(true);
    setError(null);
    setImportResult(null);
    try {
      const res = await legalApi.importEncryptedMatterArchive(importFile, importPass.trim());
      setImportResult(res);
      setImportPass('');
      setImportFile(null);
      onImportedMatter?.(res);
    } catch (err) {
      setError((err as Error).message || 'Encrypted matter import failed.');
    } finally {
      setImportBusy(false);
    }
  };

  return (
    <section
      className="panel-card p-3 space-y-2.5 text-xs"
      data-testid="matter-archive-section"
    >
      <div className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1.5">
        <Lock size={13} />
        <span>Portable Encrypted Case Transfer (.matter.enc)</span>
      </div>
      <div className="text-[11px] text-[var(--wb-ink-subtle)] leading-snug">
        Export <strong>{matterTitle}</strong> (strictly single-matter isolated: parties, deadlines,
        citations, time log &amp; SHA-256 verified originals) encrypted with AES-256-GCM to hand off to
        retained counsel or archive offline.
      </div>

      <form onSubmit={handleExport} className="flex flex-wrap items-center gap-1.5">
        <input
          type="password"
          minLength={12}
          className="text-input !py-1 text-xs flex-1 min-w-[170px]"
          placeholder="Export passphrase (≥ 12 chars)…"
          value={exportPass}
          onChange={(e) => setExportPass(e.target.value)}
          data-testid="matter-archive-export-pass"
        />
        <button
          type="submit"
          className="btn btn--secondary btn--sm text-[11px]"
          disabled={exportBusy || exportPass.trim().length < 12}
          data-testid="matter-archive-export-btn"
        >
          <Download size={11} />
          <span>{exportBusy ? 'Encrypting…' : 'Export .matter.enc'}</span>
        </button>
      </form>

      <form
        onSubmit={handleImport}
        className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[var(--wb-border)]"
      >
        <input
          ref={fileRef}
          type="file"
          accept=".enc,.matter.enc"
          hidden
          onChange={(e) => {
            setImportFile(e.target.files?.[0] ?? null);
            e.target.value = '';
          }}
        />
        <button
          type="button"
          className="btn btn--secondary btn--sm text-[11px]"
          onClick={() => fileRef.current?.click()}
        >
          <Upload size={11} />
          <span>{importFile ? importFile.name.slice(0, 22) : 'Choose .matter.enc'}</span>
        </button>
        <input
          type="password"
          minLength={12}
          className="text-input !py-1 text-xs flex-1 min-w-[140px]"
          placeholder="Import passphrase…"
          value={importPass}
          onChange={(e) => setImportPass(e.target.value)}
        />
        <button
          type="submit"
          className="btn btn--primary btn--sm text-[11px]"
          disabled={importBusy || !importFile || importPass.trim().length < 12}
          data-testid="matter-archive-import-btn"
        >
          {importBusy ? 'Verifying…' : 'Import Copy'}
        </button>
      </form>

      {error && <div className="cfg-error text-[11px]">{error}</div>}
      {exportNotice && (
        <div className="rounded-md bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] p-2 text-[11px]">
          {exportNotice}
        </div>
      )}
      {importResult && (
        <div className="rounded-md bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] p-2 text-[11px] space-y-1">
          <div className="font-semibold">
            Imported "{importResult.matter.title}" ({importResult.evidenceImported} verified exhibits,{' '}
            {importResult.partiesImported} parties, {importResult.deadlinesImported} deadlines)
          </div>
          {importResult.restrictedOriginWarning && (
            <div className="text-[var(--wb-warn-ink)]">{importResult.restrictedOriginWarning}</div>
          )}
        </div>
      )}
    </section>
  );
}

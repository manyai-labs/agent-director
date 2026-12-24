import { useCallback, useEffect, useMemo, useState } from 'react';
import { configApi, type FilePreviewResponse } from '../lib/configApi';
import { legalApi } from '../lib/legalApi';
import { PdfPageViewer } from './legal/PdfPageViewer';
import { Markdown } from './Markdown';

interface Props {
  botId: string;
  filePath: string;
  onClose: () => void;
}

/** RFC-4180 quote-aware CSV parser (handles quoted commas, escaped "" quotes, and embedded newlines). */
function parseCsvRows(text: string, maxRows = 100): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      if (rows.length >= maxRows) return rows;
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0) && rows.length < maxRows) rows.push(row);
  }
  return rows;
}

/**
 * Inline Artifact Preview Pane (`Preview / Source / Diff`) adapted from CopilotKit/OpenBot MIT pattern.
 * Renders Markdown, CSV tables, unified diffs, code, and images straight from `$DATA_DIR/files/<botId>`.
 */
export function ArtifactDrawer({ botId, filePath, onClose }: Props) {
  const [data, setData] = useState<FilePreviewResponse | null>(null);
  const [mode, setMode] = useState<'preview' | 'source'>('preview');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isPdfPath = filePath.toLowerCase().endsWith('.pdf');
  const isPdf = isPdfPath || (data ? String(data.kind) === 'pdf' : false);

  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    configApi
      .previewFile(botId, filePath)
      .then((res) => {
        if (!alive) return;
        setData(res);
        const resIsPdf = isPdfPath || String(res.kind) === 'pdf';
        setMode(resIsPdf ? 'preview' : res.kind === 'code' ? 'source' : 'preview');
      })
      .catch((e) => {
        if (!alive) return;
        // For PDF files, allow PdfPageViewer to render via /pdf-info & /pdf-page even if text preview fails
        if (!isPdfPath) {
          setError((e as Error).message || 'Could not preview file');
        }
      });
    return () => { alive = false; };
  }, [botId, filePath, isPdfPath]);

  const fetchWorkspacePdfInfo = useCallback(
    () => legalApi.workspacePdfInfo(botId, filePath),
    [botId, filePath],
  );

  const workspacePdfPageUrl = useCallback(
    (page: number) => legalApi.workspacePdfPageUrl(botId, filePath, page),
    [botId, filePath],
  );

  const csvRows = useMemo(() => (data?.kind === 'csv' && data.content ? parseCsvRows(data.content) : []), [data]);

  const copy = async () => {
    if (!data?.content) return;
    try {
      await navigator.clipboard.writeText(data.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch { /* ignore */ }
  };

  return (
    <div className="rounded-xl border border-[var(--wb-border)] bg-[var(--wb-panel)] overflow-hidden flex flex-col">
      <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-[var(--wb-border)] bg-[var(--wb-panel-muted)]">
        <div className="min-w-0">
          <div className="text-xs font-semibold truncate">{data?.name ?? filePath}</div>
          <div className="text-[11px] text-[var(--wb-ink-subtle)] truncate">{filePath}</div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {data && data.kind !== 'image' && !isPdf && (
            <div className="inline-flex rounded-md border border-[var(--wb-border)] overflow-hidden text-[11px]" role="tablist" aria-label="Artifact view mode">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'preview'}
                className={`px-2 py-0.5 cursor-pointer transition-colors ${mode === 'preview' ? 'bg-[var(--wb-accent)] text-[var(--wb-accent-fg)] font-medium' : 'text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)] hover:bg-[var(--wb-panel-muted)]'}`}
                onClick={() => setMode('preview')}
              >
                Preview
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'source'}
                className={`px-2 py-0.5 cursor-pointer transition-colors ${mode === 'source' ? 'bg-[var(--wb-accent)] text-[var(--wb-accent-fg)] font-medium' : 'text-[var(--wb-ink-muted)] hover:text-[var(--wb-ink)] hover:bg-[var(--wb-panel-muted)]'}`}
                onClick={() => setMode('source')}
              >
                Source
              </button>
            </div>
          )}
          {data?.content && (
            <button type="button" className="wb-pill cursor-pointer" onClick={copy}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          )}
          {data && (
            <a href={`${data.rawUrl}&download=1`} download={data.name} className="wb-pill no-underline">
              Download
            </a>
          )}
          <button type="button" className="wb-pill cursor-pointer" onClick={onClose} aria-label="Close preview">
            ✕
          </button>
        </div>
      </div>

      <div className="p-3 overflow-auto max-h-[60vh] text-xs leading-relaxed">
        {isPdf ? (
          <PdfPageViewer
            title={data?.name ?? filePath.split('/').pop() ?? filePath}
            fetchInfo={fetchWorkspacePdfInfo}
            pageUrl={workspacePdfPageUrl}
            downloadUrl={data?.rawUrl ? `${data.rawUrl}&download=1` : undefined}
            maxHeightClass="max-h-[48vh]"
          />
        ) : error ? (
          <div className="text-red-600 dark:text-red-400">{error}</div>
        ) : !data ? (
          <div className="text-[var(--wb-ink-subtle)]">Loading artifact…</div>
        ) : data.kind === 'image' ? (
          <img src={data.rawUrl} alt={data.name} className="max-w-full rounded-lg border border-[var(--wb-border)]" />
        ) : mode === 'preview' && data.kind === 'markdown' ? (
          <Markdown text={data.content ?? ''} />
        ) : mode === 'preview' && data.kind === 'csv' && csvRows.length > 0 ? (
          <div className="overflow-auto">
            <table className="w-full border-collapse text-left text-[11px]">
              <thead>
                <tr className="border-b border-[var(--wb-border-strong)]">
                  {csvRows[0].map((h, i) => <th key={i} className="py-1 pr-3 font-semibold">{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {csvRows.slice(1).map((row, ri) => (
                  <tr key={ri} className="border-b border-[var(--wb-border)]">
                    {row.map((cell, ci) => <td key={ci} className="py-1 pr-3">{cell}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : mode === 'preview' && data.kind === 'diff' ? (
          <pre className="wb-code-block !max-h-none">
            {(data.content ?? '').split('\n').map((line, i) => {
              const cls = line.startsWith('+') && !line.startsWith('+++')
                ? 'text-emerald-600 dark:text-emerald-400'
                : line.startsWith('-') && !line.startsWith('---')
                  ? 'text-red-600 dark:text-red-400'
                  : line.startsWith('@@')
                    ? 'text-sky-600 dark:text-sky-400'
                    : '';
              return <div key={i} className={cls}>{line}</div>;
            })}
          </pre>
        ) : (
          <pre className="wb-code-block !max-h-none">{data.content ?? ''}</pre>
        )}
        {data?.truncated && (
          <div className="mt-2 text-[11px] text-[var(--wb-ink-subtle)]">Preview truncated at 200 KB — click Download for full file.</div>
        )}
      </div>
    </div>
  );
}

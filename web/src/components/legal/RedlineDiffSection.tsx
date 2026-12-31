import { useState } from 'react';
import { Download, GitCompare } from 'lucide-react';
import { legalApi } from '../../lib/legalApi';
import type { RedlineDiffResult } from '../../lib/legal/phase6Api';

export interface RedlineDiffSectionProps {
  matterId: string;
}

export function RedlineDiffSection({ matterId }: RedlineDiffSectionProps) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('Draft Order / Settlement Redline');
  const [originalText, setOriginalText] = useState('');
  const [revisedText, setRevisedText] = useState('');
  const [diff, setDiff] = useState<RedlineDiffResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCompare = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await legalApi.computeRedline(matterId, {
        title,
        originalLabel: 'Original Draft',
        revisedLabel: 'Revised / Opposing Proposal',
        originalText,
        revisedText,
      });
      setDiff(res.diff);
    } catch (err) {
      setError((err as Error).message || 'Could not compute redline diff.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async (format: 'docx' | 'pdf') => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { filename, blob } = await legalApi.downloadRedline(matterId, format, {
        title,
        originalLabel: 'Original Draft',
        revisedLabel: 'Revised / Opposing Proposal',
        originalText,
        revisedText,
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (err) {
      setError((err as Error).message || `Could not export redline ${format.toUpperCase()}.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="space-y-2 pt-2 border-t border-[var(--wb-border)]"
      data-testid="redline-diff-section"
    >
      <div className="section-label section-label--row">
        <span className="inline-flex items-center gap-1.5">
          <GitCompare size={12} />
          <span>Draft Redline Diff &amp; Tracked Export</span>
        </span>
        <button
          type="button"
          className="link-btn link-btn--small text-[11px]"
          onClick={() => setOpen((v) => !v)}
          data-testid="toggle-redline-btn"
        >
          {open ? 'Hide' : 'Compare Drafts'}
        </button>
      </div>

      {open && (
        <div className="panel-card p-2.5 space-y-2 text-[11px]">
          <input
            type="text"
            className="text-input !py-1 text-[11px] w-full"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Comparison title"
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <textarea
              rows={4}
              className="text-input text-[11px] font-mono"
              placeholder="Paste original draft text..."
              value={originalText}
              onChange={(e) => setOriginalText(e.target.value)}
              data-testid="redline-original-input"
            />
            <textarea
              rows={4}
              className="text-input text-[11px] font-mono"
              placeholder="Paste revised / opposing counsel proposal..."
              value={revisedText}
              onChange={(e) => setRevisedText(e.target.value)}
              data-testid="redline-revised-input"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              className="btn btn--primary btn--sm text-[11px]"
              disabled={busy || (!originalText.trim() && !revisedText.trim())}
              onClick={() => void handleCompare()}
              data-testid="run-redline-btn"
            >
              {busy ? 'Comparing…' : 'Compare & Highlight'}
            </button>
            {diff && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm text-[10.5px]"
                  disabled={busy}
                  onClick={() => void handleDownload('docx')}
                >
                  <Download size={10} />
                  <span>DOCX Redline</span>
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm text-[10.5px]"
                  disabled={busy}
                  onClick={() => void handleDownload('pdf')}
                >
                  <Download size={10} />
                  <span>PDF Redline</span>
                </button>
              </div>
            )}
          </div>

          {error && <div className="cfg-error text-[11px]">{error}</div>}

          {diff && (
            <div className="space-y-1.5" data-testid="redline-diff-result">
              <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                <span className="wb-pill wb-pill--ok">+{diff.stats.addedWords} words</span>
                <span className="wb-pill wb-pill--danger">-{diff.stats.removedWords} words</span>
                <span className="wb-pill">{diff.stats.modifiedLines} modified lines</span>
              </div>
              <div className="max-h-48 overflow-auto rounded border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2 font-mono text-[10.5px] space-y-0.5">
                {diff.lines.map((ln, idx) => (
                  <div key={idx} className="leading-snug whitespace-pre-wrap">
                    {ln.segments.map((s, si) =>
                      s.op === 'delete' ? (
                        <del key={si} className="bg-red-500/15 text-red-700 dark:text-red-300 px-0.5 rounded">
                          {s.text}
                        </del>
                      ) : s.op === 'insert' ? (
                        <ins
                          key={si}
                          className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 no-underline underline decoration-emerald-600 px-0.5 rounded"
                        >
                          {s.text}
                        </ins>
                      ) : (
                        <span key={si}>{s.text}</span>
                      ),
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

import { useState } from 'react';
import { Mic } from 'lucide-react';
import { legalApi } from '../../lib/legalApi';

export interface MediaTranscribeDrawerProps {
  matterId: string;
  evidenceId: string;
  filename: string;
  onTranscribed: () => Promise<void> | void;
}

export function MediaTranscribeDrawer({
  matterId,
  evidenceId,
  filename,
  onTranscribed,
}: MediaTranscribeDrawerProps) {
  const [language, setLanguage] = useState('en');
  const [manualTranscript, setManualTranscript] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const runTranscribe = async (useManual: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await legalApi.transcribeEvidence(matterId, evidenceId, {
        language: language.trim() || undefined,
        ...(useManual ? { manualTranscript: manualTranscript.trim() } : {}),
      });
      if (!res.ok) {
        setError(res.warning || 'Local Whisper is not installed on this host. Paste a verified transcript below.');
      } else {
        setNotice(
          `Saved ${res.engine.replace(/_/g, ' ')} transcript (${res.transcriptChars.toLocaleString()} chars) — now searchable in Timeline & Contradictions.`,
        );
        if (useManual) setManualTranscript('');
        await onTranscribed();
      }
    } catch (err) {
      setError((err as Error).message || 'Could not transcribe audio/video exhibit.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-surface)] p-2.5 space-y-2 text-[11px]"
      data-testid={`media-transcribe-drawer-${evidenceId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-[var(--wb-ink)] inline-flex items-center gap-1">
          <Mic size={11} />
          <span>Offline Transcription — {filename}</span>
        </span>
        <div className="flex items-center gap-1.5">
          <select
            aria-label="Transcript language"
            className="text-input !py-0.5 !px-1.5 !text-[11px]"
            value={language}
            onChange={(e) => setLanguage(e.target.value)}
          >
            <option value="en">English (en)</option>
            <option value="fr">French (fr)</option>
          </select>
          <button
            type="button"
            className="btn btn--secondary btn--sm text-[11px]"
            disabled={busy}
            onClick={() => void runTranscribe(false)}
          >
            {busy ? 'Running…' : 'Run Local Whisper'}
          </button>
        </div>
      </div>

      <textarea
        rows={3}
        className="text-input text-[11px]"
        placeholder="Or paste a human-verified transcript (with optional [MM:SS] timestamps) to attach offline…"
        value={manualTranscript}
        onChange={(e) => setManualTranscript(e.target.value)}
      />

      <div className="flex items-center justify-between gap-2">
        <span className="text-[10.5px] text-[var(--wb-ink-subtle)]">
          100% offline (`strict_local` safe); never alters the 0444 media original.
        </span>
        <button
          type="button"
          className="btn btn--primary btn--sm text-[11px]"
          disabled={busy || !manualTranscript.trim()}
          onClick={() => void runTranscribe(true)}
        >
          Save Transcript
        </button>
      </div>

      {notice && (
        <div className="rounded bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)] px-2 py-1">{notice}</div>
      )}
      {error && (
        <div className="rounded bg-[var(--wb-warn-bg)] text-[var(--wb-warn-ink)] px-2 py-1">{error}</div>
      )}
    </div>
  );
}

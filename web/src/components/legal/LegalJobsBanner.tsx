import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Loader2, X, XCircle } from 'lucide-react';
import { legalApi, type LegalJobRecord } from '../../lib/legalApi';
import { onServerEvent } from '../../store';

export interface LegalJobsBannerProps {
  matterId: string;
  onJobCompleted?: () => void;
}

const JOB_LABELS: Record<string, string> = {
  index_disclosure: 'Disclosure FTS5 Index',
  ocr_exhibit: '300 DPI Exhibit OCR',
  bundle_motion_record: 'Motion Record Bundle',
  bates_stamp: 'Bates Stamping',
  transcribe_media: 'Offline Whisper Transcription',
};

export function LegalJobsBanner({ matterId, onJobCompleted }: LegalJobsBannerProps) {
  const [jobs, setJobs] = useState<LegalJobRecord[]>([]);
  const [dismissedIds, setDismissedIds] = useState<Record<string, boolean>>({});
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const loadJobs = useCallback(async () => {
    try {
      const res = await legalApi.listLegalJobs(matterId);
      setJobs(res.jobs ?? []);
    } catch {
      /* ignore transient fetch failure */
    }
  }, [matterId]);

  useEffect(() => {
    setJobs([]);
    setDismissedIds({});
    void loadJobs();
  }, [matterId, loadJobs]);

  useEffect(() => {
    return onServerEvent((ev) => {
      if (ev.type !== 'legal_job' || ev.matterId !== matterId) return;
      setJobs((prev) => {
        const idx = prev.findIndex((j) => j.id === ev.jobId);
        if (idx === -1) {
          void loadJobs();
          return prev;
        }
        const next = [...prev];
        next[idx] = {
          ...next[idx],
          status: ev.status as LegalJobRecord['status'],
          progressPct: ev.progressPct,
          progressMessage: ev.progressMessage,
        };
        return next;
      });
      if (ev.status === 'completed') {
        void loadJobs();
        onJobCompleted?.();
      }
    });
  }, [matterId, loadJobs, onJobCompleted]);

  const activeOrRecent = jobs.filter((j) => {
    if (dismissedIds[j.id]) return false;
    if (j.status === 'queued' || j.status === 'running') return true;
    const ageMs = Date.now() - (j.finishedAt ?? j.createdAt);
    return ageMs < 90_000;
  });

  if (activeOrRecent.length === 0) return null;

  const handleCancel = async (jobId: string) => {
    if (cancellingId) return;
    setCancellingId(jobId);
    try {
      await legalApi.cancelLegalJob(matterId, jobId);
      await loadJobs();
    } finally {
      setCancellingId(null);
    }
  };

  return (
    <div className="px-4 space-y-1.5" data-testid="legal-jobs-banner">
      {activeOrRecent.slice(0, 3).map((job) => {
        const isRunning = job.status === 'queued' || job.status === 'running';
        const isFailed = job.status === 'failed';
        const isDone = job.status === 'completed';
        return (
          <div
            key={job.id}
            className="rounded-lg border border-[var(--wb-border)] bg-[var(--wb-panel)] px-2.5 py-2 text-[11px] space-y-1"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--wb-ink)] min-w-0 truncate">
                {isRunning && <Loader2 size={11} className="animate-spin shrink-0 text-[var(--wb-ink-muted)]" />}
                {isDone && <CheckCircle2 size={11} className="shrink-0 text-[var(--wb-ok-ink)]" />}
                {isFailed && <XCircle size={11} className="shrink-0 text-[var(--wb-danger-ink)]" />}
                <span className="truncate">{JOB_LABELS[job.jobKind] || job.jobKind}</span>
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="text-[10px] font-mono text-[var(--wb-ink-subtle)]">
                  {job.progressPct}%
                </span>
                {isRunning ? (
                  <button
                    type="button"
                    className="link-btn link-btn--small text-[10px]"
                    disabled={cancellingId === job.id}
                    onClick={() => void handleCancel(job.id)}
                  >
                    Cancel
                  </button>
                ) : (
                  <button
                    type="button"
                    className="text-[var(--wb-ink-subtle)] hover:text-[var(--wb-ink)]"
                    onClick={() => setDismissedIds((d) => ({ ...d, [job.id]: true }))}
                    aria-label="Dismiss job status"
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>
            <div className="h-1 w-full rounded-full bg-[var(--wb-panel-muted)] overflow-hidden">
              <div
                className={`h-full transition-all duration-300 ${
                  isFailed ? 'bg-[var(--wb-danger-ink)]' : isDone ? 'bg-[var(--wb-ok-ink)]' : 'bg-[var(--wb-ink)]'
                }`}
                style={{ width: `${Math.max(4, Math.min(100, job.progressPct))}%` }}
              />
            </div>
            <div className="text-[10.5px] text-[var(--wb-ink-subtle)] truncate">
              {job.error || job.progressMessage || job.status}
            </div>
          </div>
        );
      })}
    </div>
  );
}

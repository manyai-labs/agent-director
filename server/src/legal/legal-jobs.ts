/**
 * Persistent SQLite Background Queue for Heavy Legal Jobs (`legal-jobs.ts`).
 *
 * Offloads multi-GB disclosure FTS5 indexing, multi-page 300 DPI OCR, bulk Bates stamping,
 * and offline Whisper transcription off HTTP request timeouts while streaming live progress
 * via SSE (`hub.emit`) and enforcing strict single-matter isolation.
 */

import { db, now } from '../db.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { stampMatterExhibitsBates, type BatesPosition } from './bates.js';
import { indexDisclosureMount } from './disclosure-index.js';
import { listMatterDisclosureMounts } from './disclosure-mounts.js';
import { getMatter, getMatterEvidence, resolveMatterFilePath } from './matters.js';
import { transcribeOrAttachMediaExhibit } from './media-transcribe.js';
import { runExhibitOcrPipeline } from './ocr-pipeline.js';

export type LegalJobKind =
  | 'index_disclosure'
  | 'ocr_exhibit'
  | 'bundle_motion_record'
  | 'bates_stamp'
  | 'transcribe_media';

export type LegalJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface LegalJobRecord {
  id: string;
  matterId: string;
  userId: string;
  jobKind: LegalJobKind;
  status: LegalJobStatus;
  progressPct: number;
  progressMessage: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

const cancelledJobIds = new Set<string>();
const runningQueue: string[] = [];
let workerActive = false;

function toJob(row: any): LegalJobRecord {
  let payload: Record<string, unknown> = {};
  let result: Record<string, unknown> | null = null;
  try {
    payload = JSON.parse(row.payload_json || '{}');
  } catch { /* ignore */ }
  try {
    if (row.result_json) result = JSON.parse(row.result_json);
  } catch { /* ignore */ }
  return {
    id: String(row.id),
    matterId: String(row.matter_id),
    userId: String(row.user_id),
    jobKind: row.job_kind as LegalJobKind,
    status: row.status as LegalJobStatus,
    progressPct: Number(row.progress_pct ?? 0),
    progressMessage: String(row.progress_message ?? ''),
    payload,
    result,
    error: row.error ? String(row.error) : null,
    createdAt: Number(row.created_at),
    startedAt: row.started_at ? Number(row.started_at) : null,
    finishedAt: row.finished_at ? Number(row.finished_at) : null,
  };
}

function emitJobUpdate(job: LegalJobRecord): void {
  hub.emit(job.userId, {
    type: 'legal_job',
    matterId: job.matterId,
    jobId: job.id,
    jobKind: job.jobKind,
    status: job.status,
    progressPct: job.progressPct,
    progressMessage: job.progressMessage,
  });
}

function updateJobProgress(jobId: string, pct: number, message: string): void {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  db.prepare('UPDATE legal_jobs SET progress_pct=?, progress_message=? WHERE id=?').run(
    clamped,
    message.slice(0, 300),
    jobId,
  );
  const row = db.prepare('SELECT * FROM legal_jobs WHERE id=?').get(jobId);
  if (row) emitJobUpdate(toJob(row));
}

export function listMatterLegalJobs(userId: string, matterId: string, limit = 25): LegalJobRecord[] {
  const matter = getMatter(userId, matterId);
  if (!matter) return [];
  const rows = db
    .prepare('SELECT * FROM legal_jobs WHERE matter_id=? ORDER BY created_at DESC LIMIT ?')
    .all(matter.id, Math.min(Math.max(1, limit), 100)) as any[];
  return rows.map(toJob);
}

export function getLegalJob(userId: string, matterId: string, jobId: string): LegalJobRecord | null {
  const matter = getMatter(userId, matterId);
  if (!matter) return null;
  const row = db
    .prepare('SELECT * FROM legal_jobs WHERE id=? AND matter_id=?')
    .get(jobId, matter.id) as any;
  return row ? toJob(row) : null;
}

export function cancelLegalJob(userId: string, matterId: string, jobId: string): LegalJobRecord | null {
  const job = getLegalJob(userId, matterId, jobId);
  if (!job) return null;
  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') return job;
  cancelledJobIds.add(job.id);
  if (job.status === 'queued') {
    db.prepare(
      "UPDATE legal_jobs SET status='cancelled', progress_message='Cancelled before start', finished_at=? WHERE id=?",
    ).run(now(), job.id);
    const updated = getLegalJob(userId, matterId, job.id)!;
    emitJobUpdate(updated);
    return updated;
  }
  return job;
}

async function executeJob(job: LegalJobRecord): Promise<void> {
  if (cancelledJobIds.has(job.id)) {
    db.prepare("UPDATE legal_jobs SET status='cancelled', finished_at=? WHERE id=?").run(now(), job.id);
    cancelledJobIds.delete(job.id);
    return;
  }

  db.prepare("UPDATE legal_jobs SET status='running', started_at=?, progress_pct=5, progress_message='Starting…' WHERE id=?")
    .run(now(), job.id);
  const startedRow = db.prepare('SELECT * FROM legal_jobs WHERE id=?').get(job.id);
  if (startedRow) emitJobUpdate(toJob(startedRow));

  const isCancelled = () => cancelledJobIds.has(job.id);

  try {
    let result: Record<string, unknown> = {};

    if (job.jobKind === 'index_disclosure') {
      const mountId = String(job.payload.mountId || '');
      const mounts = listMatterDisclosureMounts(job.userId, job.matterId);
      const mount = mounts.find((m) => m.id === mountId);
      if (!mount) throw new Error('Disclosure mount not found.');
      result = await indexDisclosureMount(job.userId, job.matterId, mount, {
        maxFiles: typeof job.payload.maxFiles === 'number' ? job.payload.maxFiles : 5000,
        onProgress: (pct, msg) => updateJobProgress(job.id, pct, msg),
        isCancelled,
      });
    } else if (job.jobKind === 'ocr_exhibit') {
      const evidenceId = String(job.payload.evidenceId || '');
      const ev = getMatterEvidence(job.matterId, evidenceId);
      if (!ev) throw new Error('Exhibit not found.');
      const res = await runExhibitOcrPipeline({
        matterId: job.matterId,
        evidenceId: ev.id,
        originalAbsPath: resolveMatterFilePath(job.matterId, ev.relPath),
        mimeType: ev.mimeType,
        forceOcr: Boolean(job.payload.forceOcr),
        lang: typeof job.payload.lang === 'string' ? job.payload.lang : undefined,
        maxPages: typeof job.payload.maxPages === 'number' ? job.payload.maxPages : 500,
        onProgress: (pct, msg) => updateJobProgress(job.id, pct, msg),
      });
      result = res as unknown as Record<string, unknown>;
    } else if (job.jobKind === 'bates_stamp') {
      updateJobProgress(job.id, 25, 'Bates-stamping PDF exhibits…');
      const res = await stampMatterExhibitsBates({
        userId: job.userId,
        matterId: job.matterId,
        evidenceIds: Array.isArray(job.payload.evidenceIds) ? job.payload.evidenceIds.map(String) : undefined,
        prefix: typeof job.payload.prefix === 'string' ? job.payload.prefix : undefined,
        startNumber: typeof job.payload.startNumber === 'number' ? job.payload.startNumber : undefined,
        position: (job.payload.position as BatesPosition | undefined) ?? 'bottom-right',
        includeMergedPdf: job.payload.includeMergedPdf !== false,
      });
      result = res as unknown as Record<string, unknown>;
    } else if (job.jobKind === 'transcribe_media') {
      const evidenceId = String(job.payload.evidenceId || '');
      const ev = getMatterEvidence(job.matterId, evidenceId);
      if (!ev) throw new Error('Audio/video exhibit not found.');
      updateJobProgress(job.id, 20, 'Transcribing media offline…');
      const res = await transcribeOrAttachMediaExhibit({
        userId: job.userId,
        matterId: job.matterId,
        evidence: ev,
        language: typeof job.payload.language === 'string' ? job.payload.language : undefined,
        manualTranscript: typeof job.payload.manualTranscript === 'string' ? job.payload.manualTranscript : undefined,
      });
      result = res as unknown as Record<string, unknown>;
    } else {
      throw new Error(`Unsupported job kind: ${job.jobKind}`);
    }

    const finalStatus: LegalJobStatus = isCancelled() ? 'cancelled' : 'completed';
    db.prepare(
      'UPDATE legal_jobs SET status=?, progress_pct=?, progress_message=?, result_json=?, finished_at=? WHERE id=?',
    ).run(
      finalStatus,
      finalStatus === 'completed' ? 100 : job.progressPct,
      finalStatus === 'completed' ? 'Completed' : 'Cancelled',
      JSON.stringify(result),
      now(),
      job.id,
    );
  } catch (err: any) {
    db.prepare(
      "UPDATE legal_jobs SET status='failed', error=?, progress_message=?, finished_at=? WHERE id=?",
    ).run(String(err?.message ?? err).slice(0, 1000), 'Failed', now(), job.id);
  } finally {
    cancelledJobIds.delete(job.id);
    const doneRow = db.prepare('SELECT * FROM legal_jobs WHERE id=?').get(job.id);
    if (doneRow) emitJobUpdate(toJob(doneRow));
  }
}

async function pumpQueue(): Promise<void> {
  if (workerActive) return;
  workerActive = true;
  try {
    while (runningQueue.length > 0) {
      const nextId = runningQueue.shift()!;
      const row = db.prepare('SELECT * FROM legal_jobs WHERE id=?').get(nextId);
      if (!row) continue;
      const job = toJob(row);
      if (job.status !== 'queued') continue;
      await executeJob(job);
    }
  } finally {
    workerActive = false;
  }
}

export function enqueueLegalJob(opts: {
  userId: string;
  matterId: string;
  jobKind: LegalJobKind;
  payload: Record<string, unknown>;
  progressMessage?: string;
}): LegalJobRecord {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  const id = newId('ljob');
  const ts = now();
  db.prepare(
    `INSERT INTO legal_jobs(
       id, matter_id, user_id, job_kind, status, progress_pct, progress_message, payload_json, created_at
     ) VALUES (?,?,?,?,'queued',0,?,?,?)`,
  ).run(
    id,
    matter.id,
    opts.userId,
    opts.jobKind,
    (opts.progressMessage || `Queued ${opts.jobKind.replace(/_/g, ' ')}`).slice(0, 300),
    JSON.stringify(opts.payload ?? {}),
    ts,
  );
  const job = toJob(db.prepare('SELECT * FROM legal_jobs WHERE id=?').get(id));
  emitJobUpdate(job);
  runningQueue.push(job.id);
  queueMicrotask(() => {
    void pumpQueue();
  });
  return job;
}

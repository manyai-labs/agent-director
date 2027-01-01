/**
 * Offline Audio & Video Evidence Transcription Pipeline (`media-transcribe.ts`).
 *
 * Security & Ethics Invariants:
 * - 100% OFFLINE (`strict_local`-safe): invokes ONLY local Whisper CLI binaries (`whisper`,
 *   `faster-whisper`, or `whisper-cli`) if installed — NEVER sends client audio/video to cloud APIs.
 * - Never modifies the immutable `0444` original recording under `evidence/originals/`.
 * - Writes timestamped `[MM:SS]` transcripts into `evidence/ocr/<id>_<base>.txt` (mode `0600`),
 *   automatically feeding Chronology/Timeline, Contradictions, and Hostile Quarantine screening.
 * - Also accepts manual/external verified transcripts when no local Whisper binary is installed.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { db } from '../db.js';
import type { MatterEvidence } from '../types.js';
import { screenHostileEvidence } from './hostile-defense.js';
import {
  ensureMatterDirectories,
  getMatter,
  isRestrictedDiscoveryOrigin,
  recordLegalAudit,
  resolveMatterFilePath,
} from './matters.js';

const execFileAsync = promisify(execFile);

const MEDIA_EXT_RE = /\.(mp3|wav|m4a|ogg|opus|flac|aac|webm|mp4|mov|mkv)$/i;

export function isAudioVideoMediaFile(mimeType: string, filename: string): boolean {
  const mt = (mimeType || '').toLowerCase();
  if (mt.startsWith('audio/') || mt.startsWith('video/')) return true;
  return MEDIA_EXT_RE.test(filename || '');
}

export interface WhisperRuntimeStatus {
  available: boolean;
  binary: string | null;
  kind: 'whisper' | 'whisper-cli' | null;
}

export async function detectLocalWhisper(): Promise<WhisperRuntimeStatus> {
  const rawCandidates: { bin: string; kind: 'whisper' | 'whisper-cli' }[] = [
    { bin: process.env.WHISPER_BIN?.trim() || '', kind: 'whisper' },
    { bin: 'whisper', kind: 'whisper' },
    { bin: 'whisper-cli', kind: 'whisper-cli' },
    { bin: '/usr/local/bin/whisper', kind: 'whisper' },
    { bin: path.join(os.homedir(), '.local/bin/whisper'), kind: 'whisper' },
  ];
  const candidates = rawCandidates.filter((c) => Boolean(c.bin));

  for (const c of candidates) {
    try {
      await execFileAsync(c.bin, ['--help'], { timeout: 3000 });
      return { available: true, binary: c.bin, kind: c.kind };
    } catch {
      /* try next */
    }
  }
  return { available: false, binary: null, kind: null };
}

export interface TranscribeMediaResult {
  ok: boolean;
  evidenceId: string;
  matterId: string;
  engine: 'local_whisper' | 'manual_transcript' | 'unavailable';
  ocrTextRelPath: string | null;
  transcriptChars: number;
  segmentCount: number;
  warning?: string;
}

function srtToTimestampedLines(srt: string): string {
  const blocks = srt.split(/\r?\n\r?\n+/);
  const out: string[] = [];
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) continue;
    const tsIdx = lines.findIndex((l) => /^\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(l));
    if (tsIdx === -1) continue;
    const m = /^(\d{2}):(\d{2}):(\d{2})/.exec(lines[tsIdx]);
    const text = lines.slice(tsIdx + 1).join(' ').replace(/\s+/g, ' ').trim();
    if (!m || !text) continue;
    const totalMins = Number(m[1]) * 60 + Number(m[2]);
    const secs = m[3];
    out.push(`[${String(totalMins).padStart(2, '0')}:${secs}] ${text}`);
  }
  return out.join('\n');
}

function formatTranscriptDocument(opts: {
  filename: string;
  exhibitLabel?: string | null;
  engine: string;
  language?: string;
  rawTranscript: string;
}): string {
  const header = [
    `=== AUDIO / VIDEO EVIDENCE TRANSCRIPT ===`,
    `Exhibit: ${opts.exhibitLabel || path.basename(opts.filename)}`,
    `Source File: ${path.basename(opts.filename)}`,
    `Engine: ${opts.engine}${opts.language ? ` (${opts.language})` : ''}`,
    `Generated: ${new Date().toISOString().slice(0, 19)}Z`,
    `NOTE: Verify exact verbatim testimony against the immutable 0444 audio/video original before filing.`,
    '',
  ];
  return `${header.join('\n')}${opts.rawTranscript.trim()}\n`;
}

export async function transcribeOrAttachMediaExhibit(opts: {
  userId: string;
  matterId: string;
  evidence: MatterEvidence;
  language?: string;
  model?: string;
  manualTranscript?: string;
}): Promise<TranscribeMediaResult> {
  const matter = getMatter(opts.userId, opts.matterId);
  if (!matter) throw new Error('Matter not found.');
  ensureMatterDirectories(matter.id);

  const absOriginal = resolveMatterFilePath(matter.id, opts.evidence.relPath);
  const safeBase = path
    .basename(opts.evidence.relPath)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 90);
  const ocrTextRelPath = `evidence/ocr/${opts.evidence.id}_${safeBase}.txt`;
  const absOut = resolveMatterFilePath(matter.id, ocrTextRelPath);

  let rawTranscript = '';
  let engine: TranscribeMediaResult['engine'] = 'unavailable';

  if (opts.manualTranscript && opts.manualTranscript.trim()) {
    rawTranscript = opts.manualTranscript.trim().slice(0, 2_000_000);
    engine = 'manual_transcript';
  } else {
    const whisper = await detectLocalWhisper();
    if (!whisper.available || !whisper.binary) {
      return {
        ok: false,
        evidenceId: opts.evidence.id,
        matterId: matter.id,
        engine: 'unavailable',
        ocrTextRelPath: null,
        transcriptChars: 0,
        segmentCount: 0,
        warning:
          'Local offline Whisper binary (`whisper` / `whisper-cli`) is not installed on this host. Install local openai-whisper/whisper.cpp or paste a verified transcript to index this recording offline.',
      };
    }

    // Matter-private scratch dir (mode 0700) — never writes privileged audio transcripts into shared /tmp!
    const ocrDir = resolveMatterFilePath(matter.id, 'evidence/ocr');
    await fs.mkdir(ocrDir, { recursive: true, mode: 0o700 });
    const tmpOut = await fs.mkdtemp(path.join(ocrDir, '.tmp-whisper-'));
    try {
      try {
        await fs.chmod(tmpOut, 0o700);
      } catch { /* ignore */ }
      const model = (opts.model || 'base').replace(/[^a-zA-Z0-9._-]/g, '');
      const lang = opts.language ? opts.language.replace(/[^a-zA-Z-]/g, '') : undefined;
      if (whisper.kind === 'whisper') {
        const cliArgs = [
          absOriginal,
          '--model',
          model,
          '--output_format',
          'srt',
          '--output_dir',
          tmpOut,
          ...(lang ? ['--language', lang] : []),
        ];
        await execFileAsync(whisper.binary, cliArgs, { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
        const srtFiles = fsSync.readdirSync(tmpOut).filter((f) => f.endsWith('.srt'));
        const txtFiles = fsSync.readdirSync(tmpOut).filter((f) => f.endsWith('.txt'));
        if (srtFiles.length > 0) {
          const srtRaw = await fs.readFile(path.join(tmpOut, srtFiles[0]), 'utf8');
          rawTranscript = srtToTimestampedLines(srtRaw) || srtRaw;
        } else if (txtFiles.length > 0) {
          rawTranscript = await fs.readFile(path.join(tmpOut, txtFiles[0]), 'utf8');
        } else {
          throw new Error('Local Whisper produced no transcript output.');
        }
      } else {
        const outBase = path.join(tmpOut, 'out');
        const cliArgs = ['-f', absOriginal, '-osrt', '-of', outBase, ...(lang ? ['-l', lang] : [])];
        await execFileAsync(whisper.binary, cliArgs, { timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
        if (fsSync.existsSync(`${outBase}.srt`)) {
          const srtRaw = await fs.readFile(`${outBase}.srt`, 'utf8');
          rawTranscript = srtToTimestampedLines(srtRaw) || srtRaw;
        } else {
          rawTranscript = await fs.readFile(`${outBase}.txt`, 'utf8');
        }
      }
      engine = 'local_whisper';
    } finally {
      await fs.rm(tmpOut, { recursive: true, force: true }).catch(() => {});
    }
  }

  const formatted = formatTranscriptDocument({
    filename: opts.evidence.relPath,
    exhibitLabel: opts.evidence.exhibitLabel,
    engine,
    language: opts.language,
    rawTranscript,
  });

  await fs.writeFile(absOut, formatted, { encoding: 'utf8', mode: 0o600 });
  db.prepare('UPDATE matter_evidence SET ocr_text_path=? WHERE id=? AND matter_id=?').run(
    ocrTextRelPath,
    opts.evidence.id,
    matter.id,
  );

  if (isRestrictedDiscoveryOrigin(opts.evidence.sourceOrigin)) {
    await screenHostileEvidence({
      userId: opts.userId,
      matterId: matter.id,
      evidenceId: opts.evidence.id,
      sourceOrigin: opts.evidence.sourceOrigin,
      rawText: formatted,
    }).catch(() => {});
  }

  const segmentCount = rawTranscript
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean).length;

  recordLegalAudit({
    userId: opts.userId,
    matterId: matter.id,
    actor: 'user',
    action: 'legal:media_transcribed',
    detail: {
      evidenceId: opts.evidence.id,
      engine,
      transcriptChars: formatted.length,
      segmentCount,
    },
  });

  return {
    ok: true,
    evidenceId: opts.evidence.id,
    matterId: matter.id,
    engine,
    ocrTextRelPath,
    transcriptChars: formatted.length,
    segmentCount,
  };
}

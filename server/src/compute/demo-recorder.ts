import { db, now } from '../db.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';
import { redactForSpool, writeRunSpool } from '../runtime/export-spool.js';

/**
 * Phase 3 Moonshot — CDP Demonstration-to-Skill Compiler:
 * Records structured DOM / mouse / keyboard / navigation events + optional voice narration
 * during Tier 2 `Take control` sessions, redacts secrets, compiles a reusable parameterized
 * `SKILL.md` draft, and feeds the demonstration into Chief of Staff's skill library & Ali Memory's
 * pre-redacted NDJSON spool for closed-loop skill evolution.
 */

export interface CdpRecordedEvent {
  at: number;
  kind: 'click' | 'type' | 'key' | 'navigate' | 'scroll' | 'wait' | 'assert' | 'note';
  url?: string;
  selector?: string;
  label?: string;
  text?: string;
  key?: string;
  x?: number;
  y?: number;
  keyframeB64?: string;
}

export interface CdpRecordingRecord {
  id: string;
  botId: string;
  userId: string;
  runId: string | null;
  title: string;
  status: 'recording' | 'stopped' | 'compiled';
  events: CdpRecordedEvent[];
  narration: string;
  compiledSkillName: string | null;
  compiledSkillMd: string | null;
  spoolPath: string | null;
  startedAt: number;
  finishedAt: number | null;
}

const MAX_EVENTS_PER_RECORDING = 250;
const MAX_KEYFRAMES_IN_RECORDING = 12;
const SENSITIVE_FIELD_RE = /(password|passwd|secret|token|otp|cvv|ssn|api[-_]?key|credit[-_]?card)/i;

function slugifySkillName(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44);
  const clean = base || 'browser-workflow';
  return clean.startsWith('ali-') ? clean : `ali-demo-${clean}`;
}

function hydrateRecording(row: any): CdpRecordingRecord {
  let events: CdpRecordedEvent[] = [];
  try {
    const parsed = JSON.parse(row.events_json ?? '[]');
    if (Array.isArray(parsed)) events = parsed;
  } catch { /* empty */ }
  return {
    id: row.id,
    botId: row.bot_id,
    userId: row.user_id,
    runId: row.run_id ?? null,
    title: row.title,
    status: row.status,
    events,
    narration: row.narration ?? '',
    compiledSkillName: row.compiled_skill_name ?? null,
    compiledSkillMd: row.compiled_skill_md ?? null,
    spoolPath: row.spool_path ?? null,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? null,
  };
}

export function startCdpRecording(
  userId: string,
  botId: string,
  opts: { title?: string; runId?: string | null } = {},
): CdpRecordingRecord {
  const id = newId('rec');
  const ts = now();
  const title = (opts.title?.trim() || `Browser Demo ${new Date(ts).toISOString().slice(0, 16)}`).slice(0, 140);
  db.prepare(
    `INSERT INTO cdp_recordings(id,bot_id,user_id,run_id,title,status,events_json,narration,started_at)
     VALUES (?,?,?,?,?,'recording','[]','',?)`,
  ).run(id, botId, userId, opts.runId ?? null, title, ts);
  return getCdpRecording(userId, id)!;
}

export function getCdpRecording(userId: string, recordingId: string): CdpRecordingRecord | null {
  const row = db.prepare('SELECT * FROM cdp_recordings WHERE id=? AND user_id=?').get(recordingId, userId) as any;
  return row ? hydrateRecording(row) : null;
}

export function getActiveCdpRecordingForBot(userId: string, botId: string): CdpRecordingRecord | null {
  const row = db
    .prepare("SELECT * FROM cdp_recordings WHERE user_id=? AND bot_id=? AND status='recording' ORDER BY started_at DESC LIMIT 1")
    .get(userId, botId) as any;
  return row ? hydrateRecording(row) : null;
}

export function listCdpRecordings(userId: string, botId: string): CdpRecordingRecord[] {
  const rows = db
    .prepare('SELECT * FROM cdp_recordings WHERE user_id=? AND bot_id=? ORDER BY started_at DESC LIMIT 30')
    .all(userId, botId) as any[];
  return rows.map(hydrateRecording);
}

const MAX_EVENTS_JSON_BYTES = 4_000_000;

export function appendCdpEvent(
  userId: string,
  recordingId: string,
  ev: Omit<CdpRecordedEvent, 'at'> & { at?: number },
): CdpRecordingRecord | null {
  const rec = getCdpRecording(userId, recordingId);
  if (!rec || rec.status !== 'recording') return null;

  const isSensitiveTarget =
    (ev.selector && SENSITIVE_FIELD_RE.test(ev.selector)) ||
    (ev.label && SENSITIVE_FIELD_RE.test(ev.label));

  let safeText = ev.text !== undefined ? redactForSpool(String(ev.text)).slice(0, 1000) : undefined;
  if (isSensitiveTarget && safeText) {
    safeText = '<USER_SECRET_INPUT>';
  }

  const existingKeyframes = rec.events.filter((e) => e.keyframeB64).length;
  const safeKeyframe =
    ev.keyframeB64 && existingKeyframes < MAX_KEYFRAMES_IN_RECORDING && ev.keyframeB64.length <= 260_000
      ? ev.keyframeB64
      : undefined;

  const cleanEvent: CdpRecordedEvent = {
    at: ev.at ?? now(),
    kind: ev.kind,
    ...(ev.url ? { url: redactForSpool(ev.url).slice(0, 500) } : {}),
    ...(ev.selector ? { selector: ev.selector.slice(0, 300) } : {}),
    ...(ev.label ? { label: redactForSpool(ev.label).slice(0, 180) } : {}),
    ...(safeText !== undefined ? { text: safeText } : {}),
    ...(ev.key ? { key: ev.key.slice(0, 40) } : {}),
    ...(typeof ev.x === 'number' ? { x: Math.round(ev.x) } : {}),
    ...(typeof ev.y === 'number' ? { y: Math.round(ev.y) } : {}),
    ...(safeKeyframe ? { keyframeB64: safeKeyframe } : {}),
  };

  const nextEvents = rec.events.slice();
  const prev = nextEvents[nextEvents.length - 1];
  if (
    prev &&
    prev.kind === 'type' &&
    cleanEvent.kind === 'type' &&
    !cleanEvent.keyframeB64 &&
    prev.selector === cleanEvent.selector &&
    prev.text !== '<USER_SECRET_INPUT>' &&
    cleanEvent.text !== '<USER_SECRET_INPUT>'
  ) {
    nextEvents[nextEvents.length - 1] = {
      ...prev,
      at: cleanEvent.at,
      text: `${prev.text ?? ''}${cleanEvent.text ?? ''}`.slice(0, 4000),
    };
  } else {
    if (nextEvents.length >= MAX_EVENTS_PER_RECORDING) return rec;
    nextEvents.push(cleanEvent);
  }

  const serialized = JSON.stringify(nextEvents);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_EVENTS_JSON_BYTES) return rec;
  db.prepare('UPDATE cdp_recordings SET events_json=? WHERE id=? AND user_id=?')
    .run(serialized, recordingId, userId);
  return { ...rec, events: nextEvents };
}

export function stopCdpRecording(
  userId: string,
  recordingId: string,
  narration?: string,
): CdpRecordingRecord | null {
  const rec = getCdpRecording(userId, recordingId);
  if (!rec) return null;
  const cleanNarration = narration !== undefined ? redactForSpool(narration).slice(0, 8000) : rec.narration;
  const finishedAt = now();
  db.prepare("UPDATE cdp_recordings SET status='stopped', narration=?, finished_at=? WHERE id=? AND user_id=?")
    .run(cleanNarration, finishedAt, recordingId, userId);
  return getCdpRecording(userId, recordingId);
}

/** Merge consecutive single-character `type` events on the same selector into one readable step. */
function coalesceEvents(events: CdpRecordedEvent[]): CdpRecordedEvent[] {
  const out: CdpRecordedEvent[] = [];
  for (const ev of events) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.kind === 'type' &&
      ev.kind === 'type' &&
      prev.selector === ev.selector &&
      prev.text !== '<USER_SECRET_INPUT>' &&
      ev.text !== '<USER_SECRET_INPUT>'
    ) {
      prev.text = `${prev.text ?? ''}${ev.text ?? ''}`;
      continue;
    }
    out.push({ ...ev });
  }
  return out;
}

export function renderCompiledSkillMarkdown(rec: CdpRecordingRecord, skillName: string): string {
  const merged = coalesceEvents(rec.events);
  const urls = [...new Set(merged.map((e) => e.url).filter(Boolean) as string[])];
  const primaryUrl = urls[0] ?? 'target web application';

  const stepLines = merged.map((ev, idx) => {
    const n = idx + 1;
    switch (ev.kind) {
      case 'navigate':
        return `${n}. Navigate to \`${ev.url ?? primaryUrl}\` and wait for the page to finish loading.`;
      case 'click': {
        const target = ev.selector
          ? `\`${ev.selector}\`${ev.label ? ` ("${ev.label}")` : ''}`
          : ev.label
            ? `"${ev.label}"`
            : `coordinates (${ev.x ?? 0}, ${ev.y ?? 0})`;
        return `${n}. Click ${target}.`;
      }
      case 'type': {
        const target = ev.selector ? `\`${ev.selector}\`` : ev.label ? `"${ev.label}"` : 'the active input';
        const val = ev.text === '<USER_SECRET_INPUT>'
          ? 'the required credential (ask the user or use an approved secret — never hardcode)'
          : `\`${ev.text ?? ''}\``;
        return `${n}. Enter ${val} into ${target}.`;
      }
      case 'key':
        return `${n}. Press \`${ev.key ?? 'Enter'}\`.`;
      case 'scroll':
        return `${n}. Scroll the viewport to bring the next target section into view.`;
      case 'assert':
        return `${n}. Verify that ${ev.label || ev.selector || 'the expected state'} is visible on screen.`;
      case 'wait':
        return `${n}. Wait for the UI transition or network response to settle.`;
      case 'note':
        return `${n}. Operator note: ${ev.text ?? ev.label ?? ''}`;
    }
  });

  if (!stepLines.length) {
    stepLines.push('1. Open the target web workflow in Tier 2 browser mode and verify page readiness.');
  }

  const narrationSection = rec.narration.trim()
    ? `\n## Operator Narration\n\n> ${rec.narration.trim().replace(/\n+/g, '\n> ')}\n`
    : '';

  const desc = `Demonstrated browser workflow for "${rec.title}" (${merged.length} recorded step${merged.length === 1 ? '' : 's'}).`;

  return [
    '---',
    `name: ${skillName}`,
    `description: ${desc}`,
    'source: bothq-cdp-demonstration',
    `recorded_at: ${new Date(rec.startedAt).toISOString()}`,
    '---',
    '',
    `# ${rec.title}`,
    '',
    '## When to Use',
    `- Use this skill when asked to repeat the "${rec.title}" browser workflow${urls.length ? ` on ${primaryUrl}` : ''}.`,
    '- Do not execute destructive clicks (delete, purchase, send, submit) without checking PolicyBroker approval.',
    narrationSection.trimEnd(),
    '## Demonstrated Procedure',
    ...stepLines,
    '',
    '## Verification Checks',
    `- Confirm the final page URL and visual state match the expected completion criteria (${urls.length ? urls[urls.length - 1] : 'target screen'}).`,
    '- Capture a post-action screenshot for DVR Turn Replay before summarizing to the user.',
    '',
  ]
    .filter((line, i, arr) => !(line === '' && arr[i - 1] === ''))
    .join('\n');
}

export function compileCdpRecording(
  userId: string,
  recordingId: string,
  opts: {
    skillName?: string;
    narration?: string;
    saveToBot?: boolean;
    exportToSpool?: boolean;
  } = {},
): { recording: CdpRecordingRecord; skillName: string; markdown: string; savedSkillId?: string; spoolPath?: string | null } | null {
  let rec = getCdpRecording(userId, recordingId);
  if (!rec) return null;
  if (rec.status === 'recording' || opts.narration !== undefined) {
    rec = stopCdpRecording(userId, recordingId, opts.narration) ?? rec;
  }

  const skillName = opts.skillName?.trim()
    ? slugifySkillName(opts.skillName.trim())
    : slugifySkillName(rec.title);
  const markdown = renderCompiledSkillMarkdown(rec, skillName);

  let savedSkillId: string | undefined;
  if (opts.saveToBot !== false) {
    const existing = db
      .prepare('SELECT id FROM skills WHERE bot_id=? AND lower(name)=lower(?)')
      .get(rec.botId, skillName) as { id: string } | undefined;
    if (existing) {
      db.prepare("UPDATE skills SET description=?, body=?, version=COALESCE(version,1)+1, source='demo', updated_at=? WHERE id=?")
        .run(`Compiled from CDP demonstration "${rec.title}"`, markdown, now(), existing.id);
      savedSkillId = existing.id;
    } else {
      savedSkillId = newId('skl');
      db.prepare(
        "INSERT INTO skills(id,bot_id,name,description,body,version,source,created_at,updated_at) VALUES (?,?,?,?,?,1,'demo',?,?)",
      ).run(savedSkillId, rec.botId, skillName, `Compiled from CDP demonstration "${rec.title}"`, markdown, now(), now());
    }
    hub.emit(userId, { type: 'skills', botId: rec.botId });
  }

  let spoolPath: string | null = null;
  if (opts.exportToSpool !== false) {
    spoolPath = writeRunSpool({
      run_id: `demo_${rec.id}`,
      bot_id: rec.botId,
      trigger_kind: 'user',
      status: 'completed',
      served_provider: 'cdp-demo-compiler',
      served_model: null,
      started_at: rec.startedAt,
      finished_at: rec.finishedAt ?? now(),
      turns: [
        { role: 'user', text: `Demonstrated browser workflow "${rec.title}". ${rec.narration}`.trim() },
        { role: 'assistant', text: markdown },
      ],
      tool_failures: 0,
      retries: 0,
      take_control_interventions: 1,
      draft_card_edits: 0,
      approval_denials: 0,
      used_skills: [skillName],
    });
  }

  db.prepare(
    `UPDATE cdp_recordings
     SET status='compiled', compiled_skill_name=?, compiled_skill_md=?, spool_path=?, finished_at=COALESCE(finished_at,?)
     WHERE id=? AND user_id=?`,
  ).run(skillName, markdown, spoolPath, now(), recordingId, userId);

  const updated = getCdpRecording(userId, recordingId)!;
  return { recording: updated, skillName, markdown, savedSkillId, spoolPath };
}

export function deleteCdpRecording(userId: string, recordingId: string): boolean {
  return db.prepare('DELETE FROM cdp_recordings WHERE id=? AND user_id=?').run(recordingId, userId).changes > 0;
}

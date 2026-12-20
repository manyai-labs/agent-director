import { db, now } from './db.js';
import { memoryProviderFor } from './memory/ali-memory.js';

/**
 * Proactive check-ins for the primary bot.
 * The user (or the bot, via the set_checkins tool) picks local times; at each time the
 * primary bot gets a [check-in] turn and either sends ONE concise message or stays silent.
 */

let enqueueFn: ((botId: string, t: any) => void) | null = null;

export function initProactive(enqueue: (botId: string, t: any) => void) {
  enqueueFn = enqueue;
  setInterval(tick, 60_000).unref();
  console.log(`[proactive] ${(db.prepare('SELECT COUNT(*) n FROM proactivity WHERE enabled=1').get() as any).n} user(s) with check-ins`);
}

export function getCheckins(userId: string) {
  const r = db.prepare('SELECT * FROM proactivity WHERE user_id=?').get(userId) as any;
  return r
    ? { enabled: !!r.enabled, times: JSON.parse(r.times) as string[], timezone: r.timezone, configured: true }
    : { enabled: false, times: ['09:00', '16:30'], timezone: 'UTC', configured: false };
}

export function setCheckins(userId: string, p: { enabled?: boolean; times?: string[]; timezone?: string }) {
  const cur = getCheckins(userId);
  const times = (p.times ?? cur.times).filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)).slice(0, 6);
  const tz = p.timezone ?? cur.timezone;
  new Intl.DateTimeFormat('en-US', { timeZone: tz }); // throws on a bad zone
  db.prepare(`INSERT INTO proactivity(user_id,enabled,times,timezone,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled, times=excluded.times, timezone=excluded.timezone, updated_at=excluded.updated_at`)
    .run(userId, (p.enabled ?? cur.enabled) ? 1 : 0, JSON.stringify(times), tz, now());
  return getCheckins(userId);
}

/** Record whether the last check-in produced a message (used to back off when the bot keeps staying silent). */
export function noteCheckinOutcome(userId: string, sentMessage: boolean) {
  db.prepare('UPDATE proactivity SET silent_streak = CASE WHEN ? THEN 0 ELSE silent_streak + 1 END WHERE user_id=?').run(sentMessage ? 1 : 0, userId);
}

function localParts(tz: string, date = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

/** Signed elapsed minutes from `from` (HH:MM) to `to` (HH:MM), handling midnight wrap-around cleanly. */
export function minutesBetween(from: string, to: string): number {
  const [fh, fm] = from.split(':').map(Number);
  const [th, tm] = to.split(':').map(Number);
  let diff = th * 60 + tm - (fh * 60 + fm);
  if (diff < -720) diff += 1440;
  else if (diff > 720) diff -= 1440;
  return diff;
}

function tick() {
  if (!enqueueFn) return;
  const rows = db.prepare('SELECT * FROM proactivity WHERE enabled=1').all() as any[];
  for (const r of rows) {
    try {
      const { date, hm } = localParts(r.timezone);
      const times: string[] = JSON.parse(r.times);
      const slot = times.find((t) => {
        const diff = minutesBetween(t, hm);
        return diff >= 0 && diff < 5;
      });
      if (!slot) continue;
      // When a late-night slot (e.g. 23:58) triggers just after midnight (00:01), anchor the dedup
      // key to yesterday's calendar date so it cannot fire twice.
      const wrapped = slot > hm;
      const anchorDate = wrapped ? localParts(r.timezone, new Date(Date.now() - 12 * 3600_000)).date : date;
      const key = `${anchorDate} ${slot}`;
      if (r.last_fired === key) continue;
      db.prepare('UPDATE proactivity SET last_fired=? WHERE user_id=?').run(key, r.user_id);
      fireCheckin(r.user_id, r.silent_streak);
    } catch (e) {
      console.warn('[proactive] tick failed for', r.user_id, (e as Error).message);
    }
  }
}

export function fireCheckin(userId: string, silentStreak = 0, force = false) {
  void fireCheckinAsync(userId, silentStreak, force);
}

async function fireCheckinAsync(userId: string, silentStreak = 0, force = false) {
  const primary = db
    .prepare("SELECT id FROM bots WHERE user_id=? AND is_primary=1 AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0")
    .get(userId) as any;
  if (!primary || !enqueueFn) return;
  // Don't interrupt an active conversation.
  const lastUser = db.prepare("SELECT MAX(created_at) t FROM rows WHERE bot_id IN (SELECT id FROM bots WHERE user_id=?) AND kind='message' AND json_extract(body,'$.role')='user'").get(userId) as any;
  if (!force && lastUser?.t && now() - lastUser.t < 20 * 60_000) return;

  const needsInput = db.prepare("SELECT b.name, t.title FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? AND t.state='needs_input' LIMIT 10").all(userId) as any[];
  const since = now() - 12 * 3600_000;
  const routineRuns = db.prepare("SELECT b.name bot, r.name FROM routines r JOIN bots b ON b.id=r.bot_id WHERE b.user_id=? AND r.last_run_at > ?").all(userId, since) as any[];
  const pendingApprovals = db.prepare("SELECT b.name bot, a.tool FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE b.user_id=? AND a.status='pending'").all(userId) as any[];
  const otherBots = db
    .prepare("SELECT name, label FROM bots WHERE user_id=? AND is_primary=0 AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0")
    .all(userId) as any[];

  let morningDigestNote = '';
  try {
    const user = db.prepare('SELECT id, email FROM users WHERE id=?').get(userId) as any;
    const mem = memoryProviderFor(user);
    if (mem.id === 'ali-memory') {
      const inbox = await mem.studioInbox(undefined, 10);
      if (inbox.available && inbox.morningDigest) {
        const digestText = typeof inbox.morningDigest === 'string'
          ? inbox.morningDigest
          : String(inbox.morningDigest.summary ?? inbox.morningDigest.rendered ?? JSON.stringify(inbox.morningDigest)).slice(0, 800);
        morningDigestNote = `Ali Memory Morning Digest: ${digestText}`;
      } else if (inbox.available && inbox.counts.total > 0) {
        morningDigestNote = `Ali Memory Studio Inbox has ${inbox.counts.total} item(s) waiting for review (${inbox.counts.beliefs} beliefs, ${inbox.counts.contradictions} contradictions, ${inbox.counts.skillDrafts} skill drafts).`;
      }
    }
  } catch { /* non-blocking */ }

  const context = [
    needsInput.length ? `Tasks waiting on the user: ${needsInput.map((t) => `${t.title} (${t.name})`).join('; ')}` : 'No tasks waiting on the user.',
    pendingApprovals.length ? `Pending approvals: ${pendingApprovals.map((a) => `${a.bot}: ${a.tool}`).join('; ')}` : 'No pending approvals.',
    routineRuns.length ? `Routines that ran in the last 12h: ${routineRuns.map((r) => `${r.name} (${r.bot})`).join('; ')}` : 'No routines ran in the last 12h.',
    morningDigestNote,
    otherBots.length ? `Team: ${otherBots.map((b) => `${b.name}${b.label ? ` (${b.label})` : ''}`).join(', ')}` : '',
  ].filter(Boolean).join('\n');

  enqueueFn(primary.id, {
    type: 'system',
    text:
      `[check-in] Scheduled proactive check-in. Look at what's going on (use connected apps like calendar or email if useful, read your memories, check on other Bots if needed). ` +
      `If there is something genuinely useful to tell the user (a decision they owe, something that changed, today's schedule, a finished result), send ONE short message. ` +
      `If not, call stay_silent and send nothing.${silentStreak >= 3 ? ' You have stayed silent several times in a row; that is fine.' : ''}\n${context}`,
  });
}

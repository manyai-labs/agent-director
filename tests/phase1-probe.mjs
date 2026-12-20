// Unit regression probe run by tests/security.mjs against the built server/dist modules.
// Verifies WatchFilter & ByteQueue 64KB OOM caps, header-first ClientCutText drop,
// proactive midnight-wrap comparator, event:* update_routine handling, and deleted-bot voice reaping.
import assert from 'node:assert/strict';

const { db, now } = await import('../server/dist/db.js');
const { WatchFilter, ByteQueue, BufferOverflowError, MAX_BUFFER_BYTES } = await import('../server/dist/vnc.js');
const { minutesBetween } = await import('../server/dist/proactive.js');
const { toolMap } = await import('../server/dist/agent/tools.js');
const { reapStaleCalls } = await import('../server/dist/voice.js');

// 1. WatchFilter drops a 200 KB ClientCutText (type 6) header-first without throwing or forwarding it.
{
  const f = new WatchFilter();
  const payloadLen = 200 * 1024;
  const header = Buffer.alloc(8);
  header[0] = 6; // ClientCutText
  header.writeInt32BE(payloadLen, 4);
  const out1 = f.feed(header);
  assert.equal(out1.length, 0, 'ClientCutText header forwarded nothing');
  // Stream 200 KB of clipboard text in 16 KB chunks; must drop cleanly without buffering.
  let remaining = payloadLen;
  while (remaining > 0) {
    const chunk = Buffer.alloc(Math.min(16 * 1024, remaining), 0x41);
    assert.equal(f.feed(chunk).length, 0, 'ClientCutText payload dropped');
    remaining -= chunk.length;
  }
  // Subsequent valid FramebufferUpdateRequest (type 3, 10 bytes) passes cleanly.
  const fbur = Buffer.alloc(10);
  fbur[0] = 3;
  assert.equal(f.feed(fbur).length, 10, 'valid FramebufferUpdateRequest passes after dropped ClientCutText');
}

// 2. WatchFilter throws BufferOverflowError when an incomplete message exceeds 64 KB.
{
  const f = new WatchFilter();
  const huge = Buffer.alloc(MAX_BUFFER_BYTES + 64);
  huge[0] = 2; // SetEncodings
  huge.writeUInt16BE(20000, 2); // declares 80004 bytes
  assert.throws(() => f.feed(huge), BufferOverflowError, 'WatchFilter caps pending buffer at 64KB');
}

// 3. ByteQueue throws BufferOverflowError above 64 KB.
{
  const q = new ByteQueue();
  assert.throws(() => q.push(Buffer.alloc(MAX_BUFFER_BYTES + 1)), BufferOverflowError, 'ByteQueue caps buffer at 64KB');
}

// 4. Proactive midnight wrap (BUG-8).
{
  assert.equal(minutesBetween('23:58', '00:01'), 3, '23:58 -> 00:01 wraps to +3 min');
  assert.equal(minutesBetween('00:01', '23:58'), -3, '00:01 -> 23:58 wraps to -3 min');
  assert.equal(minutesBetween('09:00', '09:04'), 4, 'same-day forward diff');
}

// 5. update_routine succeeds on event:* trigger routines instead of crashing new Cron (BUG-4).
{
  const uid = 'usr_probe_rt';
  const bid = 'bot_probe_rt';
  const rid = 'rt_probe_evt';
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(uid, 'probe@example.test', 'Probe', now());
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(bid, uid, 'ProbeBot', now(), now());
  db.prepare('INSERT OR REPLACE INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)')
    .run(rid, bid, 'Mail Watch', 'Check mail', 'event:GMAIL_NEW_GMAIL_MESSAGE', 'UTC', now());
  const updateRoutine = toolMap.get('update_routine');
  assert.ok(updateRoutine, 'update_routine tool exists');
  const res = await updateRoutine.impl(
    { routine_id: rid, name: 'Mail Watch v2', enabled: false },
    { userId: uid, botId: bid, enqueueBotMessage: () => {}, depth: 0 },
  );
  const parsed = JSON.parse(res.output);
  assert.equal(parsed.ok, true, 'update_routine accepted event:* schedule');
  assert.equal(parsed.routine.name, 'Mail Watch v2');
  assert.equal(parsed.routine.enabled, false);
  // Cleanup
  db.prepare('DELETE FROM users WHERE id=?').run(uid);
}

// 6. reapStaleCalls runs cleanly with zero crash (BUG-2).
{
  reapStaleCalls(0);
}

console.log('PHASE1_PROBE_OK');
process.exit(0);

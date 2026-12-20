import fs from 'node:fs';
import type { IncomingMessage, Server } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { db } from './db.js';
import { env } from './env.js';
import { isSameOriginRequest, userFromCookieHeader } from './lib/auth.js';
import { vncAuthResponse } from './lib/des.js';
import { activeComputeProvider } from './compute/index.js';
import { connectDockerVncSocket, dockerVncSocketFor } from './compute/docker.js';
import { viewerClosed, viewerOpened } from './idle.js';
import { getBotRow } from './store.js';
import { noteControlHandback, noteControlTaken } from './runtime/run-engine.js';

/**
 * VNC relay: browser <-> our server <-> Tier 3 Rootless Docker VNC Unix socket.
 * The server performs the RFB handshake upstream with the container's per-launch VNC password
 * (which never reaches the browser or `shelluser`), then offers the browser
 * an unauthenticated RFB session. In "watch" mode, client input messages
 * (KeyEvent, PointerEvent, ClientCutText) are dropped server-side.
 */

export const MAX_BUFFER_BYTES = 64 * 1024;
export const MAX_WS_PAYLOAD_BYTES = 256 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;

export class BufferOverflowError extends Error {
  constructor(msg = 'VNC buffer limit exceeded') {
    super(msg);
  }
}

export class ByteQueue {
  private buf = Buffer.alloc(0);
  private waiters: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void }[] = [];
  private closed: Error | null = null;
  constructor(private readonly maxBytes = MAX_BUFFER_BYTES) {}
  push(b: Buffer) {
    if (this.closed) return;
    if (this.buf.length + b.length > this.maxBytes) {
      const err = new BufferOverflowError('VNC pre-handshake buffer limit exceeded');
      this.close(err);
      throw err;
    }
    this.buf = Buffer.concat([this.buf, b]);
    this.drain();
  }
  close(e: Error) {
    if (this.closed) return;
    this.closed = e;
    this.buf = Buffer.alloc(0);
    for (const w of this.waiters) w.reject(e);
    this.waiters = [];
  }
  read(n: number): Promise<Buffer> {
    if (n < 0 || n > this.maxBytes) return Promise.reject(new BufferOverflowError(`Invalid RFB read length: ${n}`));
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(this.closed);
      this.waiters.push({ n, resolve, reject });
      this.drain();
    });
  }
  takeAll(): Buffer { const b = this.buf; this.buf = Buffer.alloc(0); return b; }
  private drain() {
    while (this.waiters.length && this.buf.length >= this.waiters[0].n) {
      const w = this.waiters.shift()!;
      const out = this.buf.subarray(0, w.n);
      this.buf = this.buf.subarray(w.n);
      w.resolve(Buffer.from(out));
    }
  }
}

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function upstreamHandshake(q: ByteQueue, send: (b: Buffer) => void, password: string): Promise<Buffer> {
  await q.read(12); // server ProtocolVersion
  send(Buffer.from('RFB 003.008\n'));
  const n = (await q.read(1))[0];
  if (n === 0) {
    const len = (await q.read(4)).readUInt32BE();
    throw new Error(`VNC refused: ${(await q.read(len)).toString()}`);
  }
  const types = [...(await q.read(n))];
  const choice = types.includes(2) ? 2 : types.includes(1) ? 1 : -1;
  if (choice < 0) throw new Error(`Unsupported VNC security types: ${types.join(',')}`);
  send(Buffer.from([choice]));
  if (choice === 2) {
    const challenge = await q.read(16);
    send(vncAuthResponse(password, challenge));
  }
  const result = (await q.read(4)).readUInt32BE();
  if (result !== 0) {
    let reason = '';
    try { const len = (await q.read(4)).readUInt32BE(); reason = (await q.read(len)).toString(); } catch { /* none */ }
    throw new Error(`VNC auth failed ${reason}`);
  }
  send(Buffer.from([1])); // ClientInit: shared
  const head = await q.read(24); // w,h,pixfmt(16),nameLen
  const nameLen = head.readUInt32BE(20);
  const name = await q.read(nameLen);
  return Buffer.concat([head, name]);
}

async function browserHandshake(q: ByteQueue, send: (b: Buffer) => void, serverInit: Buffer) {
  send(Buffer.from('RFB 003.008\n'));
  await q.read(12);
  send(Buffer.from([1, 1])); // one security type: None
  await q.read(1);
  send(u32(0)); // SecurityResult OK
  await q.read(1); // ClientInit
  send(serverInit);
}

/**
 * Filters a client->server RFB stream, dropping input events (KeyEvent, PointerEvent, ClientCutText).
 * Caps buffered bytes at 64 KB (fail-closed) and skips ClientCutText payloads header-first without
 * buffering payload bytes into memory.
 */
export class WatchFilter {
  private pending = Buffer.alloc(0);
  private skipBytes = 0;
  constructor(private readonly maxBytes = MAX_BUFFER_BYTES) {}

  feed(chunk: Buffer): Buffer {
    let input = chunk;
    // Drain any skipped ClientCutText payload bytes without buffering them.
    if (this.skipBytes > 0) {
      if (input.length <= this.skipBytes) {
        this.skipBytes -= input.length;
        return Buffer.alloc(0);
      }
      input = input.subarray(this.skipBytes);
      this.skipBytes = 0;
    }

    if (this.pending.length + input.length > this.maxBytes) {
      this.pending = Buffer.alloc(0);
      throw new BufferOverflowError('WatchFilter buffer limit exceeded');
    }
    this.pending = this.pending.length ? Buffer.concat([this.pending, input]) : input;
    const out: Buffer[] = [];
    for (;;) {
      const b = this.pending;
      if (!b.length) break;
      const t = b[0];
      // Drop ClientCutText (type 6) header-first so giant clipboard payloads never accumulate in RAM.
      if (t === 6) {
        if (b.length < 8) break;
        const payloadLen = Math.abs(b.readInt32BE(4));
        const availablePayload = b.length - 8;
        if (availablePayload >= payloadLen) {
          this.pending = b.subarray(8 + payloadLen);
          continue;
        }
        this.skipBytes = payloadLen - availablePayload;
        this.pending = Buffer.alloc(0);
        break;
      }
      const len = msgLength(b);
      if (len === -1) { this.pending = Buffer.alloc(0); break; } // unknown: fail closed
      if (len > this.maxBytes) {
        this.pending = Buffer.alloc(0);
        throw new BufferOverflowError('WatchFilter frame exceeds buffer limit');
      }
      if (len === 0 || b.length < len) break; // need more bytes
      const msg = b.subarray(0, len);
      if (t !== 4 && t !== 5 && t !== 6) out.push(Buffer.from(msg));
      this.pending = b.subarray(len);
    }
    return Buffer.concat(out);
  }
}

/** Length of the client message at the head of `b`, 0 if more bytes are needed to know, -1 if unknown. */
function msgLength(b: Buffer): number {
  const t = b[0];
  switch (t) {
    case 0: return 20; // SetPixelFormat
    case 2: return b.length < 4 ? 0 : 4 + 4 * b.readUInt16BE(2); // SetEncodings
    case 3: return 10; // FramebufferUpdateRequest
    case 4: return 8; // KeyEvent
    case 5: return 6; // PointerEvent
    case 6: return b.length < 8 ? 0 : 8 + Math.abs(b.readInt32BE(4)); // ClientCutText (+extended)
    case 150: return 10; // EnableContinuousUpdates
    case 248: return b.length < 9 ? 0 : 9 + b[8]; // ClientFence
    case 251: return b.length < 8 ? 0 : 8 + 16 * b[6]; // SetDesktopSize
    default: return -1;
  }
}

/** Control-lock arbitration: only one WebSocket per bot may hold `control` mode at a time. */
const activeControllers = new Map<string, WebSocket>();
const activeVncWatchers = new Map<string, number>();
const MAX_VNC_WATCHERS_PER_BOT = 6;

export function attachVncRelay(server: Server) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
    handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : false),
  });

  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const m = url.pathname.match(/^\/api\/bots\/([^/]+)\/screen$/);
    if (!m) return; // not ours
    // A page on another site must not be able to open (and in control mode, drive) a bot's screen
    // with the user's cookie: browsers send Origin on every WebSocket handshake.
    const header = (h: string | string[] | undefined) => (Array.isArray(h) ? h[0] : h);
    if (!isSameOriginRequest(header(req.headers.origin), header(req.headers['sec-fetch-site']))) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const user = userFromCookieHeader(req.headers.cookie);
    const bot = user ? (db.prepare('SELECT * FROM bots WHERE id=? AND user_id=?').get(m[1], user.id) as any) : null;
    if (!user || !bot) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    if (bot.kind === 'room') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    const mode = url.searchParams.get('mode') === 'control' ? 'control' : 'watch';
    if (mode === 'control') {
      const existing = activeControllers.get(bot.id);
      if (existing && existing.readyState === WebSocket.OPEN) {
        socket.write('HTTP/1.1 409 Conflict\r\n\r\n');
        socket.destroy();
        return;
      }
    } else if ((activeVncWatchers.get(bot.id) ?? 0) >= MAX_VNC_WATCHERS_PER_BOT) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => relay(client, user.id, bot.id, mode));
  });
}

async function relay(client: WebSocket, userId: string, botId: string, mode: 'watch' | 'control') {
  if (mode === 'control') {
    activeControllers.set(botId, client);
    noteControlTaken(botId);
  } else {
    activeVncWatchers.set(botId, (activeVncWatchers.get(botId) ?? 0) + 1);
  }
  const fromClient = new ByteQueue();
  const fromUp = new ByteQueue();
  let upstreamSock: net.Socket | null = null;
  let piping = false;
  const filter = new WatchFilter();
  const closeAll = (code = 1000, reason = '') => {
    if (activeControllers.get(botId) === client) {
      activeControllers.delete(botId);
      noteControlHandback(botId);
    }
    try { client.close(code, reason.slice(0, 120)); } catch { /* */ }
    try { upstreamSock?.destroy(); } catch { /* */ }
  };

  const sendToUpstream = (buf: Buffer) => {
    if (upstreamSock && !upstreamSock.destroyed) upstreamSock.write(buf);
  };

  client.on('message', (data: Buffer) => {
    try {
      const buf = Buffer.from(data);
      if (!piping) {
        fromClient.push(buf);
        return;
      }
      const fwd = mode === 'watch' ? filter.feed(buf) : buf;
      if (fwd.length) sendToUpstream(fwd);
    } catch (e: any) {
      closeAll(1009, String(e?.message ?? 'frame error'));
    }
  });
  let vncCleaned = false;
  client.on('close', () => {
    if (vncCleaned) return;
    vncCleaned = true;
    if (mode === 'control') {
      if (activeControllers.get(botId) === client) {
        activeControllers.delete(botId);
        noteControlHandback(botId);
      }
    } else {
      const rem = (activeVncWatchers.get(botId) ?? 1) - 1;
      if (rem <= 0) activeVncWatchers.delete(botId);
      else activeVncWatchers.set(botId, rem);
    }
    viewerClosed(userId, botId);
    fromClient.close(new Error('client closed'));
    try { upstreamSock?.destroy(); } catch { /* */ }
  });
  viewerOpened(userId, botId);

  try {
    const bot = getBotRow(botId);
    const botTier = (bot?.compute_tier || 'headless') as 'headless' | 'browser' | 'desktop';
    // Tier 3 Rootless Docker VNC Unix socket (auto-wakes sleeping Tier 3 sandbox ONLY when bot is configured for Tier 3 desktop)
    let dockerSock = env.computeProvider === 'docker' && botTier === 'desktop' ? dockerVncSocketFor(botId) : null;
    if (!dockerSock && env.computeProvider === 'docker') {
      if (botTier !== 'desktop') {
        throw new Error(`Tier 3 VNC desktop is only available when the bot compute tier is "desktop" (current tier: "${botTier}").`);
      }
      const compute = activeComputeProvider();
      if (compute?.id === 'docker') {
        await compute.acquire(botId, userId, 'desktop');
        dockerSock = dockerVncSocketFor(botId);
      }
    }
    if (client.readyState !== WebSocket.OPEN) {
      return;
    }
    if (!dockerSock) {
      throw new Error('Tier 3 Docker VNC desktop is not configured or running for this bot.');
    }

    let vncPassword = '';
    try {
      vncPassword = fs.readFileSync(path.join(path.dirname(dockerSock), '.vnc-secret'), 'utf8').trim();
    } catch { /* fallback to empty password if secret file absent */ }

    upstreamSock = connectDockerVncSocket(dockerSock);
    upstreamSock.on('data', (data: Buffer) => {
      try {
        if (!piping) return fromUp.push(Buffer.from(data));
        if (client.readyState === WebSocket.OPEN) client.send(data);
      } catch (e: any) {
        closeAll(1011, String(e?.message ?? 'upstream overflow'));
      }
    });
    upstreamSock.on('close', () => { fromUp.close(new Error('upstream closed')); closeAll(1000, 'upstream closed'); });
    upstreamSock.on('error', (e) => { fromUp.close(e as Error); closeAll(1011, String(e)); });
    await withTimeout(
      new Promise<void>((res, rej) => { upstreamSock!.once('connect', () => res()); upstreamSock!.once('error', rej); }),
      HANDSHAKE_TIMEOUT_MS,
      'VNC local socket connect',
    );
    const serverInit = await withTimeout(upstreamHandshake(fromUp, (b) => sendToUpstream(b), vncPassword), HANDSHAKE_TIMEOUT_MS, 'VNC upstream handshake');
    await withTimeout(browserHandshake(fromClient, (b) => client.send(b), serverInit), HANDSHAKE_TIMEOUT_MS, 'VNC browser handshake');
    piping = true;
    const leftoverUp = fromUp.takeAll();
    if (leftoverUp.length) client.send(leftoverUp);
    const leftoverClient = fromClient.takeAll();
    if (leftoverClient.length) {
      const fwd = mode === 'watch' ? filter.feed(leftoverClient) : leftoverClient;
      if (fwd.length) sendToUpstream(fwd);
    }
  } catch (e: any) {
    console.warn('[vnc] relay failed', e?.message ?? e);
    closeAll(1011, String(e?.message ?? e));
  }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { newId } from '../lib/ids.js';
import { decryptSecret, encryptSecret, maskSecret, ssrfSafeFetch, validateExternalUrl } from '../lib/vault.js';
import { resolveApprovalCas } from '../runtime/run-engine.js';

/**
 * Phase 3 Moonshot — Out-of-Band Push Notifications with Signed-POST Confirmation:
 * - Encrypted storage for Slack, Telegram, Generic Webhook, and Web Push channels
 * - SSRF-guarded webhook dispatch (`ssrfSafeFetch`)
 * - Single-use SHA-256-hashed signed action links (`GET /approve/:token` NEVER mutates state;
 *   renders a CSP-nonce HTML confirmation page submitting `POST /approve/:token` with CSRF check)
 */

export type NotificationKind = 'webpush' | 'slack' | 'telegram' | 'webhook';

export interface NotificationChannelView {
  id: string;
  kind: NotificationKind;
  label: string;
  targetHint: string;
  enabled: boolean;
  lastSentAt: number | null;
  lastError: string | null;
  createdAt: number;
}

const SIGNED_LINK_TTL_MS = 15 * 60_000;

interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
  source: 'env' | 'auto';
}

let cachedVapid: VapidConfig | null = null;

function validateVapidKeyPair(publicKey: string, privateKey: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(publicKey) || !/^[A-Za-z0-9_-]+$/.test(privateKey)) {
    throw new Error('Invalid VAPID key format (must be base64url without padding)');
  }
  const pubBuf = Buffer.from(publicKey, 'base64url');
  const privBuf = Buffer.from(privateKey, 'base64url');
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04) {
    throw new Error('Invalid VAPID_PUBLIC_KEY (expected 65-byte uncompressed P-256 base64url key)');
  }
  if (privBuf.length !== 32) {
    throw new Error('Invalid VAPID_PRIVATE_KEY (expected 32-byte P-256 base64url private key)');
  }
}

function defaultVapidSubject(): string {
  const fromEnv = process.env.VAPID_SUBJECT?.trim();
  if (fromEnv) {
    if (/^mailto:[^\s@]+@[^\s@]+$/.test(fromEnv) || /^https:\/\/[^\s]+$/.test(fromEnv)) return fromEnv;
    throw new Error('Invalid VAPID_SUBJECT (must be mailto:<email> or https://<origin>)');
  }
  if (env.serverUrl.startsWith('https://')) return env.serverUrl;
  return 'mailto:admin@bothq.local';
}

export function getVapidConfig(): VapidConfig | null {
  if (process.env.VAPID_DISABLED === '1') return null;
  const envPub = process.env.VAPID_PUBLIC_KEY?.trim() || '';
  const envPriv = process.env.VAPID_PRIVATE_KEY?.trim() || '';
  if (envPub || envPriv) {
    if (!envPub || !envPriv) {
      throw new Error('Half-configured VAPID env: both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY must be set together.');
    }
    validateVapidKeyPair(envPub, envPriv);
    return { publicKey: envPub, privateKey: envPriv, subject: defaultVapidSubject(), source: 'env' };
  }
  if (cachedVapid) return cachedVapid;

  const keyFile = path.join(env.dataDir, '.vapid.json');
  const readExisting = (): VapidConfig | null => {
    try {
      const raw = fs.readFileSync(keyFile, 'utf8');
      try { fs.chmodSync(keyFile, 0o600); } catch { /* ignore */ }
      const parsed = JSON.parse(raw) as { publicKey?: string; privateKey?: string };
      if (!parsed.publicKey || !parsed.privateKey) {
        throw new Error(`${keyFile} is missing publicKey/privateKey`);
      }
      validateVapidKeyPair(parsed.publicKey, parsed.privateKey);
      return {
        publicKey: parsed.publicKey,
        privateKey: parsed.privateKey,
        subject: defaultVapidSubject(),
        source: 'auto',
      };
    } catch (err: any) {
      if (err?.code === 'ENOENT') return null;
      // Never overwrite an existing key file on transient I/O errors (EMFILE/EACCES) or parse corruption.
      throw err;
    }
  };

  const existing = readExisting();
  if (existing) {
    cachedVapid = existing;
    return cachedVapid;
  }

  const generated = generateVAPIDKeys();
  fs.mkdirSync(env.dataDir, { recursive: true, mode: 0o700 });
  try {
    // Atomic exclusive creation prevents concurrent startup race from overwriting an already-created keypair.
    fs.writeFileSync(
      keyFile,
      JSON.stringify({ publicKey: generated.publicKey, privateKey: generated.privateKey }, null, 2),
      { flag: 'wx', mode: 0o600 },
    );
    try { fs.chmodSync(keyFile, 0o600); } catch { /* ignore */ }
    cachedVapid = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject: defaultVapidSubject(),
      source: 'auto',
    };
    return cachedVapid;
  } catch (err: any) {
    if (err?.code === 'EEXIST') {
      const raced = readExisting();
      if (raced) {
        cachedVapid = raced;
        return cachedVapid;
      }
    }
    throw err;
  }
}

export function getVapidPublicKey(): { enabled: boolean; publicKey: string | null; subject: string | null; source: 'env' | 'auto' | 'disabled'; error?: string } {
  try {
    const cfg = getVapidConfig();
    if (!cfg) return { enabled: false, publicKey: null, subject: null, source: 'disabled' };
    return { enabled: true, publicKey: cfg.publicKey, subject: cfg.subject, source: cfg.source };
  } catch (err: any) {
    return { enabled: false, publicKey: null, subject: null, source: 'disabled', error: String(err?.message ?? err) };
  }
}

function channelAad(userId: string, kind: NotificationKind, keyId: string): string {
  return `${userId}:notify:${kind}:${keyId}`;
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function listNotificationChannels(userId: string): NotificationChannelView[] {
  const rows = db
    .prepare('SELECT * FROM notification_channels WHERE user_id=? ORDER BY created_at DESC')
    .all(userId) as any[];
  return rows.map((r) => {
    let hint = 'configured';
    try {
      const plain = decryptSecret(
        { ciphertext: r.target_enc, iv: r.iv, tag: r.tag, keyId: r.key_id },
        channelAad(userId, r.kind, r.key_id),
      );
      if (r.kind === 'telegram') {
        const parsed = JSON.parse(plain);
        hint = `chat:${String(parsed.chatId ?? '').slice(0, 4)}…`;
      } else if (r.kind === 'webpush') {
        const parsed = JSON.parse(plain);
        hint = parsed.endpoint ? new URL(parsed.endpoint).hostname : 'webpush';
      } else if (r.kind === 'webhook') {
        try {
          const parsed = JSON.parse(plain);
          hint = maskSecret(String(parsed.url ?? plain)) ?? 'configured';
        } catch {
          hint = maskSecret(plain) ?? 'configured';
        }
      } else {
        hint = maskSecret(plain) ?? 'configured';
      }
    } catch { /* ignore */ }
    return {
      id: r.id,
      kind: r.kind as NotificationKind,
      label: r.label,
      targetHint: hint,
      enabled: Boolean(r.enabled),
      lastSentAt: r.last_sent_at ?? null,
      lastError: r.last_error ?? null,
      createdAt: r.created_at,
    };
  });
}

export interface NotificationUrlOpts {
  /** Internal test-only escape hatch; HTTP routes MUST NEVER pass true. */
  allowLocal?: boolean;
}

export async function createNotificationChannel(
  userId: string,
  input: { kind: NotificationKind; label?: string; target: string },
  opts: NotificationUrlOpts = {},
): Promise<NotificationChannelView> {
  const kind = input.kind;
  const target = input.target.trim();
  if (!target) throw new Error('target is required');
  const urlOpts = { allowLocal: opts.allowLocal === true };

  // Validate outbound URLs at save time to fail fast on SSRF attempts (NEVER allow loopback even when ALLOW_LOCAL_MODEL_URLS=1).
  if (kind === 'slack' || kind === 'webhook') {
    await validateExternalUrl(target, urlOpts);
  } else if (kind === 'telegram') {
    let parsed: any;
    try { parsed = JSON.parse(target); } catch { throw new Error('Telegram target must be JSON {"botToken":"...","chatId":"..."}'); }
    if (!parsed?.botToken || !parsed?.chatId) throw new Error('Telegram target requires botToken and chatId');
  } else if (kind === 'webpush') {
    let parsed: any;
    try { parsed = JSON.parse(target); } catch { throw new Error('WebPush target must be PushSubscription JSON'); }
    if (typeof parsed?.endpoint !== 'string') throw new Error('WebPush target requires endpoint');
    if (typeof parsed?.keys?.p256dh !== 'string' || !parsed.keys.p256dh.trim() || typeof parsed?.keys?.auth !== 'string' || !parsed.keys.auth.trim()) {
      throw new Error('WebPush target requires keys.p256dh and keys.auth');
    }
    await validateExternalUrl(parsed.endpoint, urlOpts);
  }

  const id = newId('nch');
  const keyId = 'v1';
  let storedTarget = target;
  let webhookSigningSecret: string | undefined;
  if (kind === 'webhook') {
    webhookSigningSecret = crypto.randomBytes(32).toString('hex');
    storedTarget = JSON.stringify({ url: target, signingSecret: webhookSigningSecret });
  }
  const enc = encryptSecret(storedTarget, channelAad(userId, kind, keyId), keyId);
  const ts = now();
  db.prepare(
    `INSERT INTO notification_channels(id,user_id,kind,label,key_id,target_enc,iv,tag,enabled,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,1,?,?)`,
  ).run(id, userId, kind, (input.label?.trim() || kind).slice(0, 80), enc.keyId, enc.ciphertext, enc.iv, enc.tag, ts, ts);

  const created = listNotificationChannels(userId).find((c) => c.id === id)!;
  return webhookSigningSecret ? { ...created, signingSecret: webhookSigningSecret } as NotificationChannelView & { signingSecret?: string } : created;
}

export function deleteNotificationChannel(userId: string, channelId: string): boolean {
  return db.prepare('DELETE FROM notification_channels WHERE id=? AND user_id=?').run(channelId, userId).changes > 0;
}

export function toggleNotificationChannel(userId: string, channelId: string, enabled: boolean): boolean {
  return (
    db
      .prepare('UPDATE notification_channels SET enabled=?, updated_at=? WHERE id=? AND user_id=?')
      .run(enabled ? 1 : 0, now(), channelId, userId).changes > 0
  );
}

/** Mint a single-use HMAC-hardened action link; only SHA-256(token) is stored in SQLite. */
export function mintSignedActionLink(userId: string, approvalId: string, ttlMs = SIGNED_LINK_TTL_MS): { token: string; url: string; expiresAt: number } {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(token);
  const ts = now();
  const expiresAt = ts + ttlMs;
  db.prepare(
    'INSERT INTO signed_action_tokens(token_hash,approval_id,user_id,expires_at,created_at) VALUES (?,?,?,?,?)',
  ).run(tokenHash, approvalId, userId, expiresAt, ts);
  return {
    token,
    url: `${env.serverUrl}/approve/${encodeURIComponent(token)}`,
    expiresAt,
  };
}

function csrfForToken(tokenHash: string): string {
  return crypto.createHmac('sha256', env.sessionSecret).update(`approve-csrf:${tokenHash}`).digest('hex').slice(0, 32);
}

async function deliverToChannel(
  userId: string,
  row: any,
  payload: { title: string; summary: string; url?: string; approvalId?: string },
  opts: NotificationUrlOpts = {},
): Promise<{ ok: boolean; error?: string }> {
  const fetchOpts = { allowLocal: opts.allowLocal === true };
  try {
    const target = decryptSecret(
      { ciphertext: row.target_enc, iv: row.iv, tag: row.tag, keyId: row.key_id },
      channelAad(userId, row.kind, row.key_id),
    );
    if (row.kind === 'slack') {
      const body = {
        text: `${payload.title}\n${payload.summary}${payload.url ? `\nReview & confirm (POST): ${payload.url}` : ''}`,
      };
      const res = await ssrfSafeFetch(
        target,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        },
        fetchOpts,
      );
      await res.body?.cancel().catch(() => {});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } else if (row.kind === 'telegram') {
      const { botToken, chatId } = JSON.parse(target);
      const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
      const res = await ssrfSafeFetch(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: `${payload.title}\n\n${payload.summary}${payload.url ? `\n\nReview & confirm: ${payload.url}` : ''}`,
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(8000),
        },
        { allowLocal: false },
      );
      await res.body?.cancel().catch(() => {});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } else if (row.kind === 'webhook') {
      let webhookUrl = target;
      let signingKey: Buffer | string;
      try {
        const parsed = JSON.parse(target) as { url?: string; signingSecret?: string };
        if (parsed?.url) webhookUrl = parsed.url;
        signingKey = parsed?.signingSecret
          ? parsed.signingSecret
          : Buffer.from(crypto.hkdfSync('sha256', env.sessionSecret, String(row.id), 'chief-of-staff:webhook-sig:v1', 32));
      } catch {
        signingKey = Buffer.from(crypto.hkdfSync('sha256', env.sessionSecret, String(row.id), 'chief-of-staff:webhook-sig:v1', 32));
      }
      const bodyStr = JSON.stringify({
        event: 'approval_pending',
        ...payload,
        sentAt: now(),
      });
      const sig = crypto.createHmac('sha256', signingKey).update(bodyStr).digest('hex');
      const res = await ssrfSafeFetch(
        webhookUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-BotHQ-Signature': `sha256=${sig}`,
          },
          body: bodyStr,
          signal: AbortSignal.timeout(8000),
        },
        fetchOpts,
      );
      await res.body?.cancel().catch(() => {});
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } else if (row.kind === 'webpush') {
      const vapid = getVapidConfig();
      if (!vapid) {
        throw new Error('Web Push delivery requires VAPID keys (VAPID_DISABLED=1 on this server).');
      }
      const sub = JSON.parse(target) as { endpoint: string; keys?: { p256dh?: string; auth?: string } };
      if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
        throw new Error('Invalid Web Push subscription (missing endpoint or p256dh/auth keys).');
      }
      const pushBody = JSON.stringify({
        title: payload.title,
        body: payload.summary,
        url: payload.url ?? env.appUrl,
        approvalId: payload.approvalId ?? null,
        sentAt: now(),
      });
      const details = generateRequestDetails(
        { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
        pushBody,
        {
          TTL: 300,
          urgency: 'high',
          vapidDetails: {
            subject: vapid.subject,
            publicKey: vapid.publicKey,
            privateKey: vapid.privateKey,
          },
        },
      );
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(details.headers ?? {})) {
        headers[k] = String(v);
      }
      const res = await ssrfSafeFetch(
        details.endpoint,
        {
          method: details.method || 'POST',
          headers,
          body: details.body ? new Uint8Array(details.body) : undefined,
          signal: AbortSignal.timeout(8000),
        },
        fetchOpts,
      );
      await res.body?.cancel().catch(() => {});
      if (res.status === 404 || res.status === 410) {
        db.prepare('UPDATE notification_channels SET enabled=0, updated_at=? WHERE id=?').run(now(), row.id);
        throw new Error(`Push subscription expired (HTTP ${res.status}); channel auto-disabled — re-enable push on that device.`);
      }
      if (!res.ok) throw new Error(`Push service HTTP ${res.status}`);
    }
    db.prepare('UPDATE notification_channels SET last_sent_at=?, last_error=NULL WHERE id=?').run(now(), row.id);
    return { ok: true };
  } catch (e: any) {
    const err = String(e?.message ?? e).slice(0, 240);
    db.prepare('UPDATE notification_channels SET last_error=? WHERE id=?').run(err, row.id);
    return { ok: false, error: err };
  }
}

export async function dispatchApprovalNotification(
  opts: {
    userId: string;
    botName: string;
    approvalId: string;
    tool: string;
    detail: string;
  },
  urlOpts: NotificationUrlOpts = {},
): Promise<void> {
  const channels = db
    .prepare('SELECT * FROM notification_channels WHERE user_id=? AND enabled=1')
    .all(opts.userId) as any[];
  if (!channels.length) return;
  const link = mintSignedActionLink(opts.userId, opts.approvalId);
  await Promise.allSettled(
    channels.map((ch) =>
      deliverToChannel(
        opts.userId,
        ch,
        {
          title: `Chief of Staff Approval Needed: ${opts.botName} -> ${opts.tool}`,
          summary: opts.detail.slice(0, 300),
          url: link.url,
          approvalId: opts.approvalId,
        },
        urlOpts,
      ),
    ),
  );
}

export async function testNotificationChannel(
  userId: string,
  channelId: string,
  urlOpts: NotificationUrlOpts = {},
): Promise<{ ok: boolean; error?: string }> {
  const row = db
    .prepare('SELECT * FROM notification_channels WHERE id=? AND user_id=?')
    .get(channelId, userId) as any;
  if (!row) return { ok: false, error: 'Channel not found' };
  return deliverToChannel(
    userId,
    row,
    {
      title: 'Chief of Staff Notification Test',
      summary: 'Your out-of-band approval notification channel is connected and verified.',
    },
    urlOpts,
  );
}

/**
 * Anonymized out-of-band mobile / Web Push alert for legal filing gates & urgent deadlines.
 *
 * Privacy invariant: NEVER transmit client names, party names, or case facts through
 * third-party push relays (Apple/Google/Mozilla/Slack/Telegram) — include anonymized
 * matter codes (`M-2026-XXXX`) and form codes only.
 */
export async function dispatchLegalFilingAlert(
  opts: {
    userId: string;
    matterCode: string;
    formCode: string;
    verdict: 'pass' | 'warn' | 'block';
    kind?: 'filing' | 'bundle' | 'official_form';
  },
  urlOpts: NotificationUrlOpts = {},
): Promise<{ sent: number }> {
  const channels = db
    .prepare('SELECT * FROM notification_channels WHERE user_id=? AND enabled=1')
    .all(opts.userId) as any[];
  if (!channels.length) return { sent: 0 };

  const safeCode = opts.matterCode.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 32) || 'MATTER';
  const safeForm = opts.formCode.replace(/[^A-Za-z0-9._ -]/g, '').slice(0, 32) || 'FILING';
  const isBlocked = opts.verdict === 'block';
  const title = isBlocked
    ? `Action Required [${safeCode}]: Form ${safeForm} BLOCKED`
    : `Ready for Attestation [${safeCode}]: Form ${safeForm}`;
  const summary = isBlocked
    ? `Pre-filing compliance validator flagged BLOCK findings on Form ${safeForm}. Open Chief of Staff to resolve before attestation.`
    : `Form ${safeForm} passed pre-filing checks (${opts.verdict.toUpperCase()}). Open Chief of Staff to inspect pages visually and sign attestation.`;

  const results = await Promise.allSettled(
    channels.map((ch) =>
      deliverToChannel(
        opts.userId,
        ch,
        {
          title,
          summary,
          url: env.appUrl,
        },
        urlOpts,
      ),
    ),
  );
  const sent = results.filter((r) => r.status === 'fulfilled' && r.value.ok).length;
  return { sent };
}

/**
 * Send a strictly anonymized court-deadline / limitation-period alert to out-of-band channels.
 * Never includes client/party names or privileged facts — only matter code, rule reference, due date, and threshold.
 */
export async function dispatchLegalDeadlineAlert(
  opts: {
    userId: string;
    matterCode: string;
    dueDate: string;
    threshold: '14d' | '7d' | '48h' | '24h' | 'overdue';
    ruleRef?: string;
  },
  urlOpts: NotificationUrlOpts = {},
): Promise<{ sent: number }> {
  const channels = db
    .prepare('SELECT * FROM notification_channels WHERE user_id=? AND enabled=1')
    .all(opts.userId) as any[];
  if (!channels.length) return { sent: 0 };

  const safeCode = opts.matterCode.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 32) || 'MATTER';
  const safeRule = opts.ruleRef ? ` (${opts.ruleRef.replace(/[^A-Za-z0-9._ -]/g, '').slice(0, 40)})` : '';
  const tag = opts.threshold === 'overdue' ? 'OVERDUE COURT DEADLINE' : `Court Deadline in ${opts.threshold.toUpperCase()}`;
  const title = `${tag} [${safeCode}] — Due ${opts.dueDate}`;
  const summary = `Matter ${safeCode}${safeRule} has an open court deadline due ${opts.dueDate} (${opts.threshold}). Open Chief of Staff to verify service/filing status.`;

  const results = await Promise.allSettled(
    channels.map((ch) =>
      deliverToChannel(
        opts.userId,
        ch,
        {
          title,
          summary,
          url: env.appUrl,
        },
        urlOpts,
      ),
    ),
  );
  const sent = results.filter((r) => r.status === 'fulfilled' && r.value.ok).length;
  return { sent };
}

/**
 * Strictly READ-ONLY interactive HTML page for `GET /approve/:token`.
 * NEVER mutates approval state on GET (immune to link prefetchers, email scanners, and CSRF GETs).
 */
export function renderSignedApprovalGetPage(rawToken: string, sessionUserId?: string): { status: number; html: string; csp: string } {
  const nonce = crypto.randomBytes(16).toString('base64');
  const csp = `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'`;
  if (!sessionUserId) {
    return {
      status: 401,
      csp,
      html: `<!doctype html><html><head><meta charset="utf-8"><title>Sign In Required</title><style nonce="${nonce}">body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;color:#111;background:#fafafa}.card{background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:24px}a.btn{display:inline-block;margin-top:12px;padding:10px 18px;border-radius:8px;background:#111;color:#fff;text-decoration:none;font-weight:600}</style></head><body><div class="card"><h2>Sign in required</h2><p>Sign in to your Chief of Staff account in this browser, then reload this confirmation link to approve or deny the action.</p><a class="btn" href="/">Open Chief of Staff to Sign In</a></div></body></html>`,
    };
  }
  const tokenHash = sha256Hex(rawToken);
  const row = db
    .prepare(
      `SELECT t.*, a.status AS approval_status, a.tool, a.category, a.full_args_json, b.name AS bot_name
       FROM signed_action_tokens t
       JOIN approvals a ON a.id = t.approval_id
       JOIN bots b ON b.id = a.bot_id
       WHERE t.token_hash=?`,
    )
    .get(tokenHash) as any;

  if (!row || row.used_at || row.expires_at < now()) {
    return {
      status: 410,
      csp,
      html: `<!doctype html><html><head><meta charset="utf-8"><title>Link Expired</title><style nonce="${nonce}">body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;color:#111;background:#fafafa}.card{background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:24px}</style></head><body><div class="card"><h2>Approval link expired or already used</h2><p>Open Chief of Staff to inspect pending approvals.</p></div></body></html>`,
    };
  }

  if (row.user_id !== sessionUserId) {
    return {
      status: 403,
      csp,
      html: `<!doctype html><html><head><meta charset="utf-8"><title>Forbidden</title><style nonce="${nonce}">body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;color:#111;background:#fafafa}.card{background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:24px}</style></head><body><div class="card"><h2>Account mismatch</h2><p>This approval link belongs to a different Chief of Staff account.</p></div></body></html>`,
    };
  }

  if (row.approval_status !== 'pending') {
    return {
      status: 200,
      csp,
      html: `<!doctype html><html><head><meta charset="utf-8"><title>Already Resolved</title><style nonce="${nonce}">body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;color:#111;background:#fafafa}.card{background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:24px}</style></head><body><div class="card"><h2>Already ${escapeHtml(String(row.approval_status))}</h2><p>${escapeHtml(String(row.bot_name))} — <code>${escapeHtml(String(row.tool))}</code> was already resolved.</p></div></body></html>`,
    };
  }

  const csrf = csrfForToken(tokenHash);
  const argsPreview = escapeHtml(String(row.full_args_json ?? '{}'));
  return {
    status: 200,
    csp,
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Confirm Chief of Staff Action</title>
<style nonce="${nonce}">body{font-family:system-ui,sans-serif;max-width:620px;margin:40px auto;padding:0 16px;color:#111;background:#f7f7f7}.card{background:#fff;border:1px solid #e2e2e2;border-radius:14px;padding:24px}pre{background:#f3f4f6;padding:12px;border-radius:8px;overflow:auto;font-size:12px;max-height:360px}.row{display:flex;gap:10px;margin-top:18px}button{padding:10px 18px;border-radius:8px;border:1px solid #d4d4d4;font-weight:600;cursor:pointer}.allow{background:#111;color:#fff;border-color:#111}.deny{background:#fff;color:#b91c1c;border-color:#fecaca}</style></head>
<body><div class="card">
<h2>Confirm Action</h2>
<p><strong>${escapeHtml(String(row.bot_name))}</strong> wants to run <code>${escapeHtml(String(row.tool))}</code> (${escapeHtml(String(row.category))}).</p>
<pre>${argsPreview}</pre>
<form method="POST" action="/approve/${encodeURIComponent(rawToken)}">
  <input type="hidden" name="csrf" value="${csrf}" />
  <div class="row">
    <button type="submit" name="decision" value="allow" class="allow">Approve Once</button>
    <button type="submit" name="decision" value="deny" class="deny">Deny</button>
  </div>
</form>
</div></body></html>`,
  };
}

/**
 * Interactive single-use `POST /approve/:token` handler.
 * Validates CSRF token + atomically consumes `signed_action_tokens` + delegates to CAS `resolveApprovalCas`.
 */
export async function handleSignedApprovalPost(
  rawToken: string,
  csrf: string,
  decision: string,
  sessionUserId?: string,
): Promise<{ status: number; ok: boolean; message: string }> {
  if (!sessionUserId) {
    return { status: 401, ok: false, message: 'Sign in required to approve or deny actions.' };
  }
  const tokenHash = sha256Hex(rawToken);
  const expectedCsrf = csrfForToken(tokenHash);
  const a = Buffer.from(csrf || '', 'utf8');
  const b = Buffer.from(expectedCsrf, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { status: 403, ok: false, message: 'Invalid CSRF confirmation token.' };
  }
  const cleanDecision = decision === 'allow' ? 'allow' : decision === 'deny' ? 'deny' : null;
  if (!cleanDecision) {
    return { status: 400, ok: false, message: 'Decision must be allow or deny.' };
  }

  // Enforce ownership inside the atomic consume query so a different account can NEVER burn the token.
  const consumed = db
    .prepare(
      'UPDATE signed_action_tokens SET used_at=? WHERE token_hash=? AND user_id=? AND used_at IS NULL AND expires_at > ? RETURNING *',
    )
    .get(now(), tokenHash, sessionUserId, now()) as any;
  if (!consumed) {
    const existing = db
      .prepare('SELECT user_id, used_at, expires_at FROM signed_action_tokens WHERE token_hash=?')
      .get(tokenHash) as any;
    if (existing && !existing.used_at && existing.expires_at > now() && existing.user_id !== sessionUserId) {
      return { status: 403, ok: false, message: 'Signed link belongs to a different account.' };
    }
    return { status: 410, ok: false, message: 'Approval link expired or already used.' };
  }

  const res = await resolveApprovalCas(consumed.user_id, consumed.approval_id, cleanDecision);
  if (!res.ok) {
    // Restore single-use token if resolution failed due to client-side DraftCard validation (400) so the user isn't locked out.
    if (res.status === 400) {
      db.prepare('UPDATE signed_action_tokens SET used_at=NULL WHERE token_hash=?').run(tokenHash);
    }
    return { status: res.status, ok: false, message: res.error };
  }
  return {
    status: 200,
    ok: true,
    message: `Action ${cleanDecision === 'allow' ? 'approved' : 'denied'} successfully.`,
  };
}

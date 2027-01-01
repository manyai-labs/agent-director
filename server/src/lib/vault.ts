import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { env } from '../env.js';
import { getRuntimeSettingOverride } from '../runtime-settings.js';

/**
 * Credential Vault (AES-256-GCM with AAD + key_id rotation), single-flight OAuth refresh mutex,
 * and DNS-pinned IP-validated SSRF guard for custom model provider base URLs.
 */

const ALGO = 'aes-256-gcm';
const DEFAULT_KEY_ID = 'v1';

export interface EncryptedBlob {
  keyId: string;
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

function parseKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return Buffer.from(trimmed, 'hex');
  try {
    const b64 = Buffer.from(trimmed, 'base64');
    if (b64.length === 32 && b64.toString('base64').replace(/=+$/, '') === trimmed.replace(/=+$/, '')) return b64;
  } catch { /* fall through */ }
  return crypto.createHash('sha256').update(trimmed).digest();
}

const cachedKeys = new Map<string, Buffer>();

/** Resolve or lazily generate a 32-byte master key for `keyId`, decoupled from SESSION_SECRET. */
export function getVaultMasterKey(keyId = DEFAULT_KEY_ID): Buffer {
  const cached = cachedKeys.get(keyId);
  if (cached) return cached;

  // Support rotated keys via VAULT_MASTER_KEY_<ID> (e.g. VAULT_MASTER_KEY_V2)
  const suffix = keyId.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  const rotatedEnv = process.env[`VAULT_MASTER_KEY_${suffix}`]?.trim();
  if (rotatedEnv) {
    const buf = parseKeyMaterial(rotatedEnv);
    cachedKeys.set(keyId, buf);
    return buf;
  }

  if (keyId === DEFAULT_KEY_ID && env.vaultMasterKey) {
    const buf = parseKeyMaterial(env.vaultMasterKey);
    cachedKeys.set(keyId, buf);
    return buf;
  }

  if (keyId !== DEFAULT_KEY_ID) {
    throw new Error(`Unknown vault key_id "${keyId}" (set VAULT_MASTER_KEY_${suffix})`);
  }

  const keyFile = path.join(env.dataDir, '.vault.key');
  fs.mkdirSync(env.dataDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(keyFile)) {
    const raw = fs.readFileSync(keyFile, 'utf8').trim();
    const buf = parseKeyMaterial(raw);
    try { fs.chmodSync(keyFile, 0o600); } catch { /* best effort */ }
    cachedKeys.set(keyId, buf);
    return buf;
  }

  const fresh = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, fresh.toString('hex') + '\n', { mode: 0o600 });
  try { fs.chmodSync(keyFile, 0o600); } catch { /* best effort */ }
  cachedKeys.set(keyId, fresh);
  return fresh;
}

/** Clear in-memory key cache (used by tests after changing VAULT_MASTER_KEY env vars). */
export function resetVaultKeyCache() {
  cachedKeys.clear();
}

export function vaultAad(userId: string, providerId: string, keyId = DEFAULT_KEY_ID): string {
  return `${userId}:${providerId}:${keyId}`;
}

export function encryptSecret(plaintext: string, aad: string, keyId = DEFAULT_KEY_ID): EncryptedBlob {
  return encryptBytes(Buffer.from(plaintext, 'utf8'), aad, keyId);
}

export function decryptSecret(blob: EncryptedBlob, aad: string): string {
  return decryptBytes(blob, aad).toString('utf8');
}

export function encryptBytes(plaintext: Buffer, aad: string, keyId = DEFAULT_KEY_ID): EncryptedBlob {
  const key = getVaultMasterKey(keyId);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { keyId, iv, tag, ciphertext };
}

export function decryptBytes(blob: EncryptedBlob, aad: string): Buffer {
  const key = getVaultMasterKey(blob.keyId || DEFAULT_KEY_ID);
  const decipher = crypto.createDecipheriv(ALGO, key, blob.iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(blob.tag);
  return Buffer.concat([decipher.update(blob.ciphertext), decipher.final()]);
}

/** Redacted display hint for API keys (e.g. `sk-...4f9a`), never leaking full secret. */
export function maskSecret(secret: string | null | undefined): string | null {
  if (!secret) return null;
  const s = secret.trim();
  if (s.length <= 8) return '••••';
  const prefix = s.slice(0, 3);
  const suffix = s.slice(-4);
  return `${prefix}...${suffix}`;
}

// ---------- single-flight OAuth refresh mutex ----------

const refreshLocks = new Map<string, Promise<unknown>>();

export function withRefreshLock<T>(credentialId: string, refresher: () => Promise<T>): Promise<T> {
  const existing = refreshLocks.get(credentialId) as Promise<T> | undefined;
  if (existing) return existing;
  const p = refresher().finally(() => {
    if (refreshLocks.get(credentialId) === p) refreshLocks.delete(credentialId);
  });
  refreshLocks.set(credentialId, p);
  return p;
}

// ---------- DNS-pinned IP-validated SSRF guard ----------

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v < 0 || v > 255) return null;
    n = ((n << 8) | v) >>> 0;
  }
  return n;
}

function inCidr4(ipInt: number, base: string, prefix: number): boolean {
  const b = ipv4ToInt(base)!;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (b & mask);
}

/** Parse IPv6 address into 8 16-bit hextets, supporting compressed `::` and embedded dotted-quad IPv4. */
function parseIpv6Hextets(rawIp: string): number[] | null {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!net.isIPv6(ip)) return null;

  let normalized = ip;
  const v4Match = ip.match(/^(.*):(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Match) {
    const v4 = ipv4ToInt(v4Match[2]);
    if (v4 === null) return null;
    const hi = (v4 >>> 16) & 0xffff;
    const lo = v4 & 0xffff;
    normalized = `${v4Match[1]}:${hi.toString(16)}:${lo.toString(16)}`;
  }

  let groups: string[];
  if (normalized.includes('::')) {
    const parts = normalized.split('::');
    if (parts.length !== 2) return null;
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts[1] ? parts[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = normalized.split(':');
    if (groups.length !== 8) return null;
  }

  const hextets: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    hextets.push(parseInt(g, 16));
  }
  return hextets;
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Parse IPv4 embedded in IPv6:
 * - IPv4-mapped (`::ffff:0:0/96`, including `0:0:0:0:0:ffff:127.0.0.1` and hex forms)
 * - IPv4-translated (`::ffff:0:0:0/96`)
 * - IPv4-compatible (`::/96`, e.g. `::127.0.0.1`, excluding `::` and `::1`)
 */
function extractMappedIpv4(ip6: string): string | null {
  const h = parseIpv6Hextets(ip6);
  if (!h) return null;

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return hextetsToIpv4(h[6], h[7]);
  }
  // ::ffff:0:0:0/96 (IPv4-translated / SIIT)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return hextetsToIpv4(h[6], h[7]);
  }
  // ::/96 (deprecated IPv4-compatible IPv6, excluding :: and ::1)
  if (
    h[0] === 0 &&
    h[1] === 0 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    !(h[6] === 0 && (h[7] === 0 || h[7] === 1))
  ) {
    return hextetsToIpv4(h[6], h[7]);
  }
  return null;
}

export function isLoopbackIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const h = parseIpv6Hextets(ip);
  if (h) {
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
      return true;
    }
    const mapped = extractMappedIpv4(ip);
    if (mapped) {
      const v4 = ipv4ToInt(mapped);
      return v4 !== null && inCidr4(v4, '127.0.0.0', 8);
    }
    return false;
  }
  const v4 = ipv4ToInt(ip);
  return v4 !== null && inCidr4(v4, '127.0.0.0', 8);
}

export function isBlockedIp(rawIp: string, allowLoopback = false): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (allowLoopback && isLoopbackIp(ip)) return false;

  const mapped = extractMappedIpv4(ip);
  if (mapped) return isBlockedIp(mapped, allowLoopback);

  const v4 = ipv4ToInt(ip);
  if (v4 !== null) {
    return (
      inCidr4(v4, '0.0.0.0', 8) ||      // unspecified / current network
      inCidr4(v4, '10.0.0.0', 8) ||     // RFC1918
      inCidr4(v4, '100.64.0.0', 10) ||  // CGNAT / Tailscale
      inCidr4(v4, '127.0.0.0', 8) ||    // loopback
      inCidr4(v4, '169.254.0.0', 16) || // link-local / cloud IMDS
      inCidr4(v4, '172.16.0.0', 12) ||  // RFC1918
      inCidr4(v4, '192.0.0.0', 24) ||   // IETF protocol assignments
      inCidr4(v4, '192.168.0.0', 16) || // RFC1918
      inCidr4(v4, '198.18.0.0', 15) ||  // benchmark
      inCidr4(v4, '224.0.0.0', 4) ||    // multicast
      inCidr4(v4, '240.0.0.0', 4)       // reserved
    );
  }

  const h = parseIpv6Hextets(ip);
  if (h) {
    if (h.every((x) => x === 0)) return true; // :: unspecified
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
      return true; // ::1 loopback
    }
    if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((h[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
    if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (h[0] === 0x2002) return true;            // 2002::/16 6to4 (may embed private/loopback IPv4)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return true; // 64:ff9b::/96 NAT64 well-known prefix
    }
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true; // 64:ff9b:1::/48 NAT64 local-use
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // 100::/64 discard-only
    return false;
  }

  return true; // Unrecognized IP format: fail closed
}

export interface VerifiedTarget {
  url: URL;
  address: string;
  family: 4 | 6;
  addresses: { address: string; family: 4 | 6 }[];
}

export interface ValidateUrlOptions {
  allowLocal?: boolean;
  /** Permit plaintext http:// to PUBLIC non-private IPs (used by browser_action navigate; never weakens IP blocking). */
  allowRemoteHttp?: boolean;
  lookupFn?: (hostname: string) => Promise<{ address: string; family: number }[]>;
}

/**
 * Validate a remote/custom provider URL and resolve a verified IP to pin the TCP socket to.
 * Enforces HTTPS for remote targets, blocks private/IMDS/CGNAT/loopback IPs unless explicitly
 * permitted via `ALLOW_LOCAL_MODEL_URLS=1` (loopback only), and rejects credentials in URLs.
 */
export async function validateExternalUrl(rawUrl: string, opts: ValidateUrlOptions = {}): Promise<VerifiedTarget> {
  const dbAllowLocal = getRuntimeSettingOverride('allowLocalModelUrls');
  const allowLocal =
    opts.allowLocal ??
    (dbAllowLocal !== undefined
      ? dbAllowLocal
      : process.env.ALLOW_LOCAL_MODEL_URLS !== undefined
        ? process.env.ALLOW_LOCAL_MODEL_URLS === '1'
        : env.allowLocalModelUrls);
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Invalid URL');
  }
  if (url.username || url.password) throw new SsrfBlockedError('Credentials in URL are not allowed');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SsrfBlockedError(`Unsupported URL scheme: ${url.protocol}`);
  }

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new SsrfBlockedError('Missing hostname');

  const isLocalHostName = host === 'localhost' || host.endsWith('.localhost') || isLoopbackIp(host);
  if (url.protocol === 'http:' && !opts.allowRemoteHttp && !(allowLocal && isLocalHostName)) {
    throw new SsrfBlockedError('HTTPS is required for remote URLs (set ALLOW_LOCAL_MODEL_URLS=1 for local HTTP)');
  }

  const literalFamily = net.isIP(host);
  let records: { address: string; family: number }[];
  if (literalFamily === 4 || literalFamily === 6) {
    records = [{ address: host, family: literalFamily }];
  } else {
    const lookupFn = opts.lookupFn ?? ((h: string) => dns.lookup(h, { all: true, verbatim: true }));
    try {
      records = await lookupFn(host);
    } catch {
      throw new SsrfBlockedError(`Could not resolve hostname: ${host}`);
    }
  }

  if (!records.length) throw new SsrfBlockedError(`No DNS records for ${host}`);

  // Every resolved IP must be allowed (prevents DNS rebinding / multi-A partial bypass).
  for (const r of records) {
    if (isBlockedIp(r.address, allowLocal && isLocalHostName)) {
      throw new SsrfBlockedError(`Blocked target IP ${r.address} for host ${host}`);
    }
  }

  // Deduplicate all verified records while preserving resolver order so Node's Happy Eyeballs
  // (`autoSelectFamily`) can try dual-stack IPv6/IPv4 targets without ever performing a second DNS lookup.
  const seen = new Set<string>();
  const addresses: { address: string; family: 4 | 6 }[] = [];
  for (const r of records) {
    const fam: 4 | 6 = r.family === 6 ? 6 : 4;
    const key = `${fam}:${r.address}`;
    if (!seen.has(key)) {
      seen.add(key);
      addresses.push({ address: r.address, family: fam });
    }
  }
  const picked = addresses[0];
  return { url, address: picked.address, family: picked.family, addresses };
}

/**
 * Fetch implementation pinned to the DNS-verified IP with redirects disabled (`redirect: 'error'`).
 * Compatible with Node's `fetch` interface (can be passed directly to `@ai-sdk/openai-compatible` / `@ai-sdk/anthropic`).
 */
export async function ssrfSafeFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  opts: ValidateUrlOptions = {},
): Promise<Response> {
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const target = await validateExternalUrl(rawUrl, opts);

  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  }
  const reqHeaders: Record<string, string> = {};
  headers.forEach((v, k) => { reqHeaders[k] = v; });

  let bodyBuf: Buffer | undefined;
  const rawBody = init?.body;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody === 'string') bodyBuf = Buffer.from(rawBody, 'utf8');
    else if (rawBody instanceof Uint8Array) bodyBuf = Buffer.from(rawBody);
    else if (rawBody instanceof ArrayBuffer) bodyBuf = Buffer.from(rawBody);
    else if (rawBody instanceof URLSearchParams) bodyBuf = Buffer.from(rawBody.toString(), 'utf8');
    else if (typeof (rawBody as any).getReader === 'function') {
      const chunks: Uint8Array[] = [];
      const reader = (rawBody as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      bodyBuf = Buffer.concat(chunks);
    } else {
      bodyBuf = Buffer.from(String(rawBody), 'utf8');
    }
  }

  const isHttps = target.url.protocol === 'https:';
  const cleanHost = target.url.hostname.replace(/^\[|\]$/g, '');
  const verifiedAddrs = target.addresses.length
    ? target.addresses
    : [{ address: target.address, family: target.family }];
  const lookup = (
    _hostname: string,
    lookupOpts: unknown,
    cb: (
      err: NodeJS.ErrnoException | null,
      address: string | { address: string; family: number }[],
      family?: number,
    ) => void,
  ) => {
    const reqFamily = typeof lookupOpts === 'number' ? lookupOpts : (lookupOpts as any)?.family;
    const filtered =
      reqFamily === 4 || reqFamily === 6
        ? verifiedAddrs.filter((a) => a.family === reqFamily)
        : verifiedAddrs;
    const pool = filtered.length ? filtered : verifiedAddrs;
    if ((lookupOpts as any)?.all) {
      cb(null, pool.map((a) => ({ address: a.address, family: a.family })));
    } else {
      cb(null, pool[0].address, pool[0].family);
    }
  };

  return new Promise<Response>((resolve, reject) => {
    const reqOpts: https.RequestOptions & { autoSelectFamily?: boolean } = {
      protocol: target.url.protocol,
      hostname: cleanHost,
      port: target.url.port || (isHttps ? 443 : 80),
      path: `${target.url.pathname}${target.url.search}`,
      method,
      headers: reqHeaders,
      lookup: lookup as any,
      autoSelectFamily: verifiedAddrs.length > 1,
      ...(isHttps && !net.isIP(cleanHost) ? { servername: cleanHost } : {}),
    };

    const req = (isHttps ? https : http).request(reqOpts, (res) => {
      const status = res.statusCode ?? 500;
      // Fail closed on any redirect so 3xx cannot redirect to loopback/IMDS.
      if (status >= 300 && status < 400) {
        res.destroy();
        reject(new SsrfBlockedError(`Redirects are blocked on external provider requests (HTTP ${status})`));
        return;
      }
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const item of v) resHeaders.append(k, item);
        else resHeaders.set(k, v);
      }

      const bodyless = status === 204 || status === 205 || status === 304 || method === 'HEAD';
      if (bodyless) {
        res.resume();
        resolve(new Response(null, { status, statusText: res.statusMessage, headers: resHeaders }));
        return;
      }

      let closed = false;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          res.on('data', (chunk: Buffer) => {
            if (closed) return;
            try {
              controller.enqueue(new Uint8Array(chunk));
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                res.pause();
              }
            } catch {
              closed = true;
              res.destroy();
            }
          });
          res.on('end', () => {
            if (closed) return;
            closed = true;
            controller.close();
          });
          res.on('error', (err) => {
            if (closed) return;
            closed = true;
            controller.error(err);
          });
          res.on('close', () => {
            if (closed) return;
            closed = true;
            if (res.complete) {
              controller.close();
            } else {
              controller.error(new Error('Response stream closed prematurely'));
            }
          });
        },
        pull() {
          if (!closed) res.resume();
        },
        cancel() {
          closed = true;
          res.destroy();
        },
      });

      resolve(new Response(stream, { status, statusText: res.statusMessage, headers: resHeaders }));
    });

    req.on('error', (err) => reject(err));

    const effectiveSignal = init?.signal ?? AbortSignal.timeout(30_000);
    const onAbort = () => {
      req.destroy(new DOMException('Aborted', 'AbortError'));
    };
    if (effectiveSignal.aborted) {
      onAbort();
      return;
    }
    effectiveSignal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => effectiveSignal.removeEventListener('abort', onAbort));

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

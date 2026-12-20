import crypto from 'node:crypto';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { db, now } from '../db.js';
import { env, hasGithubOAuth, hasGoogleOidc } from '../env.js';

/**
 * Standard Google OIDC + GitHub OAuth 2.0 + single-use `oauth_states` CSRF store.
 *
 * - Google OIDC verifies PKCE, state cookie + single-use DB row, ID token signature via JWKS,
 *   `iss`, `aud`, `exp`, `nonce`, and `email_verified === true`.
 * - GitHub OAuth 2.0 (not OIDC) verifies PKCE, state cookie + single-use DB row, then fetches
 *   `/user` and `/user/emails` requiring `primary === true && verified === true`.
 */

const OAUTH_STATE_COOKIE = 'bothq_oauth_state';
export const OAUTH_STATE_TTL_MS = 15 * 60_000;

export type OAuthPurpose = 'login_google' | 'login_github' | 'composio_app';

export interface OAuthStateRow {
  state: string;
  userId: string | null;
  purpose: OAuthPurpose;
  metadata: Record<string, unknown>;
  codeVerifier: string | null;
  nonce: string | null;
  expiresAt: number;
}

export interface VerifiedIdentity {
  provider: 'google' | 'github';
  subject: string;
  email: string;
  name?: string;
  avatarUrl?: string | null;
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function sha256Challenge(verifier: string): string {
  return b64url(crypto.createHash('sha256').update(verifier).digest());
}

export function pruneExpiredOAuthStates() {
  db.prepare('DELETE FROM oauth_states WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)').run(now(), now() - OAUTH_STATE_TTL_MS);
}

export function createOAuthState(opts: {
  purpose: OAuthPurpose;
  userId?: string | null;
  metadata?: Record<string, unknown>;
  withPkce?: boolean;
  withNonce?: boolean;
  ttlMs?: number;
}): { state: string; codeVerifier: string | null; codeChallenge: string | null; nonce: string | null } {
  pruneExpiredOAuthStates();
  const state = b64url(crypto.randomBytes(24));
  const codeVerifier = opts.withPkce ? b64url(crypto.randomBytes(32)) : null;
  const codeChallenge = codeVerifier ? sha256Challenge(codeVerifier) : null;
  const nonce = opts.withNonce ? b64url(crypto.randomBytes(20)) : null;
  const expiresAt = now() + (opts.ttlMs ?? OAUTH_STATE_TTL_MS);
  db.prepare(
    'INSERT INTO oauth_states(state,user_id,purpose,metadata_json,code_verifier,nonce,expires_at,used_at) VALUES (?,?,?,?,?,?,?,NULL)',
  ).run(state, opts.userId ?? null, opts.purpose, JSON.stringify(opts.metadata ?? {}), codeVerifier, nonce, expiresAt);
  return { state, codeVerifier, codeChallenge, nonce };
}

/** Atomically consumes a single-use state row; returns null if missing, expired, wrong purpose, or already used. */
export function consumeOAuthState(state: string | undefined, purpose: OAuthPurpose): OAuthStateRow | null {
  if (!state) return null;
  const row = db
    .prepare(
      'UPDATE oauth_states SET used_at=? WHERE state=? AND purpose=? AND used_at IS NULL AND expires_at>? RETURNING *',
    )
    .get(now(), state, purpose, now()) as any;
  if (!row) return null;
  let metadata: Record<string, unknown> = {};
  try { metadata = JSON.parse(row.metadata_json ?? '{}'); } catch { /* ignore */ }
  return {
    state: row.state,
    userId: row.user_id ?? null,
    purpose: row.purpose,
    metadata,
    codeVerifier: row.code_verifier ?? null,
    nonce: row.nonce ?? null,
    expiresAt: row.expires_at,
  };
}

function setStateCookie(c: Context, state: string) {
  setCookie(c, OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: env.appUrl.startsWith('https:') || env.serverUrl.startsWith('https:'),
    path: '/',
    maxAge: Math.floor(OAUTH_STATE_TTL_MS / 1000),
  });
}

function verifyAndClearStateCookie(c: Context, expectedState: string | undefined): boolean {
  const cookieState = getCookie(c, OAUTH_STATE_COOKIE);
  deleteCookie(c, OAUTH_STATE_COOKIE, { path: '/' });
  if (!cookieState || !expectedState) return false;
  const a = Buffer.from(cookieState);
  const b = Buffer.from(expectedState);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- Google OIDC ----------

let jwksCache: { url: string; at: number; keys: any[] } | null = null;

async function fetchJwks(url: string, force = false): Promise<any[]> {
  if (!force && jwksCache && jwksCache.url === url && Date.now() - jwksCache.at < 3600_000) {
    return jwksCache.keys;
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
  const data = (await res.json()) as { keys?: any[] };
  if (!Array.isArray(data.keys) || !data.keys.length) throw new Error('JWKS contained no keys');
  jwksCache = { url, at: Date.now(), keys: data.keys };
  return data.keys;
}

function parseJwtPart(part: string): any {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

async function verifyGoogleIdToken(idToken: string, expectedNonce: string): Promise<VerifiedIdentity> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token');
  const [rawHeader, rawPayload, rawSig] = parts;
  const header = parseJwtPart(rawHeader);
  const payload = parseJwtPart(rawPayload);
  if (header.alg !== 'RS256') throw new Error(`Unsupported ID token alg: ${String(header.alg)}`);

  const signingInput = Buffer.from(`${rawHeader}.${rawPayload}`, 'utf8');
  const sig = Buffer.from(rawSig, 'base64url');

  const findKey = async (force: boolean) => {
    const keys = await fetchJwks(env.oidcGoogleJwksUrl, force);
    if (header.kid) return keys.find((k) => k.kid === header.kid) ?? null;
    return keys.find((k) => k.kty === 'RSA' && (k.use === 'sig' || !k.use)) ?? null;
  };

  let jwk = await findKey(false);
  if (!jwk) jwk = await findKey(true);
  if (!jwk) throw new Error('No matching JWKS key for ID token');

  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const validSig = crypto.verify('RSA-SHA256', signingInput, publicKey, sig);
  if (!validSig) throw new Error('Invalid ID token signature');

  // Issuer check (Google accepts accounts.google.com or https://accounts.google.com).
  const allowedIssuers = new Set([env.oidcGoogleIssuer, env.oidcGoogleIssuer.replace(/^https:\/\//, '')]);
  if (!allowedIssuers.has(String(payload.iss ?? ''))) throw new Error(`Unexpected issuer: ${String(payload.iss)}`);

  // Audience check.
  const audOk = Array.isArray(payload.aud)
    ? payload.aud.includes(env.oidcGoogleClientId)
    : payload.aud === env.oidcGoogleClientId;
  if (!audOk) throw new Error('ID token audience mismatch');

  // Expiry & issued-at check (60s clock skew leeway).
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < nowSec - 60) throw new Error('ID token expired');
  if (typeof payload.iat === 'number' && payload.iat > nowSec + 300) throw new Error('ID token issued in future');

  // Nonce check.
  if (!payload.nonce || String(payload.nonce) !== expectedNonce) throw new Error('ID token nonce mismatch');

  // Verified email + subject check.
  if (payload.email_verified !== true) throw new Error('Google email is not verified');
  const email = String(payload.email ?? '').trim().toLowerCase();
  const subject = String(payload.sub ?? '').trim();
  if (!email || !subject) throw new Error('ID token missing email or sub');

  return {
    provider: 'google',
    subject,
    email,
    name: typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined,
    avatarUrl: typeof payload.picture === 'string' && payload.picture.startsWith('https://') ? payload.picture : null,
  };
}

export function startGoogleOidc(c: Context): string {
  if (!hasGoogleOidc()) throw new Error('Google sign-in is not configured.');
  const { state, codeChallenge, nonce } = createOAuthState({ purpose: 'login_google', withPkce: true, withNonce: true });
  setStateCookie(c, state);
  const url = new URL(env.oidcGoogleAuthUrl);
  url.searchParams.set('client_id', env.oidcGoogleClientId);
  url.searchParams.set('redirect_uri', `${env.serverUrl}/api/auth/google/callback`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce!);
  url.searchParams.set('code_challenge', codeChallenge!);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

export async function finishGoogleOidc(c: Context): Promise<VerifiedIdentity> {
  if (!hasGoogleOidc()) throw new Error('Google sign-in is not configured.');
  if (c.req.query('error')) throw new Error(`Google OIDC error: ${c.req.query('error')}`);
  const state = c.req.query('state');
  const code = c.req.query('code');
  if (!verifyAndClearStateCookie(c, state)) throw new Error('OAuth state cookie mismatch');
  const saved = consumeOAuthState(state, 'login_google');
  if (!saved || !code || !saved.codeVerifier || !saved.nonce) throw new Error('Invalid or expired OAuth state');

  const body = new URLSearchParams({
    client_id: env.oidcGoogleClientId,
    client_secret: env.oidcGoogleClientSecret,
    code,
    code_verifier: saved.codeVerifier,
    grant_type: 'authorization_code',
    redirect_uri: `${env.serverUrl}/api/auth/google/callback`,
  });
  const tokenRes = await fetch(env.oidcGoogleTokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  if (!tokenRes.ok) throw new Error(`Google token exchange failed (${tokenRes.status})`);
  const tokenData = (await tokenRes.json()) as { id_token?: string };
  if (!tokenData.id_token) throw new Error('Google token response missing id_token');
  return verifyGoogleIdToken(tokenData.id_token, saved.nonce);
}

// ---------- GitHub OAuth 2.0 (not OIDC) ----------

export function startGitHubOAuth(c: Context): string {
  if (!hasGithubOAuth()) throw new Error('GitHub sign-in is not configured.');
  const { state, codeChallenge } = createOAuthState({ purpose: 'login_github', withPkce: true });
  setStateCookie(c, state);
  const url = new URL(`${env.oauthGithubBaseUrl}/login/oauth/authorize`);
  url.searchParams.set('client_id', env.oauthGithubClientId);
  url.searchParams.set('redirect_uri', `${env.serverUrl}/api/auth/github/callback`);
  url.searchParams.set('scope', 'read:user user:email');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge!);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export async function finishGitHubOAuth(c: Context): Promise<VerifiedIdentity> {
  if (!hasGithubOAuth()) throw new Error('GitHub sign-in is not configured.');
  if (c.req.query('error')) throw new Error(`GitHub OAuth error: ${c.req.query('error')}`);
  const state = c.req.query('state');
  const code = c.req.query('code');
  if (!verifyAndClearStateCookie(c, state)) throw new Error('OAuth state cookie mismatch');
  const saved = consumeOAuthState(state, 'login_github');
  if (!saved || !code || !saved.codeVerifier) throw new Error('Invalid or expired OAuth state');

  const tokenRes = await fetch(`${env.oauthGithubBaseUrl}/login/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_id: env.oauthGithubClientId,
      client_secret: env.oauthGithubClientSecret,
      code,
      code_verifier: saved.codeVerifier,
      redirect_uri: `${env.serverUrl}/api/auth/github/callback`,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!tokenRes.ok) throw new Error(`GitHub token exchange failed (${tokenRes.status})`);
  const tokenData = (await tokenRes.json()) as { access_token?: string; error?: string };
  if (!tokenData.access_token) throw new Error(`GitHub token missing (${tokenData.error ?? 'unknown'})`);

  const ghHeaders = {
    Authorization: `Bearer ${tokenData.access_token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'chief-of-staff',
  };
  const [userRes, emailsRes] = await Promise.all([
    fetch(`${env.oauthGithubApiUrl}/user`, { headers: ghHeaders, signal: AbortSignal.timeout(15_000) }),
    fetch(`${env.oauthGithubApiUrl}/user/emails`, { headers: ghHeaders, signal: AbortSignal.timeout(15_000) }),
  ]);
  if (!userRes.ok || !emailsRes.ok) throw new Error(`GitHub profile/emails fetch failed (${userRes.status}/${emailsRes.status})`);

  const ghUser = (await userRes.json()) as { id?: number | string; name?: string; login?: string; avatar_url?: string };
  const ghEmails = (await emailsRes.json()) as { email?: string; primary?: boolean; verified?: boolean }[];
  const primaryVerified = Array.isArray(ghEmails)
    ? ghEmails.find((e) => e.primary === true && e.verified === true && typeof e.email === 'string' && e.email.includes('@'))
    : undefined;
  if (!primaryVerified?.email) throw new Error('GitHub account has no primary verified email');
  if (!ghUser?.id) throw new Error('GitHub user response missing id');

  return {
    provider: 'github',
    subject: String(ghUser.id),
    email: primaryVerified.email.trim().toLowerCase(),
    name: (ghUser.name || ghUser.login || undefined)?.trim(),
    avatarUrl: typeof ghUser.avatar_url === 'string' && ghUser.avatar_url.startsWith('https://') ? ghUser.avatar_url : null,
  };
}

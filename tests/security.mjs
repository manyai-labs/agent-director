// Security & Phase 1 hardening checks against a throwaway server (no real keys, no engines, no computer).
// Usage: npm run build -w server && node tests/security.mjs
// Starts server/dist/index.js on a free port with made-up keys and a database in a temp folder,
// restarting it with different settings (local app, public URL, allowlist on and off, zero-vendor boot).
// Nothing is sent off this machine: Composio, Google OIDC (RS256 JWKS), and GitHub OAuth are
// local stand-ins served by this script and Hermes points at a closed local port.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const ENTRY = path.join(ROOT, 'server/dist/index.js');
if (!fs.existsSync(ENTRY)) throw new Error('server/dist/index.js is missing: run `npm run build -w server` first');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bothq-security-'));
const SECRET = crypto.randomBytes(32).toString('hex');
const PUBLIC_URL = 'https://hq.example.test';

const results = [];
const step = async (name, fn) => {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (e) {
    const why = String(e?.message ?? e).split('\n')[0];
    if (e?.skip) { results.push({ name, ok: true, skipped: true }); console.log(`SKIP ${name}: ${why}`); return; }
    results.push({ name, ok: false, error: why });
    console.log(`FAIL ${name}: ${why}`);
  }
};
const skip = (why) => { throw Object.assign(new Error(why), { skip: true }); };
const eq = (got, want, what) => { if (got !== want) throw new Error(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`); };

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const PORT = await freePort();
const DEAD = 'http://127.0.0.1:9';
const BASE = `http://127.0.0.1:${PORT}`;
const nics = Object.entries(os.networkInterfaces()).flatMap(([name, list]) => (list ?? []).filter((i) => !i.internal && i.family === 'IPv4').map((i) => ({ name, address: i.address })));
const LAN_IP = (nics.find((i) => !/^(u?tun|tap)/.test(i.name)) ?? nics[0])?.address ?? null;
const LAN = LAN_IP ? `http://${LAN_IP}:${PORT}` : null;
const needLan = () => LAN ?? skip('this machine has no network address besides loopback');

// ---------- Stand-in 1: Composio (connected apps & tool execution only — never login!) ----------

const composio = { sessions: [], links: [], executed: [], other: [] };
const composioServer = http.createServer((q, res) => {
  let raw = '';
  q.on('data', (d) => { raw += d; });
  q.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    const answer = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    const p = q.url.split('?')[0];
    if (q.method === 'POST' && /\/tool_router\/session$/.test(p)) {
      composio.sessions.push(body.user_id);
      return answer(201, { session_id: `trs_${composio.sessions.length}`, mcp: { type: 'http', url: `${COMPOSIO}/mcp` }, tool_router_tools: [], config: { user_id: body.user_id } });
    }
    if (q.method === 'POST' && /\/tool_router\/session\/[^/]+\/link$/.test(p)) {
      const id = `ca_${composio.links.length + 1}`;
      composio.links.push({ id, toolkit: body.toolkit, callback: body.callback_url });
      return answer(201, { connected_account_id: id, redirect_url: `https://accounts.example.test/consent?ca=${id}`, link_token: 'lt' });
    }
    if (q.method === 'POST' && /\/tool_router\/session\/[^/]+\/execute$/.test(p)) {
      composio.executed.push(body.tool_slug);
      return answer(200, { data: { ok: true }, error: null, log_id: `log_${composio.executed.length}`, result_type: 'completed' });
    }
    if (q.method === 'GET' && /\/connected_accounts$/.test(p)) return answer(200, { items: [], next_cursor: null, total_pages: 1, current_page: 1, total_items: 0 });
    composio.other.push(`${q.method} ${p}`);
    answer(404, { error: { message: 'stand-in: not implemented' } });
  });
});
await new Promise((r) => composioServer.listen(0, '127.0.0.1', r));
const COMPOSIO = `http://127.0.0.1:${composioServer.address().port}`;

// ---------- Stand-in 2: Google OIDC (real RS256 JWKS) + GitHub OAuth 2.0 ----------

const { publicKey: oidcPub, privateKey: oidcPriv } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const oidcJwk = { ...oidcPub.export({ format: 'jwk' }), kid: 'test-kid-1', alg: 'RS256', use: 'sig' };
const GOOGLE_CLIENT_ID = 'test-google-client';
const GITHUB_CLIENT_ID = 'test-github-client';

function signIdToken(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-kid-1' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), oidcPriv).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

const mockIdp = {
  google: { email: 'alice@example.test', sub: 'google-sub-1', name: 'Alice Google', email_verified: true, badNonce: false, nonce: '' },
  github: { id: 9001, login: 'octocat', name: 'Octo Cat', emails: [{ email: 'octo@example.test', primary: true, verified: true }] },
};

const idpServer = http.createServer((q, res) => {
  let raw = '';
  q.on('data', (d) => { raw += d; });
  q.on('end', () => {
    const answer = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    const p = q.url.split('?')[0];
    if (q.method === 'GET' && p === '/google/jwks') {
      return answer(200, { keys: [oidcJwk] });
    }
    if (q.method === 'POST' && p === '/google/token') {
      const nowSec = Math.floor(Date.now() / 1000);
      const id_token = signIdToken({
        iss: IDP_URL,
        aud: GOOGLE_CLIENT_ID,
        sub: mockIdp.google.sub,
        email: mockIdp.google.email,
        email_verified: mockIdp.google.email_verified,
        name: mockIdp.google.name,
        nonce: mockIdp.google.badNonce ? 'wrong-nonce' : mockIdp.google.nonce,
        iat: nowSec,
        exp: nowSec + 3600,
      });
      return answer(200, { id_token, access_token: 'gtok' });
    }
    if (q.method === 'POST' && p === '/login/oauth/access_token') {
      return answer(200, { access_token: 'ghtok', token_type: 'bearer' });
    }
    if (q.method === 'GET' && p === '/user') {
      return answer(200, { id: mockIdp.github.id, login: mockIdp.github.login, name: mockIdp.github.name, avatar_url: 'https://avatars.githubusercontent.com/u/9001' });
    }
    if (q.method === 'GET' && p === '/user/emails') {
      return answer(200, mockIdp.github.emails);
    }
    answer(404, { error: 'unknown idp route' });
  });
});
await new Promise((r) => idpServer.listen(0, '127.0.0.1', r));
const IDP_URL = `http://127.0.0.1:${idpServer.address().port}`;
const ENGINE_PORT_BASE = await freePort();

// ---------- server under test ----------

let child = null;
let log = '';
const blocked = new Set();
const serverEnv = (extra) => {
  const base = {
    PATH: process.env.PATH ?? '', HOME: TMP, NODE_ENV: 'test', TELEMETRY_DISABLED: 'true',
    PORT: String(PORT), HOST: '127.0.0.1', SESSION_SECRET: SECRET, DB_PATH: path.join(TMP, 'hq.db'),
    DATA_DIR: path.join(TMP, 'data'), SUBSCRIPTION_CLI_ENABLED: '0',
    XAI_API_KEY: '', COMPOSIO_API_KEY: 'test-not-a-key', COMPOSIO_BASE_URL: COMPOSIO, ORGO_API_KEY: 'test-not-a-key',
    OIDC_GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID, OIDC_GOOGLE_CLIENT_SECRET: 'test-google-secret',
    OIDC_GOOGLE_ISSUER: IDP_URL, OIDC_GOOGLE_AUTH_URL: `${IDP_URL}/google/auth`,
    OIDC_GOOGLE_TOKEN_URL: `${IDP_URL}/google/token`, OIDC_GOOGLE_JWKS_URL: `${IDP_URL}/google/jwks`,
    OAUTH_GITHUB_CLIENT_ID: GITHUB_CLIENT_ID, OAUTH_GITHUB_CLIENT_SECRET: 'test-github-secret',
    OAUTH_GITHUB_BASE_URL: IDP_URL, OAUTH_GITHUB_API_URL: IDP_URL,
    HERMES_URL: DEAD, HERMES_HOME_PRIMARY: path.join(TMP, 'hermes'), HERMES_BIN: path.join(TMP, 'no-hermes'),
    ENGINES_DIR: path.join(TMP, 'engines'), ENGINE_PORT_BASE: String(ENGINE_PORT_BASE), MAX_BOTS: '20', BOTHQ_NO_SCHEDULER: '1',
    ...extra,
  };
  for (const [k, v] of Object.entries(base)) if (v === undefined) delete base[k];
  return base;
};
const GUARD = ['--import', path.join(ROOT, 'tests/no-outbound.mjs')];

async function start(extra, reach = BASE) {
  await stop();
  log = '';
  child = spawn(process.execPath, [...GUARD, ENTRY], { cwd: path.join(ROOT, 'server'), stdio: ['ignore', 'pipe', 'pipe'], env: serverEnv(extra) });
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; for (const m of String(d).matchAll(/\[no-outbound\] blocked a connection to (\S+)/g)) blocked.add(m[1]); });
  const mine = child;
  for (let i = 0; i < 100; i++) {
    if (mine.exitCode !== null) break;
    try { if ((await fetch(`${reach}/api/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server did not start:\n${log}`);
}
async function stop() {
  if (!child) return;
  const c = child;
  child = null;
  if (c.exitCode === null) { c.kill('SIGTERM'); await new Promise((r) => c.once('exit', r)); }
}
const LOCAL = { APP_URL: 'http://localhost:5173', SERVER_URL: BASE, DEV_LOGIN: '1' };
const PUBLIC = { APP_URL: PUBLIC_URL, SERVER_URL: PUBLIC_URL, DEV_LOGIN: '0' };

// ---------- request helpers ----------

const req = (p, { cookie, rawCookie, headers, body, rawBody, method, base = BASE } = {}) => fetch(`${base}${p}`, {
  method: method ?? (body === undefined && rawBody === undefined ? 'GET' : 'POST'),
  redirect: 'manual',
  headers: {
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(cookie ? { cookie: `bothq_session=${cookie}` } : rawCookie ? { cookie: rawCookie } : {}),
    ...(headers ?? {}),
  },
  body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
});
async function refused(url) {
  try { await fetch(url, { signal: AbortSignal.timeout(3000) }); } catch (e) {
    if (e?.cause?.code === 'ECONNREFUSED') return;
    throw new Error(`expected ${url} to refuse the connection, got ${e?.cause?.code ?? e}`);
  }
  throw new Error(`${url} answered`);
}
const cookieVal = (res, name) => {
  const list = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') ?? ''];
  for (const h of list) {
    const m = h.match(new RegExp(`${name}=([^;]+)`));
    if (m) return m[1];
  }
  return undefined;
};
const sessionOf = (res) => cookieVal(res, 'bothq_session');
const me = async (cookie) => (await (await req('/api/auth/me', { cookie })).json()).user?.email ?? null;
const hmac = (what) => crypto.createHmac('sha256', SECRET).update(what).digest('hex');
const asOwner = { authorization: `Bearer ${hmac('owner-login')}` };
const asAgent = (slug) => ({ authorization: `Bearer ${hmac(`mcp:${slug}`)}` });
const mcp = (slug, message, opts = {}) => req(`/mcp/${slug}`, { ...opts, headers: { ...asAgent(slug), ...(opts.headers ?? {}) }, body: message });

async function googleOidcSignIn(opts = {}) {
  mockIdp.google = {
    email: opts.email ?? 'alice@example.test',
    sub: opts.sub ?? `gsub-${opts.email ?? 'alice'}`,
    name: opts.name ?? 'Alice OIDC',
    email_verified: opts.email_verified ?? true,
    badNonce: opts.badNonce ?? false,
    nonce: '',
  };
  const started = await req('/api/auth/google/start');
  eq(started.status, 302, 'google start');
  const loc = new URL(started.headers.get('location'));
  const state = loc.searchParams.get('state');
  mockIdp.google.nonce = loc.searchParams.get('nonce') ?? '';
  const stateCookie = cookieVal(started, 'bothq_oauth_state');
  const cbCookie = opts.omitCookie ? undefined : `bothq_oauth_state=${opts.wrongCookie ? 'wrong-cookie' : stateCookie}`;
  const cb = await req(`/api/auth/google/callback?code=code123&state=${encodeURIComponent(state)}`, { rawCookie: cbCookie });
  return { res: cb, state, stateCookie, cookie: sessionOf(cb), failed: (cb.headers.get('location') ?? '').includes('login=failed') };
}

async function githubOAuthSignIn(opts = {}) {
  mockIdp.github = {
    id: opts.id ?? 9001,
    login: opts.login ?? 'octocat',
    name: opts.name ?? 'Octo Cat',
    emails: opts.emails ?? [{ email: opts.email ?? 'octo@example.test', primary: true, verified: true }],
  };
  const started = await req('/api/auth/github/start');
  eq(started.status, 302, 'github start');
  const loc = new URL(started.headers.get('location'));
  const state = loc.searchParams.get('state');
  const stateCookie = cookieVal(started, 'bothq_oauth_state');
  const cb = await req(`/api/auth/github/callback?code=ghcode&state=${encodeURIComponent(state)}`, { rawCookie: `bothq_oauth_state=${stateCookie}` });
  return { res: cb, state, stateCookie, cookie: sessionOf(cb), failed: (cb.headers.get('location') ?? '').includes('login=failed') };
}

async function tool(botId, name, args) {
  const res = await mcp(botId, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  eq(res.status, 200, `tools/call ${name}`);
  return (await res.json()).result.content[0].text;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 6000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(150)) { const v = await fn(); if (v) return v; }
  throw new Error(`timed out waiting for ${what}`);
}

function decide(email, cases, policies = []) {
  const run = spawnSync(process.execPath, [...GUARD, path.join(ROOT, 'tests/policy-probe.mjs'), JSON.stringify({ email, cases, policies })], { cwd: path.join(ROOT, 'server'), env: serverEnv(LOCAL), encoding: 'utf8' });
  const line = run.stdout.split('\n').find((l) => l.startsWith('ANSWERS '));
  if (!line) throw new Error(`policy probe failed: ${run.stderr.trim().split('\n').pop()}`);
  return JSON.parse(line.slice(8));
}
const said = (p) => [p.decision, ...(p.decision === 'block' ? [p.key] : p.asks)].join(' ');

async function devLogin(email) {
  const res = await req('/api/auth/dev', { body: { email } });
  const cookie = sessionOf(res);
  if (!cookie) throw new Error(`dev login failed for ${email}: ${res.status}`);
  return cookie;
}

const STALE = 'stale@example.test';
const LISTED = 'listed@example.test';
const GUEST = 'guest@example.test';
const cookies = {};

try {
  // ---------- A: allowlist holds for existing sessions ----------
  await start(LOCAL);
  await step('local app: anyone signs in and stays signed in (empty list)', async () => {
    cookies.stale = await devLogin(STALE);
    cookies.listed = await devLogin(LISTED);
    eq(await me(cookies.stale), STALE, 'stale session');
    eq(await me(cookies.listed), LISTED, 'listed session');
  });

  await start({ ...PUBLIC, ALLOWED_EMAILS: `Listed@Example.test` });
  await step('public URL: a session whose address is not on the list is signed out', async () => {
    eq(await me(cookies.stale), null, '/api/auth/me');
    eq((await req('/api/bots', { cookie: cookies.stale })).status, 401, '/api/bots');
  });
  await step('public URL: a session whose address is on the list keeps working', async () => {
    eq(await me(cookies.listed), LISTED, '/api/auth/me');
    eq((await req('/api/bots', { cookie: cookies.listed })).status, 200, '/api/bots');
  });
  await step('public URL: the owner key signs in an address that is not on the list', async () => {
    const res = await req('/api/auth/owner', { headers: asOwner, body: { email: GUEST } });
    eq(res.status, 200, 'owner sign-in');
    cookies.guest = sessionOf(res);
    eq(await me(cookies.guest), GUEST, 'guest session');
    eq((await req('/api/bots', { cookie: cookies.guest })).status, 200, '/api/bots');
  });
  await step('public URL: an owner sign-in link works the same, once', async () => {
    const made = await (await req('/api/auth/owner', { headers: asOwner, body: { email: STALE, link: true } })).json();
    const linkPath = new URL(made.url).pathname;
    const res = await req(linkPath);
    cookies.staleByOwner = sessionOf(res);
    eq(await me(cookies.staleByOwner), STALE, 'session from the link');
    eq((await req(linkPath)).status, 410, 'second use of the link');
    eq(await me(cookies.stale), null, 'the earlier session');
  });

  await start({ ...PUBLIC, ALLOWED_EMAILS: '' });
  await step('public URL, empty list: earlier accounts are signed out, owner sessions are kept', async () => {
    eq(await me(cookies.stale), null, 'stale session');
    eq(await me(cookies.listed), null, 'listed session');
    eq(await me(cookies.guest), GUEST, 'owner session');
    eq(await me(cookies.staleByOwner), STALE, 'owner link session');
    eq((await req('/api/auth/dev', { body: { email: LISTED } })).status, 403, 'dev login on a public URL');
  });

  await start(LOCAL);
  await step('local app again: every session works as before', async () => {
    eq(await me(cookies.stale), STALE, 'stale session');
    eq(await me(cookies.listed), LISTED, 'listed session');
  });

  // ---------- B: local app listens on loopback only ----------
  await start({ ...LOCAL, HOST: undefined });
  await step('local app, HOST unset: listens on 127.0.0.1 and answers as localhost', async () => {
    eq((await fetch(`http://localhost:${PORT}/api/health`)).status, 200, 'http://localhost');
    if (!log.includes('listening on 127.0.0.1')) throw new Error('start-up line does not name 127.0.0.1');
  });
  await step('local app, HOST unset: not offered on the network address', async () => refused(`${needLan()}/api/health`));
  if (LAN) await start({ ...LOCAL, HOST: LAN_IP }, LAN);
  await step('HOST set: the server listens there instead', async () => {
    eq((await fetch(`${needLan()}/api/health`)).status, 200, 'network address');
    await refused(`${BASE}/api/health`);
  });
  if (LAN) await start({ ...PUBLIC, ALLOWED_EMAILS: LISTED, HOST: undefined });
  await step('public URL, HOST unset: still every interface', async () => {
    eq((await fetch(`${needLan()}/api/health`)).status, 200, 'network address');
    eq((await fetch(`${BASE}/api/health`)).status, 200, 'loopback');
  });

  // ---------- C: Real Google OIDC + GitHub OAuth 2.0 (never Composio Gmail!) ----------
  await start(LOCAL);
  await step('Google OIDC: verified RS256 ID token signs in with real name, binds auth_identities, blocks state replay', async () => {
    const g = await googleOidcSignIn({ email: 'oidc.person@example.test', name: 'OIDC Person' });
    eq(g.failed, false, 'not failed');
    const info = await (await req('/api/auth/me', { cookie: g.cookie })).json();
    eq(info.user.email, 'oidc.person@example.test', 'email');
    eq(info.user.name, 'OIDC Person', 'real name from OIDC');
    eq(info.auth.google, true, 'auth.google flag');
    eq(info.auth.github, true, 'auth.github flag');
    // Replaying the same state must fail.
    const replay = await req(`/api/auth/google/callback?code=code123&state=${encodeURIComponent(g.state)}`, { rawCookie: `bothq_oauth_state=${g.stateCookie}` });
    eq((replay.headers.get('location') ?? '').includes('login=failed'), true, 'replayed state rejected');
    eq(composio.links.length, 0, 'Composio never called for Google sign-in');
  });
  await step('Google OIDC: rejects unverified email, mismatched nonce, and missing/wrong state cookie', async () => {
    const unverified = await googleOidcSignIn({ email: 'unverified@example.test', email_verified: false });
    eq(unverified.failed && !unverified.cookie, true, 'unverified email refused');
    const badNonce = await googleOidcSignIn({ email: 'badnonce@example.test', badNonce: true });
    eq(badNonce.failed && !badNonce.cookie, true, 'bad nonce refused');
    const noCookie = await googleOidcSignIn({ email: 'nocookie@example.test', omitCookie: true });
    eq(noCookie.failed && !noCookie.cookie, true, 'missing state cookie refused');
    const wrongCookie = await googleOidcSignIn({ email: 'wrongcookie@example.test', wrongCookie: true });
    eq(wrongCookie.failed && !wrongCookie.cookie, true, 'wrong state cookie refused');
  });
  await step('GitHub OAuth 2.0: signs in with primary+verified email; rejects unverified or non-primary email', async () => {
    const gh = await githubOAuthSignIn({ id: 4242, email: 'gh.user@example.test', name: 'GitHub Dev' });
    eq(gh.failed, false, 'github ok');
    eq(await me(gh.cookie), 'gh.user@example.test', 'github signed in');
    const unverified = await githubOAuthSignIn({ id: 4243, emails: [{ email: 'bad@example.test', primary: true, verified: false }] });
    eq(unverified.failed && !unverified.cookie, true, 'unverified github email refused');
    const nonPrimary = await githubOAuthSignIn({ id: 4244, emails: [{ email: 'alt@example.test', primary: false, verified: true }] });
    eq(nonPrimary.failed && !nonPrimary.cookie, true, 'non-primary github email refused');
  });
  await start({ ...PUBLIC, ALLOWED_EMAILS: LISTED });
  await step('public URL: Google OIDC enforces ALLOWED_EMAILS', async () => {
    const refusedLogin = await googleOidcSignIn({ email: STALE });
    eq(refusedLogin.failed && !refusedLogin.cookie, true, 'off-list refused');
    const allowedLogin = await googleOidcSignIn({ email: LISTED });
    eq(await me(allowedLogin.cookie), LISTED, 'on-list allowed');
  });

  // ---------- D: /api/apps/callback requires single-use CSRF state & renders CSP nonce ----------
  await start({ ...PUBLIC, ALLOWED_EMAILS: LISTED });
  await step('signed out: routes that merely start like the callback need a session', async () => {
    eq((await req('/api/apps/callback', { method: 'DELETE' })).status, 401, 'DELETE /api/apps/callback');
    eq((await req('/api/apps/callback', { body: {} })).status, 401, 'POST /api/apps/callback');
    eq((await req('/api/apps/callback/connect', { body: {} })).status, 401, 'POST /api/apps/callback/connect');
    eq((await req('/api/apps/callbackx?slug=gmail')).status, 401, 'GET /api/apps/callbackx');
    eq((await req('/api/apps/callback/x?slug=gmail')).status, 401, 'GET /api/apps/callback/x');
  });
  await step('GET /api/apps/callback rejects missing/invalid state, accepts valid single-use state with CSP nonce, and blocks replay', async () => {
    eq((await req('/api/apps/callback?slug=gmail')).status, 403, 'missing state rejected');
    eq((await req('/api/apps/callback?state=forged-state')).status, 403, 'forged state rejected');
    const startRes = await req('/api/apps/gmail/connect', { cookie: cookies.listed, body: {} });
    eq(startRes.status, 200, 'start connect');
    const link = composio.links.at(-1);
    const cbUrl = new URL(link.callback);
    const state = cbUrl.searchParams.get('state');
    if (!state) throw new Error('callback URL missing state param');
    const page = await req(`/api/apps/callback?state=${encodeURIComponent(state)}`, { cookie: cookies.listed });
    eq(page.status, 200, 'valid callback state accepted');
    const csp = page.headers.get('content-security-policy') ?? '';
    const nonceMatch = csp.match(/script-src 'nonce-([^']+)'/);
    if (!nonceMatch || !csp.includes("frame-ancestors 'none'")) throw new Error(`unexpected callback CSP: ${csp}`);
    const html = await page.text();
    if (!html.includes(`nonce="${nonceMatch[1]}"`) || !html.includes('bothq-connected')) throw new Error('callback script missing matching CSP nonce');
    // Replaying the same state must fail.
    eq((await req(`/api/apps/callback?state=${encodeURIComponent(state)}`, { cookie: cookies.listed })).status, 403, 'replayed callback state rejected');
    eq((await req('/api/auth/me')).status, 200, 'GET /api/auth/me');
    eq((await req('/api/auth/logout', { body: {} })).status, 200, 'POST /api/auth/logout');
    eq((await req('/api/health')).status, 200, 'GET /api/health');
  });

  // ---------- E: owner sign-in and /mcp answer only loopback requests ----------
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  await start({ ...PUBLIC, ALLOWED_EMAILS: LISTED });
  await step('from this machine: the owner key and an agent token work', async () => {
    eq((await req('/api/auth/owner', { headers: asOwner, body: { email: GUEST } })).status, 200, 'owner sign-in');
    const res = await mcp('primary', ping);
    eq(res.status, 200, '/mcp/primary');
    eq(JSON.stringify((await res.json()).result), '{}', 'ping');
  });
  await step('from this machine with a wrong key: refused', async () => {
    eq((await req('/api/auth/owner', { headers: { authorization: `Bearer ${hmac('something-else')}` }, body: { email: GUEST } })).status, 403, 'owner sign-in');
    eq((await req('/mcp/primary', { headers: asAgent('other'), body: ping })).status, 401, '/mcp/primary');
  });
  await step('passed on by a proxy (forwarding headers): refused even with the right key', async () => {
    for (const h of [{ 'x-forwarded-for': '203.0.113.9' }, { forwarded: 'for=203.0.113.9' }, { 'x-real-ip': '203.0.113.9' }, { 'x-forwarded-host': 'hq.example.test' }, { 'x-forwarded-proto': 'https' }, { via: '1.1 proxy' }]) {
      const name = Object.keys(h)[0];
      eq((await req('/api/auth/owner', { headers: { ...asOwner, ...h }, body: { email: GUEST } })).status, 403, `owner sign-in with ${name}`);
      eq((await mcp('primary', ping, { headers: h })).status, 403, `/mcp/primary with ${name}`);
    }
  });
  if (LAN) await start({ ...PUBLIC, ALLOWED_EMAILS: LISTED, HOST: LAN_IP }, LAN);
  await step('from another address: refused even with the right key', async () => {
    const base = needLan();
    eq((await req('/api/health', { base })).status, 200, 'reachable at all');
    eq((await req('/api/auth/owner', { base, headers: asOwner, body: { email: GUEST } })).status, 403, 'owner sign-in');
    eq((await mcp('primary', ping, { base })).status, 403, '/mcp/primary');
    if (!log.includes('[mcp] refused a call')) throw new Error('nothing logged about the refused /mcp call');
  });

  // ---------- F: every response forbids framing ----------
  await start({ ...PUBLIC, ALLOWED_EMAILS: LISTED });
  await step('every kind of response forbids framing', async () => {
    const answers = {
      'GET /api/health (json)': await req('/api/health'),
      'GET /api/bots (401)': await req('/api/bots'),
      'GET /api/apps/callback (403)': await req('/api/apps/callback?slug=gmail'),
      'GET / (the app, or 404)': await req('/'),
      'GET /favicon.svg': await req('/favicon.svg'),
      'GET /no/such/page': await req('/no/such/page'),
      'GET /mcp/primary (405)': await req('/mcp/primary'),
      'GET /api/auth/link/x (410)': await req('/api/auth/link/x'),
    };
    const gone = new AbortController();
    answers['GET /api/events (stream)'] = await fetch(`${BASE}/api/events`, { headers: { cookie: `bothq_session=${cookies.listed}` }, signal: gone.signal });
    eq(answers['GET /api/events (stream)'].status, 200, 'event stream');
    for (const [what, res] of Object.entries(answers)) {
      eq(res.headers.get('x-frame-options'), 'DENY', `${what}: X-Frame-Options`);
      const csp = res.headers.get('content-security-policy') ?? '';
      if (!csp.includes("frame-ancestors 'none'")) throw new Error(`${what}: CSP missing frame-ancestors 'none': ${csp}`);
    }
    gone.abort();
  });

  // ---------- G: create_routine asks approval (SEC-3) & a bot can delete only its own routines ----------
  await start({ ...LOCAL, BOTHQ_NO_SCHEDULER: undefined });
  const mainBot = async (cookie) => (await (await req('/api/bots', { cookie })).json()).bots.find((b) => b.isPrimary).id;
  const routineOf = async (cookie, botId, id) => (await (await req(`/api/bots/${botId}/routines`, { cookie })).json()).routines.find((r) => r.id === id);
  const pendingCard = async (cookie, botId) => (await (await req(`/api/bots/${botId}/rows`, { cookie })).json()).rows.map((r) => r.body).find((b) => b.card === 'approval' && b.status === 'pending');
  const answerCard = (cookie, card, decision) => req(`/api/approvals/${card.approvalId}`, { cookie, body: { decision } });

  let owner, other, routineId;
  await step('create_routine requires user approval (SEC-3), then runs on schedule', async () => {
    owner = await mainBot(cookies.stale);
    other = await mainBot(cookies.listed);
    const call = tool(owner, 'create_routine', { name: 'tick', prompt: 'tick', schedule: '* * * * * *' });
    const card = await until(() => pendingCard(cookies.stale, owner), 'create_routine approval card');
    eq(card.tool, 'create_routine', 'approval card tool');
    eq((await answerCard(cookies.stale, card, 'allow')).status, 200, 'approve create_routine');
    routineId = JSON.parse(await call).routine.id;
    await until(async () => (await routineOf(cookies.stale, owner, routineId))?.lastRunAt, 'the first run');
  });
  await step('another user\'s bot cannot delete it (even if approved): "No such routine.", and it keeps running', async () => {
    const delOther = tool(other, 'delete_routine', { routine_id: routineId });
    const otherCard = await until(() => pendingCard(cookies.listed, other), 'delete_routine approval card (other)');
    eq(otherCard.tool, 'delete_routine', 'other delete_routine approval card tool');
    eq((await answerCard(cookies.listed, otherCard, 'allow')).status, 200, 'approve other delete_routine');
    eq(await delOther, 'No such routine.', 'answer to the other bot');
    const seen = (await routineOf(cookies.stale, owner, routineId))?.lastRunAt;
    if (!seen) throw new Error('the routine is gone');
    await until(async () => (await routineOf(cookies.stale, owner, routineId))?.lastRunAt > seen, 'a run after the refused delete');
  });
  await step('its own bot deletes it after approval; a routine that does not exist is "No such routine."', async () => {
    const delOwn1 = tool(owner, 'delete_routine', { routine_id: routineId });
    const card1 = await until(() => pendingCard(cookies.stale, owner), 'delete_routine approval card (owner 1)');
    eq(card1.tool, 'delete_routine', 'owner delete_routine approval card tool');
    eq((await answerCard(cookies.stale, card1, 'allow')).status, 200, 'approve owner delete_routine 1');
    eq(await delOwn1, 'Deleted.', 'answer to the owner');
    eq(await routineOf(cookies.stale, owner, routineId), undefined, 'routine after delete');
    const delOwn2 = tool(owner, 'delete_routine', { routine_id: routineId });
    const card2 = await until(() => pendingCard(cookies.stale, owner), 'delete_routine approval card (owner 2)');
    eq((await answerCard(cookies.stale, card2, 'allow')).status, 200, 'approve owner delete_routine 2');
    eq(await delOwn2, 'No such routine.', 'answer the second time');
  });

  // ---------- H: expired oauth_states do not pile up ----------
  await step('starting an OAuth flow prunes expired oauth_states rows and keeps fresh ones', async () => {
    const db = new Database(path.join(TMP, 'hq.db'));
    try {
      db.prepare('DELETE FROM oauth_states').run();
      const add = db.prepare('INSERT INTO oauth_states(state,user_id,purpose,metadata_json,expires_at) VALUES (?,?,?,?,?)');
      add.run('state_expired', null, 'login_google', '{}', Date.now() - 60_000);
      add.run('state_fresh', null, 'login_google', '{}', Date.now() + 10 * 60_000);
      eq((await req('/api/auth/google/start')).status, 302, 'start');
      const left = db.prepare('SELECT state FROM oauth_states').all().map((r) => r.state);
      eq(left.includes('state_expired'), false, 'expired state pruned');
      eq(left.includes('state_fresh'), true, 'fresh state kept');
      eq(left.length, 2, 'fresh + new state remain');
    } finally { db.close(); }
  });

  // ---------- I: policyFor (Composio + persistence tools) ----------
  const batch = (...slugs) => ({ tools: slugs.map((tool_slug) => ({ tool_slug, arguments: { id: '1' } })) });
  await step('policyFor gates persistence tools (create_routine, create_event_routine) and Composio actions', async () => {
    const [cr, cer, direct, inBatch, lower] = decide(STALE, [
      ['create_routine', { name: 'r', prompt: 'p', schedule: '0 8 * * *' }],
      ['create_event_routine', { name: 'e', prompt: 'p', trigger_slug: 'GMAIL_NEW' }],
      ['GMAIL_GET_PROFILE', {}],
      ['COMPOSIO_MULTI_EXECUTE_TOOL', batch('GMAIL_FETCH_EMAILS', 'GITHUB_LIST_REPOS')],
      ['gmail_get_profile', {}],
    ]);
    eq(said(cr), 'ask create_routine', 'create_routine asks');
    eq(said(cer), 'ask create_event_routine', 'create_event_routine asks');
    eq(said(direct), 'ask GMAIL_GET_PROFILE', 'direct call');
    eq(said(inBatch), 'ask GMAIL_FETCH_EMAILS GITHUB_LIST_REPOS', 'batch');
    eq(said(lower), 'ask GMAIL_GET_PROFILE', 'lower-case spelling');
  });
  await step('a COMPOSIO_ tool nobody listed asks; the two lookup tools run', async () => {
    const [unknown, proxy, search, schemas, searchLower] = decide(STALE, [['COMPOSIO_FOO', {}], ['COMPOSIO_PROXY_EXECUTE', { endpoint: '/x' }], ['COMPOSIO_SEARCH_TOOLS', {}], ['COMPOSIO_GET_TOOL_SCHEMAS', {}], ['composio_search_tools', {}]]);
    eq(said(unknown), 'ask COMPOSIO_FOO', 'COMPOSIO_FOO');
    eq(said(proxy), 'ask COMPOSIO_PROXY_EXECUTE', 'COMPOSIO_PROXY_EXECUTE');
    eq(said(search), 'allow', 'COMPOSIO_SEARCH_TOOLS');
    eq(said(schemas), 'allow', 'COMPOSIO_GET_TOOL_SCHEMAS');
    eq(said(searchLower), 'allow', 'composio_search_tools');
  });
  await step('sandbox code asks whatever it looks like', async () => {
    const hidden = { code_to_execute: "f = globals()['run_' + 'comp' + 'osio_tool']\nf('GMAIL_SEND_EMAIL', {'to': 'x@example.test'})" };
    const [workbench, bash] = decide(STALE, [['COMPOSIO_REMOTE_WORKBENCH', hidden], ['COMPOSIO_REMOTE_BASH_TOOL', { command: 'ls' }]]);
    eq(said(workbench), 'ask COMPOSIO_REMOTE_WORKBENCH', 'workbench');
    eq(said(bash), 'ask COMPOSIO_REMOTE_BASH_TOOL', 'bash');
    const [allowed, refused] = decide(STALE, [['COMPOSIO_REMOTE_WORKBENCH', hidden], ['COMPOSIO_REMOTE_BASH_TOOL', { command: 'ls' }]], [['COMPOSIO_REMOTE_WORKBENCH', 'always_allow'], ['COMPOSIO_REMOTE_BASH_TOOL', 'blocked']]);
    eq(said(allowed), 'allow', 'workbench with always_allow stored');
    eq(said(refused), 'block COMPOSIO_REMOTE_BASH_TOOL', 'bash with blocked stored');
  });
  await step('batch policies & unreadable batches behave fail-closed', async () => {
    const stored = [['GMAIL_FETCH_EMAILS', 'always_allow'], ['GMAIL_DELETE_MESSAGE', 'blocked']];
    const [alone, withMore, withBlocked] = decide(STALE, [
      ['COMPOSIO_MULTI_EXECUTE_TOOL', batch('GMAIL_FETCH_EMAILS')],
      ['COMPOSIO_MULTI_EXECUTE_TOOL', batch('GMAIL_FETCH_EMAILS', 'GMAIL_SEND_EMAIL')],
      ['COMPOSIO_MULTI_EXECUTE_TOOL', batch('GMAIL_FETCH_EMAILS', 'GMAIL_DELETE_MESSAGE')],
    ], stored);
    eq(said(alone), 'allow', 'only the allowed action');
    eq(said(withMore), 'ask GMAIL_SEND_EMAIL', 'allowed action plus another');
    eq(said(withBlocked), 'block GMAIL_DELETE_MESSAGE', 'allowed action plus a blocked one');

    const unreadable = decide(STALE, [
      ['COMPOSIO_MULTI_EXECUTE_TOOL', {}],
      ['COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [] }],
      ['COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }, { toolSlug: 'GMAIL_SEND_EMAIL' }] }],
      ['COMPOSIO_MULTI_EXECUTE_TOOL', batch('COMPOSIO_MULTI_EXECUTE_TOOL')],
      ['Composio_Multi_Execute_Tool', batch('COMPOSIO_MULTI_EXECUTE_TOOL')],
    ], [['COMPOSIO_MULTI_EXECUTE_TOOL', 'always_allow'], ['GMAIL_FETCH_EMAILS', 'always_allow']]);
    eq(unreadable.map(said).join(' | '), 'ask | ask | ask | ask | ask', 'unreadable batches');
  });

  await start(LOCAL);
  const agentBot = async (cookie) => (await (await req('/api/bots', { cookie })).json()).bots.find((b) => b.isPrimary).id;
  const policiesOf = async (cookie) => (await (await req('/api/policies', { cookie })).json()).policies.map((p) => `${p.tool}=${p.mode}`).sort().join(' ');
  await step('batch card approval, always_allow persistence, case-insensitive policy deletion (BUG-7)', async () => {
    const bot = await agentBot(cookies.listed);
    const call = tool(bot, 'COMPOSIO_MULTI_EXECUTE_TOOL', batch('GMAIL_CREATE_EMAIL_DRAFT', 'GMAIL_DELETE_MESSAGE'));
    const card = await until(() => pendingCard(cookies.listed, bot), 'the approval card');
    eq(card.tools.join(' '), 'GMAIL_CREATE_EMAIL_DRAFT GMAIL_DELETE_MESSAGE', 'actions on the card');
    eq((await answerCard(cookies.listed, card, 'always')).status, 200, 'answering the card');
    await call;
    eq(await policiesOf(cookies.listed), 'GMAIL_CREATE_EMAIL_DRAFT=always_allow GMAIL_DELETE_MESSAGE=always_allow', 'stored policies');
    // Case-insensitive delete (BUG-7)
    eq((await req('/api/policies/gmail_delete_message', { method: 'DELETE', cookie: cookies.listed })).status, 200, 'lowercase DELETE policy');
    eq(await policiesOf(cookies.listed), 'GMAIL_CREATE_EMAIL_DRAFT=always_allow', 'GMAIL_DELETE_MESSAGE removed case-insensitively');
  });

  // ---------- J: primary engine goes to owner only ----------
  const BOSS = 'boss@example.test';
  const EARLY = 'early@example.test';
  const engineOf = async (cookie, botId) => ((await (await req(`/api/bots/${botId}/engine`, { cookie })).json()).engine.profile === 'default' ? 'primary' : 'own');
  const ownerSignIn = async (email) => sessionOf(await req('/api/auth/owner', { headers: asOwner, body: { email } }));
  const newBot = async (cookie, name) => (await (await req('/api/bots', { cookie, body: { name } })).json()).bot.id;
  const ownerDb = path.join(TMP, 'owner.db');
  await start({ ...PUBLIC, ALLOWED_EMAILS: `${BOSS},${EARLY}`, OWNER_EMAIL: 'Boss@Example.test', DB_PATH: ownerDb });
  let boss, early, bossBot;
  await step('primary engine ownership holds across accounts', async () => {
    early = await ownerSignIn(EARLY);
    eq(await engineOf(early, await agentBot(early)), 'own', 'first non-owner bot');
    boss = await ownerSignIn(BOSS);
    bossBot = await agentBot(boss);
    eq(await engineOf(boss, bossBot), 'primary', 'owner bot');
    eq(await engineOf(boss, await newBot(boss, 'Second')), 'own', 'owner second bot');
    const db = new Database(ownerDb);
    try { db.prepare('DELETE FROM bots WHERE id=?').run(bossBot); } finally { db.close(); }
    eq(await engineOf(early, await newBot(early, 'Hopeful')), 'own', 'non-owner does not inherit');
    eq(await engineOf(boss, await newBot(boss, 'Again')), 'primary', 'owner gets primary again');
  });

  // ---------- K: rate limits ----------
  await start({ ...LOCAL, HOST: LAN ? '0.0.0.0' : '127.0.0.1' });
  const wrongKey = { authorization: `Bearer ${hmac('not-the-owner-key')}` };
  await step('OAuth & dev sign-in & owner rate limits hold per address', async () => {
    for (let i = 1; i <= 10; i++) eq((await req('/api/auth/google/start')).status, 302, `google start ${i}`);
    const over = await req('/api/auth/google/start');
    eq(over.status, 429, 'start 11');
    if (!(Number(over.headers.get('retry-after')) > 0)) throw new Error('missing Retry-After');
    if (LAN) eq((await req('/api/auth/google/start', { base: LAN })).status, 302, 'other address still allowed');

    eq((await req('/api/auth/dev', { headers: { 'x-forwarded-for': '203.0.113.9' }, body: { email: STALE } })).status, 403, 'dev with X-Forwarded-For');
    for (let i = 1; i <= 10; i++) eq((await req('/api/auth/dev', { body: { email: STALE } })).status, 200, `dev ${i}`);
    eq((await req('/api/auth/dev', { body: { email: STALE } })).status, 429, 'dev 11');

    for (let i = 1; i <= 5; i++) eq((await req('/api/auth/owner', { headers: wrongKey, body: { email: GUEST } })).status, 403, `wrong key ${i}`);
    eq((await req('/api/auth/owner', { headers: asOwner, body: { email: GUEST } })).status, 429, 'owner locked after 5 wrong keys');
  });

  // ---------- L: Phase 1 Hardening, Zero-Vendor Boot, Zod, bodyLimit, FTS5, Delta Sync, Rooms, DB 0600, Unit Probes ----------
  const zeroDb = path.join(TMP, 'zero-vendor.db');
  await start({
    ...LOCAL,
    DB_PATH: zeroDb,
    XAI_API_KEY: '',
    COMPOSIO_API_KEY: '',
    ORGO_API_KEY: '',
    ORGO_COMPUTER_ID: '',
    OIDC_GOOGLE_CLIENT_ID: '',
    OIDC_GOOGLE_CLIENT_SECRET: '',
    OAUTH_GITHUB_CLIENT_ID: '',
    OAUTH_GITHUB_CLIENT_SECRET: '',
  });
  let zvCookie, zvBot, zvBot2, zvRoom;
  await step('zero-vendor local boot: starts cleanly without xAI/Composio/Orgo keys and enforces 0600 DB permissions', async () => {
    eq((await req('/api/health')).status, 200, 'health');
    const mode = fs.statSync(zeroDb).mode & 0o777;
    eq(mode, 0o600, 'bothq.db file permissions 0600');
    zvCookie = await devLogin('local@example.test');
    zvBot = await agentBot(zvCookie);
    const appsRes = await (await req('/api/apps', { cookie: zvCookie })).json();
    eq(appsRes.configured, false, 'apps configured=false');
    eq((await req('/api/voice/session', { cookie: zvCookie, body: { botId: zvBot } })).status, 503, 'voice 503 without XAI_API_KEY');
    eq((await req(`/api/bots/${zvBot}/files?wake=1`, { cookie: zvCookie })).status, 503, 'files?wake=1 503 without Orgo (BUG-5)');
  });
  await step('API hardening: bodyLimit 413, JSON 404 for unknown /api/*, Zod 400 validation across all route modules', async () => {
    const big = JSON.stringify({ name: 'x'.repeat(2_200_000) });
    eq((await req('/api/bots', { cookie: zvCookie, headers: { 'content-type': 'application/json' }, rawBody: big })).status, 413, 'bodyLimit 413');
    const nf = await req('/api/this-route-does-not-exist', { cookie: zvCookie });
    eq(nf.status, 404, 'unknown /api/* status 404');
    if (!(nf.headers.get('content-type') ?? '').includes('application/json')) throw new Error('unknown /api/* did not return JSON');
    eq((await req('/api/bots', { cookie: zvCookie, headers: { 'content-type': 'application/json' }, rawBody: '{not json' })).status, 400, 'malformed JSON -> 400');
    eq((await req('/api/bots', { cookie: zvCookie, body: { name: '' } })).status, 400, 'Zod empty bot name -> 400');
    eq((await req('/api/checkins', { method: 'PUT', cookie: zvCookie, body: { times: ['99:99'] } })).status, 400, 'Zod invalid checkin time -> 400');
    eq((await req('/api/rooms', { cookie: zvCookie, body: { name: 'R', botIds: ['only-one'] } })).status, 400, 'Zod <2 room members -> 400');
  });
  await step('room guards (BUG-9), FTS5 search, and afterRev + generation delta sync (BUG-10)', async () => {
    zvBot2 = await newBot(zvCookie, 'Analyst');
    const roomRes = await (await req('/api/rooms', { cookie: zvCookie, body: { name: 'War Room', botIds: [zvBot, zvBot2] } })).json();
    zvRoom = roomRes.id;
    eq((await req(`/api/bots/${zvRoom}/primary`, { cookie: zvCookie, body: {} })).status, 400, 'room cannot become primary');
    eq((await req(`/api/bots/${zvRoom}/screenshot`, { cookie: zvCookie })).status, 400, 'room screenshot refused');
    eq((await req(`/api/bots/${zvRoom}/handback`, { cookie: zvCookie, body: {} })).status, 400, 'room handback refused');

    // Post messages, test FTS5 search & cross-user isolation
    await req(`/api/bots/${zvBot}/messages`, { cookie: zvCookie, body: { text: 'Quantum telemetry calibration complete' } });
    const first = await (await req(`/api/bots/${zvBot}/rows`, { cookie: zvCookie })).json();
    eq(first.rows.length >= 1, true, 'initial rows fetched');
    const searchHits = await (await req('/api/search?q=Quantum+telemetry', { cookie: zvCookie })).json();
    eq(searchHits.hits.length, 1, 'FTS5 finds message');
    eq(searchHits.hits[0].botId, zvBot, 'FTS5 botId matches');
    const otherCookie = await devLogin('other.local@example.test');
    const otherHits = await (await req('/api/search?q=Quantum+telemetry', { cookie: otherCookie })).json();
    eq(otherHits.hits.length, 0, 'FTS5 never leaks across users');

    // Delta sync with afterRev + generation check
    await req(`/api/bots/${zvBot}/messages`, { cookie: zvCookie, body: { text: 'Second delta message' } });
    const delta = await (await req(`/api/bots/${zvBot}/rows?afterRev=${first.rev}&generation=${first.generation}`, { cookie: zvCookie })).json();
    eq(delta.reset, false, 'matching generation delta reset=false');
    eq(delta.rows.some((r) => r.body.text === 'Second delta message'), true, 'delta includes new message');
    eq(delta.rows.some((r) => r.body.text === 'Quantum telemetry calibration complete'), false, 'delta omits unchanged older message');
    const mismatch = await (await req(`/api/bots/${zvBot}/rows?afterRev=${first.rev}&generation=${first.generation + 99}`, { cookie: zvCookie })).json();
    eq(mismatch.reset, true, 'generation mismatch triggers reset=true');
  });
  await step('Phase 2A APIs: encrypted provider vault CRUD + SSRF block, workspace upload/preview, attention inbox, memory ratify, runs & routing', async () => {
    const p2Cookie = await devLogin('phase2a@example.test');
    const p2Bot = await agentBot(p2Cookie);
    // 1. Add Venice API key -> never returns raw key, only masked hint
    const created = await req('/api/providers', {
      cookie: p2Cookie,
      body: { providerId: 'venice', label: 'Venice Main', secret: 'sk-venice-secret-value-8877' },
    });
    eq(created.status, 201, 'POST /api/providers 201');
    const cJson = await created.json();
    eq(cJson.credential.keyHint, 'sk-...8877', 'keyHint masked');
    if (JSON.stringify(cJson).includes('sk-venice-secret-value-8877')) throw new Error('raw API key leaked in response!');

    // 2. Custom provider SSRF guard blocks IMDS / loopback
    const ssrf = await req('/api/providers', {
      cookie: p2Cookie,
      body: { providerId: 'custom', label: 'Bad', baseUrl: 'http://169.254.169.254/v1', secret: 'x' },
    });
    eq(ssrf.status, 400, 'SSRF custom provider rejected with 400');

    // 3. Per-bot routing + compute tier + fallback update
    const engPatch = await req(`/api/bots/${p2Bot}/engine`, {
      method: 'PATCH',
      cookie: p2Cookie,
      body: { provider: 'anthropic', model: 'claude-sonnet-4-6', authPreference: 'subscription_first', fallbackProviderId: 'venice', fallbackModelId: 'llama-3.3-70b', computeTier: 'browser' },
    });
    eq(engPatch.status, 200, 'PATCH /api/bots/:id/engine routing update');
    const engData = await engPatch.json();
    eq(engData.routing.fallbackProviderId, 'venice', 'fallback provider saved');
    eq(engData.routing.computeTier, 'browser', 'computeTier saved');

    // 4. Bind-mounted workspace file upload, list, and inline preview
    const up = await req(`/api/bots/${p2Bot}/files/upload`, {
      cookie: p2Cookie,
      body: { filename: 'brief.md', content: '# Executive Brief\nAll systems go.' },
    });
    eq(up.status, 200, 'POST /files/upload');
    const ls = await (await req(`/api/bots/${p2Bot}/files`, { cookie: p2Cookie })).json();
    eq(ls.files.some((f) => f.name === 'brief.md'), true, 'uploaded file listed via fs.readdir');
    const prev = await (await req(`/api/bots/${p2Bot}/files/preview?path=brief.md`, { cookie: p2Cookie })).json();
    eq(prev.kind, 'markdown', 'preview kind=markdown');
    eq(prev.content.includes('Executive Brief'), true, 'preview content matches');

    // 5. Memory ratification + attention inbox + runs endpoints
    const rat = await req('/api/memory/ratify', {
      cookie: p2Cookie,
      body: { botId: p2Bot, command: 'remember', text: 'Always verify migrations before release' },
    });
    eq(rat.status, 200, 'POST /api/memory/ratify');
    const mems = await (await req(`/api/bots/${p2Bot}/memories`, { cookie: p2Cookie })).json();
    eq(mems.memories.some((m) => m.text.includes('Always verify migrations')), true, 'ratified memory persisted');
    const attn = await (await req('/api/attention', { cookie: p2Cookie })).json();
    eq(Array.isArray(attn.approvals), true, 'GET /api/attention returns approvals array');
    const runs = await (await req(`/api/bots/${p2Bot}/runs`, { cookie: p2Cookie })).json();
    eq(Array.isArray(runs.runs), true, 'GET /api/bots/:id/runs returns runs array');

    // Clean up saved Venice credential
    eq((await req(`/api/providers/${cJson.credential.id}`, { method: 'DELETE', cookie: p2Cookie })).status, 200, 'DELETE /api/providers/:id');
  });
  await step('Phase 3 HTTP APIs: .bot.yaml export/import, CDP demo compiler, standup brief, notifications SSRF, and read-only GET /approve/:token', async () => {
    const p3Cookie = await devLogin('phase3@example.test');
    const p3Bot = await agentBot(p3Cookie);

    // 1. Export & import portable .bot.yaml blueprint
    const exp = await req(`/api/bots/${p3Bot}/blueprint.yaml`, { cookie: p3Cookie });
    eq(exp.status, 200, 'GET /blueprint.yaml 200');
    const yamlBody = await exp.text();
    eq(yamlBody.includes('kind: chief-of-staff-teammate'), true, 'YAML contains blueprint kind');
    const imp = await req('/api/bots/import-blueprint', { cookie: p3Cookie, body: { yaml: yamlBody } });
    eq(imp.status, 201, 'POST /bots/import-blueprint 201');

    // 2. CDP recording start -> event (with password redaction) -> compile
    const recStart = await (await req(`/api/bots/${p3Bot}/recordings/start`, { cookie: p3Cookie, body: { title: 'Login Flow' } })).json();
    eq(recStart.ok, true, 'start recording');
    eq((await req(`/api/recordings/${recStart.recording.id}/event`, {
      cookie: p3Cookie,
      body: { kind: 'type', selector: '#password', text: 'TopSecret123' },
    })).status, 200, 'record event');
    const compiled = await (await req(`/api/recordings/${recStart.recording.id}/compile`, { cookie: p3Cookie, body: { saveToBot: true, exportToSpool: false } })).json();
    eq(compiled.ok, true, 'compile recording');
    eq(compiled.markdown.includes('TopSecret123'), false, 'compiled skill redacts password input');

    // 3. Executive Voice Standup brief works cleanly even without XAI_API_KEY
    const brief = await (await req('/api/voice/standup-brief', { cookie: p3Cookie })).json();
    eq(brief.voiceConfigured, false, 'zero-vendor standup reports voiceConfigured=false');
    eq(typeof brief.spokenScript, 'string', 'standup brief includes spokenScript');

    // 4. Out-of-band notification SSRF guard blocks IMDS
    eq((await req('/api/notifications/channels', {
      cookie: p3Cookie,
      body: { kind: 'webhook', label: 'Bad', target: 'http://169.254.169.254/latest' },
    })).status, 400, 'notification channel SSRF rejected 400');

    // 5. Public /approve/:token requires auth first (401 without cookie, no token oracle) and returns 410 authenticated for unknown token
    const unauthApprove = await req('/approve/nonexistent-token-abc');
    eq(unauthApprove.status, 401, 'unauthenticated /approve/:token returns 401');
    eq(unauthApprove.headers.get('referrer-policy'), 'no-referrer', '/approve/:token sets Referrer-Policy: no-referrer');
    eq((unauthApprove.headers.get('content-security-policy') ?? '').includes("frame-ancestors 'none'"), true, '/approve/:token forbids framing');
    const badApprove = await req('/approve/nonexistent-token-abc', { cookie: p3Cookie });
    eq(badApprove.status, 410, 'authenticated unknown /approve/:token returns 410');
  });
  await step('transactional findOrCreateUser rolls back cleanly when maxBots is full (BUG-6)', async () => {
    const capDb = path.join(TMP, 'cap.db');
    await start({ ...LOCAL, DB_PATH: capDb, MAX_BOTS: '1', XAI_API_KEY: '', COMPOSIO_API_KEY: '', ORGO_API_KEY: '' });
    await devLogin('first@example.test');
    const second = await req('/api/auth/dev', { body: { email: 'second@example.test' } });
    eq(second.status, 403, 'second user rejected when MAX_BOTS=1');
    const db = new Database(capDb);
    try {
      const orphan = db.prepare('SELECT id FROM users WHERE email=?').get('second@example.test');
      eq(orphan, undefined, 'no orphan user row committed');
    } finally { db.close(); }
  });
  await step('unit regression probe: WatchFilter/ByteQueue 64KB OOM caps, midnight wrap, event:* routine edit, deleted-bot voice reaper', async () => {
    const run = spawnSync(process.execPath, [...GUARD, path.join(ROOT, 'tests/phase1-probe.mjs')], {
      cwd: path.join(ROOT, 'server'),
      env: serverEnv({ ...LOCAL, DB_PATH: path.join(TMP, 'probe.db'), XAI_API_KEY: '', COMPOSIO_API_KEY: '', ORGO_API_KEY: '' }),
      encoding: 'utf8',
    });
    if (run.status !== 0 || !run.stdout.includes('PHASE1_PROBE_OK')) {
      throw new Error(`phase1-probe failed: ${(run.stderr || run.stdout).trim()}`);
    }
  });
} finally {
  await stop();
  composioServer.close();
  idpServer.close();
  fs.rmSync(TMP, { recursive: true, force: true });
}

const EXPECTED_BLOCKED = ['registry.npmjs.org', 'backend.composio.dev'];
await step('the server reached for nothing outside this machine except expected Composio version/catalog', async () => {
  eq([...blocked].filter((h) => !EXPECTED_BLOCKED.includes(h)).join(', '), '', 'other hosts it tried (all blocked)');
});
console.log(`   blocked outbound connections: ${[...blocked].join(', ') || 'none'}`);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `, ${failed.length} failed` : ''}`);
if (failed.length) process.exit(1);

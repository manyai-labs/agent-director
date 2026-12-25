import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env ${name}`);
  return v;
}

/** Expand leading `~` or `~/` to the current user's home directory. */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Optional secret from NAME, or from the file named by NAME_FILE (so keys need not sit in .env). */
function optSecret(name: string): string {
  const direct = process.env[name]?.trim();
  if (direct) return direct;
  const file = process.env[`${name}_FILE`]?.trim();
  if (file) return fs.readFileSync(expandHome(file), 'utf8').trim();
  return '';
}

/**
 * SESSION_SECRET signs sessions, the agents' /mcp tokens and the owner sign-in key, so a guessable
 * one (the placeholder from .env.example, or anything short) would let anyone in.
 */
function sessionSecret(): string {
  const v = req('SESSION_SECRET');
  if (/^change-me/i.test(v) || v.length < 16) {
    throw new Error('SESSION_SECRET is the example placeholder or too short. Set it to a long random value, e.g. `openssl rand -hex 32`.');
  }
  return v;
}

/** True for http(s)://localhost, 127.x.x.x and [::1] URLs. */
export function isLoopbackUrl(u: string): boolean {
  try {
    const h = new URL(u).hostname.replace(/^\[|\]$/g, '');
    return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
  } catch {
    return false;
  }
}

/** BOTHQ_<name>, or GROKBOT_<name> as set up before the project was renamed. */
export function compatEnv(name: string): string | undefined {
  return process.env[`BOTHQ_${name}`] ?? process.env[`GROKBOT_${name}`];
}

/** Default database file. One made before the rename (data/grokbot.db) keeps being used. */
function defaultDbPath(): string {
  const current = new URL('../../data/bothq.db', import.meta.url).pathname;
  const legacy = new URL('../../data/grokbot.db', import.meta.url).pathname;
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

const REPO_ROOT = path.resolve(new URL('../..', import.meta.url).pathname);

/** Resolve relative paths against the repository root so `DB_PATH=./data/bothq.db` works identically from `server/` and repo root. */
function resolveRepoPath(p: string): string {
  const expanded = expandHome(p);
  return path.isAbsolute(expanded) ? expanded : path.resolve(REPO_ROOT, expanded);
}

const hermesHome = expandHome(process.env.HERMES_HOME_PRIMARY ?? path.join(os.homedir(), '.hermes'));
const appUrl = process.env.APP_URL ?? 'http://localhost:5173';
const resolvedDbPath = resolveRepoPath(process.env.DB_PATH ?? defaultDbPath());
const dataDir = resolveRepoPath(process.env.DATA_DIR ?? path.dirname(resolvedDbPath));

export const env = {
  port: Number(process.env.PORT ?? 8787),
  /**
   * Interface to listen on. Unset = this machine only (127.0.0.1) while APP_URL is a local address,
   * so a development server is not offered to the whole network; otherwise every interface (what an
   * Orgo public URL needs). HOST, when set, always wins.
   */
  host: process.env.HOST || (isLoopbackUrl(appUrl) ? '127.0.0.1' : undefined),
  appUrl,
  /** Public URL of this server, used for OAuth callbacks. */
  serverUrl: (process.env.SERVER_URL ?? `http://localhost:${process.env.PORT ?? 8787}`).replace(/\/+$/, ''),
  /** The app is only reachable at a local address (development). Some conveniences are limited to this. */
  localOnly: isLoopbackUrl(appUrl),
  dataDir,

  // ---- Optional vendor adapters (zero-vendor local boot supported) ----
  xaiKey: optSecret('XAI_API_KEY'),
  xaiModel: process.env.XAI_MODEL ?? 'grok-4.7',
  composioKey: optSecret('COMPOSIO_API_KEY'),
  /** @deprecated Legacy Orgo API key (gated behind LEGACY_ORGO_ENABLED=1). */
  orgoKey: process.env.LEGACY_ORGO_ENABLED === '1' ? optSecret('ORGO_API_KEY') : '',

  // ---- Auth (Google OIDC + GitHub OAuth 2.0 + local dev / owner key) ----
  sessionSecret: sessionSecret(),
  oidcGoogleClientId: (process.env.OIDC_GOOGLE_CLIENT_ID ?? '').trim(),
  oidcGoogleClientSecret: optSecret('OIDC_GOOGLE_CLIENT_SECRET'),
  oidcGoogleIssuer: (process.env.OIDC_GOOGLE_ISSUER ?? 'https://accounts.google.com').replace(/\/+$/, ''),
  oidcGoogleAuthUrl: (process.env.OIDC_GOOGLE_AUTH_URL ?? 'https://accounts.google.com/o/oauth2/v2/auth').trim(),
  oidcGoogleTokenUrl: (process.env.OIDC_GOOGLE_TOKEN_URL ?? 'https://oauth2.googleapis.com/token').trim(),
  oidcGoogleJwksUrl: (process.env.OIDC_GOOGLE_JWKS_URL ?? 'https://www.googleapis.com/oauth2/v3/certs').trim(),

  oauthGithubClientId: (process.env.OAUTH_GITHUB_CLIENT_ID ?? '').trim(),
  oauthGithubClientSecret: optSecret('OAUTH_GITHUB_CLIENT_SECRET'),
  oauthGithubBaseUrl: (process.env.OAUTH_GITHUB_BASE_URL ?? 'https://github.com').replace(/\/+$/, ''),
  oauthGithubApiUrl: (process.env.OAUTH_GITHUB_API_URL ?? 'https://api.github.com').replace(/\/+$/, ''),

  allowLocalModelUrls: process.env.ALLOW_LOCAL_MODEL_URLS === '1',

  // ---- Phase 2A: AuthVault, Local Subscription CLIs, Ali Memory, 3-Tier Compute ----
  vaultMasterKey: optSecret('VAULT_MASTER_KEY'),
  /** Enable local Claude / Codex CLI subscriptions in single-owner local mode (default '1' locally). */
  subscriptionCliEnabled: process.env.SUBSCRIPTION_CLI_ENABLED !== undefined
    ? process.env.SUBSCRIPTION_CLI_ENABLED === '1'
    : isLoopbackUrl(appUrl),
  subscriptionCliUid: process.env.SUBSCRIPTION_CLI_UID ? Number(process.env.SUBSCRIPTION_CLI_UID) : undefined,
  claudeBin: expandHome(process.env.CLAUDE_BIN ?? 'claude'),
  codexBin: expandHome(process.env.CODEX_BIN ?? 'codex'),

  aliMemoryUrl: (process.env.ALI_MEMORY_URL ?? '').trim().replace(/\/+$/, ''),
  aliMemoryRoToken: optSecret('ALI_MEMORY_RO_TOKEN'),
  aliMemoryRwToken: optSecret('ALI_MEMORY_RW_TOKEN'),
  aliMemoryExportDir: resolveRepoPath(process.env.ALI_MEMORY_EXPORT_DIR ?? path.join(dataDir, 'exports', 'bothq-runs')),

  computeProvider: (process.env.COMPUTE_PROVIDER ?? (process.env.LEGACY_ORGO_ENABLED === '1' && process.env.ORGO_API_KEY && process.env.ORGO_COMPUTER_ID ? 'orgo' : 'headless')).trim().toLowerCase() as 'docker' | 'orgo' | 'e2b' | 'headless',
  dockerHost: (process.env.DOCKER_HOST ?? '').trim(),
  allowRootDockerSocket: process.env.ALLOW_ROOT_DOCKER_SOCKET === '1',
  maxActiveContainers: Math.max(1, Number(process.env.MAX_ACTIVE_CONTAINERS ?? 4) || 4),
  localVncPort: process.env.LOCAL_VNC_PORT ? Number(process.env.LOCAL_VNC_PORT) : 5900,
  localScreenshotCmd: (process.env.LOCAL_SCREENSHOT_CMD ?? '').trim(),
  retentionDays: Math.max(1, Number(process.env.RETENTION_DAYS ?? 30) || 30),

  // ---- Phase 3: E2B Cloud Sandbox, DVR Keyframes ----
  e2bApiKey: optSecret('E2B_API_KEY'),
  e2bBaseUrl: (process.env.E2B_BASE_URL ?? 'https://api.e2b.dev').trim().replace(/\/+$/, ''),
  e2bTemplate: (process.env.E2B_TEMPLATE ?? 'desktop').trim(),
  dvrKeyframesEnabled: process.env.DVR_KEYFRAMES_ENABLED !== '0',

  /** Email-only sign-in for testing. Honoured only when APP_URL is a local address (see routes.ts). */
  devLogin: process.env.DEV_LOGIN === '1' && isLoopbackUrl(appUrl),
  dbPath: resolvedDbPath,

  // ---- Legacy adapters (explicitly gated off by default in v2) ----
  /** Opt-in legacy Hermes engine auto-boot (`LEGACY_HERMES_ENABLED=1`). */
  legacyHermesEnabled: process.env.LEGACY_HERMES_ENABLED === '1',
  /** @deprecated Opt-in legacy Orgo shared-computer adapter (`LEGACY_ORGO_ENABLED=1`). */
  legacyOrgoEnabled: process.env.LEGACY_ORGO_ENABLED === '1',
  /** @deprecated Legacy Hermes CLI binary. */
  hermesBin: expandHome(process.env.HERMES_BIN ?? 'hermes'),
  /** @deprecated Legacy primary Hermes home. */
  hermesHome,
  /** @deprecated Legacy primary Hermes API URL. */
  hermesUrl: (process.env.HERMES_URL ?? 'http://127.0.0.1:8642').replace(/\/+$/, ''),
  /** @deprecated Legacy primary Hermes API key. */
  hermesKey: process.env.HERMES_KEY ?? '',
  /** @deprecated Legacy managed Hermes engines directory. */
  enginesDir: resolveRepoPath(process.env.ENGINES_DIR ?? new URL('../../data/engines', import.meta.url).pathname),
  /** @deprecated Legacy managed Hermes port base. */
  enginePortBase: Number(process.env.ENGINE_PORT_BASE ?? 8650),
  /** Loopback URL used by local SubscriptionCliRuntime / MCP clients to reach /mcp/<botId>. */
  mcpBaseUrl: (process.env.MCP_BASE_URL ?? `http://127.0.0.1:${process.env.PORT ?? 8787}`).replace(/\/+$/, ''),
  /** @deprecated Legacy extra MCP servers config for Hermes. */
  extraMcpServers: process.env.EXTRA_MCP_SERVERS ?? '',
  primaryBotName: process.env.PRIMARY_BOT_NAME ?? 'Doug',
  primaryBotLabel: process.env.PRIMARY_BOT_LABEL ?? 'Chief of Staff',

  // ---- Shared computer (deprecated Orgo driver, gated behind LEGACY_ORGO_ENABLED=1) ----
  /** @deprecated Legacy Orgo computer ID (gated behind LEGACY_ORGO_ENABLED=1). */
  orgoComputerId: process.env.LEGACY_ORGO_ENABLED === '1' ? (process.env.ORGO_COMPUTER_ID ?? '') : '',
  /** @deprecated Legacy local Orgo box flag (gated behind LEGACY_ORGO_ENABLED=1). */
  localBox: process.env.LEGACY_ORGO_ENABLED === '1' && process.env.HQ_LOCAL === '1',
  /** @deprecated Legacy primary CDP URL. */
  primaryCdpUrl: process.env.PRIMARY_CDP_URL ?? '',
  /** Bots limit: default 100 in headless/Docker v2 mode (or 4 for legacy shared Orgo computer); explicit MAX_BOTS always wins. */
  maxBots: process.env.MAX_BOTS !== undefined && process.env.MAX_BOTS !== ''
    ? Number(process.env.MAX_BOTS)
    : (process.env.LEGACY_ORGO_ENABLED === '1' && ((process.env.COMPUTE_PROVIDER ?? '').trim().toLowerCase() === 'orgo' || (process.env.ORGO_API_KEY && process.env.ORGO_COMPUTER_ID)) ? 4 : 100),
  /** Max streaming file upload size in bytes (workspace & legal evidence; default 500 MB via MAX_UPLOAD_MB, clamped 25..2048 MB). */
  maxUploadBytes: Math.min(2048, Math.max(25, Number(process.env.MAX_UPLOAD_MB ?? 500) || 500)) * 1024 * 1024,
  /**
   * Comma-separated emails allowed to sign in. Empty = anyone, but only while APP_URL is a local
   * address; on a public URL an empty list lets nobody in, and a session whose address is not on
   * the list stops working (see routes.ts maySignIn, lib/auth.ts userFromToken).
   */
  allowedEmails: (process.env.ALLOWED_EMAILS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  /**
   * The account of whoever runs the computer. Only its bots may be bound to the agent that already
   * lives there (the primary engine: that agent's memory, its messaging, the main screen). Unset =
   * any account while APP_URL is a local address (development), no account on a public URL (see
   * engine.ts mayUsePrimary).
   */
  ownerEmail: (process.env.OWNER_EMAIL ?? '').trim().toLowerCase(),
};

export const hasGoogleOidc = () => Boolean(env.oidcGoogleClientId && env.oidcGoogleClientSecret);
export const hasGithubOAuth = () => Boolean(env.oauthGithubClientId && env.oauthGithubClientSecret);

if (process.env.DEV_LOGIN === '1' && !env.devLogin) {
  console.warn('[env] DEV_LOGIN=1 is ignored because APP_URL is not a local address. Use scripts/sign-in-link.sh instead.');
}
if (!env.localOnly && !env.allowedEmails.length) {
  console.warn('[env] ALLOWED_EMAILS is empty and APP_URL is public: nobody can sign in via OAuth, and only sign-ins made with scripts/sign-in-link.sh keep working. Set ALLOWED_EMAILS to let people in.');
}
if (!env.localOnly && !env.ownerEmail) {
  console.warn("[env] OWNER_EMAIL is not set and APP_URL is public: no new bot is bound to the computer's own agent, each gets an agent of its own. Set OWNER_EMAIL to the account that should have it.");
}

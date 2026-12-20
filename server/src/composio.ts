import { BaseNonAgenticProvider, Composio } from '@composio/core';
import { db } from './db.js';
import { getComposioKey } from './runtime-settings.js';
import type { Toolkit } from './types.js';

export { getComposioKey };

export class ComposioUnavailableError extends Error {
  constructor() {
    super('Connected apps require COMPOSIO_API_KEY.');
  }
}

export class ComposioAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComposioAuthError';
  }
}

export const hasComposio = () => Boolean(getComposioKey());

export interface CanonicalComposioTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * Lightweight provider built on @composio/core directly (no @composio/openai or openai SDK dependency).
 * Produces canonical function schemas consumable by both DirectApiRuntime and /mcp/<botId>.
 */
class CanonicalFunctionProvider extends BaseNonAgenticProvider<CanonicalComposioTool[], CanonicalComposioTool> {
  readonly name = 'chief-of-staff-canonical';

  wrapTool = (tool: any): CanonicalComposioTool => ({
    type: 'function',
    name: String(tool?.slug ?? tool?.name ?? ''),
    description: String(tool?.description ?? ''),
    parameters: (tool?.inputParameters ?? tool?.parameters ?? { type: 'object', properties: {} }) as Record<string, unknown>,
  });

  wrapTools(tools: any[]): CanonicalComposioTool[] {
    return (Array.isArray(tools) ? tools : []).map((t) => this.wrapTool(t)).filter((t) => !!t.name);
  }
}

let client: Composio<CanonicalFunctionProvider> | null = null;
export function getComposio(): Composio<CanonicalFunctionProvider> {
  const key = getComposioKey();
  if (!key) throw new ComposioUnavailableError();
  if (!client) client = new Composio({ apiKey: key, provider: new CanonicalFunctionProvider() });
  return client;
}

export function resetComposioClient() {
  client = null;
  catalogCache = null;
  connectedCache.clear();
  sessionCache.clear();
}

const REST = 'https://backend.composio.dev/api/v3.1';
async function rest<T = any>(path: string): Promise<T> {
  const key = getComposioKey();
  if (!key) throw new ComposioUnavailableError();
  const res = await fetch(`${REST}${path}`, { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    const bodyText = await res.text();
    if (res.status === 401 || res.status === 403) {
      if (key.startsWith('oak_')) {
        throw new ComposioAuthError(
          'Composio rejected this key: it is an Organization API key (oak_…), but Connected Apps requires a Project API key (ak_…). Generate a Project API key in Composio Dashboard → Project Settings → API Keys and paste it in Settings → Connected apps.',
        );
      }
      if (key.startsWith('uak_')) {
        throw new ComposioAuthError(
          'Composio rejected this key: it is a User API key (uak_…), but Connected Apps requires a Project API key (ak_…). Generate a Project API key in Composio Dashboard → Project Settings → API Keys and paste it in Settings → Connected apps.',
        );
      }
      throw new ComposioAuthError(
        'Composio rejected COMPOSIO_API_KEY (401 Invalid API key). Check that your Project API key (ak_…) is valid in Settings → Connected apps or .env.',
      );
    }
    throw new Error(`Composio ${path}: ${res.status} ${bodyText}`);
  }
  return res.json() as Promise<T>;
}

// ---------- catalog (user-independent, cached) ----------

type CatalogItem = Omit<Toolkit, 'connected'>;
let catalogCache: { at: number; items: CatalogItem[] } | null = null;

export async function catalog(): Promise<CatalogItem[]> {
  if (!hasComposio()) return [];
  if (catalogCache && Date.now() - catalogCache.at < 3600_000) return catalogCache.items;
  const items: CatalogItem[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const r = await rest<any>(`/toolkits?sort_by=usage&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const t of r.items ?? []) {
      items.push({
        slug: t.slug,
        name: t.name,
        logo: t.meta?.logo,
        description: t.meta?.description,
        categories: (t.meta?.categories ?? []).map((c: any) => c.name ?? c.id),
        managedAuth: (t.composio_managed_auth_schemes ?? []).length > 0,
        noAuth: !!t.no_auth,
      });
    }
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  catalogCache = { at: Date.now(), items };
  return items;
}

export async function toolkitInfo(slug: string): Promise<CatalogItem | undefined> {
  if (!hasComposio()) return undefined;
  return (await catalog()).find((t) => t.slug === slug);
}

// ---------- per-user connections (with 30s TTL cache) ----------

const CONNECTED_TTL_MS = 30_000;
const connectedCache = new Map<string, { at: number; slugs: Set<string> }>();

export function invalidateConnectedCache(userId: string) {
  connectedCache.delete(userId);
}

export async function connectedToolkits(userId: string, opts: { fresh?: boolean } = {}): Promise<Set<string>> {
  if (!hasComposio()) return new Set();
  const cached = connectedCache.get(userId);
  if (!opts.fresh && cached && Date.now() - cached.at < CONNECTED_TTL_MS) {
    return new Set(cached.slugs);
  }
  const r = await getComposio().connectedAccounts.list({ userIds: [userId], statuses: ['ACTIVE'] } as any);
  const items: any[] = (r as any).items ?? [];
  const slugs = new Set<string>(items.map((i) => i.toolkit?.slug ?? i.toolkitSlug).filter(Boolean));
  connectedCache.set(userId, { at: Date.now(), slugs });
  return new Set(slugs);
}

export async function connectionsDetail(userId: string) {
  if (!hasComposio()) return [];
  const r = await getComposio().connectedAccounts.list({ userIds: [userId] } as any);
  return ((r as any).items ?? []).map((i: any) => ({ id: i.id, toolkit: i.toolkit?.slug ?? i.toolkitSlug, status: i.status }));
}

export async function disconnect(userId: string, toolkit: string) {
  const c = getComposio();
  for (const conn of await connectionsDetail(userId)) {
    if (conn.toolkit === toolkit) await c.connectedAccounts.delete(conn.id);
  }
  sessionCache.delete(userId);
  invalidateConnectedCache(userId);
}

// ---------- sessions (tool router) ----------

const sessionCache = new Map<string, any>();

export async function sessionFor(userId: string): Promise<any> {
  const c = getComposio();
  const cached = sessionCache.get(userId);
  if (cached) return cached;
  const row = db.prepare('SELECT session_id FROM composio_sessions WHERE user_id=?').get(userId) as any;
  let session: any;
  if (row) {
    try { session = await c.use(row.session_id); } catch { session = null; }
  }
  if (!session) {
    session = await c.create(userId, { manageConnections: false } as any);
    db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id, session_id) VALUES (?,?)').run(userId, session.sessionId);
  }
  sessionCache.set(userId, session);
  return session;
}

/** Start a connect flow; returns the hosted Connect Link URL. */
export async function startConnect(userId: string, toolkit: string, callbackUrl: string): Promise<{ redirectUrl: string; connectedAccountId?: string }> {
  const session = await sessionFor(userId);
  const req = await session.authorize(toolkit, { callbackUrl });
  return { redirectUrl: req.redirectUrl, connectedAccountId: req.id };
}

/** OpenAI-Responses-format function tools for this user's Composio session (meta tools). */
export async function composioTools(userId: string): Promise<any[]> {
  if (!hasComposio()) return [];
  try {
    const session = await sessionFor(userId);
    const tools = await session.tools();
    return Array.isArray(tools) ? tools : [];
  } catch (e) {
    console.warn('[composio] tools unavailable', (e as Error).message);
    return [];
  }
}

export async function executeComposio(userId: string, name: string, args: Record<string, unknown>) {
  const session = await sessionFor(userId);
  const r = await session.execute(name, args);
  return r as { data?: unknown; error?: unknown; resultType?: string; logId?: string };
}

// ---------- what a tool call would do (for approvals, see policyFor in agent/tools.ts) ----------

/** The meta tool that runs a batch of app actions. Each action in the batch is checked on its own. */
export const MULTI_EXECUTE = 'COMPOSIO_MULTI_EXECUTE_TOOL';

/**
 * Composio meta tools that run without asking, because they only look things up in Composio's
 * catalog and cannot act on a user's apps. This list is the only thing that is allowed by default:
 * every app action and every other COMPOSIO_* tool asks first (a name saying "GET" or "LIST" proves
 * nothing about what an action does).
 */
export const LOOKUP_META_TOOLS: ReadonlySet<string> = new Set([
  'COMPOSIO_SEARCH_TOOLS',
  'COMPOSIO_GET_TOOL_SCHEMAS',
]);

/** Meta tools that run code in Composio's sandbox, where any connected app can be called from the code. */
export const SANDBOX_META_TOOLS: ReadonlySet<string> = new Set(['COMPOSIO_REMOTE_WORKBENCH', 'COMPOSIO_REMOTE_BASH_TOOL']);

/**
 * The app actions a multi-execute call names, in order, each with its arguments. `complete` is
 * false when the call has no list of actions or an entry whose action cannot be read, so the
 * caller must not treat the list as everything the call would do.
 */
export function batchActions(args: any): { actions: { slug: string; args: unknown }[]; complete: boolean } {
  const lists = [args?.tools, args?.tool_calls, args?.actions].filter(Array.isArray) as any[][];
  const actions: { slug: string; args: unknown }[] = [];
  let complete = lists.length > 0 && lists.some((l) => l.length > 0);
  for (const item of lists.flat()) {
    const slugs = [item?.tool_slug, item?.slug, item?.name, item?.tool].filter((v): v is string => typeof v === 'string' && !!v.trim());
    if (!slugs.length) { complete = false; continue; }
    for (const slug of new Set(slugs.map((v) => v.trim().toUpperCase()))) actions.push({ slug, args: item.arguments ?? item.args });
  }
  return { actions, complete };
}

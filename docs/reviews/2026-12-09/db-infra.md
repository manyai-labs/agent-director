# bot-hq — persistence, plumbing, packaging audit

Scope: `server/src/db.ts`, `db-config.ts`, `store.ts`, `index.ts`, `lib/ids.ts`, `.env.example`, `.gitignore`, `tests/security.mjs`, `tests/policy-probe.mjs`. `lib/auth.ts` is parent-verified; used here only as ordering evidence.

Method: read of every listed file and every `prepare(...)` template in `server/src`, then a live control run of the built server (throwaway DB, production and development `NODE_ENV`) plus the repo suite. **Suite passes 51/51** — making the §5 gaps the interesting part.

## Medium

**M1 — No request-body size limit anywhere**
`server/src/index.ts:61` — `serve({ fetch: app.fetch, port: env.port, hostname: env.host }, ...)`; Hono `bodyLimit` is never mounted and `@hono/node-server` buffers whole bodies.
Impact: unauthenticated `POST /api/auth/dev` parses JSON (rate limit is 10/10 min per peer; behind a tunnel every visitor shares one peer). Measured: one 150 MB POST took RSS 114 MB → **737 MB and it stayed**. Ten such bodies (or a 1 GB body) exhaust a small Orgo box; every JSON route is equally uncapped with no `Content-Length` check.
Confidence: high (measured + code).

**M2 — SQLite DB and WAL are world-readable in default/dev layouts**
`server/src/db.ts:6-7` — `fs.mkdirSync(path.dirname(env.dbPath), ...)` then `new Database(env.dbPath)`, no mode. Control run created `644` files in a `775` dir.
Impact: `data/bothq.db` stores `auth_sessions.token` raw — the cookie value itself, `lib/auth.ts:20` — plus all chat, instructions and Composio ids. Any local user can copy DB+WAL and replay a 30-day session. Production mostly escapes via `umask 077` (`scripts/install-on-computer.sh:19`); dev/manual installs and custom `DB_PATH` do not.
Confidence: high (measured); dev-shaped, not the shipped deployment.

## Low

**L1 — `limit=abc` → 500; `limit=-1` removes the 500 cap**
`server/src/store.ts:112` — `const limit = Math.min(opts.limit ?? 200, 500);` fed by `routes.ts:332` — `Number(c.req.query('limit') ?? 200)`. NaN binds as NaN → SQLite `LIMIT ?` throws → 500 (confirmed); `-1` means unlimited → whole bot history in one response (confirmed).
Confidence: high.

**L2 — SPA static gets only frame headers; catch-all shadows API 404s**
`server/src/index.ts:56-58` — `app.use('/*', serveStatic(...))`; `app.get('*', (c) => c.html(fs.readFileSync(...)))`. Frame pair present (verified on `/`), but `index.html` gets no `nosniff`, `Referrer-Policy` or `Cache-Control: no-store`, and CSP is frame-ancestors only (no `script-src`/`default-src`). Authenticated `GET /api/nope` returns **200 text/html**, not JSON 404 (confirmed). `index.html` is read synchronously per deep-link.
Confidence: high.

**L3 — `screens` has no FK to `bots`**
`server/src/db.ts:38-43` — `bot_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, ...`, unlike every other bot-child table no `REFERENCES bots(id) ON DELETE CASCADE`. The route deletes explicitly (`routes.ts:303`), but direct deletes (`tests/security.mjs:586`) orphan screen rows.
Confidence: high; cosmetic/ops.

**L4 — `getRow()` dereferences the bot unchecked**
`server/src/store.ts:100-102` — `const b = getBotRow(botId); ... b.generation ...` throws on an unknown/deleted id → 500. Live callers pre-check via `ownBot`; latent invariant.
Confidence: high.

**L5 — Non-matching WebSocket upgrades hang**
`server/src/vnc.ts:127` — `if (!m) return;` in the `'upgrade'` listener: any other path gets no 404 and no `socket.destroy()`. The matched path is solid — origin 403, cookie plus `WHERE id=? AND user_id=?` 401 (`vnc.ts:131-144`).
Confidence: high; resource-only.

**L6 — Two packaging paper-cuts**: `.env.example:17` documents `HERMES_HOME_PRIMARY=~/.hermes`, but `env.ts:54` never expands `~` (default uses `os.homedir()`), so uncommenting silently points `path.join` at a relative `~/.hermes`. `scripts/install-on-computer.sh:106` derives the MCP token from `cut -d= -f2-`, which would include `.env.example`'s trailing `# REQUIRED...` comment if a file is hand-copied (Node's `--env-file` strips it; verified). Confidence: medium.

## Verified clean (control evidence)

- **No SQL injection.** Interpolations are identifiers from literals only: `routes.ts:274` is a fixed object (`{ name: 'name', ... voiceLanguage: 'voice_language' }`) and `276` interpolates the map value, never the JSON key; `db.ts:142-144`/`db-config.ts:9-14` use constant table/column/DDL; `triggers.ts:50` builds `?` placeholders behind a non-empty guard. Control: `beforeSeq=1 OR 1=1` returned the expected row; quotes in `PATCH name` persisted.
- **Tenancy holds.** `ownBot` = row + `user_id` compare (`routes.ts:253-256`, `routes-config.ts:29-32`); routines/skills/approvals use `JOIN bots ... AND b.user_id=?` (`routes.ts:401,412,419`; `routes-config.ts:85-86`; `loop.ts:213-214`); rooms use `ownRoom`; files/memories/engine/screenshots/voice pass through `ownBot`; `/mcp` binds bot id by HMAC (`engine.ts:60`, constant-time `mcp.ts:34-37`); VNC re-queries `WHERE id=? AND user_id=?`. Unscoped `store.getBotRow()` is an invariant, not a leak today.
- **Ordering correct.** CSP (`index.ts:37`) → `sameOriginWrites` (`45`) → health + routers (`46-52`) → static (`57-58`); `api.use('/*')` auth precedes the first protected handler (`routes.ts:224`). Control: cross-site POST with cookie → **403**, same POST without cookie → **403 not 401**, proving CSRF precedes auth.
- **Error handler leaks nothing.** No `app.onError`; malformed JSON returned exactly `500 / Internal Server Error` (21 bytes), no stack or SQL, in both production and development. Should be 400.
- **IDs cryptographic.** `randomBytes(9)` = 72-bit ids, `randomBytes(32)` = session tokens (`ids.ts:3-4`). No bare id authenticates; the one capability id (login `attempt=`) is single-use and 15-minute TTL'd.
- **`.env.example` ships no usable secret**; `change-me` is actively rejected (`env.ts:24-30`); `DEV_LOGIN=0`.
- **`.gitignore` complete**: `.env`, `.env.*` with `!.env.example`, `*.db`, `*.db-*`, `data/`, `dist/`; `git check-ignore` confirmed DB, `.env`, `web/dist`; default engine dir is under `data/`.

## §5 — Real tests, missing protections

The suite boots the real server and its 51 assertions genuinely cover allowlist/session revocation, bind address, sign-in cleanup, callback exemption, `/mcp` local-only, frame headers, MCP routine tenancy and rate limits; `policy-probe.mjs` imports real `policyFor`. Attack paths it would miss:

1. **CSRF never exercised** — no `Origin`/`Sec-Fetch-Site` header is ever sent; deleting `sameOriginWrites` keeps the suite green. Cookie is `SameSite=Lax`, so the real threat is a same-site sibling subdomain, precisely what the middleware defends.
2. **No injection probes** (`beforeSeq`, `limit`, PATCH keys), so a future interpolated query ships untested.
3. **No cross-user HTTP id probe** — only MCP `delete_routine` is tried cross-tenant; a missing `ownBot` on any `/api/bots/:id/*` route would pass.
4. **No body-size test** (M1), no error-status assertion (500 accepted), and static is only "the app, or 404 when not built" — no header or JSON-404 checks.
5. **Config auth is prefix-based** (`/bots/*`, `/skills/*`, `/computer/*`); a route added outside those prefixes would be unauthenticated and untested.

Also: `db.ts` is not the whole schema (`kind`, `hidden`, `members` come from side-effect imports `agent/rooms.ts:17`, `agent/subagents.ts:13`; `db-config.ts` only runs because `routes-config.ts:3` imports it), so fresh-DB correctness relies on `index.ts` import order. `policy-probe.mjs:10-12` INSERT-OR-REPLACEs then DELETEs live `policies`, dropping a real policy for the same tool in a reused DB.

Bottom line: no injection, no tenancy break, correct order, no stack leak, sound IDs, clean packaging. Fix M1 and M2; the rest is hardening.

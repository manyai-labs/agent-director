# Bot HQ — third-party integration & remaining routes audit

Scope: `composio.ts`, `voice.ts`, `routes-config.ts`, `routes-proactive.ts`, `routes-rooms.ts`, and `routes.ts` apps/callback. Parent-verified and not redone: `auth.ts`, `/mcp`, VNC, gitleaks. No Critical/High; no cross-tenant write. Line numbers from current tree.

## Medium

### M1 — Google login callback is not bound to the browser that started it (login CSRF)
`server/src/routes.ts:112-116`, `routes.ts:120-133`.

Quote: `const attemptId = newId('login'); ... db.prepare('INSERT INTO login_attempts(...)').run(attemptId, ...)`

The attempt id travels only in the URL handed to Composio; no cookie or nonce ties the callback to the initiating browser. The callback trusts `?attempt=` plus whatever `connected_account_id` arrived, deletes the attempt, and calls `createSession()` (`routes.ts:142`). An attacker can start a login, complete consent with their own Google account, capture the final callback URL before it is consumed, and send it to a victim. The victim is then signed in as the attacker; apps they connect later land in the attacker's Composio user and their work is readable by the attacker. The 15-minute TTL (`routes.ts:89`) and ca-id check (`routes.ts:127`) limit but do not bind to a browser. Confidence: high on mechanism, medium on exploit ease. Fix: short-lived `state` cookie checked at callback.

### M2 — Authenticated cost amplification: no rate limits, unbounded queue, ×3 room fan-out, 25 MB STT buffer, per-request Composio call
`server/src/routes.ts:335-346`, `server/src/agent/rooms.ts:41-50`, `server/src/agent/loop.ts:34-41`, `server/src/voice.ts:404-447`, `server/src/routes.ts:487`.

Quote: `const responders = (mentioned.length ? mentioned : members).slice(0, MAX_RESPONDERS);`

`rateLimit()` protects only the four sign-in routes (`routes.ts:96-99`); nothing authenticated is metered. One message to a room enqueues up to 3 full agent turns; `enqueue()` chains promises with no depth cap, so thousands can be queued per bot, all billed to the owner's inherited model keys (`engine.ts:218-221`). `/checkins/now` and `/routines/:id/run` each buy a turn with one request. `/voice/stt` buffers a 25 MB body before the size check; `/voice/preview` buys TTS per call. `GET /apps` makes an uncached `connectedToolkits()` call (`composio.ts:51-55`), so a loop can exhaust the org-wide Composio quota and stall connects for everyone. SECURITY.md:19 documents spend limits — accepted-risk for the bill, not the fan-out. Confidence: high.

## Low

### L1 — App-connect callback is stateless, replayable, and proves only "a connection for this slug exists"
`server/src/routes.ts:508-530`.

Quote: `const connected = await connectedToolkits(userId).catch(() => new Set<string>());`

Tenancy holds: `userId` is from the cookie and `botId` is checked with `ownBot()` (`routes.ts:521`), so no foreign bot is enqueued, and `connected.has(slug)` blocks marking an unconnected app. Left open: (a) no attempt record/state, so any site can make a signed-in victim's bot run a system turn via a top-level popup to `/api/apps/callback?slug=<already-connected>&bot=<known>&seq=<n>`; (b) `connected_account_id` is ignored (`routes.ts:509-527`), so "connected" is proved by *some* connection, not the one that finished; (c) the card's `toolkit` is never compared to `slug` (`routes.ts:525` checks only `card === 'connect'`), so a callback for app A marks a pending card for app B connected and tells the bot to continue with the wrong app; (d) with no/expired session the page still says "Connected", does nothing, and closes. Composio's own guidance ("callback query parameters alone aren't proof of ownership… match the ID against the stored attempt") is followed in the login flow but not here. Confidence: high.

### L2 — Voice client secret: unlimited minting, generic 300 s bearer, full private prompt returned
`server/src/voice.ts:236-247`, `voice.ts:269-282`.

Quote: `const secret = (await r.json()) as { value: string; expires_at: number };` → `clientSecret: secret.value`

Any signed-in user can mint secrets with the server's `XAI_API_KEY` without limit; the token is scoped to no bot or user, so a holder can open realtime sessions from anywhere for 5 minutes. The response also carries the full system prompt (memories, email, 14 messages) and tools. Normal for browser realtime, but no mint cap and no binding beyond the TTL. Confidence: high (impact only on leak).

### L3 — `/voice/tool` accepts a `callId` from any session, unbound to user or bot
`server/src/voice.ts:287-303`.

Quote: `const call = callId ? calls.get(callId) : undefined;`

Work always goes to the caller's own `botId`, so no cross-tenant turn; but `call?.tasks.push(...)` (`voice.ts:303`) lets a session append task labels to another user's call record if the id leaked. Cosmetic. Confidence: high.

### L4 — `/bots/:id/rows` limit: `-1` returns the whole conversation, non-numeric 500s
`server/src/routes.ts:332`, `server/src/store.ts:112`.

Quote: `rows: listRows(b.id, { beforeSeq, limit: Number(c.req.query('limit') ?? 200) })`

`Math.min(-1, 500)` reaches SQLite as `LIMIT -1` = all rows (reproduced locally with better-sqlite3/Node 22); rows are never pruned on generation bump (`store.ts:119-124`), so a long conversation with tool args and transcripts comes back in one response. `?limit=abc` binds `NaN` and throws `SQLITE_MISMATCH` → 500. Self-inflicted. Confidence: high (executed).

### L5 — `/voice/end` trusts a client transcript, un-metered
`server/src/voice.ts:367-390`.

Quote: `.slice(-200)` … `clip(t.text.trim(), 2000)`

200 × 2 000 chars of invented transcript per call are persisted and sent to a paid summarisation call (`voice.ts:354-362, 387`). With unlimited `/voice/session` this adds storage plus one model call per request. Confidence: high.

### L6 — `GET /apps` output loosely bounded
`server/src/routes.ts:493`.

Quote: `apps: items.slice(0, Number(c.req.query('limit') ?? 120))`

Catalog is cached at up to 1 500 items (`composio.ts:25`), so `?limit=5000` returns hundreds of KB plus `connected`/`connectedApps`/`categories`. Low. Confidence: high.

### L7 — Room membership edges
`server/src/routes-rooms.ts:29-32`, `:42`.

Quote: `if (!name?.trim() || valid.length < 2)` then `[...new Set(valid)]`

Duplicates are counted before dedupe, so `[x, x]` passes and creates a one-member group; `PUT /:id/members` omits the `hidden=0` filter used on create. Cosmetic. Confidence: high.

### L8 — No cap on concurrent `/events` SSE streams
`server/src/routes.ts:231-249`, `server/src/lib/hub.ts:9-17`.

Quote: `hub.subscribe(user.id, (ev) => { queue.push(JSON.stringify(ev)); ... })`

Each stream holds a listener and unbounded queue; hundreds of EventSources multiply every `hub.emit`. Low DoS. Confidence: high.

## Informational / accepted-risk

- **A leaked connected account id is not exploitable alone.** `/apps/:slug/connect` returns it (`routes.ts:505`, `composio.ts:90-93`) and Composio appends it to the callback, but `/apps/callback` never uses it; `proxyExecute` also needs the server key. The login flow does compare it to the DB attempt (`routes.ts:122-127`) — documented intent, accepted-risk.
- **Keys at rest.** Server keys only in env/`*_FILE`; managed bot homes get inherited model keys in `.env` and a copy of the primary `auth.json` OAuth tokens, 0600 (`engine.ts:50-54, 206-224`). Bots run as root with a shell, so all keys are bot-readable — SECURITY.md:13, accepted-risk. `engineInfo` returns no secrets; session cookies are HttpOnly/Lax.
- **Config routes are fully tenanted and have no URL input, so no route-level SSRF.** Every `/bots/*` access uses `ownBot` (`routes-config.ts:29-32`), skills a JOIN (`:85-86`), `/computer/details` the user id. `provider`/`model` are opaque 120-char strings forwarded as JSON (`routes-config.ts:131-133`, `loop.ts:382-384`); `provider` in the login command is regex-locked (`routes-config.ts:152`). A hostile base URL enters only via `config.yaml` `custom_providers` (bot-writable), after which Hermes sends the inherited key there; the bot could read that key anyway — accepted-risk.
- **Each login attempt creates a Composio session that is never deleted** (`composio.ts:155-159`); only the connection is deleted (`routes.ts:130,140`). Starts are capped 10/10 min per peer. Accepted-risk.
- **Callback HTML is sound**: slug shape-checked, `<` and U+2028/9 escaped, postMessage target pinned to `new URL(env.appUrl).origin`, `no-store` + `nosniff` (`routes.ts:511-536`).

## Verified sound

- Room fan-out cannot cross users: membership filtered by `user_id` on create/update (`routes-rooms.ts:29,42`); `postToRoom` resolves the room by the posting bot's `user_id` and checks membership (`agent/rooms.ts:71-77`).
- Config tenancy on every handler: skills (`ownSkill` JOIN), memories (`routes.ts:444-449`), approvals (`loop.ts:212-214`), routines (`routes.ts:400-425`), files (`safeRel` + `realpath`, `routes-config.ts:202-207, 262-275`), engine/login/restart/screen (`routes-config.ts:120-198`).
- Voice: WSS uses only the ephemeral secret in the subprotocol (`web/src/voice/call.ts:120`); the tool relay is cookie-auth + `ownBot` (`voice.ts:73-77, 288-289`); `/voice/end` needs a matching bot and live call (`voice.ts:370-373`).
- `routes-proactive.ts` is user-keyed; times regex-checked and capped at 6, timezone validated (`proactive.ts:31-40`).

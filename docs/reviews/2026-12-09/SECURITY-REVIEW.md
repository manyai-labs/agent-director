# bot-hq — security review

Commit `4b81dfc` (main, clean tree). Reviewed 2026-12-09. Static review plus scanners; the app was not run except where a claim needed a runtime check.

## Verdict

**No critical or high-severity bug that is remotely exploitable without authentication.** The security work in this repo is well above average: cookie sessions are `httpOnly`/`SameSite=Lax` with a per-request allowlist recheck, mutations are gated on `Sec-Fetch-Site`/`Origin`, owner sign-in uses an HMAC compared with `timingSafeEqual`, `/mcp` requires a loopback peer plus a per-bot bearer compared constant-time, the VNC relay checks Origin → cookie → bot ownership and defaults to watch-only, every SQL statement is parameterised, every shell interpolation goes through a correct single-quote escaper, markdown cannot render raw HTML, and gitleaks finds nothing in 17 commits of history or the worktree.

The real problems are in three places the code's own comments claim to have handled: **engine port identity**, **the approval UI as a consent surface**, and **the operator scripts**, two of which send a literal `Bearer ***` and therefore always 401.

| Severity | Count | Theme |
|---|---|---|
| High | 2 | Engine port adoption, unresolvable key mismatch |
| Medium | 9 | Broken install auth, truncating consent card, unapproved routines, login CSRF, no body cap, world-readable DB, clickjackable home server, unverified installer, `ws` DoS |
| Low | 15 | Input/quota/robustness edges |

## High

**H1. Any process answering `/health` on the expected port is adopted and handed the bot's bearer.** `server/src/engine.ts:306` — `if ((await healthy(url)) && managedKey(botId) && (await keyAccepted(url, managedKey(botId)))) return;` — `freePort()` (`:85-87`) consults only the `bots` table, never the OS, and nothing binds a port to a pid, a home or a `/health` identity. After a spawn, the readiness loop (`:344`) likewise accepts any 200. `engineFor` then sends `Authorization: Bearer <API_SERVER_KEY>` to that listener on every turn. `[verified]`
A leftover gateway whose kill failed (delete path swallows failures, `routes.ts:299-301`) is the realistic trigger: the bot's file writes and tool calls then land in a stranger, and a listener that 401s produces a permanent failure loop. Fix: record the child pid with the port and require `/health` to echo it, or check the listening pid's `/proc/<pid>/exe` and cwd before adopting.

**H2. A gateway holding a stale key is never repaired.** `server/src/engine.ts:381` — `if (!(await healthy(url, 1500)) || !managedKey(botId)) await ensureManaged(botId);` — health alone decides restart; `keyAccepted` is consulted only inside `startGateway`. If `<home>/.env` and the running gateway diverge (hand edit, restored home), every turn dies at `loop.ts:281` while the UI still reports ready. `[verified]` Fix: treat `!keyAccepted` as needing a restart, exactly as `startGateway` does.

## Medium

**M1. The install scripts send a literal `Bearer ***`.** `scripts/install-on-computer.sh:107`+`:114` and `scripts/sign-in-link.sh:10`+`:12` both compute the HMAC and then write `Authorization: Bearer ***`. `Buffer.from('***','hex').length === 0` `[verified]`, so `auth.ts:150-153` and `mcp.ts:37-43` reject every time. The generated `hermes-mcp-hq.yaml` is pasted into the agent config as-is, so `/mcp/primary` always 401s, and the documented fallback sign-in prints a 401. `add-hq-to-hermes.py:75` only asserts a header exists, so nothing catches it. Fix: interpolate `$tok` / `$key` into the header.

**M2. The approval card is a truncated, partially omitted view that authorises the whole call.** `server/src/agent/loop.ts:229-232` — values are cut at 160 chars with no ellipsis, object/array arguments are dropped outright by the `typeof v !== 'object'` filter, everything past the sixth field is discarded, and `describeArgs` caps at 1,200 chars. `[verified]` A sandbox tool whose payload is an object, or a shell command whose dangerous tail sits past char 160, is approved from a fragment. Only consent surface for irreversible actions.

**M3. The app's own tools never raise a card, and one is a persistent foothold.** `server/src/agent/tools.ts:362` `[verified]`. `create_routine` (`:123-137`) stores a prompt re-run on a schedule forever and echoed into every subsequent system prompt; `create_event_routine` (`:148-164`) registers a standing Composio subscription. One injected email body installs a recurring job with no approval, while a one-off send does ask. No cap on routine count or prompt size.

**M4. Google login callback is not bound to the starting browser.** `server/src/routes.ts:112-116`, `:120-133`. The attempt id lives only in the URL; no state cookie. An attacker completes consent with their own account, keeps the final callback URL, and sends it to a victim, who is then signed in as the attacker — everything they connect later lands in the attacker's Composio user. The 15-minute TTL bounds, but does not bind. Fix: short-lived `state` cookie checked at callback.

**M5. No request-body size cap anywhere.** `server/src/index.ts:61`; no `bodyLimit` in the tree. A child pushed a 150 MB unauthenticated POST and watched RSS go 114 → 737 MB without recovering. Matters most for `/voice/stt` (25 MB buffer before any size check) and `/api/bots/:id/messages`.

**M6. The database file inherits the umask and holds live session tokens.** `server/src/db.ts:6-7` creates the DB with no explicit mode. Under this shell's `umask 002` that is `0664`; the install script sets `umask 077` (`install-on-computer.sh:20`), which saves production, but a hand-run dev instance on a shared host leaves `auth_sessions.token` world-readable. Fix: `fs.chmodSync(env.dbPath, 0o600)` after open.

**M7. The screen-tile home server is clickjackable and has no CSP.** `server/box/hq-home.py:243-251` sets `nosniff` and `Cache-Control` but neither `Content-Security-Policy` nor `X-Frame-Options` `[verified]`, so any page may frame `127.0.0.1:7391` and clickjack the `/launch` tiles as root. Also no `html.escape` on the colour/SVG fields rendered into `<style>`/markup (`:223-231`).

**M8. Nothing verifies what the installer executes as root.** `scripts/install-on-computer.sh:25` pipes a Node tarball from nodejs.org straight into `tar -xz`, and `:31` untars an unsigned app archive; no `SHASUMS256.txt`, no digest, no signature anywhere in `scripts/`  `[verified]`. TLS-only trust, unpacked as root with GNU tar honouring `../`. Mitigating: `npm ci --ignore-scripts` (`:33`).

**M9. `ws` memory-exhaustion advisory, reachable through the screen socket.** Locked at 8.22.2 (`server/package.json`); GHSA-37g9-w4hg-h9qr covers `< 8.23.0`, patched 8.23.0. Every viewer connection is a server-side `ws` socket, so any signed-in user can open them. `^8.22.2` already allows the fix — a lockfile refresh closes it.

## Low

Owner-key/SESSION_SECRET passed in argv and JSON built by substitution (`sign-in-link.sh:10,13`); `KEYS_FILE` deleted on every run, not just the first (`install-on-computer.sh:71`); event and group payloads concatenated into prompts with no fence, so one bot's page read can steer another (`triggers.ts:59`, `rooms.ts:60-67`); unbounded never-deduped turn queue and `protect:true` that never engages (`loop.ts:34-41`, `routines.ts:21`); `save_file` overwrites silently and `.`/`..` survive its filter (`tools.ts:99`); `'blocked'` policy mode has no writer so the block branch is dead, and delete `WHERE tool=?` lacks the `COLLATE NOCASE` the read uses (`routes.ts:545-549`, `tools.ts:366`); `resolveApproval` allows any unrecognised decision string (`loop.ts:222`) `[verified]`; `GET /bots/:id/rows?limit=-1` returns the whole conversation and `limit=abc` 500s (`store.ts:112`) `[verified]`; `screens.screen_id` has no `UNIQUE`, so concurrent leases can double-book a display (`db.ts:38-43`) `[verified]`; `write_atomic` uses a predictable temp name and follows symlinks (`hqlib.py:67-73`); unsanitised `bot.id`/`stamp` as path components (`hqlib.py:703`, `hq-shell.py:213`); `hq-home` trusts `Content-Length` and has no `do_OPTIONS` (`hq-home.py:326`); OAuth popup keeps `window.opener` with no `noopener` (`api.ts:66`) and `redirectUrl` is assigned without a scheme check; the connected-popup listener passes any origin once a popup exists (`api.ts:73`); SPA static replies lack `nosniff`/`no-store` and unknown `/api` paths fall through to `index.html` with 200; no `script-src` CSP anywhere; `tests/security.mjs` has zero CSRF/Origin assertions, so deleting the middleware keeps the suite green `[verified]`.

## Accepted risk (documented, checked against code)

Agents have a root shell so injection-to-shell is intended (`SECURITY.md:13`) — but note that *not* fencing untrusted payloads (L3 above) makes escalation more reliable than that sentence implies. All keys on the box are bot-readable, including each managed bot's inherited provider keys and `auth.json` (`engine.ts:206-224`); "Always allow" is account-wide and covers sandbox code; routines keep firing with full authority after sign-out; VNC password travels as `?token=` upstream and a URL-logging proxy in front of Orgo would see it; extension and CDP ports are unauthenticated on loopback.

## Verified clean

CSRF middleware orders before auth and rejects a cross-site cookie-less POST with 403. Session token 32 bytes, ids 72-bit, both from `crypto.randomBytes`. No SQL injection: the dynamic `UPDATE bots SET ${col}` uses a literal map. Tenancy on every route via `ownBot`/JOINs — config, memories, routines, files (`realpath`-contained), approvals (user-checked, waiter-bound), rooms, voice. Callback HTML escapes `<` and pins `postMessage` to the app origin. Composio's OAuth binding and ephemeral 5-minute xAI voice secret are correct. Markdown is not raw-HTML capable (`Markdown.tsx:16`, no `rehype-raw`) and react-markdown's `defaultUrlTransform` blocks `javascript:`/`data:`. Nothing security-relevant in `localStorage`. No secret is logged. gitleaks clean; bandit's 15 hits are all informational argv/loopback entries; semgrep's 7 are all confirmed false positives or already-covered items.

## Fix order

Before using it for real: M1 (one-line, unblocks auth), H2, M9. Before any public deployment: H1, M4, M5, M6, M7. Backlog: M2, M3, M8, then the Lows.

## Caveats

Static review only — nothing was deployed and no live instance was attacked. Child reports preserved verbatim in this directory. `subagents.ts` is dead code today (no caller), so its leak is latent. Findings assume the documented single-tenant-local or `ALLOWED_EMAILS` deployment; the threat model is a signed-in user plus hostile content in front of a bot.

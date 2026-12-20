# bot-hq — process / engine / computer-management audit

Scope: `server/src/{engine,computer,desk,orgo,idle,paths,proactive,routines,triggers}.ts` plus the schema and delete/subagent call sites they depend on. Auth, `/mcp` loopback, VNC origin/cookie checks and gitleaks were pre-verified and are treated as sound. Commit `4b81dfc`.

## HIGH

### H1. "Ownership" of an engine port is any process that answers `/health`; it is adopted and given the bot's bearer
`engine.ts:85-87`, `306`, `344`
> `while (used.has(p)) p++;`
> `if ((await healthy(url)) && managedKey(botId) && (await keyAccepted(url, managedKey(botId)))) return;`

`freePort()` only consults the `bots` table, never the OS. Nothing ties an `engine_port` to a pid, a home or a `/health.version`. `startGateway` adopts **any** listener on the expected loopback port that 200s `/health` and 200s an authenticated `/v1/models` with the key read from `<home>/.env`; `engineFor` then sends `Authorization: Bearer <API_SERVER_KEY>` to it every turn (`agent/loop.ts:381`). After a spawn the readiness loop also accepts any 200 from `/health` without checking the child pid, its home, or that the child is the listener.

Impact: a leftover process on the port (gateway of a deleted bot whose kill failed, an earlier instance, any permissive local server) can be adopted as the bot's agent and receive its key; a listener that 401s produces a permanent 401 loop. Confidence: high on mechanism, medium on frequency.

### H2. A gateway running with a key that no longer matches `.env` is never repaired
`engine.ts:381-382`
> `if (!(await healthy(url, 1500)) || !managedKey(botId)) await ensureManaged(botId);`

Health alone decides whether to start; `keyAccepted` is consulted only inside `startGateway`. If the `.env` key and the running gateway's key diverge (agent or user edits `.env`, failed rotation, restored home), `engineFor` returns the mismatched key forever, every turn dies at `loop.ts:281` with *"the engine did not accept our key"*, and nothing restarts it; `engineInfo` still reports `ready`. Confidence: high.

## MEDIUM

### M1. MCP bearer is a deterministic HMAC of a machine-wide secret, never rotated; every bot can read every other bot's copy
`engine.ts:59-61`; `mcp.ts:41-45`
> `return crypto.createHmac('sha256', env.sessionSecret).update(`mcp:${botId}`).digest('hex');`

No issue time, per-bot nonce or revocation list. It *is* bound to one bot: `/mcp/B` with A's token fails the compare. But all gateways and the server run as root on one machine, each `config.yaml` carries the bearer in clear (0600), so bot A can `cat` B's config (or `SESSION_SECRET` from the server `.env`) and mint B's token, then drive B's tools as B's user — `/mcp`'s gate distinguishes the machine, not the bot. A leaked token for a live bot cannot be revoked without changing `SESSION_SECRET`, which breaks every engine. Confidence: high; SECURITY.md partly covers this, but per-bot separation is illusory.

### M2. One Orgo screen (and one CDP port) can be leased to two bots
`db.ts:38-43`; `computer.ts:165-178`; `desk.ts:39-41`
> `screen_id TEXT NOT NULL,`  (no `UNIQUE`)
> `screen = existing.find((s) => s.id !== 'default' && !s.default && !taken.has(s.id));`

Check-then-insert spans several awaits (`ensureComputer`, `listScreens`, `createScreen`) over a `taken` snapshot taken before them; `INSERT OR REPLACE` keys on `bot_id`, so two rows can name the same screen. Concurrent provisioning can race into it. Two bots then share a display and the fixed CDP port `9200+display`; `hqlib.py` kills the "stale" Chrome of the other profile, so the browsers evict each other. Confidence: medium-high.

### M3. Delete/provision race and swallowed cleanup orphan a live gateway on a freed port
`engine.ts:439-447`; `routes.ts:299-301`; `engine.ts:522`
> `if (!fs.existsSync(home)) return;`
> `await removeEngine(b.id).catch((e) => console.warn('[engine] remove failed', …))`

(a) `removeEngine` returns early when the home is gone, so a running gateway can never be stopped (`gatewayPid` reads its pid file from that home); (b) delete failures are logged and ignored, then the bot row — and its port reservation — is deleted anyway; (c) `engineInfo` calls `provisionEngine` whenever `/health` is down, so a poll between `stopGateway` and `rmSync` starts a gateway whose home is deleted underneath it. Result: a detached gateway with no home or pid file holding a port `freePort` will reissue — feeding H1. Confidence: medium-high (a/b deterministic on failure, c a narrow window).

### M4. `gatewayPid` trusts any "gateway" cmdline from a raw-number pid file
`engine.ts:254-263`
> `if (!fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('gateway')) return null;`

Only the JSON pid-file form is checked against `hermes_home`; the legacy plain-number form is not. Stale pid file plus pid reuse by any "gateway"-named process passes, and `stopGateway` then signals the whole group (`process.kill(-pid)`) — worst case the primary gateway (also `hermes gateway run`) or the server's own group. Confidence: medium-low.

### M5. Subagents: engine and browser profile never removed — latent
`agent/subagents.ts:54-55`; `computer.ts:251`
> `db.prepare('DELETE FROM screens WHERE bot_id=?').run(subId);`
> `if (!/^bot_[\w-]+$/.test(botId)) return;`

`createSubagent`/`deleteSubagent` are exported but not imported anywhere yet (only `initSubagents` is). When wired: delete drops the screen and bot rows but never calls `removeEngine`, and `forgetBotFiles` rejects `sub_*` ids, so each subagent leaks a running gateway, a reusable port and a Chrome profile holding logins. Hidden bots also bypass `agentCount()` (`routes.ts:41`), so four subagents per bot can exceed `MAX_SCREENS`. Confidence: high.

## LOW

- **L1. `maxBots` vs `MAX_SCREENS`**: creation checks only `env.maxBots`; the 4-screen ceiling is enforced at lease time (`computer.ts:174`), so extra bots provision engines whose first turn dies.
- **L2. Scheduling**: no per-user routine cap or minimum interval (`routines.ts:21`); a six-field cron (`* * * * * *`) queues a turn every second. `protect: true` dedupes only that job and the `loop.ts:34-41` queue is unbounded.
- **L3. Key caches survive rotation**: `cachedPrimaryKey` (`engine.ts:74-78`) and `keys` (`290-297`) are never invalidated; `writePrivate` also chmods after writing (`engine.ts:50-54`), so a pre-existing `0644` file is readable during the write.
- **L4. Orgo paths are interpolated, not encoded** (`orgo.ts:56,64`): an id containing `?`/`#`/`/` retargets the call. Errors carry method+path, never the token; `OrgoError.body` is unlogged.
- **L5. VNC password** is fetched per relay (`vnc.ts:171`), not cached, never written to disk or sent to the browser (browser leg is auth-type None); it does travel as `?token=` in the upstream URL (`vnc.ts:172`), so a URL-logging proxy in front of Orgo sees the root-equivalent password. `desktop_api_token` is unused.
- **L6. `.env` values are written unquoted** (`engine.ts:224`): a newline or `#` in a hand-added key corrupts the file.

## Accepted-risk (documented intent)

- **A1.** Bots are root on one shared computer and inherit the primary's model keys, `auth.json` and any `EXTRA_MCP_SERVERS` headers (`engine.ts:206-224`); SECURITY.md says every key on the box is readable by bots.
- **A2.** Routines, Composio triggers and check-ins keep firing with full bot authority after the owner signs out or leaves `ALLOWED_EMAILS` (`routines.ts:10-14`, `triggers.ts:23-28`, `proactive.ts:11-24`); session death does not pause agents.
- **A3.** Gateways are detached/unref'd and deliberately outlive the server (`engine.ts:319-339`); there is no app-level single-instance file — two dev servers on one DB are handled only by `BOTHQ_NO_SCHEDULER`.
- **A4.** Engine and CDP traffic is plain HTTP on loopback, with no TLS and no CDP auth token.

## Verified clean

- **argv/env**: fixed argv (`gateway run --no-supervise`), no shell, cwd = bot home; the child env allowlist (`PATH/HOME/USER/LANG/HERMES_HOME/locks/BH_HOME/DISPLAY`) carries no `SESSION_SECRET` or `ORGO_API_KEY`. No attacker-controlled value reaches argv; the API key sits in a `0600` `.env`.
- **No secret in logs or responses**: token is a header in `config.yaml`, never returned by a route; VNC password and Orgo key appear in no `console.*` or `OrgoError` text.
- **Traversal**: bot ids are `bot_` + base64url (`lib/ids.ts:3`); `removeEngine` re-checks `path.resolve(home).startsWith(enginesDir + sep)` before `rmSync`; every `desk.ts`/`box.ts` interpolation is single-quote escaped and large payloads go base64.

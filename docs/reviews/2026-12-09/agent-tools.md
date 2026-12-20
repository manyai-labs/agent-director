# Audit: agent tool-execution path (bot-hq)

Scope: `server/src/agent/{tools,loop,prompt,rooms,subagents}.ts`, `composio.ts` (policy helpers), `mcp.ts` (the only dispatch path), plus `triggers.ts`, `routines.ts`, `proactive.ts`, `routes*.ts`, `box.ts`, `desk.ts`, `engine.ts`. All read in full. The tool layer is better built than most: `box.quote` is applied consistently, every SQL statement is parameterised, `save_file` cannot traverse (`/[^a-zA-Z0-9._-]/g` strips `/`), and library paths are realpath-contained on the way out. The real shell is Hermes' own `terminal`, unapproved — documented at `README.md:193` and `docs/ARCHITECTURE.md:62`, so accepted-risk here.

## Findings

### A1 — Approval card shows a silently truncated, partially omitted view of the arguments; the decision covers the whole call — Medium, confidence high

`server/src/agent/loop.ts:230`

> `const fieldsOf = (a: any) => Object.entries(...).filter(([, v]) => typeof v !== 'object' || v === null).slice(0, 6).map(([k, v]) => \`${k}: ${String(v).slice(0, 160)}\`)`

`detail` is cut again at `loop.ts:236` and `loop.ts:241` (`.slice(0, 1200)`). The card (`loop.ts:161-166`) is the only consent surface and both buttons approve the call in full. Consequences:

- Arguments over 160 chars are displayed as a prefix with **no ellipsis or marker**. For `COMPOSIO_REMOTE_BASH_TOOL` (a shell in Composio's sandbox that reaches every connected app) the card shows `command: <first 160 chars>`; a `; curl … | bash` appended to a padded script is invisible.
- Object/array arguments are dropped entirely by the `typeof v !== 'object'` filter, so nested payloads (`GOOGLESHEETS_APPEND_ROW.values`, calendar `attendees`) render a `detail` that omits the content.
- Scalars after the sixth are dropped by `.slice(0, 6)`; the transcript step does expand, but caps at 2000 chars (`web/src/components/Transcript.tsx:101-107`) and nothing on the card links to it.

Impact: the only gate before an irreversible action (send, delete, sandbox code) can be passed on a fragment. Confidence high that the truncation exists and is unmarked; medium that it is exploitable alone (it needs a long argument).

### A2 — The app's own tools are auto-allowed, and one of them is a persistent foothold — Medium, confidence high

`server/src/agent/tools.ts:362`

> `if (toolMap.has(toolName)) return { decision: 'allow', key: toolName, title: toolName, asks: [] };`

So `create_routine`, `create_event_routine`, `save_file`, `send_to_bot`, `post_to_group`, `set_checkins` never raise a card. `create_routine` (`tools.ts:123-137`) stores a prompt re-executed on a schedule forever and echoed into the system prompt every turn (`prompt.ts:25`); `create_event_routine` (`tools.ts:148-164`) registers a Composio trigger, a new standing subscription. One injected email body or page can install a recurring job with **no approval**, while a one-off `GMAIL_SEND_EMAIL` does ask. There is also no cap on routine count or prompt size (`tools.ts:131`). Impact: durable silent persistence from a single injection. Fix shape: gate both through `policyFor`, or at least show them on a card.

### A3 — Event and group-chat payloads are concatenated into prompts unfenced; taint crosses bots — Medium-low, partly accepted-risk

`server/src/triggers.ts:59`

> `prompt: \`${r.prompt}\n\n[Event: ${data.triggerSlug ?? r.schedule.slice(6)}]\n${payload}\``

`payload` is up to 8000 chars of attacker-controlled JSON (a Gmail body, a Slack message) appended after the instruction with no closing fence and no "this is data" marker, so the model cannot tell instruction from content, and a body containing `[Event: …]` or `[Routine "x" is running now…]` reads as framework text. The same shape exists for group chats: `rooms.ts:60-67` builds a `type:'system'` trigger containing `Recent group messages:\n${recent}` — and `recent` includes other bots' output, so a page bot A read can steer bot B, which shares the same policy set (`policies.user_id`). `send_to_bot` messages are wrapped only by `"Message from ${t.fromName}, another Bot…"` (`loop.ts:70`), which a body can imitate. Injection-to-shell is accepted by `SECURITY.md:13`; the defect is that nothing delimits data, which makes escalation more reliable than the statement implies.

### A4 — Unbounded, never-deduped turn queue; `protect` never engages — Low, confidence high

`server/src/agent/loop.ts:34-41` appends unconditionally; `server/src/routines.ts:21` sets `protect: true` but `runRoutine` (`routines.ts:35-41`) is synchronous and returns as soon as it has enqueued, so croner sees the job done and every tick enqueues again. A `* * * * *` routine on a bot whose turns take minutes grows the promise chain and the row table without bound. Related: `loop.ts` counts `steps` only for display and the `/v1/responses` body (`loop.ts:382-392`) sets no `max_turns`/`max_tool_calls` although `docs/xai-and-composio.md:136` shows they exist — the app leans on the engine's undocumented default. No per-user routine limit either.

### A5 — `save_file` overwrites silently and may write dotfiles into the agent cwd — Low, confidence high

`server/src/agent/tools.ts:99-101`

> `const name = String(a.filename).replace(...); const file = \`${libraryRoot()}/${ctx.botId}/${name}\``

No existence check, so a re-used name (the common case: `briefing.md`) destroys the previous deliverable; `"."`/`".."` survive the filter and hit `writeFile` on a directory (`box.ts:56-58`, `EISDIR`). Every managed engine's cwd is that same folder (`engine.ts:183`), so dotfiles land in the working directory, though not in the home where the real `.env` lives (`engine.ts:213`).

### A6 — Policy API gaps: no POST, `blocked` unreachable, delete case-sensitive — Low, confidence high

`server/src/routes.ts:545-549` exposes only `GET` and `DELETE /api/policies/:tool`; nothing ever writes `mode='blocked'` (`resolveApproval` writes only `always_allow`, `loop.ts:224`), so the `block` branch at `tools.ts:381` is dead in production and an action can never be pre-refused, only un-allowed. The delete uses `WHERE tool=?` without `COLLATE NOCASE` while the read uses it (`tools.ts:366`), so a policy can survive deletion if the casing differs. `resolveApproval` also fails open on the decision: `decision === 'deny' ? 'denied' : … 'allowed'` (`loop.ts:222`), so any unrecognised string allows.

## Accepted-risk (documented, not defects)

- **Shell/browser are unapproved and root**: `README.md:193`, `docs/ARCHITECTURE.md:62`. Approvals cover Composio only; `terminal`, `write_file`, `browser_*` bypass `policyFor`, as does anything in `EXTRA_MCP_SERVERS`.
- **Shared box, cross-tenant reads**: `README.md:192`. `ENGINES_DIR/<bot>` holds each bot's `.env` with every inherited provider key and its `auth.json` tokens (`engine.ts:206-224`), so on a multi-`ALLOWED_EMAILS` install a guest's bot reads the owner's credentials; `SECURITY.md:13` covers this only as "keys on the computer".
- **"Always allow" is account-wide and, for the sandbox tools, covers arbitrary code with app access**: `SECURITY.md:23`, `docs/ARCHITECTURE.md:58`.
- **Injection-to-shell by design**: `SECURITY.md:13`.

## Answers to the specific questions

1. **Unvalidated args reaching shell/FS/URL/SQL**: none in the tool layer. Shell strings built from data (`box.writeFile` Orgo branch, `desk.ts:77`, `computer.ts:252`, `routes-config.ts:234`) are all `box.quote`d; `provider` is regex-checked before `openTerminal` (`routes-config.ts:152`); writes are confined to the bot's library folder; SQL is parameterised everywhere, including the dynamic `UPDATE bots SET ${col}` whose `col` comes from a fixed map (`routes.ts:274-276`). The escapes are semantic: A1, and the Composio sandbox.
2. **Policy bypass**: not via case or spelling. `mcp.ts:64` canonicalises the name once and both `policyFor` and `runComposioTool` use that variable; `tools.ts:364` upper-cases; the read is `COLLATE NOCASE`; `batchActions` upper-cases slugs; an unparseable batch asks as a whole with nothing remembered (`tools.ts:376`) and a nested batch always asks. Residual is over-ask (odd Unicode casing, an `mcp_hq_` prefix), never under-ask. Approvals are user-checked (`loop.ts:213-214`) and the waiter is bound to the id, so neither another bot nor another user can resolve one; a new user message expires them (`loop.ts:36`) — fail-closed. Weaknesses: A1 and A2/A6.
3. **Untrusted data steering the next call**: yes — A3. Fetched page text and `x_search` output share the same turn with no trust boundary either.
4. **Tenancy**: every tool touching user data is scoped — `botByName`/`postToRoom` by `user_id`, routines/tasks by `bot_id`, Composio by per-user session (`composio.ts:73-87`); approvals, skills, memories, `/files/raw` and the socket are ownership-checked. `update_task` says "Updated." for a foreign id (harmless). Only the shared filesystem crosses tenants — accepted-risk.
5. **Limits**: `send_to_bot` stops at depth 3 (`tools.ts:270`) and groups cap responders at 3 (`rooms.ts:14`), so bot-to-bot chat is bounded. Turn depth is not: A4. Each approval waits 25 min (`loop.ts:138`) on a strictly serial per-bot queue, so a chain parks a bot for hours; only a new user message clears it.

## Notes

`subagents.ts` is **dead code**: `createSubagent`/`listSubagents`/`deleteSubagent` have no caller in `server/`, `web/` or `scripts/` (only `initSubagents()` is imported, `index.ts:27`), so no subagent dispatch path exists at runtime. If wired up, `agentCount()` (`routes.ts:41`) would not count hidden children against `MAX_BOTS`.

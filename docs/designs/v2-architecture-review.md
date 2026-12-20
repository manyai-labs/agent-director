# Goldfish Multi-Lens Review & Elephant Resolution — Chief of Staff v2 Architecture

* **Target Spec:** [v2-architecture.md](/mnt/data/projects/bot-hq/docs/designs/v2-architecture.md)
* **Date:** 2026-12-09
* **Review Methodology:** Elephant-Goldfish Model (`egm-review-loop` + `egm-resolve`) — 4 independent stateless read-only Goldfish subagents auditing against actual source code in `/mnt/data/projects/bot-hq` (`4b81dfc`), `/home/ali/Documents/myprojects/cerebras-memory`, and `/home/ali/.hermes/hermes-agent`.

---

## Reviewer Summary

| Goldfish Lens | Standard | Initial Verdict | Findings Raised | Disposition |
|---|---|---|---|---|
| **Inventive Catalyst** | Innovation & Structural Elegance | 6 Major, 1 Nit | Ephemeral CLI segments, unified `run_inbox`, static Ali Memory tokens + `project` axis, `prefix` vs `dynamic` cache/latency split, 3-tier Chromium CDP compute, 4-level provenance taint lattice, NDJSON spool vs direct DB | **7/7 Adopted into v2.0 spec** |
| **Zoom Out** | `zoom-out-standard.md` | FAIL (3 Blocker, 6 Major, 1 Nit) | Scope/YAGNI trim, Ali Memory auth/schema/endpoint/importer mismatches, missing SQLite memory fallback, rebuilding Ali Memory `/dashboard`, deleting reusable `idle.ts`, bespoke `box-agent.mjs`, ignoring `mcp.ts`/`TasksView.tsx`, premature `threads`/shadow `artifacts`/Postgres-compat DDL, deployment-model ambiguity, `KasmVNC` vs `x11vnc`, Phase 1/2 inversions | **9/10 Adopted; 1 Partially Contested** *(kept user-requested Dual Subscriptions + Venice/MiniMax + Ali Memory closed-loop self-evolution while cutting 5→3 SDK packages, E2B, push notifications, `box-agent.mjs`, `artifacts` table, and duplicate Studio UI)* |
| **Design Critic** | `feature-spec-standard.md` | FAIL (5 Blocker, 6 Major, 3 Nit) | `SubscriptionCliRuntime` UID/secret leak & multi-user bleed & unfeasible consumer web OAuth, Ali Memory isolation/write/pipeline/cache flaws, Docker root socket + Chromium `--shm-size`/`--pids-limit`/seccomp + ICC/egress/cookie-theft + unsandboxed headless shell, missing `run_checkpoints` & crash idempotency & GET-link auto-approval, missing Problem Statement/Risks/Alternatives, GitHub OAuth≠OIDC + `auth_identities`, `AuthVault` `key_id`/refresh mutex/DNS-pinned SSRF, cost/loop/storage caps, `DraftCard` hidden-field exfiltration, Phase 1 broken deletions, `vnc.ts` `ByteQueue`/`maxPayload`, `web` TS `^7.0.2`, `routes.ts:328` `afterRev` | **14/14 Adopted into v2.0 spec** |
| **Codebase & Readiness** | `implementation-readiness-standard.md` | FAIL (5 Blocker, 6 Major, 3 Nit) | Verified exact Ali Memory `http_server.py`/`studio_api.py`/`temporal_graph.py`/`episodes.py`/`trajectories.py`/`skill_evolution.py` wiring, 8 concrete Phase 1 build/test breaks (`store.ts`, `db-config.ts`, `rooms.ts`, `subagents.ts` `bots.hidden`, `idle.ts`, `@composio/openai` peer dep on `openai`, eager client init in `composio.ts`/`voice.ts`/`orgo.ts`, `tests/security.mjs` Sections C/D/F/H/I/K), Phase 2 omitted callers (`desk.ts` importers + server/web integration), `@ai-sdk/anthropic` `/v1` baseURL quirk, `routes-proactive.ts`/`routes-rooms.ts` Zod omissions, `/api/apps/callback` CSP inline script conflict, `proactive.ts` → `loop.ts` `noteCheckinOutcome` | **14/14 Adopted into v2.0 spec** |

---

## Deduplicated Resolution Ledger

### 1. Ali Memory Auth, Compartments, Endpoints & Closed-Loop Self-Evolution (Blocker — All 4 Reviewers)
* **Verified Evidence:**
  * `cerebras-memory/http_server.py:127-170` parses static `label:scope:secret` tokens (`ro`/`rw` only); no dynamic per-bot tokens exist.
  * `cerebras-memory/temporal_graph.py:119,141,173` hardcodes `CHECK(compartment IN ('engineering','general','private_compartment'))`; `studio_api.py`, `recall.py`, `context_router.py`, `handoff.py`, `mcp_server.py` do not filter by dynamic compartments.
  * `cerebras-memory/studio_api.py:61-72` accepts exactly 8 `STUDIO_ACTIONS` (no `kb_save_memory`, `kb_correct_memory`, `approve_skill_draft`, `apply_skill_patch`); stateless memory saves live in `POST /api/command` (`commands.py:45-54`); `morning_digest` is already returned by `GET /api/studio/inbox` (`studio_api.py:380-389`).
  * `cerebras-memory/skill_evolution.py:696-760` queries `chunks` in `cerebras_memory.sqlite3`, and `episodes.py:50` / `trajectories.py:44` hardcode `("claude", "codex")`.
* **Resolution Applied (`PROPOSE FIX` → Applied in §2, §3.4, §4 Phase 2B):**
  * Kept `temporal_graph.py`'s 3-compartment wall immutable.
  * Split Bot HQ auth into two static tokens (`bothq-runtime:ro`, `bothq-studio:rw`) + small additive server-side private-compartment/source deny guard (`CEREBRAS_MEMORY_DENY_PRIVATE_LABELS`) in `http_server.py`.
  * Isolated bots on Ali Memory's universal `project` axis (`bothq:bot:<botId>`, `project_only=true`).
  * Mapped saves/forget/feedback to verified `POST /api/command`, studio ratifications to the exact 8 `STUDIO_ACTIONS`, and morning digest to `GET /api/studio/inbox` (with allowlisted `Host` header).
  * Separated `payload.prefix` (`L3+L2`, cached locally with 60s SWR TTL) in `systemPrefix` from circuit-broken (300ms) fenced `payload.dynamic` on step 0 only.
  * Dropped direct read-only access to `bothq.db`; standardized on a pre-redacted NDJSON spool (`$DATA_DIR/exports/bothq-runs/`) wired across all 5 verified `cerebras-memory` files (`config.py`, `importers/bothq_runs.py`, `ingest.py`, `episodes.py`, `trajectories.py`, `skill_evolution.py`/`studio_api.py`).
  * Preserved `memories` table in Phase 1 and specified `SqliteMemoryProvider` fallback (including cold-start `503` handling).
  * Reused Ali Memory's existing `GET /dashboard` cockpit via deep link instead of rebuilding 4 Studio views in Bot HQ React.

### 2. `SubscriptionCliRuntime` Security Isolation, Ephemeral Segments & Honest Onboarding (Blocker — Design Critic #1, Inventive Catalyst #1, Zoom Out #1, Codebase B5)
* **Resolution Applied (`PROPOSE FIX` → Applied in §1, §3.1, §3.2):**
  * Locked `SubscriptionCliRuntime` strictly to **single-owner local mode** (`OWNER_EMAIL`, `SUBSCRIPTION_CLI_ENABLED=1`) — zero multi-user subscription bleed.
  * Dropped unfeasible consumer web-modal PKCE OAuth for Claude/ChatGPT; replaced with local CLI status detection (`claude auth status` / `codex login status`) + copyable local login command, while keeping documented MiniMax OAuth user-code flow (`grant_type=urn:ietf:params:oauth:grant-type:user_code`, `client_id=78257093-7e40-4613-99e0-527b14b39113`).
  * Corrected `@ai-sdk/anthropic` `baseURL`s to include `/v1` (`https://api.anthropic.com/v1`, `https://api.minimax.io/anthropic/v1`).
  * Hardened CLI spawn with scrubbed env, empty scratch `cwd`, `--strict-mcp-config`, `--disallowedTools`, `--setting-sources ""`, optional dedicated OS UID, and reuse of existing loopback HMAC `POST /mcp/<botId>` (`server/src/mcp.ts`).
  * Switched to **ephemeral single-segment CLI execution**: approval returns a pause sentinel, persists `cli_session_id` + `run_checkpoints`, exits CLI cleanly, and resumes via `--resume` OR seamlessly hands canonical `run_steps` to `DirectApiRuntime` (e.g., Venice/MiniMax) on fallback/restart.

### 3. Container Security, Chromium Stability, 3-Tier Compute & Reuse of `idle.ts` (Blocker — Design Critic #4, Inventive Catalyst #5, Zoom Out #1/#5/#8)
* **Resolution Applied (`PROPOSE FIX` → Applied in §2, §3.5, §5):**
  * Replaced binary Headless/X11 split with **3-tier escalation**: Tier 1 Headless (host shell **disabled** unless sandboxed), Tier 2 Lightweight Chromium-only CDP container (~300 MB, CDP screencast+input), Tier 3 Full X11 (`Xvfb` + `x11vnc` + `websockify`, dropping undecided `KasmVNC` to reuse `vnc.ts` + `@novnc/novnc`).
  * Required rootless Docker (never silent root `/var/run/docker.sock`); fixed Chromium flags (`--shm-size=512m`, `--pids-limit=1024`, `docker/chromium-seccomp.json`), enforced `enable_icc=false`, blocked private/IMDS/Tailscale egress, separated `chromeuser` vs `shelluser`, and bound CDP/VNC over per-bot `0700` Unix sockets.
  * Cut bespoke `box-agent.mjs` (using `docker exec` + bind-mounted workspace dir + `fs.promises.readdir`, eliminating shadow `artifacts` table drift), cut speculative `E2BDesktopProvider` and frame-hashing preview daemon from v2.0 core, and retained & generalized `server/src/idle.ts` per `botId`.

### 4. Durable Run Engine, `run_inbox`, Checkpointing, Crash Idempotency & Taint Lattice (Blocker — Design Critic #5/#9/#10, Inventive Catalyst #2/#6, Zoom Out #6/#8)
* **Resolution Applied (`PROPOSE FIX` → Applied in §3.3, §5):**
  * Avoided premature `threads` rewrite blast radius by keeping `bots` + `rows` compatible and isolating routines via `routine_runs`.
  * Added durable append-only `run_inbox` (unified interruption queue replacing ephemeral `steerQueue`), `run_checkpoints`, tool dispatch state machine (`indeterminate_after_crash` preventing double-execution of irreversible external calls), atomic CAS approval updates, and per-bot execution locking.
  * Replaced single boolean `tainted` with a **4-level Provenance Taint Lattice** (`0: untainted` < `1: local_ratified` < `2: internal_team` < `3: external_untrusted`) + optional Quarantined Reader.
  * Hardened `DraftCard` (single-action allowlisted slugs only, hidden-field `bcc`/`cc`/attachment warnings, `PolicyBroker` re-validation on `edited_args_json`), dropped fragile bash-parsing allowlist, added `usage_limits` + event self-echo circuit breaker, and deferred out-of-band push links to Phase 3 (requiring authenticated `POST` confirmation, never `GET`).

### 5. Phase 1 & Phase 2 Build/Test Integrity, Auth, Vault & Self-Containment (Blocker — Codebase B3/B4/B5/M1–M6, Design Critic #6/#7/#8/#11–#14, Zoom Out #7/#9/#10)
* **Resolution Applied (`PROPOSE FIX` → Applied in §1, §3.1, §3.6, §4, §5, §6):**
  * Added formal Problem Statement, complete inline Baseline Bug & Security Catalog (`BUG-1..10`, `SEC-1..3`), expanded Alternatives Considered, dedicated Risks/Limits/Mitigations section, and concrete per-phase Verification Gate test matrices.
  * Split Google OIDC vs. GitHub OAuth 2.0 cleanly with `auth_identities` + single-use `oauth_states` (also securing `/api/apps/callback` CSRF + per-request CSP nonce) while explicitly preserving `ORGO_API_KEY_FILE`, `compatEnv`, `grokbot_session`, `ALLOWED_EMAILS`, `OWNER_EMAIL`, and `auth_sessions.owner`.
  * Hardened `AuthVault` with independent `VAULT_MASTER_KEY` + `key_id` rotation, OAuth refresh columns + single-flight mutex, and DNS-pinned SSRF guard (`redirect: 'error'`).
  * Eliminated every Phase 1 & Phase 2 build/test break: phased dependencies & tables strictly to the phase that consumes them; kept `web/package.json` `typescript: ^7.0.2`; kept `openai` until `@composio/openai` → `@composio/core` swap in Phase 2; kept `configStore.ts` separate; extended `TasksView.tsx` instead of duplicating with `InboxView.tsx`; converted `composio.ts`/`voice.ts`/`orgo.ts` to lazy guarded factories; fixed `vnc.ts` `ByteQueue` + `maxPayload`; listed every caller across `store.ts`, `db-config.ts`, `rooms.ts`, `routes.ts` (`afterRev`+`generation`, `DELETE /policies/:tool`), `routes-proactive.ts`, `routes-rooms.ts`, `agent/loop.ts` (`noteCheckinOutcome`), `desk.ts` importers, `SignIn.tsx`, `DetailsPanel.tsx`, `Composer.tsx`, `CreateBotModal.tsx`, `tests/security.mjs`, and `tests/policy-probe.mjs`.

### 6. Partially Contested Scope Item (`CONTEST` with Author Requirement Rationale)
* **Zoom Out Finding #1** recommended deferring `SubscriptionCliRuntime` and Ali Memory self-evolution out of Phase 2 altogether.
* **Disposition (`PARTIAL CONTEST`):** Kept both **local CLI subscriptions + Venice/MiniMax** and **Ali Memory closed-loop self-evolution** in Phase 2 because the user explicitly locked them in as core product requirements (*"lock in path B + ali memory... give it the ability for me and people to use their subscriptions like openai, claude, adding venice api etc, minimax"*). Adopted **every other** Zoom Out simplification in full (cut 5→3 SDK packages, cut E2B, cut out-of-band push, cut `box-agent.mjs`, cut shadow `artifacts` table, cut duplicate Studio UI, cut `threads` rewrite, kept `idle.ts` & `configStore.ts` & `TasksView.tsx` & `mcp.ts`).

---

## Escalated Decisions Requiring Author Confirmation

Three concise locks are surfaced in **Section 7 of [v2-architecture.md](/mnt/data/projects/bot-hq/docs/designs/v2-architecture.md)** for final sign-off before Phase 1 code begins:
1. Single-Owner Local-First gate for personal CLI subscriptions and Ali Memory.
2. Reusing Ali Memory's existing `/dashboard` cockpit via deep link alongside Bot HQ's chat cards & unified Attention/Tasks Inbox.
3. Rootless Docker + 3-Tier Compute (`Headless` → `Tier 2 Chromium CDP` → `Tier 3 X11`) with E2B & out-of-band push deferred to Phase 3.

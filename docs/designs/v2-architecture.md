# Chief of Staff v2 — Self-Evolving Autonomous Team OS (Locked-In Architecture & Build Spec)

* **Status:** Locked & Approved (`v2.0` — Implementation Started)
* **Date:** 2026-12-09
* **Baseline Commit:** `4b81dfc` (`/mnt/data/projects/bot-hq`)
* **Companion Cortex:** Ali Memory / Cerebras Memory (`/home/ali/Documents/myprojects/cerebras-memory`)
* **Review Audit Trail:** [v2-architecture-review.md](/mnt/data/projects/bot-hq/docs/designs/v2-architecture-review.md) (4-lens Goldfish Review via EGM + 4-way UI evaluation across Bot HQ, Rakazo, OpenBot, and OpenMausBot — all decisions locked by author)

---

## 1. Problem Statement, Deployment Target, Goals & Non-Goals

### Problem Statement

Bot HQ (`4b81dfc`) currently operates as a thin web UI wrapped around two external hard dependencies (**Hermes Agent** for loops/models/memory and **Orgo** for cloud X11 desktops) plus two mandatory boot-time vendor APIs (**Composio** and **xAI**). Direct codebase inspection reveals six structural ceilings that block it from becoming a standalone, reliable, self-improving autonomous team OS:

1. **Hard 4-Bot & Single-Shared-Computer Ceiling**: `server/src/computer.ts:18` and `server/src/routes.ts:45` (`env.maxBots`, `env.ts:107`) cap every user at 4 screens on one shared cloud computer; every bot turn eagerly ensures a live X11 screen (`server/src/agent/loop.ts:368`), and all bots share one root OS environment where `.env`, `bothq.db`, and Chrome profiles coexist.
2. **Mandatory 3-Vendor Boot & Login Lock-In**: `server/src/env.ts:70-73` refuses to start without `XAI_API_KEY`, `COMPOSIO_API_KEY`, and `ORGO_API_KEY`. Sign-in (`server/src/composio.ts:155-171`) abuses Composio's Gmail OAuth connector as an identity provider — violating `docs/xai-and-composio.md:470-490`, demanding broad Gmail read scopes just to learn an email address, omitting OIDC ID token / CSRF state verification, and leaving `name` undefined.
3. **Volatile Execution & Fragile Consent Surface**: Turns, queues, approvals, and voice calls live in volatile in-memory Maps (`loop.ts`, `voice.ts`); tool-call rows are correlated via a 40ms/600ms name-matching race (`loop.ts:109-120`); approval cards silently truncate values at 160 chars and hide nested objects (`loop.ts:230`); policies are account-wide only with an unreachable `'blocked'` mode and case-sensitive deletion bug (`routes.ts:546-549`); and shell/browser/routine-creation actions bypass approval entirely.
4. **No Real Cognitive or Self-Improving Memory**: Bot memory is flat per-bot `MEMORY.md` text (`engine-memory.ts`), skills are static 20,000-char strings stuffed into every prompt (`routes-config.ts:64`, `agent/prompt.ts:24`), and the UI's Memories tab displays `NaN% full` (`BotSettingsModal.tsx:331` dividing `0 / 0` from `routes-config.ts:48`).
5. **High-Maintenance Desktop Cosmetology**: ~2,960 LOC across `server/box/*` (`2,599` LOC) and `server/src/desk.ts` (`361` LOC) perform runtime `apt-get`, OpenSSL CRX3 extension signing (`hq-screen.py:196-268`), GTK dock hosting, and `/proc/net/tcp` scraping (`hq-home.py:41-151`).
6. **Live Security & Correctness Defects**: Cataloged in full in **Section 1.4** below so this specification is 100% self-contained.

### Primary Deployment Target (Locked In)

* **Primary v2.0 Target: Single-Owner Personal / Local-First Self-Hosted Team OS.**
  * Runs on the owner's workstation or private server (loopback + optional Tailscale / HTTPS reverse proxy), authenticated by `OWNER_EMAIL` + Google OIDC / GitHub OAuth 2.0 (or loopback-only `DEV_LOGIN=1` / `sign-in-link.sh`).
  * **Consumer Subscriptions (`Claude Pro/Max`, `ChatGPT Plus/Pro`) and Ali Memory (`cerebras-memory`) are strictly gated to the owner account in single-owner local mode.** This honors both provider Terms of Service and Ali Memory's single-owner local-first privacy architecture (`cerebras-memory/CLAUDE.md`) without paying multi-tenant SaaS complexity prematurely.
  * Secondary invited users (via `ALLOWED_EMAILS`, if enabled on a shared personal server) operate with their own encrypted **API keys** (`DirectApiRuntime`) and Bot HQ's embedded **SQLite Memory Fallback** (`SqliteMemoryProvider`), never touching the owner's personal CLI subscriptions or personal Ali Memory store.

### Core Architectural Decisions (Path B + Ali Memory + Dual Subscription/API Providers)

1. **Decouple from Hermes & Orgo via Four Clean Pluggable Interfaces**:
   * `AgentRuntime`: Native in-process TypeScript `DirectApiRuntime` (default for API keys and OAuth API providers) + hardened, ephemeral-segment `SubscriptionCliRuntime` (for owner's local Claude Pro/Max and ChatGPT Plus/Pro CLI sessions) + optional `HermesRuntime` legacy migration adapter.
   * `ComputeProvider`: 3-tier elastic escalation — **Tier 1 Headless** (default, 0 browser RAM, no host shell), **Tier 2 Lightweight Chromium-only CDP Container** (~300 MB RAM, CDP screencast + input), and **Tier 3 Full X11 Desktop Container** (`Xvfb` + `x11vnc` + `websockify` reusing `vnc.ts` + `@novnc/novnc`) — plus `OrgoCloudProvider` for backward compatibility.
   * `MemoryProvider`: **Ali Memory (`cerebras-memory`)** over authenticated loopback HTTP as the flagship bi-temporal Cortex & Self-Evolving Skill OS (strictly preserving Ali Memory's 3-compartment privacy wall and STDIO path), paired with an embedded **`SqliteMemoryProvider`** fallback (reusing Bot HQ's existing `memories` table) when Ali Memory is absent, warming (`503`), or disabled.
   * `AppProvider` & `VoiceProvider`: Composio and xAI converted to lazy, optional feature-flagged adapters.
2. **Subscription-First, API-Key-Fallback Model Access**:
   * Owner can use **Claude Pro/Max** (`claude` CLI) or **ChatGPT Plus/Pro** (`codex` CLI) or **MiniMax OAuth** alongside encrypted API keys and custom endpoints (**Anthropic**, **OpenAI**, **Venice AI**, **MiniMax**, **xAI**, **Google Gemini**, **OpenRouter**, **DeepSeek**, **Ollama / vLLM / Custom**), with automatic fallback to API keys (e.g., Venice AI or MiniMax) on subscription rate limits or quota exhaustion.
3. **Closed-Loop Self-Evolution via Ali Memory**:
   * Completed Bot HQ runs write pre-redacted, credential-free NDJSON transcripts + outcome signals (tool pass/fail, retries, human `Take control` interventions, `DraftCard` edits, approval denials) to a spool ingested by Ali Memory as a first-class `"bothq"` source into **both** `cerebras_memory.sqlite3` (`documents`/`chunks` + `EPISODE_SOURCES`) and `skill-os.sqlite3` (`trajectories.py`).
   * Overnight sleep consolidation updates L2 project briefs, temporal graph facts, Contradiction Radar, Morning Digests, empirical Skill Leaderboards, and cited `SKILL.md` diffs — ratified via Bot HQ's chat cards / Attention Inbox or Ali Memory's existing `/dashboard` Studio Cockpit.

### Goals

* **Zero-vendor local boot**: Start cleanly with Node 22 + SQLite + one model credential (local CLI subscription or API key); Docker optional for GUI/sandboxed shell; Composio, xAI, Orgo, and Ali Memory optional feature flags.
* **Unlimited isolated bots**: Shatter the 4-screen global cap by decoupling bot identity from live displays and running GUI bots in isolated rootless containers with per-bot persistent browser profiles.
* **Zero-secret execution boundary**: Raw API keys, OAuth refresh tokens, `SESSION_SECRET`, `VAULT_MASTER_KEY`, and `bothq.db` (`0600`) stay strictly inside the Control Plane — never readable by bot shell/browser tools or child CLI subprocesses.
* **Unified, honest, crash-safe consent surface**: One `PolicyBroker` governing Composio, sandbox shell, sensitive browser actions, routine creation, and Ali Memory writes — per-bot scoped, provenance-taint-aware, untruncated, safely editable (`DraftCard`), and resumable across restarts via durable `run_inbox` + `run_checkpoints`.

### Explicit Non-Goals (Out of Scope for v2.0)

* **Multi-tenant SaaS subscription pooling or multi-tenant Ali Memory**: Never pool consumer subscriptions across users, and never turn single-owner `cerebras-memory` into a multi-tenant cloud database.
* **Distributed Postgres / Kafka / Microservice rewrite**: Stay single-process Node 22 Control Plane + SQLite WAL + FTS5. (Drop "Postgres-compatible DDL" constraint; embrace SQLite WAL + FTS5 cleanly.)
* **Cloud sandbox drivers (`E2BDesktopProvider`), multi-channel out-of-band push (Web Push / Slack / Telegram / Email), shared Team Drive, or rebuilding Ali Memory's 4-page Studio Cockpit in React**: Deferred beyond v2.0 core (YAGNI). Bot HQ links directly to Ali Memory's existing `GET /dashboard` for deep Studio management while keeping chat-native ratification cards and the unified Attention/Tasks Inbox inside Bot HQ.
* **Keeping runtime X11/GTK/CRX3 desktop cosmetology**: Retire all ~2,960 LOC of `server/box/*` and `server/src/desk.ts` once golden Docker images replace runtime skinning.

### Baseline Live Bug & Security Catalog (Fixed in Phase 1)

Every defect below was verified directly in commit `4b81dfc` and is resolved in Phase 1:

| ID | Location | Verified Defect | Phase 1 Fix |
|---|---|---|---|
| **BUG-1** | `web/src/components/config/BotSettingsModal.tsx:331` + `server/src/routes-config.ts:48` | `memory.max` returns `0`; UI divides `0 / 0` displaying `NaN% full`. | Guard division (`max > 0`) in UI; return real token/memory stats or `null` when unavailable. |
| **BUG-2** | `server/src/voice.ts:394` | 2-hour voice call reaper calls `appendRow` for a bot that may have been deleted, throwing FK error and crashing Node. | Check `getBotRow(call.botId)` + catch/log inside reaper before appending. |
| **BUG-3** | `server/src/triggers.ts:31` | Composio trigger WebSocket silently dies permanently on transient disconnect with no reconnect. | Add capped exponential-backoff reconnect loop + clean shutdown tear-down. |
| **BUG-4** | `server/src/agent/tools.ts:207` | `update_routine` validates every edited schedule with `new Cron(...)`, crashing on `event:*` trigger routines. | Skip `new Cron(...)` validation when `schedule.startsWith('event:')`; validate trigger slug instead. |
| **BUG-5** | `server/src/routes-config.ts:225` | `GET /bots/:id/files?wake=1` (called by `LibraryTab.tsx:68`) ignores the `wake=1` query parameter when the computer is asleep/absent. | When `wake === '1'` and Orgo/Compute is configured, invoke `ensureComputer(user.id)` before listing files; return clear `503` if compute is unconfigured. |
| **BUG-6** | `server/src/routes.ts:71` | `findOrCreateUser` creates the `users` row and primary `bots` row outside a transaction, leaving orphaned users if `createBot` fails. | Wrap user + identity + initial primary bot creation in `db.transaction(...)`. |
| **BUG-7** | `server/src/routes.ts:546-549` | `DELETE /api/policies/:tool` compares case-sensitively against uppercased Composio tool names (`gmail_send_email` fails to delete `GMAIL_SEND_EMAIL`). | Normalize tool name (`trim().toUpperCase()` / case-insensitive match) on policy read, write, and delete. |
| **BUG-8** | `server/src/proactive.ts:43-45, 98-104` + `server/src/agent/loop.ts:316-515` | `noteCheckinOutcome` is never wired from `loop.ts`, quiet-hours midnight wrap (`22:00–07:00`) misfires, and check-in filter omits team/room exclusions. | Wire `noteCheckinOutcome` at check-in turn completion in `loop.ts`; fix midnight wrap comparator; exclude `kind === 'room'` and `hidden = 1` bots. |
| **BUG-9** | `server/src/routes.ts`, `vnc.ts`, `voice.ts`, `web/src/components/{DetailsPanel,Composer}.tsx` | `kind === 'room'` rows are not guarded on primary-bot promotion, VNC, voice calls, or `DetailsPanel` computer view. | Enforce `bot.kind !== 'room'` server-side (400) and hide computer/voice controls on rooms in UI. |
| **BUG-10** | `server/src/routes.ts:328-333`, `store.ts:106-117`, `web/src/lib/{events,api}.ts` | `GET /bots/:id/rows` ignores `afterRev` (even though `store.ts:106` supports it) and `store.ts` does not check client `generation` mismatch on delta sync; `ConnectAppsModal.tsx` fires redundant per-app fetches. | Pass `afterRev` + `generation` in `routes.ts:328`, return `{ reset: true }` on generation mismatch, wire client delta sync + `beforeSeq` scrollback, deduplicate `ConnectAppsModal` fetches. |
| **SEC-1** | `server/src/vnc.ts:18-40, 84-102, 122, 159-160` | Unbounded `WatchFilter.pending` and pre-handshake `ByteQueue` + default 100 MiB `WebSocketServer.maxPayload` allow trivial OOM DoS. | Cap both `WatchFilter.pending` and `ByteQueue` at 64 KB (fail-closed close), drop `ClientCutText` header-first, add 10s handshake timeout, set `maxPayload: 262144`. |
| **SEC-2** | `server/src/composio.ts:155-171`, `routes.ts:508-537` | Composio Gmail OAuth used as login IdP; `/api/apps/callback` trusts unauthenticated query params with no CSRF `state`. | Replace login with distinct Google OIDC + GitHub OAuth 2.0 + `auth_identities` + single-use `oauth_states` table for both login and `/api/apps/callback`. |
| **SEC-3** | `server/src/index.ts:35-59`, `server/package.json:26`, `server/src/db.ts:7` | Missing Hono `bodyLimit`; unknown `/api/*` falls through to `index.html`; raw unvalidated JSON across `routes*.ts`; `ws@8.22.2` (GHSA-37g9-w4hg-h9qr); `bothq.db` default umask permissions; `create_routine`/`create_event_routine` bypass approval (Security M3 — persistent prompt-injection backdoor). | Mount `bodyLimit` (2 MB JSON / 25 MB multipart), JSON 404 for `/api/*`, `zod` validation on all routes (including `routes-proactive.ts` & `routes-rooms.ts`), bump `ws >= 8.23.0`, `chmod 0o600` on `bothq.db`, per-request CSP nonce for `/api/apps/callback`, and gate `create_routine`/`create_event_routine` through `PolicyBroker`. |

### Alternatives Considered

| Decision Area | Alternative Considered | Objective Trade-Off & Why Not Chosen |
|---|---|---|
| **Agent Loop** | Migrate `loop.ts` to Hermes v1.0.0 `/v1/runs` + keep Orgo | Keeps per-bot Python gateway process overhead, couples tool approval & memory lifecycles to Hermes's MCP/session model (Hermes MCP cannot carry `call_id` headers), and splits memory/skills across Hermes files and Ali Memory. Hermes remains viable only as an optional legacy adapter. |
| **Direct API Client** | Hand-rolled raw `fetch` streaming clients for every vendor vs. Vercel AI SDK (`ai` + `@ai-sdk/anthropic` + `@ai-sdk/openai-compatible`) | Hand-rolling SSE parsers, tool-call delta stitching, Anthropic cache breakpoints, and reasoning-block preservation across OpenAI/Anthropic/Venice/MiniMax adds ~2,000 LOC of fragile wire code. Using just **3 packages** (`ai`, `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`) covers all target API providers with minimal dependency footprint and native `prepareStep` hooks. |
| **Memory & Skill OS** | Honcho (hosted cloud memory) vs. Local Ali Memory (`cerebras-memory`) | Honcho requires cloud data egress and focuses on conversational user modeling rather than local-first cited L2 project briefs, bi-temporal contradiction tracking, SQL-enforced privacy compartments, and outcome-grounded `SKILL.md` diff evolution already built and tested in Ali Memory. |
| **Consumer Subscriptions** | Web-cookie scraping (`claude.ai` / `chatgpt.com`) vs. Official local CLI / provider OAuth | Cookie scraping breaks continuously on anti-bot updates and carries severe account-ban risk. Official local CLI (`claude`, `codex`) in single-owner local mode and documented provider OAuth (MiniMax) are clean, reversible, and transparent. |
| **GUI Execution Sandbox** | Always-on 1.5 GB X11 containers (or Firecracker/E2B required at boot) vs. 3-Tier Rootless Docker Escalation | Most GUI bot tasks only need headless/CDP Chromium, not a full X11 window manager. Starting headless (Tier 1), escalating to lightweight Chromium-only CDP containers (Tier 2, ~300 MB), and launching full X11 `Xvfb` + `x11vnc` (Tier 3) only for native desktop apps cuts RAM ~4–5x while breaking the 4-bot cap with zero cloud vendor keys. E2B/Firecracker remains pluggable behind `ComputeProvider` later. |
| **Control-Plane Database** | Postgres + Redis/BullMQ vs. Single-Process SQLite WAL + FTS5 | Single-owner local-first deployment has low write concurrency where SQLite WAL handles thousands of writes/sec with zero operational setup and built-in FTS5 full-text search. Adding Postgres/Redis breaks zero-dependency local boot for zero current gain. |

---

## 2. System Architecture & Trust Boundaries

```mermaid
flowchart TB
  UI["Web App (React + Zustand) · Voice<br/>Chat + Live Steer · Unified Tasks & Attention Inbox · Artifact Preview · Model Providers · Browser/VNC Viewer · Deep Link to Ali Memory Studio"]

  subgraph CP["Bot HQ Control Plane (Node 22 · Hono · SQLite WAL + FTS5 · Dedicated UID)"]
    AUTH["Google OIDC + GitHub OAuth 2.0 + Local Dev<br/>auth_identities · single-use oauth_states · 0600 DB"]
    VAULT["ProviderRegistry & AuthVault<br/>VAULT_MASTER_KEY + key_id · AES-256-GCM · Refresh Mutex · DNS-Pinned SSRF Guard"]
    ENGINE["Durable RunEngine & Ledger<br/>rows + routine_runs · runs · run_steps · run_inbox · run_checkpoints · FTS5"]
    POLICY["Unified PolicyBroker<br/>Per-Bot RBAC · 4-Level Provenance Taint Lattice · Untruncated Cards · Safe DraftCard"]
    SCHED["Isolated Routine & Trigger Engine<br/>Cron + Auto-Reconnecting Triggers · Self-Echo Breaker · Spend Caps"]
    RT_IF["AgentRuntime Interface"]
    MEM_IF["MemoryProvider Interface"]
    CMP_IF["ComputeProvider Interface"]
  end

  subgraph RUNTIMES["Pluggable Agent Runtimes"]
    DIRECT["DirectApiRuntime (Default · ai + @ai-sdk/anthropic + @ai-sdk/openai-compatible)<br/>Anthropic · OpenAI · Venice AI · MiniMax (/anthropic/v1) · xAI · Gemini · OpenRouter · DeepSeek · Custom"]
    SUBCLI["SubscriptionCliRuntime (Single-Owner Local Only · Ephemeral Segments)<br/>claude CLI (Claude Pro/Max) · codex CLI (ChatGPT Plus/Pro)<br/>Scrubbed Env · Empty CWD · --strict-mcp-config → Loopback /mcp/<botId>"]
  end

  subgraph CORTEX["Ali Memory Cortex (Loopback / Tailscale · Owner Only · Two Static Tokens)"]
    AM_HTTP["cerebras-memory/http_server.py (Host-Checked · Private-Deny Guard on bothq-* Tokens)<br/>/api/route · /api/session-start · /api/recall · /api/command · /api/studio/* · /dashboard"]
    AM_DB["Local SQLite Stores (Unchanged 3-Compartment Wall)<br/>cerebras_memory.sqlite3 · temporal-graph · project-briefs · working-memory · skill-os"]
    AM_INGEST["First-Class bothq Source Ingest & Nightly Sleep Consolidation<br/>Reads Pre-Redacted NDJSON Spool → documents/chunks + episodes + trajectories + skill_evolution"]
  end

  subgraph EXEC["Zero-Secret Execution Plane (Rootless Docker / Isolated Sandboxes — No Raw Keys)"]
    T1["Tier 1: Headless (Default)<br/>0 Browser RAM · API/Memory/Composio Only · No Host Shell"]
    T2["Tier 2: Lightweight Chromium CDP Container (~300 MB)<br/>Rootless · ICC=false · Private/IMDS Egress Blocked · Unix Socket CDP Screencast"]
    T3["Tier 3: Full X11 Desktop Container (On-Demand Native Apps)<br/>Xvfb + x11vnc + websockify (Reuses vnc.ts + noVNC) · Separate Shell UID"]
    ORGO["Optional Legacy Driver: OrgoCloudProvider"]
  end

  UI <-->|"HTTP + Delta SSE (afterRev+gen) + Arbitrated WS (CDP/VNC)"| CP
  ENGINE --> POLICY
  ENGINE --> RT_IF
  ENGINE --> MEM_IF
  ENGINE --> CMP_IF
  SCHED --> ENGINE
  RT_IF --> VAULT
  RT_IF --> DIRECT
  RT_IF --> SUBCLI
  SUBCLI -->|"Loopback HMAC /mcp/<botId>"| POLICY
  MEM_IF <-->|"bothq-runtime:ro & bothq-studio:rw"| AM_HTTP
  ENGINE -.->|"Pre-Redacted NDJSON Spool (No DB Access)"| AM_INGEST
  AM_HTTP --> AM_DB
  AM_INGEST --> AM_DB
  CMP_IF --> T1
  CMP_IF --> T2
  CMP_IF --> T3
  CMP_IF --> ORGO
```

### Hard Trust Boundary Invariants

1. **Control Plane vs. Execution Plane**: The Control Plane owns `.env`, `bothq.db` (`0600`), and `VAULT_MASTER_KEY`. Bot containers and child CLI subprocesses **never** receive raw provider keys, `SESSION_SECRET`, `VAULT_MASTER_KEY`, or filesystem read access to `bothq.db`. Headless bots (Tier 1) have local shell/code execution **disabled** unless a real sandbox driver (rootless Docker or `bwrap`) is configured.
2. **No Root Docker Socket Exposure**: `DockerBrowserProvider` / `DockerDesktopProvider` target **rootless Docker** (or rootless Podman / a constrained launcher proxy with an explicit image/flag allowlist) — never giving the Node Control Plane direct root-equivalent `/var/run/docker.sock` access in production deployments.
3. **4-Level Provenance Taint Lattice** (replacing a single noisy boolean):
   * `0: untainted` — direct owner prompt / Control Plane metadata.
   * `1: local_ratified` — Ali Memory ratified L3 Core Profile & L2 Project Briefs (does **not** trigger approval fatigue on ordinary tools).
   * `2: internal_team` — peer bot messages (`send_to_bot`, rooms).
   * `3: external_untrusted` — web pages, browser DOM, `x_search`, emails/Slack/Composio read payloads, unratified Ali Memory `dynamic` recall chunks, and event triggers. Wrapped in explicit structural data delimiters (`<untrusted_data source="...">...</untrusted_data>`); monotonically escalates `run.taint_level = max(run.taint_level, source_taint)`.
4. **Ali Memory Invariants Preserved Verbatim** (`cerebras-memory/CLAUDE.md`): `mcp_server.py` STDIO stays completely untouched; `http_server.py` binds loopback only; `temporal_graph.py`'s 3-compartment wall (`engineering`, `general`, `private_compartment`) stays untouched; redaction runs before every SQLite write; retrieved chunks are treated as untrusted evidence; writes require explicit user confirmation; and `cerebras-memory` never opens `bothq.db` directly.

---

## 3. Detailed Subsystem Designs

### 3.1 Unified Provider Registry & Dual Subscription / API-Key Auth (`ProviderRegistry` + `AuthVault`)

#### Supported Providers & Exact Wire Protocols (3 Lean SDK Packages)

Bot HQ v2.0 covers all target API providers using just **`ai`**, **`@ai-sdk/anthropic`**, and **`@ai-sdk/openai-compatible`** (avoiding 5 separate vendor SDKs):

| Provider ID | Auth Mode(s) | Runtime & Wire Adapter | Exact Default `baseURL` | Wire Notes |
|---|---|---|---|---|
| `anthropic` | **API Key** or **Claude Pro/Max Subscription** *(owner local)* | API Key → `DirectApiRuntime` (`@ai-sdk/anthropic`)<br/>Subscription → `SubscriptionCliRuntime` (`claude` CLI) | `https://api.anthropic.com/v1` | `@ai-sdk/anthropic` appends `/messages` to `baseURL`, so `/v1` is required. Supports prompt caching (`cacheControl: { type: 'ephemeral' }`). |
| `openai` | **API Key** or **ChatGPT Plus/Pro Subscription** *(owner local)* | API Key → `DirectApiRuntime` (`@ai-sdk/openai-compatible`)<br/>Subscription → `SubscriptionCliRuntime` (`codex` CLI) | `https://api.openai.com/v1` | Optional upgrade to `@ai-sdk/openai` if native Responses API reasoning items are needed later. |
| `venice` | **API Key** | `DirectApiRuntime` (`@ai-sdk/openai-compatible`) | `https://api.venice.ai/api/v1` | Supports `venice_parameters` (`enable_web_search`, `include_venice_system_prompt: false`) and dynamic `GET /models` discovery. |
| `minimax` | **API Key** or **MiniMax OAuth** | `DirectApiRuntime` (`@ai-sdk/anthropic` with custom `baseURL` + Bearer header for OAuth / `x-api-key` for API key) | `https://api.minimax.io/anthropic/v1` | Verified quirk (`/home/ali/.hermes/hermes-agent/hermes_cli/runtime_provider.py:637-643`): MiniMax OAuth tokens ONLY work on the Anthropic Messages endpoint (`/anthropic/v1` for `@ai-sdk/anthropic`, which appends `/messages`). OAuth uses documented device/user-code flow (`grant_type=urn:ietf:params:oauth:grant-type:user_code`, `client_id=78257093-7e40-4613-99e0-527b14b39113`, `Authorization: Bearer <token>`). |
| `xai` | **API Key** | `DirectApiRuntime` (`@ai-sdk/openai-compatible`) | `https://api.x.ai/v1` | Also powers optional `x_search`, Realtime Voice, TTS, and STT when `XAI_API_KEY` or user `xai` credential is present. |
| `gemini` | **API Key** | `DirectApiRuntime` (`@ai-sdk/openai-compatible` Google OpenAI-compat endpoint) | `https://generativelanguage.googleapis.com/v1beta/openai` | Clean zero-extra-SDK support; `@ai-sdk/google` optional later if native Gemini context caching is needed. |
| `openrouter` | **API Key** | `DirectApiRuntime` (`@ai-sdk/openai-compatible`) | `https://openrouter.ai/api/v1` | Live `/models` discovery + 300+ models. |
| `deepseek` | **API Key** | `DirectApiRuntime` (`@ai-sdk/openai-compatible`) | `https://api.deepseek.com/v1` | Low-cost routine/triage & Quarantined Reader tier. |
| `custom` | **API Key** (or none for local Ollama/vLLM) | `DirectApiRuntime` (`openai-compatible` or `anthropic-compatible`) | User-configured | Enforces DNS-pinned SSRF guard (see below). |

#### Credential Vault (`server/src/lib/vault.ts`) & SSRF Guard

* **Key Management & Rotation**:
  * Dedicated `VAULT_MASTER_KEY` env var (32-byte base64/hex); if unset on first local boot, Bot HQ auto-generates a 32-byte key into `$DATA_DIR/.vault.key` with mode `0o600` (never coupled to `SESSION_SECRET` so rotating session secrets never breaks stored provider keys!).
  * Every row in `provider_credentials` stores `key_id` (default `'v1'`), `iv`, `tag`, `secret_enc` (AES-256-GCM with AAD = `${userId}:${providerId}:${keyId}`), plus optional `refresh_token_enc`, `expires_at`, and `scopes` for OAuth tokens (MiniMax).
  * **Single-Flight OAuth Refresh Mutex**: An in-process per-credential promise map (`refreshLocks: Map<string, Promise<string>>`) guarantees concurrent bots never race to consume the same rotating refresh token.
  * **Never Return Raw Secrets**: HTTP responses return only `{ id, providerId, authMode, label, baseUrl, keyHint: 'sk-...4f9a', status, lastCheckedAt }`.
* **DNS-Pinned SSRF Guard for `custom` Base URLs**:
  * Resolve hostname via `dns.lookup(..., { all: true })` before connecting and pin the socket to the verified IP with `redirect: 'error'`.
  * Block loopback (`127.0.0.0/8`, `::1`), RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local / cloud IMDS (`169.254.0.0/16`, `fe80::/10`), IPv6 ULA (`fc00::/7`), IPv4-mapped IPv6 (`::ffff:*`), and Tailscale CGNAT (`100.64.0.0/10`) by default; require HTTPS for all remote URLs.
  * Only allow loopback (`127.0.0.1`/`::1`) HTTP URLs (e.g., local Ollama/vLLM) when `ALLOW_LOCAL_MODEL_URLS=1` is explicitly set in `.env`.

#### Subscription Onboarding & Fallback Resolution (Honest UX)

* **Per-Bot Routing Fields** (added to `bots` in Phase 2 migration): `provider_id`, `model_id`, `auth_preference` (`'subscription_first' | 'api_key_only' | 'subscription_only'`), `fallback_provider_id`, `fallback_model_id`.
* **Local Subscription Status Detection (No Fake Consumer OAuth Modal, No VNC Terminal Hacks)**:
  * Neither Anthropic nor OpenAI provides a third-party web-app PKCE OAuth client for Claude Pro/Max or ChatGPT Plus/Pro consumer subscriptions.
  * In **Settings → Model Providers** (visible only to the owner when `SUBSCRIPTION_CLI_ENABLED=1` in single-owner local mode):
    * Bot HQ checks `claude auth status` and `codex login status` and displays Live Status (`Connected via local CLI` / `Not signed in`) plus a one-click copyable terminal command (`claude auth login` or `codex login`) with clear personal-account ToS notice.
    * For **MiniMax OAuth**, Bot HQ runs the documented user-code device flow directly in the Settings modal.
    * For all **API Key providers** (Venice, MiniMax, Anthropic, OpenAI, OpenRouter, xAI, Gemini, DeepSeek, Custom), paste key + click **Test & Save** (runs `GET /models` or minimal validation ping and caches model options).
* **Automatic Fallback**: When `auth_preference === 'subscription_first'` hits HTTP 429 / 5h subscription quota exhaustion (or local CLI is unavailable), `RunEngine` automatically falls back to the user's API key for that provider or the bot's configured `fallback_provider_id` (e.g., Venice AI or MiniMax), appends a visible notice row, and records actual `served_provider` / `served_model` on `runs`.

---

### 3.2 Pluggable `AgentRuntime` & Ephemeral CLI Segments

#### Canonical Interface (`server/src/runtime/types.ts`)

```ts
export interface RuntimeMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: { callId: string; name: string; args: unknown }[];
  toolCallId?: string;
  toolName?: string;
}

export interface UnifiedToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface ResolvedModelRoute {
  runtimeId: 'direct-api' | 'claude-sub' | 'codex-sub' | 'hermes-legacy';
  providerId: string;
  modelId: string;
  wireProtocol: 'anthropic' | 'openai-compatible' | 'cli';
  baseUrl?: string;
  apiKey?: string;
  bearerToken?: string;
  extraBody?: Record<string, unknown>; // e.g. Venice venice_parameters
  contextWindow: number;
  fallback?: Omit<ResolvedModelRoute, 'fallback'>;
}

export interface ModelOption {
  id: string;
  label: string;
  providerId: string;
  contextWindow?: number;
  pricingInputPerM?: number;
  pricingOutputPerM?: number;
}

export interface RuntimeRunRequest {
  runId: string;
  botId: string;
  userId: string;
  systemPrefix: string;           // Strictly static persona + Ali Memory L3/L2 prefix (cacheable)
  dynamicContext: string;         // Fenced dynamic skills/memories (step 0 only) + apps summary
  messages: RuntimeMessage[];     // Canonical persisted conversation + tool history
  cliSessionId?: string;          // Resumable session ID for SubscriptionCliRuntime
  tools: UnifiedToolSpec[];
  modelRoute: ResolvedModelRoute;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  maxSteps: number;               // Default 30 (hard cap)
  budgetUsd: number;              // Mandatory per-run ceiling (default from user config)
  signal: AbortSignal;
}

export type RuntimeEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_start'; callId: string; name: string; args: unknown }
  | { type: 'tool_result'; callId: string; status: 'done' | 'error' | 'denied' | 'paused'; summary?: string; output: string; durationMs: number; taintLevel: 0 | 1 | 2 | 3 }
  | { type: 'cli_session'; sessionId: string }
  | { type: 'usage'; provider: string; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number }
  | { type: 'paused_for_approval'; approvalId: string; callId: string }
  | { type: 'completed'; finalText: string }
  | { type: 'failed'; error: string; retryable: boolean; quotaExhausted?: boolean };

export interface AgentRuntime {
  readonly id: 'direct-api' | 'claude-sub' | 'codex-sub' | 'hermes-legacy';
  runSegment(req: RuntimeRunRequest): AsyncIterable<RuntimeEvent>;
  listModels(userId: string, providerId: string): Promise<ModelOption[]>;
}
```

#### Execution Mechanics

1. **`DirectApiRuntime` (`server/src/runtime/direct-api.ts`)**:
   * In-process Node 22 loop using `ai`'s `streamText` + `prepareStep`. Zero extra OS processes per bot.
   * **Exact `call_id` binding**: Executes every tool through Bot HQ's `ToolExecutor` + `PolicyBroker` directly — permanently deleting `claimToolRow`'s 40ms/600ms name-matching race (`loop.ts:109-120`).
   * **Durable Mid-Run Interruption via `run_inbox`**: On every `prepareStep`, `RunEngine` drains unconsumed `run_inbox` rows for `runId` (`steer`, `control_handback`, `provider_switch`, `cancel`) and injects them cleanly before the next model step — surviving restarts with zero lost steer messages!
   * **Real Context Compaction (Fixing the `NaN%` Meter)**: Tracks real prompt tokens against `modelRoute.contextWindow`; triggers structured summarization at 75% capacity and reports exact `{ usedTokens, contextWindow }` to the UI.
   * **Strict Prompt-Cache Hygiene**: Sends ONLY `systemPrefix` (persona + Ali Memory `payload.prefix`) with `cacheControl: { type: 'ephemeral' }` on Anthropic/MiniMax; keeps `dynamicContext` strictly in turn-level fenced messages so prompt caches are never busted.
2. **`SubscriptionCliRuntime` (`server/src/runtime/subscription-cli.ts`) — Isolated & Ephemeral Single-Segment**:
   * **Hard Gate**: Enabled ONLY for `OWNER_EMAIL` in single-owner local mode (`SUBSCRIPTION_CLI_ENABLED=1`).
   * **Control-Plane Isolation**:
     * Spawns `claude -p --output-format stream-json --strict-mcp-config --mcp-config <tmpJson> --disallowedTools Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch --setting-sources ""` (or `codex exec --json` with `--sandbox read-only` + MCP-only config) with a **scrubbed environment** (allowing only `PATH`, `HOME`/`CLAUDE_CONFIG_DIR`/`CODEX_HOME`, `TERM`; stripping `SESSION_SECRET`, `VAULT_MASTER_KEY`, all `*_API_KEY` vars) and an **empty isolated working directory** (`$DATA_DIR/cli-scratch/<runId>`). Where configured (`SUBSCRIPTION_CLI_UID`), runs under a dedicated unprivileged OS user that cannot read `bothq.db` (`0600`).
     * Reuses Bot HQ's existing loopback-enforced, HMAC-authenticated Streamable HTTP MCP server (`server/src/mcp.ts` at `POST /mcp/<botId>`) so every sandbox, browser, Composio, and memory tool still flows through Bot HQ's `PolicyBroker` and `ComputeProvider`.
   * **Ephemeral Single-Segment Pause/Resume (Killing Blocking-MCP Timeouts & Enabling Mid-Run Fallback)**:
     * Never blocks an in-flight CLI MCP call waiting on a human approval! When `PolicyBroker` returns `ask` during a CLI segment, `/mcp/<botId>` persists the approval row and immediately returns a structured pause sentinel (`__BOTHQ_PAUSED_FOR_APPROVAL__:<approvalId>`). `SubscriptionCliRuntime` captures the CLI `session_id`, persists canonical `run_steps` + `run_checkpoints`, terminates the CLI cleanly, and emits `paused_for_approval`.
     * When the user approves (seconds or hours later, even after a Node restart), `RunEngine` executes the approved tool once in the Control Plane, appends the result to `run_steps`, and either resumes via `claude --resume <cliSessionId>` / `codex exec resume` (passing the tool outcome + any queued `run_inbox` steer notes) **OR** seamlessly continues on `DirectApiRuntime` (e.g., Venice AI / MiniMax) from canonical `run_steps` if the user switched providers or hit a 5h subscription limit!
3. **`HermesRuntime` Legacy Adapter (Optional Migration Only)**:
   * Clearly documented capability limit: does NOT support cross-restart pause-to-disk approvals (blocking `/mcp` calls expire on restart per existing `engine.ts:200` behavior). Used only as an optional compatibility bridge during migration.

---

### 3.3 Durable Run Engine, `run_inbox`, Checkpointing, PolicyBroker & Crash Idempotency

#### Schema Evolution Strategy (Minimal Blast Radius + Zero-Decision DDL)

Instead of rewriting `bots` and `rows` into a brand-new `threads` hierarchy (which would force a cascading rewrite of `store.ts`, `routes.ts`, `rooms.ts`, `voice.ts`, and `web/src/store.ts`), v2.0 keeps `bots` + `rows(bot_id, generation, seq)` intact for main DM/room chat and adds **isolated `routine_runs`** + **durable run/inbox/checkpoint tables** via a numbered SQLite migration runner (`server/src/migrations/index.ts`):

* **Phase 1 Migration (`server/src/migrations/001_phase1_hardening.sql`)** — creates ONLY what Phase 1 consumes:
  * Keeps `memories` table intact (reserved for `SqliteMemoryProvider` fallback!).
  * Moves `bots.parent_bot_id` and `bots.hidden` (previously created lazily by `subagents.ts:13`) and `bots.kind` / `room_members` (previously created lazily by `rooms.ts:16-20`) into canonical migrations.
  * Drops truly dead tables `llm_items`, `pending_turns`, `memory_jobs`, `compactions` *in the same PR* that deletes their dead references in `store.ts:122,128-139` and `db-config.ts`.
  * Adds `auth_identities(provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, email TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (provider, subject))`.
  * Adds `oauth_states(state TEXT PRIMARY KEY, user_id TEXT, purpose TEXT NOT NULL CHECK(purpose IN ('login_google','login_github','composio_app')), metadata_json TEXT NOT NULL DEFAULT '{}', code_verifier TEXT, expires_at INTEGER NOT NULL, used_at INTEGER)` — single-use CSRF & PKCE store replacing `login_attempts`.
  * Upgrades `screens` with `FOREIGN KEY (bot_id) REFERENCES bots(id) ON DELETE CASCADE` and `UNIQUE(screen_id)` (preserving existing rows via table-copy migration).
  * Adds `rows_fts` (SQLite FTS5 external-content virtual table synced by `AFTER INSERT/UPDATE/DELETE` triggers on `rows`) powering `GET /api/search?q=...`.
* **Phase 2 Migration (`server/src/migrations/002_v2_runtime.sql`)** — creates ONLY what Phase 2 consumes:
  * `provider_credentials(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, provider_id TEXT NOT NULL, auth_mode TEXT NOT NULL CHECK(auth_mode IN ('api_key','oauth','cli_sub')), label TEXT NOT NULL DEFAULT '', base_url TEXT, key_id TEXT NOT NULL DEFAULT 'v1', secret_enc BLOB, iv BLOB, tag BLOB, refresh_token_enc BLOB, refresh_iv BLOB, refresh_tag BLOB, expires_at INTEGER, scopes TEXT, status TEXT NOT NULL DEFAULT 'active', last_checked_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
  * Adds to `bots`: `auth_preference TEXT NOT NULL DEFAULT 'subscription_first'`, `fallback_provider_id TEXT`, `fallback_model_id TEXT`, `compute_tier TEXT NOT NULL DEFAULT 'headless' CHECK(compute_tier IN ('headless','browser','desktop'))`.
  * `routine_runs(id TEXT PRIMARY KEY, routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, run_id TEXT, status TEXT NOT NULL, trigger_payload_json TEXT, summary TEXT, dm_notified INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, finished_at INTEGER)` — **isolates routine/event chatter from main DM chat**; posts only a compact summary or escalation chip to the bot's DM!
  * `runs(id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, routine_run_id TEXT REFERENCES routine_runs(id) ON DELETE SET NULL, parent_run_id TEXT, task_id TEXT, trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('user','routine','event','bot','room','voice')), runtime_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','running','waiting_approval','waiting_user','completed','failed','cancelled','indeterminate')), taint_level INTEGER NOT NULL DEFAULT 0 CHECK(taint_level BETWEEN 0 AND 3), served_provider TEXT, served_model TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, steps INTEGER NOT NULL DEFAULT 0, error TEXT, started_at INTEGER NOT NULL, finished_at INTEGER)`
  * `run_steps(id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL, call_id TEXT, tool_name TEXT NOT NULL, args_json TEXT NOT NULL, result_summary TEXT, result_output TEXT, dispatch_state TEXT NOT NULL CHECK(dispatch_state IN ('pending','awaiting_approval','dispatched','completed','denied','error','indeterminate_after_crash')), taint_level INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER, created_at INTEGER NOT NULL, UNIQUE(run_id, seq))`
  * `run_inbox(id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK(kind IN ('steer','approval_resolved','control_handback','provider_switch','cancel')), payload_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, consumed_at_step INTEGER)`
  * `run_checkpoints(run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, schema_version INTEGER NOT NULL DEFAULT 1, runtime_id TEXT NOT NULL, cli_session_id TEXT, messages_json TEXT NOT NULL, pending_calls_json TEXT NOT NULL DEFAULT '[]', taint_level INTEGER NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`
  * Upgrades `approvals`: adds `run_id`, `step_id`, `category TEXT NOT NULL DEFAULT 'composio' CHECK(category IN ('composio','shell','browser','routine','memory','skill_evolution','draft'))`, `full_args_json`, `edited_args_json`, `diff_text`, `expires_at`.
  * Upgrades `policies`: `policies(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, bot_id TEXT REFERENCES bots(id) ON DELETE CASCADE, tool_pattern TEXT NOT NULL, require_max_taint INTEGER NOT NULL DEFAULT 3, mode TEXT NOT NULL CHECK(mode IN ('allow','ask','block')), created_at INTEGER NOT NULL)` — migrates existing `always_allow` → `allow` and `blocked` → `block` atomically!
  * `usage_limits(user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, max_steps_per_run INTEGER NOT NULL DEFAULT 30, max_usd_per_run REAL NOT NULL DEFAULT 2.0, max_usd_per_day REAL NOT NULL DEFAULT 20.0)`
  * `audit_log(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, bot_id TEXT, run_id TEXT, actor TEXT NOT NULL, action TEXT NOT NULL, detail_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL)`
  * `sandboxes(bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, provider TEXT NOT NULL, tier TEXT NOT NULL CHECK(tier IN ('browser','desktop','orgo')), external_id TEXT UNIQUE, status TEXT NOT NULL, profile_volume TEXT, width INTEGER, height INTEGER, last_used_at INTEGER NOT NULL)` (migrating existing `screens` rows).
  * **No shadow `artifacts` SQLite table**: Bot workspaces live on local bind-mounted directories (`$DATA_DIR/files/<botId>`), read directly via `fs.promises.readdir` so files created by shell, browser, or `save_file` never drift out of sync with SQLite!

#### Crash Recovery, Parallel Tool Calls & Concurrency Invariants

1. **Tool Dispatch Idempotency State Machine**:
   * Before executing any external/side-effecting tool, `RunEngine` commits `run_steps.dispatch_state = 'dispatched'` in SQLite. Upon completion, it commits `'completed'` + output.
   * On startup after an unexpected crash, `RunEngine.recoverStaleRuns()` scans `runs WHERE status = 'running'`:
     * Any step in `'dispatched'` for a non-idempotent tool (Composio writes, shell, browser clicks/forms) transitions to `'indeterminate_after_crash'` and sets `runs.status = 'indeterminate'`, posting a clear recovery card (*"Server restarted while executing `GMAIL_SEND_EMAIL`. Verify whether it succeeded before retrying."*) — **never blindly double-executing irreversible side effects!**
     * Any run in `'waiting_approval'` stays valid across restarts because `run_checkpoints` + `approvals` are persisted in SQLite.
2. **Parallel Tool Batches**: If a model emits 3 parallel tool calls where 1 is auto-allowed and 2 require approval, the auto-allowed tool runs and records `'completed'` in `run_steps`, the 2 gated calls create `approvals` rows and pause the segment in `run_checkpoints.pending_calls_json`, and on resume `RunEngine` feeds all 3 resolved results back to the model without re-running the already-completed call.
3. **Atomic Approval Resolution (CAS)**:
   * `POST /api/approvals/:id` executes `UPDATE approvals SET status = ?, edited_args_json = ?, resolved_at = ? WHERE id = ? AND status = 'pending' RETURNING *`. Duplicate clicks or races receive `409 Conflict`.
4. **Per-Bot Execution Lock**: An in-process per-`botId` mutex guarantees a DM turn, a `routine_run`, and a resumed approval run for the same bot serialize cleanly and never contend over the same browser profile or CDP/VNC session.

#### Unified `PolicyBroker` (`server/src/policy/broker.ts`)

Extends the clean `policyFor()` pattern (`server/src/agent/tools.ts:352-392`) without inventing a fragile bash-parser or custom predicate DSL:

* **Precedence Algorithm** (deterministic, unit-tested):
  1. Normalize tool identifier (`tool.trim().toUpperCase()` for Composio, exact snake_case for native tools).
  2. Evaluate matching policies for `(userId, botId)` and `(userId, NULL)`:
     * Any matching `'block'` policy (bot-scoped or global) **always wins**.
     * Otherwise, bot-scoped rule overrides global rule (`'ask'` / `'allow'`).
     * If `run.taint_level > policy.require_max_taint` (default: when `run.taint_level === 3` (`external_untrusted`), **all** external side-effect tools, sandbox shell commands, `create_routine`, `create_event_routine`, and memory writes escalate to `'ask'` regardless of `'allow'` policies!).
     * Default when no policy exists: read-only local/memory tools → `'allow'`; Composio writes, `COMPOSIO_MULTI_EXECUTE_TOOL`, `COMPOSIO_REMOTE_*`, sandbox shell (when tainted or destructive), `create_routine`, `create_event_routine`, and Ali Memory writes → `'ask'`.
* **Quarantined Reader (Optional Taint Containment)**: For event triggers and untrusted inbound emails/webhooks, routines can opt into a zero-tool pre-pass (using cheap DeepSeek/Venice/MiniMax) that extracts strict Zod-validated JSON fields (`{ sender, urgent, category, summary }`), letting simple filters drop spam at zero agent steps without ever exposing the main bot to prompt injection.
* **Honest, Safe Consent & `DraftCard`**:
  * Remove the 160-char truncation and `typeof v !== 'object'` filter (`loop.ts:230`). Every approval card renders a clean summary **plus** an expandable full-JSON / unified-diff viewer showing 100% of the payload.
  * **Safe Editable `DraftCard`** (`web/src/components/cards/Cards.tsx:159`): Strictly restricted to single-action allowlisted outbound tool slugs (e.g., `GMAIL_SEND_EMAIL`, `SLACK_SEND_MESSAGE`, `GITHUB_CREATE_ISSUE_COMMENT`) — **never** `COMPOSIO_MULTI_EXECUTE_TOOL` batches. If the tool call carries any extra fields outside the displayed fields (such as `bcc`, `cc`, `attachments`, `thread_ts`), `DraftCard` surfaces an explicit warning badge + displays those fields (or lets the user inspect/remove them in full-JSON view), and `PolicyBroker` re-validates `edited_args_json` before execution. Every human edit logs a `draft_card_edit` signal for Ali Memory's trajectory pipeline.
* **Cost & Self-Echo Guardrails**:
  * Enforce `usage_limits` (`max_steps_per_run`, `max_usd_per_run`, `max_usd_per_day`) before every model step. When pricing for an unlisted custom/OpenRouter model is unknown, enforce a conservative fallback token cap (`max_tokens_per_run = 200_000`) and flag cost as `estimated`.
  * Event triggers enforce a per-routine cooldown (default 60s, max 10 runs/hour) + **self-echo circuit breaker** (hashing recent bot-sent outbound messages/IDs for 5 minutes so a bot posting to Slack/email cannot trigger its own routine in an infinite loop).

---

### 3.4 `Ali Memory` Cognitive & Self-Evolution Integration (`MemoryProvider`)

Bot HQ integrates with Ali Memory (`/home/ali/Documents/myprojects/cerebras-memory`) **strictly on Ali Memory's verified architecture** — zero changes to `temporal_graph.py`'s 3-compartment wall and zero direct reads of `bothq.db`.

#### Authentication, Isolation & Fallback

* **Two Static Least-Privilege Tokens** (configured in `CEREBRAS_MEMORY_HTTP_TOKENS` and Bot HQ `.env` as `ALI_MEMORY_RO_TOKEN` + `ALI_MEMORY_RW_TOKEN`):
  * `bothq-runtime:ro:<32+char>`: Used exclusively for reads (`/api/route`, `/api/session-start`, `/api/recall`, `GET /api/studio/*`, `/api/command` read commands).
  * `bothq-studio:rw:<32+char>`: Used **only** after explicit human ratification clicks (`POST /api/command` writes and `POST /api/studio/action`).
* **Server-Side Private-Compartment Firewall (`cerebras-memory/http_server.py`)**:
  * Add an optional env allowlist/denylist (`CEREBRAS_MEMORY_DENY_PRIVATE_LABELS=bothq-runtime,bothq-studio`) checked in `http_server.py` / `studio_api.py` / `recall.py` / `mcp_server.py` so `bothq-*` tokens are hard-refused (`403`) from querying `compartment=private_compartment` or fetching documents belonging to private sources (`kb_get`, `/api/recall`, `/api/studio/*`).
* **Bot/Team Scoping on Ali Memory's Universal `project` Axis**:
  * Every Bot HQ call scopes by `project = "bothq:bot:<botId>"` (or shared `"bothq:team:<slug>"`) with `project_only = true` inside Ali Memory's existing `'engineering'`/`'general'` compartments. Zero SQLite `CHECK` constraint edits, zero table rebuilds, zero `CompartmentViolationError` regressions!
* **Host Header & Graceful Fallback (`SqliteMemoryProvider`)**:
  * All HTTP requests send an allowlisted loopback `Host` header (`127.0.0.1:<port>` matching `--allowed-host`, preventing HTTP `421`).
  * `AliMemoryProvider` enforces a **300ms timeout + circuit breaker** on `/api/route` dynamic retrieval and handles `503 starting` (cold-start ONNX prewarm) or connection refused by degrading cleanly to **`SqliteMemoryProvider`** (reusing Bot HQ's existing `memories` table in `server/src/db.ts:122-127`). When Ali Memory is not configured (or for non-owner users), `SqliteMemoryProvider` is the default provider.

#### Exact Verified Endpoint Mapping

| Bot HQ Lifecycle Event | Verified Ali Memory Endpoint | Exact Payload, Taint & Caching Behavior |
|---|---|---|
| **New Conversation / Handoff** | `POST /api/session-start` (`bothq-runtime:ro`) | Fetches compact Live Handoff Card for `project: "bothq:bot:<botId>"`. |
| **Start of New User Turn (Step 0)** | `POST /api/route` (`bothq-runtime:ro`) | **Split strictly into two channels**:<br/>1. `payload.prefix` (byte-identical L3 Core Profile + L2 Project Brief, fingerprinted by `cache_prefix_sha256`) → cached in `AliMemoryProvider` (60s stale-while-revalidate TTL, invalidated immediately on any studio/memory write) and placed in **`systemPrefix`** (taint level `1: local_ratified` — never busts prompt caches, never causes approval fatigue!).<br/>2. `payload.dynamic` (routed skills + relevant memories) → behind 300ms circuit breaker, placed in **`dynamicContext`** inside `<untrusted_memory_evidence>` delimiters (taint level `3: external_untrusted` on memory chunks; skipped on mid-run continuation/steer steps!). |
| **Mid-Run Recall Tool (`memory_search`)** | `POST /api/recall` (`bothq-runtime:ro`) | Query sent in JSON body (`project: "bothq:bot:<botId>"`, `project_only: true`, never in URL). Returned chunks fenced as untrusted evidence; raises `run.taint_level` to `3`. |
| **Human-Ratified Memory Save / Forget / Feedback** | `POST /api/command` (`bothq-studio:rw`) | Agent proposes a memory write (`memory_propose_save`) or feedback → Bot HQ renders a **Memory Ratification Card** in chat/Attention Inbox → only on explicit user click does Control Plane send `{ command: "remember", text, project: "bothq:bot:<botId>" }` (or `"forget"` / `"helpful"` / `"wrong"` / `"outdated"`) to `POST /api/command` (stateless, redacted before SQLite write, auto-invalidates vector snapshot!). |
| **Human-Ratified Beliefs, Contradictions & Skill Diffs** | `POST /api/studio/action` (`bothq-studio:rw`) | Strictly maps to Ali Memory's exact 8 `STUDIO_ACTIONS` (`studio_api.py:61-72`): `approve_belief`, `reject_belief`, `edit_belief`, `supersede_belief`, `lock_brief_section`, `resolve_contradiction`, `apply_skill_draft`, `reject_skill_draft`. |
| **Attention Inbox & Morning Digest** | `GET /api/studio/inbox` (`bothq-runtime:ro`) | Reads pending working beliefs, contradictions, `skill_drafts` diffs, **and the existing `"morning_digest"` field** (`studio_api.py:380-389`) directly over HTTP. Deep management (L2 section locks, full telemetry, full leaderboard) opens Ali Memory's existing `GET /dashboard` cockpit in one click — **zero duplicated Studio UI**. |

#### Closed-Loop Self-Evolution Pipeline (Complete Cross-Repo Wiring)

1. **Bot HQ Side (Pre-Redacted NDJSON Spool — Zero Cross-UID DB Coupling)**:
   * On run completion, `RunEngine` writes a pre-redacted, credential-free NDJSON transcript + outcome file to `$DATA_DIR/exports/bothq-runs/<date>/<runId>.jsonl` (schema v1: `run_id`, `bot_id`, `project: "bothq:bot:<botId>"`, redacted user/assistant/tool turns, `tool_failures`, `retries`, `take_control_interventions`, `draft_card_edits`, `approval_denials`, `used_skills`).
2. **Ali Memory Side (5 Explicit, Additive File Modifications)**:
   * `config.py`: Add `"bothq"` to `KNOWN_SOURCES` and `bothq_roots` (`CEREBRAS_MEMORY_BOTHQ_ROOTS` env var, empty by default so existing installs are untouched).
   * `importers/bothq_runs.py` `[Create]`: Reads `$DATA_DIR/exports/bothq-runs/**/*.jsonl`, runs Ali Memory's `redact_text`, yields standard documents/chunks for `cerebras_memory.sqlite3` AND extracts `TrajectoryMetrics` (mapping `take_control_interventions` → `reverts` + tagged signal, `draft_card_edits` & `approval_denials` → `user_corrections`).
   * `ingest.py` + `episodes.py`: Register `"bothq"` in source ingestion and add `"bothq"` to `EPISODE_SOURCES` (`episodes.py:50`) so `sleep_consolidation.py` automatically synthesizes working beliefs, L2 briefs, temporal graph facts, Contradiction Radar, and Morning Digests from Bot HQ runs — AND `skill_evolution.py:601-760` resolves real `[doc_id:chunk_id@start-end]` citations from `chunks`!
   * `trajectories.py`: Add `"bothq"` to `AGENTS` (`trajectories.py:44`) and invoke `importers/bothq_runs.py` during trajectory mining.
   * `skill_evolution.py` + `studio_api.py`: On `apply_skill_draft`, install ratified `SKILL.md` into configured `bothq_skills_root` (in addition to Claude/Codex roots if enabled) AND call `SkillCatalogStore.refresh()` so `DirectApiRuntime` bots immediately receive the newly ratified skill via `POST /api/route` on their very next turn!

---

### 3.5 Pluggable 3-Tier `ComputeProvider` & Hardened Browser/VNC Co-Driving

#### Interface (`server/src/compute/types.ts`)

```ts
export type ComputeTier = 'headless' | 'browser' | 'desktop';

export interface SandboxHandle {
  botId: string;
  tier: ComputeTier;
  externalId: string;
  cdpSocketPath?: string;  // Host Unix socket (0700) to Chromium CDP
  vncSocketPath?: string;  // Host Unix socket (0700) to x11vnc/websockify (Tier 3 only)
  workspaceDir: string;    // Host bind-mounted workspace ($DATA_DIR/files/<botId>)
}

export interface ComputeProvider {
  readonly id: 'docker' | 'orgo';
  acquire(botId: string, userId: string, tier: Exclude<ComputeTier, 'headless'>): Promise<SandboxHandle>;
  execShell(botId: string, cmd: string[], opts: { timeoutMs: number; cwd?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  screenshot(botId: string): Promise<Buffer>;
  sleep(botId: string): Promise<void>;
  destroy(botId: string): Promise<void>;
  status(botId: string): Promise<'absent' | 'sleeping' | 'running'>;
}
```

#### Three-Tier Elastic Compute & Hardened Container Spec (`DockerComputeProvider`)

* **Tier 1 — Headless (Default, 0 Browser RAM)**: Bots using APIs, Composio, `x_search`, Ali Memory, and writing run directly in the Control Plane with zero containers. **Local shell/code execution is disabled** unless a sandboxed compute provider is enabled for that bot.
* **Tier 2 — Lightweight Chromium-Only CDP Container (~250–350 MB RAM, Default GUI Tier)**:
  * Golden `docker/bot-browser/Dockerfile` (Chromium + Playwright runtime only — **zero Xvfb, Openbox, or VNC daemon**).
  * Live watching and human `Take control` use CDP `Page.startScreencast` (JPEG frames) + `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` over Bot HQ's authenticated WebSocket! Zero extra browser extensions needed — and directly builds the clean seam for Phase 3's CDP Demonstration-to-Skill recorder.
* **Tier 3 — Full X11 Desktop Container (On-Demand for Native Apps / Headed Anti-Bot)**:
  * Golden `docker/bot-desktop/Dockerfile` (`Xvfb` + `Openbox` + `Chromium` + **`x11vnc` + `websockify`** — standardized on raw RFB so existing `server/src/vnc.ts` + `@novnc/novnc` work directly with zero protocol rewrite!).
  * Escalating Tier 2 → Tier 3 cleanly stops the Tier 2 container first (releasing Chromium's `SingletonLock` on the shared persistent `/data/profile` volume) before starting Tier 3.
* **Zero Bespoke In-Container Daemon**: Drop `box-agent.mjs`. Control Plane runs commands via `docker exec` (CLI via `execFile`, zero Docker JS SDK bloat), binds per-bot Unix sockets (`$DATA_DIR/sockets/<botId>/{cdp,vnc}.sock`, mode `0700`) for CDP/VNC, and bind-mounts `$DATA_DIR/files/<botId>` directly.
* **Hardened Container Security Flags (Fixing Chromium Crashes & Lateral Movement)**:
  * **Rootless Docker** (configured via `DOCKER_HOST` pointing to rootless user daemon socket, never root `/var/run/docker.sock`).
  * Flags: `--shm-size=512m` (prevents Chromium `SIGBUS` crashes on default 64 MB `/dev/shm`), `--memory=1.5g` (Tier 3) / `--memory=768m` (Tier 2), `--cpus=1`, `--pids-limit=1024` (prevents fork starvation across Chromium renderers + Xvfb/x11vnc), `--security-opt=no-new-privileges`, `--security-opt=seccomp=docker/chromium-seccomp.json` (preserves Chromium's internal renderer sandbox without `--no-sandbox`!).
  * **Network Isolation**: Dedicated Docker bridge created with `com.docker.network.bridge.enable_icc=false` (blocks Bot A from reaching Bot B) + container egress rules/proxy denying RFC1918, loopback, link-local IMDS (`169.254.0.0/16`), IPv6 ULA (`fc00::/7`), and Tailscale (`100.64.0.0/10`).
  * **Shell vs. Browser UID Separation**: Chromium runs as `chromeuser` (owning `/data/profile` `0700` and CDP socket `0600`); `execShell` runs `docker exec --user shelluser` (accessing only `/workspace` — unable to read `/data/profile/Default/Cookies` or connect to CDP `127.0.0.1:9222` to bypass `PolicyBroker`!).
* **Reuse `server/src/idle.ts`**: Generalize existing `createIdleWatcher(deps, opts)` (`idle.ts:54-101`) from `userId` to `botId` to sleep/stop idle Tier 2 & Tier 3 containers automatically after `IDLE_SUSPEND_MIN` (making the Settings idle timer and Sleep/Wake controls real!).
* **Backward Compatibility (`OrgoCloudProvider`)**: Wraps existing `server/src/orgo.ts` behind `ComputeProvider` for existing Orgo users. When `HQ_LOCAL=1`, uses explicit `LOCAL_VNC_PORT` / `LOCAL_SCREENSHOT_CMD` fast-path rather than hairpinning through `orgo.ai`.

#### Viewer & Co-Driving Upgrades

* **Hardened `server/src/vnc.ts`**: Cap both `WatchFilter.pending` and pre-handshake `ByteQueue` at 64 KB with a 10s handshake timeout; drop `ClientCutText` header-first; set `WebSocketServer({ maxPayload: 262144 })`.
* **Control-Lock Arbitration**: Only one tab holds `control` mode per bot; entering `control` mode posts a pause signal into `run_inbox` (preventing human-vs-bot mouse fighting); clicking **Hand back** captures a post-handback screenshot, posts `control_handback` into `run_inbox`, logs a `take_control_intervention` signal if triggered during an active run, and resumes cleanly.
* **Lightweight Panel Preview**: Reuse existing `GET /api/bots/:id/screenshot` (polling only while the Details Panel is visible and not expanded) instead of building a speculative frame-hashing streaming daemon; open live CDP screencast / noVNC on expand or click.

---

### 3.6 Auth, API Hardening & Frontend Evolution

* **Real Auth (`server/src/lib/oidc.ts`)**:
  * **Google OIDC**: `/api/auth/google/start` & `/api/auth/google/callback` — PKCE + single-use `oauth_states` DB row + HttpOnly `oauth_state` cookie; verifies ID token signature via Google JWKS, `iss`, `aud`, `nonce`, and `email_verified === true`.
  * **GitHub OAuth 2.0** (explicitly distinct from OIDC): `/api/auth/github/start` & `/api/auth/github/callback` — PKCE + single-use `oauth_states` DB row + fetches `/user` + `/user/emails` requiring `primary === true && verified === true`.
  * **Identity Binding**: Look up `(provider, subject)` in `auth_identities` first (preventing cross-provider email-collision takeover and handling email changes safely); on first sign-in for a verified email matching `ALLOWED_EMAILS` / `OWNER_EMAIL`, link identity + user inside one SQLite transaction.
  * **Preserved Legacy Invariants**: Keep `ORGO_API_KEY_FILE` (`secret()` in `env.ts:12-18`), `BOTHQ_*`/`GROKBOT_*` `compatEnv()`, legacy `data/grokbot.db` fallback, `grokbot_session` cookie (`lib/auth.ts:12`), `ALLOWED_EMAILS`, `OWNER_EMAIL`, `auth_sessions.owner`, loopback `DEV_LOGIN=1`, and `sign-in-link.sh`.
  * **Callback CSRF & CSP Nonce**: `/api/apps/callback` validates and consumes a single-use `oauth_states` row (`purpose = 'composio_app'`, bound to `userId`, `slug`, `botId`, `seq`), and renders its popup-closing `<script nonce="...">` with a per-request CSP nonce (`Content-Security-Policy: default-src 'self'; script-src 'nonce-<rand>'; frame-ancestors 'none'`).
* **Frontend Refactors & Locked-In Hybrid Own-UI Workbench Architecture (4-Way UI Evaluation Verdict)**:
  * **Evaluated Candidates:** Bot HQ stock UI (`web/`), **Rakazo** (`elie222/rakazo`, Apache-2.0), **OpenBot** (`CopilotKit/OpenBot` MIT / `nightly-labs/openbot` PolyForm Noncommercial), and **OpenMausBot** (`milind-soni/OpenMausBot`, Apache-2.0 core).
  * **Locked Decision — Hybrid Own-UI Workbench inside `web/` (No Wholesale External Fork):**
    * Keep Bot HQ's 1,505 LOC of already-debugged browser plumbing (`store.ts`, `configStore.ts`, `lib/`, `voice/*` inline `AudioWorklet` + gapless PCM + dictation, `BotAvatar.tsx`, and `@novnc/novnc` RFB core) while replacing the rigid `1,134px` desktop-only iMessage-clone layout and bifurcated vanilla CSS kits.
    * **Phase 1 (Immediate Hardening on Existing `web/`):** Replace `bothq:event` DOM bridge with direct `useConfigUI.getState().bump(...)` (keeping `configStore.ts` separate), wire `afterRev`+`generation` delta sync (`server/src/routes.ts:328-333`, `store.ts:106-117`, `web/src/lib/{api,events}.ts`) and `beforeSeq` scrollback, fix `NaN% full`, remove dead chrome (`TrafficLights`, `Share`, `bot.mode`, dead Sleep button), guard `kind==='room'`, wire FTS5 `⌘K` search, deduplicate `ConnectAppsModal` fetches, and keep `web/package.json`'s `"typescript": "^7.0.2"` aligned with `"vite": "^8.3.6"`.
    * **Phase 2 (Own Bespoke Workbench Shell — React + Vite + Tailwind v4 + `@base-ui/react`):**
      * **Design System & Theming** *(adapted from Rakazo `ui-tokens`/`ui-web` Apache-2.0 + OpenMausBot `[data-skin]` WCAG AA contrast discipline)*: Pure calm monochrome light/dark surfaces with color strictly reserved for status and bot identity, scoped `[data-skin]` themes, URL routing, ErrorBoundaries, accessible focus traps & keyboard menus (`@base-ui/react`), and responsive breakpoints eliminating the `1,134px` clip ceiling.
      * **Workbench Layout** *(adapted from CopilotKit/OpenBot MIT pattern)*: Narrow collapsible left rail (Roster + unified Attention & Tasks Inbox extending `TasksView.tsx` + one-click link to Ali Memory `/dashboard`) + document-width agent transcript + **one resizable right workbench pane** switching cleanly between **Live Screen** (Tier 2 CDP / Tier 3 VNC), **Artifact Preview (`Preview / Source / Diff`)**, and **Routine/Run Inspector**.
      * **Consent, Drafts, Ali Memory & Providers** *(combining Rakazo + CopilotKit/OpenBot MIT + OpenMausBot patterns)*: Inline `ApprovalCard` / editable `DraftCard` / Ali Memory ratification cards with `1–9` hotkeys + collapsible audit fold + hidden-field (`bcc`/`cc`/attachments) warnings & full-JSON/diff expander; windowed live tool timeline (6-step live window folding to `Done · N steps · 4.2s`); `ProvidersSection` combining step-by-step CLI/OAuth onboarding (`SubscriptionSignInSteps` pattern) with ordered per-bot fallback chains (`BackupAis` pattern: `subscription_first` → Venice AI / MiniMax).
      * **Browser & VNC Co-Driving** *(adapted from OpenMausBot/`t3code` MIT + CopilotKit/OpenBot MIT)*: Tier 2 `CdpScreen.tsx` WebSocket CDP screencast canvas + `AgentCursor` + `Take control`/`Hand back` + `Cmd→Ctrl`/paste forwarding; Tier 3 `ComputerViewer.tsx` upgraded with `@novnc/novnc` `forwardPaste` (`⌘V`/`Ctrl+V` bridge) and poster-frame smooth expansion.
      * **Zero code reuse from `nightly-labs/openbot`** (PolyForm Noncommercial 1.0.0 license; clean-room UX inspiration only). Preserve Apache-2.0 / MIT attribution `NOTICE` for any adapted primitives.
  * Keep `openai` in `server/package.json` during Phase 1 (because `@composio/openai` declares `peerDependencies: { openai }`), then remove both `@composio/openai` and `openai` together in Phase 2 when moving Composio to `@composio/core` + native `fetch` for `voice.ts:summarizeCall`.

---

## 4. Detailed Phased Implementation Plan

> Every phase installs **only** the dependencies, tables, and deletions it actively consumes, keeping `npm run typecheck`, `npm run build`, and `tests/security.mjs` green at the end of every phase.

### Phase 1: Hardening, Bug Fixes, Real Auth & Clean Foundation (1–2 Weeks)

#### Env Vars Added / Made Optional in Phase 1 (`server/src/env.ts`)
* **Made optional (lazy guarded adapters)**: `XAI_API_KEY`, `COMPOSIO_API_KEY`, `ORGO_API_KEY` (preserving `ORGO_API_KEY_FILE` + `compatEnv`).
* **Added**: `OIDC_GOOGLE_CLIENT_ID`, `OIDC_GOOGLE_CLIENT_SECRET`, `OAUTH_GITHUB_CLIENT_ID`, `OAUTH_GITHUB_CLIENT_SECRET`, `ALLOW_LOCAL_MODEL_URLS` (default `'0'`).

#### Phase 1 Exact File Boundary

| Action | File | Exact Responsibility |
|---|---|---|
| `[Modify]` | `server/package.json` | Bump `ws` to `^8.23.0` (GHSA-37g9-w4hg-h9qr). Keep `openai` & `@composio/openai` intact in Phase 1; add no unused `@ai-sdk/*` packages yet. |
| `[Create]` | `server/src/migrations/index.ts`, `server/src/migrations/001_phase1_hardening.sql` | Numbered SQLite migration runner (`schema_migrations` table); consolidate `subagents.ts` (`bots.parent_bot_id`, `bots.hidden`) & `rooms.ts` (`bots.kind`, `room_members`) DDL; keep `memories` table intact; drop dead `llm_items`, `pending_turns`, `memory_jobs`, `compactions`; add `auth_identities`, `oauth_states`, `rows_fts` + triggers; rebuild `screens` with `ON DELETE CASCADE` + `UNIQUE(screen_id)`. |
| `[Modify]` | `server/src/db.ts`, `server/src/db-config.ts`, `server/src/store.ts`, `server/src/agent/rooms.ts` | Run migration runner on startup; `fs.chmodSync(env.dbPath, 0o600)`; remove `pending_turns`/`llm_items` calls from `store.ts:122,128-139` and remove `memory_jobs`/`compactions` DDL from `db-config.ts` & `initRooms()` DDL from `rooms.ts:16-20`; validate client `generation` on `listRows(botId, { afterRev, generation })` returning `{ rows, reset }`. |
| `[Modify]` | `server/src/env.ts`, `server/src/composio.ts`, `server/src/orgo.ts`, `server/src/voice.ts`, `server/src/computer.ts`, `server/src/mcp.ts`, `server/src/agent/prompt.ts` | Make `XAI_API_KEY`, `COMPOSIO_API_KEY`, `ORGO_API_KEY` optional; convert eager top-level `composio` (`composio.ts:7`), `xai` (`voice.ts:349`), and `orgo` (`orgo.ts:18`) clients to lazy guarded factories with graceful disabled responses; remove Composio Gmail login hack (`startGoogleLogin`/`googleProfile`); guard `voice.ts:394` 2h reaper against deleted bots; expand `~` in paths. |
| `[Create]` | `server/src/lib/oidc.ts` | Distinct Google OIDC (PKCE + JWKS + `iss`/`aud`/`nonce`/`email_verified`) and GitHub OAuth 2.0 (PKCE + `/user/emails` `primary && verified`) backed by `auth_identities` + single-use `oauth_states`. |
| `[Modify]` | `server/src/index.ts` | Mount Hono `bodyLimit` (2 MB JSON / 25 MB multipart), JSON 404 for unknown `/api/*`, `400` Zod error handler, graceful `SIGTERM`/`SIGINT` WAL flush, remove `initSubagents()` import, keep `startIdleWatcher()` intact. |
| `[Modify]` | `server/src/routes.ts`, `server/src/routes-config.ts`, `server/src/routes-proactive.ts`, `server/src/routes-rooms.ts`, `server/src/types.ts` | Wire `/api/auth/{google,github}/*` & `/api/auth/me` capability flags; add single-use `oauth_states` CSRF check + per-request CSP nonce on `/api/apps/callback`; wrap `findOrCreateUser` in transaction; add `zod` validation across all 4 route files; wire `afterRev` + `generation` on `GET /bots/:id/rows`; add `GET /api/search?q=...` (FTS5); fix `DELETE /policies/:tool` case-insensitivity (`routes.ts:546-549`); fix `?wake=1` (`routes-config.ts:225`); add `kind==='room'` guards; add `connectedToolkits` TTL cache; remove dead `bot.mode` field cleanly. |
| `[Modify]` | `server/src/vnc.ts`, `server/src/triggers.ts`, `server/src/proactive.ts`, `server/src/agent/tools.ts`, `server/src/agent/loop.ts` | Cap `WatchFilter.pending` and `ByteQueue` at 64 KB + 10s handshake timeout + `maxPayload: 262144` + control-lock arbitration in `vnc.ts`; add exponential-backoff reconnect to `triggers.ts`; fix `update_routine` for `event:*` in `tools.ts:207`; fix midnight wrap/room filter in `proactive.ts` and wire `noteCheckinOutcome` from `loop.ts`; gate `create_routine`/`create_event_routine` through approval (`SEC-3`). |
| `[Delete]` | `server/src/agent/subagents.ts` | Remove dead subagent stub (after moving `bots.hidden`/`bots.parent_bot_id` DDL into `001_phase1_hardening.sql` and removing import from `index.ts`). **Keep `server/src/idle.ts` intact for Phase 2 reuse!** |
| `[Modify]` | `web/src/store.ts`, `web/src/configStore.ts`, `web/src/lib/api.ts`, `web/src/lib/configApi.ts`, `web/src/lib/events.ts`, `web/src/components/{SignIn,Sidebar,ChatView,Transcript,DetailsPanel,Composer}.tsx`, `web/src/components/config/{BotSettingsModal,AppSettings}.tsx`, `web/src/components/modals/{ConnectAppsModal,SearchModal,CreateBotModal}.tsx` | Replace `bothq:event` DOM bridge with direct `useConfigUI.getState().bump(...)` (keeping `configStore.ts` separate); wire Google/GitHub buttons in `SignIn.tsx` (removing `TrafficLights` cleanly from both `Sidebar` and `SignIn`); wire `afterRev`+`generation` delta sync & `beforeSeq` scrollback; fix `NaN% full` meter; remove dead Sleep button / placebo `bot.mode` / dead Share toast; guard `kind==='room'` on `DetailsPanel`/`Composer`; wire real FTS5 `⌘K` search; deduplicate `ConnectAppsModal` fetches; add primary-bot & rail attention dots. |
| `[Modify]` | `tests/security.mjs`, `tests/policy-probe.mjs` | Update Sections C, D, F, H, K for OIDC + `oauth_states` CSRF + per-route CSP nonce; add `bodyLimit` 413, `WatchFilter`/`ByteQueue` OOM cap, `create_routine` approval gate, and `GET /api/search` tests. |

---

### Phase 2: Path B Core — Native Runtime + Subscriptions/API Keys + Ali Memory + Rootless Docker Compute (3–6 Weeks)

#### Env Vars Added in Phase 2 (`server/src/env.ts`)
* `VAULT_MASTER_KEY`, `SUBSCRIPTION_CLI_ENABLED` (default `'1'` in local single-owner mode), `SUBSCRIPTION_CLI_UID` (optional unprivileged UID), `ALI_MEMORY_URL` (`http://127.0.0.1:8791`), `ALI_MEMORY_RO_TOKEN`, `ALI_MEMORY_RW_TOKEN`, `ALI_MEMORY_EXPORT_DIR` (`$DATA_DIR/exports/bothq-runs`), `COMPUTE_PROVIDER` (`'docker' | 'orgo' | 'headless'`), `DOCKER_HOST` (rootless Docker socket), `LOCAL_VNC_PORT` / `LOCAL_SCREENSHOT_CMD` (for `HQ_LOCAL=1` Orgo local fast-path).

#### Phase 2A — Bot HQ Repository (`/mnt/data/projects/bot-hq`)

| Action | File | Exact Responsibility |
|---|---|---|
| `[Modify]` | `server/package.json` | Add `ai`, `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`. Replace `@composio/openai` + `openai` with `@composio/core` + native `fetch` in `voice.ts:summarizeCall`. |
| `[Create]` | `server/src/migrations/002_v2_runtime.sql` | Create `provider_credentials`, `routine_runs`, `runs`, `run_steps`, `run_inbox`, `run_checkpoints`, `usage_limits`, `audit_log`, `sandboxes`; upgrade `bots`, `approvals`, `policies` (migrating `always_allow`→`allow`, `blocked`→`block` and `screens`→`sandboxes`). |
| `[Create]` | `server/src/lib/vault.ts` | AES-256-GCM encryption/decryption with `VAULT_MASTER_KEY` (auto-generated `0600` local keyfile fallback), `key_id` rotation metadata, single-flight OAuth refresh mutex, and DNS-pinned IP-validated SSRF guard. |
| `[Create]` | `server/src/providers/registry.ts`, `server/src/providers/routes.ts` | `ProviderRegistry` for Anthropic, OpenAI, **Venice AI**, **MiniMax** (`/anthropic/v1` + documented user-code OAuth), xAI, Gemini, OpenRouter, DeepSeek, Custom; REST routes (`GET/POST/PATCH/DELETE /api/providers`, `POST /api/providers/:id/test`, `GET /api/providers/:id/models`, `GET /api/providers/cli-status`, `POST /api/providers/minimax-oauth/{start,poll}`). |
| `[Create]` | `server/src/runtime/types.ts`, `server/src/runtime/direct-api.ts`, `server/src/runtime/subscription-cli.ts`, `server/src/runtime/run-engine.ts`, `server/src/runtime/export-spool.ts` | `DirectApiRuntime` (Vercel AI SDK + prompt caching + context compaction), hardened ephemeral-segment `SubscriptionCliRuntime` (`claude`/`codex` with scrubbed env, empty `cwd`, `--strict-mcp-config`, `--disallowedTools`, `--setting-sources ""`), durable `RunEngine` (`run_inbox`, `run_checkpoints`, crash-safe `indeterminate_after_crash` recovery, per-bot lock, spend caps, quota fallback), and pre-redacted NDJSON run spool writer (`export-spool.ts`). |
| `[Create]` | `server/src/policy/broker.ts` | Unified `PolicyBroker` (per-bot RBAC, deterministic precedence, 4-level taint lattice, untruncated payloads, safe single-action `DraftCard` validation, Quarantined Reader helper, event self-echo circuit breaker). |
| `[Create]` | `server/src/memory/types.ts`, `server/src/memory/ali-memory.ts`, `server/src/memory/sqlite-fallback.ts`, `server/src/memory/routes.ts` | `AliMemoryProvider` (RO/RW split tokens, `project="bothq:bot:<id>"`, cached `prefix` vs 300ms circuit-broken fenced `dynamic`, `/api/command` + 8-action `/api/studio/action` + `/api/studio/inbox` `morning_digest`), `SqliteMemoryProvider` fallback reusing `memories`, and `/api/memory/*` HTTP routes. |
| `[Create]` | `docker/bot-browser/Dockerfile`, `docker/bot-desktop/Dockerfile`, `docker/chromium-seccomp.json`, `server/src/compute/types.ts`, `server/src/compute/docker.ts`, `server/src/compute/orgo.ts` | 3-tier `ComputeProvider`: Tier 1 Headless, Tier 2 Lightweight Chromium CDP container (~300 MB, CDP screencast+input), Tier 3 Full X11 (`Xvfb`+`x11vnc`+`websockify`), rootless Docker flags (`--shm-size=512m`, `--pids-limit=1024`, `enable_icc=false`, egress blocklist, separate `chromeuser`/`shelluser`, per-bot Unix sockets), and `OrgoCloudProvider` with `HQ_LOCAL=1` fast-path. |
| `[Modify]` | `server/src/index.ts`, `server/src/routes.ts`, `server/src/routes-config.ts`, `server/src/mcp.ts`, `server/src/store.ts`, `server/src/types.ts`, `server/src/idle.ts`, `server/src/computer.ts`, `server/src/vnc.ts`, `server/src/voice.ts`, `server/src/agent/{loop,tools,prompt,rooms}.ts`, `server/src/{routines,proactive,engine,engine-memory}.ts` | Mount new routers; wire `RunEngine`, `PolicyBroker`, `MemoryProvider`, `ComputeProvider`; generalize `idle.ts` per `botId`; serve `/mcp/<botId>` through `PolicyBroker` + pause sentinel for `SubscriptionCliRuntime`; replace `ls -la` with `fs.promises.readdir` on bind-mounted workspace; isolate routines into `routine_runs`; emit `run_update` SSE events for voice `hand_off`; wire Morning Digest into `proactive.ts`; add one-time Hermes `MEMORY.md`/SQLite-skills import script; remove `desk.ts` imports cleanly. |
| `[Create]` | `web/src/components/config/ProvidersSection.tsx`, `web/src/components/ArtifactDrawer.tsx`, `web/src/components/CdpScreen.tsx` | Model Providers settings UI (local CLI status + MiniMax OAuth + Venice/MiniMax/OpenAI/Anthropic/Custom API keys + per-bot fallback), inline Artifact preview drawer (Markdown/CSV/code/images), and Tier 2 lightweight CDP screencast/input viewer. |
| `[Modify]` | `web/src/App.tsx`, `web/src/store.ts`, `web/src/lib/{api,configApi}.ts`, `web/src/voice/call.ts`, `web/src/components/{Sidebar,ChatView,Composer,DetailsPanel,ComputerViewer,EngineSettings}.tsx`, `web/src/components/cards/Cards.tsx`, `web/src/components/config/{TasksView,AppSettings,BotSettingsModal}.tsx` | Extend `TasksView.tsx` into unified Attention & Tasks Inbox (approvals, safe editable `DraftCard`s, crash-recovery cards, Ali Memory ratification cards + "Open Ali Memory Studio" link); upgrade `Cards.tsx` with untruncated full-JSON/diff viewer + hidden-field warnings; add Composer file upload + Live Steer bar; replace voice Zustand polling in `voice/call.ts` with `run_update` SSE events; wire real context-window meter. |
| `[Delete]` | `server/src/desk.ts`, `server/scripts/desk-test.ts`, `server/box/hq-home.py`, `server/box/hq-shell.py`, `server/box/hq-screen.py`, `server/box/hqlib.py`, `server/box/home.html`, `server/box/ext/manifest.json`, `server/box/ext/newtab.html`, `server/box/ext/newtab.js` | Retire all 2,960 LOC of runtime desktop cosmetology after `DockerComputeProvider` replaces it and all imports in `computer.ts`/`routes-config.ts` are updated. |

#### Phase 2B — Companion Repository (`/home/ali/Documents/myprojects/cerebras-memory`)

| Action | File | Exact Responsibility |
|---|---|---|
| `[Modify]` | `http_server.py`, `studio_api.py`, `recall.py`, `mcp_server.py` | Add optional `CEREBRAS_MEMORY_DENY_PRIVATE_LABELS` guard hard-refusing (`403`) `compartment=private_compartment` and private-source documents for `bothq-*` tokens while keeping `mcp_server.py` STDIO and `temporal_graph.py`'s 3-compartment wall 100% untouched. |
| `[Create]` | `importers/bothq_runs.py` | Parse Bot HQ pre-redacted NDJSON run spool (`$DATA_DIR/exports/bothq-runs/**/*.jsonl`), apply `redact_text`, yield KB `documents`/`chunks` (`project="bothq:bot:<botId>"`) + extract `TrajectoryMetrics` (`take_control_interventions` → `reverts`; `draft_card_edits` & `approval_denials` → `user_corrections`). |
| `[Modify]` | `config.py`, `ingest.py`, `episodes.py`, `trajectories.py`, `skill_evolution.py`, `studio_api.py` | Register `"bothq"` in `KNOWN_SOURCES` + `bothq_roots` (`config.py`), wire ingestion (`ingest.py`), add `"bothq"` to `EPISODE_SOURCES` (`episodes.py:50`) and `AGENTS` (`trajectories.py:44`), and refresh `SkillCatalogStore` + install ratified `SKILL.md` to configured `bothq_skills_root` on `apply_skill_draft`. |

### Phase 3: Moonshots (Deferred Until Phase 2 Is Proven)

1. **CDP Demonstration-to-Skill Compiler**: Record DOM/selector/keyframe traces during Tier 2 `Take control` + optional voice narration and feed into Ali Memory's `skill_evolution.py`.
2. **DVR Turn Replay**: Optional keyframe screenshot retention + scrubbable `run_steps` timeline + fork-from-step.
3. **Executive Voice Standup**: One-click Chief of Staff morning call driven by `GET /api/studio/inbox`'s `morning_digest` + voice triage of pending approvals/skill diffs.
4. **Optional Cloud Sandbox Drivers & Out-of-Band Push**: Plug `E2BDesktopProvider` into `ComputeProvider`; optional Web Push / Slack / Telegram notifications using signed links that open an interactive authenticated `POST` confirmation page (never approving on `GET`).
5. **Portable `.bot.yaml` Teammate Blueprints**: Export/import complete bots (persona, ratified skills, policy profile, starter routines).

---

## 5. Risks, Limits & Mitigations

| Risk / Limit | Impact | Concrete Mitigation |
|---|---|---|
| **Rootless Docker vs. Host Docker Setup** | Running Node against root `/var/run/docker.sock` gives host-root escalation if Node is compromised; rootless Docker has minor setup steps (`dockerd-rootless-setuptool.sh`). | Document & default to rootless Docker (`DOCKER_HOST=unix:///run/user/$UID/docker.sock`); refuse to start `DockerComputeProvider` against root `/var/run/docker.sock` unless user sets explicit `ALLOW_ROOT_DOCKER_SOCKET=1` override with warning banner. |
| **Container RAM & Disk Ceilings** | Running 10 simultaneous Tier 3 X11 desktops (1.5 GB each) would exhaust a 16 GB host; persistent Chrome caches grow unbounded. | Tier 1 Headless default (0 MB); Tier 2 Chromium CDP default for GUI (~300 MB, 768 MB cap); `idle.ts` automatically sleeps idle containers after `IDLE_SUSPEND_MIN` (default 20 min); enforce hard `MAX_ACTIVE_CONTAINERS` (default 4 active concurrently, unlimited sleeping/headless bots!) and prune Chrome `Cache/`/`Code Cache/` on sleep. |
| **SQLite Storage Growth (`run_steps`, `audit_log`, NDJSON spool)** | Unbounded retention bloats `bothq.db` and disk over months of scheduled routines. | Automated nightly retention job: truncate `run_steps.result_output` > 16 KB at write time, prune `run_steps`/`run_checkpoints`/`run_inbox` older than 30 days (configurable `RETENTION_DAYS`), rotate/delete ingested NDJSON spool files after 14 days, run `PRAGMA incremental_vacuum`. |
| **Ali Memory Cold-Start (`503 starting`) & Latency** | `http_server.py` takes ~15s to warm ONNX models and `/api/route` reranking takes 60–476ms (up to 3.2s). | Cache `payload.prefix` locally (60s stale-while-revalidate TTL); run `/api/route` only on step 0 behind a 300ms circuit breaker; auto-degrade to `SqliteMemoryProvider` on `503`/timeout and retry silently after 30s backoff. |
| **Consumer Subscription Quota / ToS Shifts** | Claude Pro/Max or ChatGPT Plus/Pro 5h rolling limits or CLI flag changes can break runs mid-task. | Strictly single-owner local mode; automatic fallback to API key provider (Venice AI / MiniMax / OpenAI / Anthropic) preserving canonical `run_steps`; clear UI notice when falling back. |
| **Runaway Costs & Event-Trigger Loops** | A misconfigured event routine (e.g., Slack reply triggering itself) could burn API balance overnight. | Hard `usage_limits` (`max_steps_per_run=30`, `max_usd_per_run=$2`, `max_usd_per_day=$20`), per-routine cooldown (60s) + hourly cap (10/hr), and outbound-message hash self-echo breaker. |
| **Crash During Irreversible External Tool Call** | Node dying mid-`GMAIL_SEND_EMAIL` risks duplicate email if blindly retried. | Persist `dispatch_state='dispatched'` before external call; startup recovery marks in-flight non-idempotent calls `'indeterminate_after_crash'` and requires user verification instead of auto-retrying. |

---

## 6. Per-Phase Verification Plan (When Implementation Starts)

### Phase 1 Verification Gate
* `npm run typecheck` and `npm run build` pass across both `server` and `web`.
* **Zero-Vendor Boot Test**: Boot `server` with `XAI_API_KEY`, `COMPOSIO_API_KEY`, and `ORGO_API_KEY` all unset → `/api/health` returns `200`, UI loads cleanly, disabled-feature endpoints return structured `503` (zero startup crash).
* **Expanded `node tests/security.mjs`**:
  * Google OIDC rejects unverified email / invalid `nonce` / replayed `oauth_states`; GitHub OAuth rejects non-primary or unverified `/user/emails`.
  * `/api/apps/callback` rejects missing/replayed/cross-user `state` (`403`) and serves valid per-request CSP nonce.
  * `bodyLimit` returns `413` on >2 MB JSON; unknown `/api/does-not-exist` returns `404` JSON; malformed payloads return `400` Zod JSON across `routes.ts`, `routes-config.ts`, `routes-proactive.ts`, `routes-rooms.ts`.
  * `WatchFilter` and `ByteQueue` close connection immediately on >64 KB frames (`SEC-1`).
  * `create_routine` and `create_event_routine` trigger approval gating (`SEC-3`); `DELETE /api/policies/gmail_send_email` deletes `GMAIL_SEND_EMAIL`.
  * `GET /api/bots/:id/rows?afterRev=N&generation=G` returns delta rows on match and `{ reset: true }` on generation mismatch; `GET /api/search?q=...` returns FTS5 hits.
  * Regression unit tests for `voice.ts` deleted-bot reaper, `tools.ts` `event:*` routine edit, `proactive.ts` midnight quiet-hours wrap, `routes.ts` transactional `findOrCreateUser`, and `kind === 'room'` guards.

### Phase 2 Verification Gate
* **Bot HQ Unit & Integration Suite**:
  * `AuthVault`: AES-256-GCM round-trip, wrong-AAD tamper failure, `key_id` rotation, single-flight OAuth refresh mutex under 5 concurrent calls, SSRF DNS-pinning rejection of `127.0.0.1`, `169.254.169.254`, `100.64.0.1`, `::ffff:127.0.0.1`, and `302` redirect to loopback.
  * `DirectApiRuntime` + `RunEngine`: Mocked streaming tool calls with exact `call_id` binding, mid-run `run_inbox` steer injection, parallel 3-tool batch with 1 auto + 2 gated approvals, crash recovery marking in-flight non-idempotent call `'indeterminate_after_crash'`, atomic CAS `409` on double approval, 4-level taint escalation (`local_ratified` does NOT force `ask`; `external_untrusted` forces `ask`), `DraftCard` rejection of hidden `bcc`/batch args, and daily spend-cap cutoff.
  * `SubscriptionCliRuntime`: Verify scrubbed env (zero secrets visible inside child), `--disallowedTools` enforcement, pause sentinel exiting cleanly on approval and resuming via `DirectApiRuntime` fallback on quota exhaustion.
  * `DockerComputeProvider`: Verify Tier 2 Chromium boots cleanly under `--shm-size=512m --pids-limit=1024` with renderer sandbox active, `shelluser` cannot read `chromeuser`'s `/data/profile`, Bot A cannot reach Bot B (`enable_icc=false`), container cannot reach `169.254.169.254` or loopback host ports, and `idle.ts` sleeps idle container cleanly.
* **Ali Memory Regression & Integration Suite**:
  * `/home/ali/Documents/myprojects/cerebras-memory/.venv/bin/python -m pytest` passes 100% (zero regressions to STDIO, redaction, `temporal_graph.py`, `test_learning_imports.py`).
  * New tests verifying `bothq-*` token `403` denial on `compartment=private_compartment` and private-source `kb_get`, pre-redacted `bothq_runs.py` ingestion producing real `[doc_id:chunk_id@start-end]` citations in `skill_evolution.py`, and `SkillCatalogStore` refresh after `apply_skill_draft`.
* **Live Provider Smoke Test**:
  * Verified real inference, streaming, tool calling, and token accounting across: (1) local subscription (`claude` or `codex`), (2) **Venice AI**, (3) **MiniMax** (`https://api.minimax.io/anthropic/v1`), and (4) automatic fallback route.

---

## 7. Locked Author Decisions (Confirmed 2026-12-09)

All architectural, security, and UI decisions are confirmed and locked for execution:

1. **Single-Owner Local-First Scope (Locked):** v2.0 gates personal CLI subscriptions (`claude`/`codex`) and Ali Memory strictly to single-owner local mode, while keeping Google OIDC / GitHub OAuth 2.0 + encrypted API keys clean for remote owner login and optional invited users.
2. **Ali Memory UI Boundary (Locked):** Chat-native ratification cards + unified Attention & Tasks Inbox inside Bot HQ + one-click link to Ali Memory's existing `/dashboard` cockpit (zero duplicated Studio pages).
3. **Rootless Docker + 3-Tier Compute (Locked):** Rootless Docker defaulting GUI bots to lightweight Tier 2 Chromium CDP and escalating to Tier 3 X11 (`Xvfb`+`x11vnc`+`websockify`) only for native desktop apps; E2B and out-of-band push deferred to Phase 3.
4. **Hybrid Own-UI Workbench (Locked):** Keep Bot HQ's 1,505 LOC of React/Zustand/SSE/WebAudio/noVNC plumbing, harden `web/` in Phase 1, and evolve to our own calm monochrome **React + Vite + Tailwind v4 + `@base-ui/react`** resizable workbench in Phase 2 (cherry-picking legally clean MIT / Apache-2.0 patterns from Rakazo, CopilotKit/OpenBot, and OpenMausBot/`t3code`; zero code from noncommercial `nightly-labs/openbot`).

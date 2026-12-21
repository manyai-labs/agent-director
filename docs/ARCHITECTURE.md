# Architecture

Chief of Staff is a single-process Node 22 Control Plane (`server/`) paired with a React + Vite + Tailwind v4 Workbench (`web/`), backed by SQLite WAL + FTS5. All secrets, approvals, policies, and durable run state stay strictly inside the Control Plane—never inside agent containers or child CLI processes.

```text
Browser (React · Zustand · SSE · CDP Canvas · noVNC · WebAudio · Service Worker)
   │
   ├── HTTP / Delta SSE (/api/*) + Arbitrated WebSocket (/api/bots/*/cdp, /api/vnc)
   ▼
Control Plane (Node 22 · Hono · SQLite WAL + FTS5 · 0600 DB & Keys)
   ├── Auth & Sessions      Google OIDC / GitHub OAuth 2.0 / loopback dev & sign-in links
   ├── AuthVault            AES-256-GCM encrypted credentials, OAuth refresh mutex, DNS-pinned SSRF guard
   ├── RunEngine            Durable runs, run_steps, run_inbox (live steer), checkpoints, dry-run mode, crash recovery
   ├── PolicyBroker         Per-bot RBAC & budgets, 4-level taint lattice, MCP gating, DraftCards, self-echo breaker
   ├── Orchestration        Structured parallel delegate_task fan-out/fan-in, primary-only Scout tools, progressive read_skill
   ├── Routines & Eval Twin Croner schedules, Supervised Dry-Run Gate, 3-failure circuit breaker, DVR Shadow-Replay & Scorecards
   ├── Catalog & MCP        Cursor-synced BotDirectory FTS5 cache, bots/*.md + SKILL.md compiler/linter/upgrades, Outbound HTTP MCP
   ├── Out-of-Band Notify   RFC 8291/8292 VAPID Web Push, Telegram, Slack, HMAC Webhooks, signed POST /approve
   │
   ├── AgentRuntime ──────► DirectApiRuntime (Vercel AI SDK) · SubscriptionCliRuntime (claude / codex CLI)
   ├── ComputeProvider ───► Tier 1 Headless · Tier 2 Rootless Docker CDP · Tier 3 Docker X11 · Per-Bot Egress Proxy · E2B
   ├── MemoryProvider ────► Ali Memory (Loopback HTTP RO/RW + NDJSON spool) · Embedded SQLite Fallback
   └── Integrations ──────► External MCP Servers · BotDirectory API · Composio Apps · OpenAI Realtime / xAI Voice
```

## Core Subsystems

| Subsystem | Location | Responsibility |
|---|---|---|
| **Server & Routing** | `server/src/index.ts`, `routes*.ts`, `mcp/routes.ts`, `catalog/routes.ts` | Hono HTTP API, Zod input validation, body limits, JSON 404 for `/api/*`, static asset caching, graceful shutdown WAL checkpoint, and `/api/ready` health check. |
| **Auth & Identity** | `server/src/lib/auth.ts`, `lib/oidc.ts` | Cookie sessions (`HttpOnly`, `SameSite=Lax`), Google OIDC (PKCE + JWKS + nonce), GitHub OAuth 2.0 (primary verified email), `auth_identities`, single-use `oauth_states`, rate limits, and `ALLOWED_EMAILS` / `OWNER_EMAIL` enforcement. |
| **Credential Vault & Providers** | `server/src/lib/vault.ts`, `providers/` | AES-256-GCM encryption (`VAULT_MASTER_KEY` or `0600` `data/.vault.key`), `key_id` metadata, DNS-pinned SSRF-safe `fetch`, single-flight OAuth refresh, and provider registry (Anthropic, OpenAI, Venice AI, MiniMax, xAI, Gemini, OpenRouter, DeepSeek, Custom). |
| **Outbound & Inbound MCP** | `server/src/mcp/client.ts`, `mcp/external.ts`, `mcp/routes.ts`, `runtime/run-tools.ts` | Outbound Streamable HTTP JSON-RPC 2.0 client (encrypted auth, 5-minute tool cache, `mcp__<slug>__<tool>` namespacing, `TAINT_EXTERNAL_UNTRUSTED` default-ask) plus Scoped Inbound External MCP Gateway (`POST /mcp/external`) with SHA-256-hashed revocable per-bot Bearer tokens and taint-3 message fencing for Cursor / Claude Desktop / Windsurf. |
| **Bot Directory & Markdown Contracts** | `server/src/catalog/sync.ts`, `catalog/markdown.ts`, `catalog/routes.ts` | Daily background cursor-synced `botdirectory.ai` + local `bots/*.md` + built-in starter catalog in SQLite FTS5, static prompt supply-chain linter, bidirectional `.bot.yaml` ↔ `bots/*.md` + `SKILL.md` compiler/exporter with secret redaction, Fleet upstream template update badges & Shadow Replay upgrades, community `works`/rating feedback, and direct BotDirectory PR publish. |
| **Durable RunEngine & Dry-Run** | `server/src/runtime/run-engine.ts`, `dry-run.ts`, `direct-api.ts`, `subscription-cli.ts` | Per-bot serialized execution with durable `runs`, `run_steps`, `run_inbox` mid-run steering, `run_checkpoints`, Supervised Dry-Run interception (`DryRunCard`, zero external mutations), 3-failure routine circuit breaker, per-bot daily/monthly USD caps, and crash recovery (`indeterminate_after_crash`). |
| **Multi-Bot Delegations & Progressive Skills** | `server/src/runtime/delegations.ts`, `agent/prompt.ts`, `agent/tools.ts` | Parallel `delegate_task` fan-out/fan-in with traversal-proof `/workspace/inbox/<delegationId>/` copies, fenced taint-preserving synthesis, compact `SKILL.md` prompt manifests + on-demand `read_skill`, and primary-only Director Scout tools (`search_directory`, `hire_directory_bot`, `configure_bot_tools`, `inspect_fleet_health`). |
| **PolicyBroker & Taint Lattice** | `server/src/policy/broker.ts`, `mcp.ts` | Deterministic precedence (`block` > bot > global, ReDoS-safe glob matching), per-bot toolkit scoping & spend budgets, 4-level provenance taint (`0` untainted, `1` local ratified, `2` internal team, `3` external untrusted), structural data fencing, editable `DraftCard` validation, and loopback HMAC `/mcp/<botId>`. |
| **3-Tier Compute & Egress Proxy** | `server/src/compute/`, `egress-proxy.ts`, `vnc.ts`, `idle.ts` | Tier 1 Headless (no host shell), Tier 2 Lightweight Chromium CDP container (`CdpScreen.tsx` + `demo-recorder.ts`), Tier 3 Full X11 Desktop (`Xvfb` + `x11vnc` + `websockify` + `vnc.ts` WatchFilter), per-bot HTTP/CONNECT egress domain allowlists, E2B cloud desktops, and idle hibernation. |
| **Memory & Self-Evolution** | `server/src/memory/`, `runtime/export-spool.ts` | `AliMemoryProvider` (split RO/RW tokens, cached `prefix`, 300ms circuit-broken fenced `dynamic`, `/api/studio/*` ratification, pre-redacted NDJSON run spool) with seamless degradation to `SqliteMemoryProvider`. |
| **DVR Eval Twin, Blueprints & Voice** | `server/src/runtime/dvr.ts`, `runtime/eval-twin.ts`, `blueprints/yaml.ts`, `voice.ts`, `voice/standup.ts` | Keyframe capture & fork-from-step, zero-mutation DVR Shadow-Replay Eval Twin for skill evolutions & catalog template upgrades, Teammate Reliability Scorecards & secret-redacted Verified Run Receipts, 1-click Director self-heal, `.bot.yaml` blueprints, and OpenAI Realtime / xAI Voice Standup. |
| **Notifications** | `server/src/notify/out-of-band.ts`, `web/public/sw.js` | Encrypted channel storage, SSRF-blocked outbound delivery, RFC 8291/8292 VAPID Web Push + Service Worker, and read-only `GET` + CSRF/session-gated `POST /approve/:token`. |

## Database & Storage

- **SQLite WAL + FTS5** (`data/bothq.db`, `0600` permissions including WAL/SHM sidecars), managed by numbered SQL migrations in `server/src/migrations/` (`001`–`007`, covering runs, policies, blueprints, MCP servers, FTS5 bot catalog, structured delegations, community feedback, and scoped external MCP access tokens).
- **Secrets & Keys**: `data/.vault.key` (`0600`) for encrypted provider/MCP/channel credentials; `data/.vapid.json` (`0600`) for Web Push keys; `.env` (`0600`/`0640`) for runtime config.
- **Workspaces & Spool**: Per-bot isolated workspace directories under `data/workspaces/<botId>` (symlink-escape checked), pre-redacted NDJSON run exports under `data/exports/bothq-runs/`, and online WAL-safe backups under `data/backups/`.

## Web Workbench

- **React 18 + Vite + Tailwind v4 + Zustand + `@base-ui/react`** under `web/src/`.
- Delta SSE synchronization (`afterRev` + `generation` mismatch reset) with `beforeSeq` scrollback and FTS5 search (`⌘K`).
- Resizable workbench supporting Chat + Live Steer, 1-click Bot Directory hire + `.bot.yaml`/`bots/*.md` import/publish & upstream update Shadow Replay diffs, Fleet Health Scorecards & Structured Delegations (`TasksView.tsx`), inline Eval Twin Shadow Replay & `DryRunCard`s (`Cards.tsx`), External MCP Server management (`AppsSection.tsx`), per-bot Governance/Egress controls (`PermissionsTab.tsx`), Artifact Preview (`ArtifactDrawer.tsx`), Tier 2 CDP live co-driving (`CdpScreen.tsx`), Tier 3 VNC (`ComputerViewer.tsx`), and Voice Standup.

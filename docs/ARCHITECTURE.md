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
   ├── RunEngine            Durable runs, run_steps, run_inbox (live steer), checkpoints, crash recovery
   ├── PolicyBroker         Per-bot RBAC, 4-level provenance taint lattice, DraftCards, self-echo breaker
   ├── Routines & Triggers  Croner schedules, event triggers, Quarantined Reader, check-ins & standups
   ├── Out-of-Band Notify   RFC 8291/8292 VAPID Web Push, Telegram, Slack, HMAC Webhooks, signed POST /approve
   │
   ├── AgentRuntime ──────► DirectApiRuntime (Vercel AI SDK) · SubscriptionCliRuntime (claude / codex CLI)
   ├── ComputeProvider ───► Tier 1 Headless · Tier 2 Docker CDP · Tier 3 Docker X11 · E2B Cloud
   ├── MemoryProvider ────► Ali Memory (Loopback HTTP RO/RW + NDJSON spool) · Embedded SQLite Fallback
   └── Integrations ──────► Composio Connected Apps · OpenAI Realtime / xAI Voice
```

## Core Subsystems

| Subsystem | Location | Responsibility |
|---|---|---|
| **Server & Routing** | `server/src/index.ts`, `routes*.ts` | Hono HTTP API, Zod input validation, body limits, JSON 404 for `/api/*`, static asset caching, graceful shutdown WAL checkpoint, and `/api/ready` health check. |
| **Auth & Identity** | `server/src/lib/auth.ts`, `lib/oidc.ts` | Cookie sessions (`HttpOnly`, `SameSite=Lax`), Google OIDC (PKCE + JWKS + nonce), GitHub OAuth 2.0 (primary verified email), `auth_identities`, single-use `oauth_states`, rate limits, and `ALLOWED_EMAILS` / `OWNER_EMAIL` enforcement. |
| **Credential Vault & Providers** | `server/src/lib/vault.ts`, `providers/` | AES-256-GCM encryption (`VAULT_MASTER_KEY` or `0600` `data/.vault.key`), `key_id` metadata, DNS-pinned SSRF-safe `fetch`, single-flight OAuth refresh, and provider registry (Anthropic, OpenAI, Venice AI, MiniMax, xAI, Gemini, OpenRouter, DeepSeek, Custom). |
| **Durable RunEngine** | `server/src/runtime/run-engine.ts`, `direct-api.ts`, `subscription-cli.ts` | Per-bot serialized execution with durable `runs`, `run_steps`, `run_inbox` mid-run steering, `run_checkpoints`, parallel tool batches with CAS `409` approval resolution, spend caps, quota fallback, and crash recovery (`indeterminate_after_crash`). |
| **PolicyBroker & Taint Lattice** | `server/src/policy/broker.ts`, `mcp.ts` | Deterministic precedence (`block` > bot > global, ReDoS-safe glob matching), 4-level provenance taint (`0` untainted, `1` local ratified, `2` internal team, `3` external untrusted), structural data fencing, editable `DraftCard` validation, and loopback HMAC `/mcp/<botId>`. |
| **3-Tier Compute** | `server/src/compute/`, `vnc.ts`, `idle.ts` | Tier 1 Headless (no host shell), Tier 2 Lightweight Chromium CDP container (`CdpScreen.tsx` + `demo-recorder.ts`), Tier 3 Full X11 Desktop (`Xvfb` + `x11vnc` + `websockify` + `vnc.ts` WatchFilter), E2B cloud desktops, and idle hibernation. |
| **Memory & Self-Evolution** | `server/src/memory/`, `runtime/export-spool.ts` | `AliMemoryProvider` (split RO/RW tokens, cached `prefix`, 300ms circuit-broken fenced `dynamic`, `/api/studio/*` ratification, pre-redacted NDJSON run spool) with seamless degradation to `SqliteMemoryProvider`. |
| **DVR, Blueprints & Voice** | `server/src/runtime/dvr.ts`, `blueprints/yaml.ts`, `voice.ts`, `voice/standup.ts` | Keyframe capture & fork-from-step, secret-free `.bot.yaml` export/import with supply-chain policy clamps, OpenAI Realtime & xAI voice sessions/TTS/STT, and Executive Voice Standup. |
| **Notifications** | `server/src/notify/out-of-band.ts`, `web/public/sw.js` | Encrypted channel storage, SSRF-blocked outbound delivery, RFC 8291/8292 VAPID Web Push + Service Worker, and read-only `GET` + CSRF/session-gated `POST /approve/:token`. |

## Database & Storage

- **SQLite WAL + FTS5** (`data/bothq.db`, `0600` permissions including WAL/SHM sidecars), managed by numbered SQL migrations in `server/src/migrations/` (`001`–`003`).
- **Secrets & Keys**: `data/.vault.key` (`0600`) for encrypted provider/channel credentials; `data/.vapid.json` (`0600`) for Web Push keys; `.env` (`0600`/`0640`) for runtime config.
- **Workspaces & Spool**: Per-bot isolated workspace directories under `data/workspaces/<botId>` (symlink-escape checked), pre-redacted NDJSON run exports under `data/exports/bothq-runs/`, and online WAL-safe backups under `data/backups/`.

## Web Workbench

- **React 18 + Vite + Tailwind v4 + Zustand + `@base-ui/react`** under `web/src/`.
- Delta SSE synchronization (`afterRev` + `generation` mismatch reset) with `beforeSeq` scrollback and FTS5 search (`⌘K`).
- Resizable workbench supporting Chat + Live Steer, unified Tasks / Attention Inbox / Memory Studio ratification, Artifact Preview (`ArtifactDrawer.tsx`), Tier 2 CDP live co-driving (`CdpScreen.tsx`), Tier 3 VNC (`ComputerViewer.tsx`), and full App/Bot Settings.

# Agent Director (Chief of Staff) — 100x Upgrade Execution Handoff

**Repository:** `https://github.com/manyai-labs/agent-director` (local: `/mnt/data/projects/bot-hq`)  
**Atlassian Hub:** Confluence `BOTHQ` (`https://alinojoumi8.atlassian.net/wiki/spaces/BOTHQ`) · Jira `BOTHQ`  
**Date Locked:** 2026-12-20  
**Status:** Completed & Verified (Phases 1 → 3 + Publish UI, Upstream Catalog Upgrade Shadow Replay, Docs & Rootless Docker Hardening)

---

## 1. Locked Goal

Upgrade **Agent Director (Chief of Staff)** from a blank-canvas, Composio-only control plane into a self-expanding autonomous AI teammate OS that leverages and outclasses `elie222/botdirectory.ai`:

1. **Outbound MCP Client & Per-Bot Least-Privilege Governance:** Connect any Streamable HTTP MCP server (including `https://api.botdirectory.ai/mcp`) through `ssrfSafeFetch` + `AuthVault` + `PolicyBroker`, with per-bot MCP assignments, per-bot Composio toolkit scoping, per-bot daily/monthly USD budgets, and per-bot sandbox egress domain allowlists.
2. **Progressive Skill Disclosure (`read_skill`):** Replace eager full-body skill injection in `prompt.ts` with a compact `SKILL.md` index + on-demand `read_skill` tool (`>= 80%` prompt token reduction for multi-skill bots).
3. **1-Click Bot Marketplace & Git-Native `bots/*.md` + `SKILL.md` Compiler:** Cursor-synced SQLite + FTS5 cache (`GET https://api.botdirectory.ai/api/bots?cursor=start` + optional local `bots/*.md` dir + built-in offline templates), deterministic static prompt supply-chain linter, 1-click hire UI, and bidirectional `.bot.yaml` ↔ `bots/<slug>.md` + `SKILL.md` export/publish.
4. **Structural Supervised Dry-Run Gate & Routine Circuit Breaker:** Enforce `draft | dry_run_pending → active` on directory/blueprint/dry-run routines with real read-only execution + intercepted simulated side-effect cards (`DryRunCard`), plus automatic `circuit_broken` pause after 3 consecutive routine failures.
5. **Structured Multi-Bot Orchestration (`delegate_task`) & Agent Director / Scout Tools:** Parallel fan-out/fan-in delegations with isolated read-only workspace artifact copying (`/workspace/inbox/<delegationId>/`) and taint-preserving parent wake-up; primary-bot Scout tools (`search_directory`, `hire_directory_bot`, `configure_bot_tools`, `inspect_fleet_health`).
6. **Wildcard Moat — DVR Shadow-Replay Eval Twin & Verified Run Receipts:** Side-by-side shadow-mode replay of the last 3 DVR turns before approving `update_skill` or upstream template upgrades, per-bot live reliability scorecards, secret-redacted Verified Run Receipts attached to `bots/*.md` exports, and 1-click Director self-healing for circuit-broken routines.

---

## 2. Verified Architectural Decisions & Non-Negotiable Constraints

- **Preserve what already works:** Keep Node 22 + Hono + SQLite WAL/FTS5 + React/Vite/Tailwind v4, single-process control plane, `PolicyBroker` 4-level taint lattice, `AuthVault` AES-256-GCM encryption, `DirectApiRuntime` + `SubscriptionCliRuntime`, 3-tier rootless Docker compute, Ali Memory cortex, and internal `bothq.*` live storage/service compatibility.
- **No external infra bloat:** Zero Redis, Kafka, Postgres, or external queue daemons.
- **Superset contract (never downgrade):** Keep `.bot.yaml` (`BotBlueprint`) as lossless export; compile `bots/*.md` + `SKILL.md` into `BotBlueprint` with mandatory supply-chain clamping (`allow` → `ask`, imported routines start `dry_run_pending` / `enabled=0`).
- **Security invariants (non-negotiable):**
  - All outbound MCP & catalog HTTP requests MUST route through `ssrfSafeFetch` (RFC1918, IMDS, loopback, and 302 redirect fail-closed; local URLs allowed only when `ALLOW_LOCAL_MODEL_URLS=1`).
  - All external MCP tool outputs MUST carry `TAINT_EXTERNAL_UNTRUSTED = 3` and be fenced in `<untrusted_data>`.
  - External MCP calls default to `PolicyBroker` `ask` unless explicitly allowed by policy.
  - Cross-bot Scout/Director tools (`hire_directory_bot`, `configure_bot_tools`, `inspect_fleet_health`, `read_skill` with `target_bot_name`) MUST enforce `caller.is_primary === 1`.
  - Dry-run & shadow-replay modes MUST execute **zero** external mutations (`SIDE_EFFECT_OWN_TOOLS`, non-lookup Composio, external MCP writes).
  - Workspace artifact copies in `delegate_task` MUST use `readWorkspaceFileSafe` / `writeWorkspaceFileSafe` (no symlinks, no path traversal).
  - `bots/*.md` exports and Verified Run Receipts MUST never leak API keys, bearer tokens, emails, or local secrets.
  - Backward compatibility: existing 6/6 test suites (including `tests/security.mjs` `create_routine` approval flow) MUST continue passing 100%.

---

## 3. Exact File Scope

### Database & Migrations
- `server/src/migrations/006_marketplace_mcp_orchestration.sql` — `mcp_servers`, `bot_mcp_servers`, `catalog_bots`, `catalog_bots_fts`, `catalog_sync_state`, `delegations`.
- `server/src/migrations/index.ts` — additive columns on `bots` (`allowed_toolkits_json`, `max_daily_spend_usd`, `max_monthly_spend_usd`, `egress_allowlist_json`, `source_catalog_slug`, `source_catalog_version`) and `routines` (`lifecycle_state`, `dry_run_verified_at`, `consecutive_failures`, `last_error`, `last_dry_run_json`).

### Server Modules
- `server/src/mcp/client.ts` & `server/src/mcp/routes.ts` — Streamable HTTP JSON-RPC 2.0 MCP client + `/api/mcp-servers` CRUD/test routes.
- `server/src/catalog/markdown.ts`, `server/src/catalog/sync.ts`, `server/src/catalog/routes.ts` — `bots/*.md` + `SKILL.md` compiler/exporter, supply-chain linter, cursor-sync `botdirectory.ai` + offline/local catalog, `/api/catalog` routes.
- `server/src/runtime/dry-run.ts` — supervised dry-run interception, `DryRunCard`, routine activation & 3-failure circuit breaker.
- `server/src/runtime/delegations.ts` — `delegate_task` fan-out/fan-in + read-only workspace artifact handoff + parent wake-up.
- `server/src/runtime/eval-twin.ts` — DVR Shadow-Replay Eval Twin, per-bot reliability scorecard, secret-redacted Verified Run Receipts, Director self-heal trigger.
- Updates: `server/src/types.ts`, `server/src/bots.ts`, `server/src/store.ts`, `server/src/index.ts`, `server/src/mcp.ts`, `server/src/policy/broker.ts`, `server/src/agent/prompt.ts`, `server/src/agent/tools.ts`, `server/src/runtime/run-tools.ts`, `server/src/runtime/run-engine.ts`, `server/src/compute/egress-proxy.ts`, `server/src/compute/docker.ts`, `server/src/routes-config.ts`, `server/src/routes-phase3.ts`.

### Web Frontend
- `web/src/lib/configApi.ts` — API clients for MCP servers, catalog sync/hire/export/publish, routine dry-run/activate/self-heal, shadow replay, fleet health/scorecard, delegations.
- `web/src/components/modals/CreateBotModal.tsx` — 3-tab Hire modal (Directory + Custom + Import `.bot.yaml`/`bots/*.md`).
- `web/src/components/config/settings/AppsSection.tsx` — External MCP Servers panel + 1-click BotDirectory MCP preset.
- `web/src/components/config/bot-settings/PermissionsTab.tsx` — per-bot MCP servers, allowed toolkits, daily spend cap, egress domain allowlist.
- `web/src/components/config/bot-settings/RoutinesTab.tsx` — lifecycle badges, Run Dry-Run, Approve & Activate, Self-Heal buttons.
- `web/src/components/config/bot-settings/SkillsTab.tsx` / `GeneralTab.tsx` — Scorecard summary, Export `bots/*.md` + Verified Receipt, Publish to Directory.
- `web/src/components/cards/Cards.tsx` — `DryRunCard` + inline **Shadow Replay** button & diff report on `skill_evolution` `ApprovalCard`.
- `web/src/components/config/TasksView.tsx` — Fleet Health & Scorecards widget + active delegations visibility.

### Tests
- `tests/phase4-100x.mjs` (registered in `scripts/run-tests.mjs`) — end-to-end verification covering MCP client SSRF/taint/policy, per-bot budget & tool scoping, progressive `read_skill` >=80% token reduction, `botdirectory.ai` cursor-sync idempotency & FTS5 latency (<25ms), `bots/*.md` compiler + linter + redaction, supervised dry-run zero-mutation gate + 3-failure circuit breaker, parallel `delegate_task` fan-out/fan-in + artifact isolation, Scout primary-only guards, per-bot egress allowlist, and DVR Shadow-Replay Eval Twin + Verified Run Receipts.
- `tests/ui-e2e.mjs` — Playwright browser tests for Directory 1-click hire, MCP Servers UI, Per-Bot Governance controls, Routine Dry-Run/Activate, and Fleet Health with zero console/page errors.

---

## 4. Objective Pass/Fail Verification Gates

Every gate MUST pass with exit code `0` before completion:

```bash
npm run typecheck
npm run build
npm test
npm audit
```

Plus live production verification:
```bash
systemctl --user restart bothq.service
systemctl --user is-active bothq.service
curl --noproxy '*' -fsS http://127.0.0.1:8795/api/ready
npm run preflight -- --mode local --check-live
```

- All 7/7 test suites pass (`security.mjs`, `phase2-runtime.mjs`, `phase3-moonshots.mjs`, `settings-v2.mjs`, `regression-v2.mjs`, `phase4-100x.mjs`, `ui-e2e.mjs`).
- `npm audit` reports `0 vulnerabilities`.
- Playwright UI E2E reports `0` console errors and `0` uncaught page errors.
- Local FTS5 search p95 `< 25ms` across 500 cached bots; progressive `read_skill` cuts multi-skill system prompt tokens by `>= 80%`.
- Live `bothq.service` is `active`, `/api/ready` returns `{"ok":true,"db":"ok"}`, preflight has `0` failures.
- Clean commits pushed to `origin/main` (`https://github.com/manyai-labs/agent-director`) and Atlassian (`BOTHQ-7..9` + Confluence) updated with exact receipts.

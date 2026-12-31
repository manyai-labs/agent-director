<p align="center">
  <img src="assets/readme-banner.svg" alt="Chief of Staff. Self-evolving autonomous AI team OS." width="100%">
</p>

<p align="center">
  A local-first, self-evolving autonomous AI team OS.<br>
  Run a team of specialized AI teammates with multi-provider runtimes, isolated 3-tier sandboxes, cognitive memory, voice standups, and human-in-the-loop approvals.
</p>

<p align="center">
  <a href="#what-you-get">What you get</a> ·
  <a href="#how-it-fits-together">Architecture</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#testing-and-preflight">Testing</a> ·
  <a href="deploy/DEPLOYMENT.md">Deployment</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="THIRD_PARTY_NOTICES.md">Notices</a>
</p>

<p align="center">
  <img alt="Node 22 or newer" src="https://img.shields.io/badge/node-%E2%89%A522-3c873a">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-1c1c1c">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/chat-dark.png">
    <img src="assets/screenshots/chat-light.png" alt="Chief of Staff workbench showing a teammate chat, step timeline, live screen, routines, and model settings." width="100%">
  </picture>
</p>

---

Give each teammate a role, connect the apps it needs, and supervise its work from one workbench. Every teammate gets its own persona, isolated workspace, memory, routines, voice, and optional sandboxed browser or desktop you can watch live or co-drive.

## What you get

| | |
|---|---|
| **Zero-vendor local boot** | Runs out of the box with Node 22 + SQLite WAL + one model credential. Docker, Ali Memory, Composio, External MCP, xAI, OpenAI Voice, and E2B are all optional feature flags. |
| **Multi-provider runtimes** | Native `DirectApiRuntime` (Anthropic, OpenAI, Venice AI, MiniMax OAuth/API, xAI, Gemini, OpenRouter, DeepSeek, Ollama/vLLM/Custom) plus single-owner `SubscriptionCliRuntime` (`claude` / `codex` CLI) with automatic quota fallback. |
| **Outbound & Inbound MCP + 1-click Bot Directory** | Connect any Streamable HTTP or owner-local Stdio MCP server (incl. 1-click local **CanLaw** CanLII + A2AJ legal research preset with `ssrfSafeFetch` / scrubbed env + `AuthVault` + `PolicyBroker`), expose authorized teammates to Cursor / Claude Desktop / Windsurf via scoped revocable Bearer tokens at `/mcp/external` (taint-3 approval-gated), auto-sync live templates daily from `botdirectory.ai` or local `bots/*.md` into SQLite FTS5, surface updates in Fleet, send community `works`/rating feedback, and export or publish secret-redacted `bots/*.md` + `SKILL.md` contracts with Verified Run Receipts. |
| **Legal AI Workbench (Lawyers & Self-Rep)** | Matter-level ethical walls (`matter_id` isolation across transcripts, FTS5, memory, workspaces, delegations, **War Rooms with safety post-guard**, **Full HTTP Multi-User Firm RBAC** (`lead_counsel`/`associate`/`paralegal`/`client_viewer` + *MacDonald Estate* `screened_out` hard wall + dedicated read-only **Client Portal View**), and **Graphiti MCP `group_id = matter_<id>`**), `strict_local` (with loopback Local Ollama auto-discovery & `<14B` legal safety floor warning) / `zero_retention_cloud` (Venice Private ZDR `deepseek-v4-1-flash-1214-unrestricted` with deterministic legal safety post-guards & high-stakes reasoning escalation, prompt-cache gating & Quebec Law 25 PIA) privacy tiers, **500 MB disk-streamed evidence uploads** with `0444` originals & SHA-256 chain of custody, auto-ingestion for **RFC 5322 `.eml`**, **Outlook `.msg` (OLE2 CFBF)**, **WhatsApp / SMS chat exports**, and **offline Audio/Video evidence transcription** (`whisper`/`whisper-cli` or verified manual transcript), opposing-party conflict checks, Deemed Undertaking (`R. 30.1`) & Crown disclosure guards, automatic **300 DPI `tesseract` OCR** (`evidence/ocr/`) + **Hostile Opposing-Evidence Quarantine**, **offline Destructive PDF Exhibit Redactor** (visual click-and-drag blackout boxes + raster pixel/text-layer blackout + `pdftotext` zero-leak check + dual `SERVICE_COPY`/`FILING_COPY`), **offline Bates Stamping**, **1-click Court Portal Filing Package ZIP** (gated on `verdict !== 'block'` & human attestation), hard citation & verbatim-quote verification (ON Rule 4.06.1 fail-closed `METADATA_ONLY`), **10 zero-code-change YAML jurisdiction rulepacks** (**ON Civil/Family/Small Claims/Tribunals LTB+HRTO, Federal Court, BC SC, AB KB, Quebec Superior Court `ca-qc-cs`, Canadian Criminal/Charter `ca-criminal`, U.S. Federal `us-fed-frcp`**), **25 built-in official court form templates** + uploaded AcroForm PDF/DOCX filler & PDF/A flattener, **Automated Court-Deadline & Limitation-Period Alerts** (`14d/7d/48h/24h/overdue` anonymized notifications with `strict_local` external suppression), **Live Legal MCP Health Strip** (CanLaw, Graphiti latency, Whisper), **Deterministic Legal Draft Redline Diff Engine** (tracked `.docx` + bilingual WinAnsi `.pdf`), **Deterministic Canadian Legal Financial Calculators** (ON CJA/BC/AB/QC Prejudgment & Postjudgment Interest, Federal Child Support Guidelines s. 9/s. 7, ON Form 13.1 Net Family Property & Equalization — zero LLM math), **Step-0 Case Coach** + **Guided SRL Intake Wizard** + **Encrypted Portable `.matter.enc` Archives**, **Contradiction & Impeachment Matrix**, **PII-scrubbed Firm Precedents & Chronology Builder**, **Hearing Prep & Cross-Examination Pack** (`.docx` + bilingual WinAnsi `.pdf`), **Ontario Form 57B Costs Outline**, **LSO By-Law 9 Client Trust Retainer Ledger** (`.immediate()` overdraft lock, **Monthly 3-Way Reconciliation**, CSV/PDF Trust Journal, multi-province QC/BC/AB/ON tax defaults) & **Legal Statement of Account Invoices** (`.docx` + bilingual WinAnsi `.pdf`), **Motion Record PDF/A-2b Bundler** (clickable TOC, exhibit covers, auto volume splitting, Rule 4.06.1 Schedules A & B), offline 3-layer Pre-Filing Validator + CSP-safe `<img>`-only Visual PDF Page Viewer + mandatory SRL clickwrap, **1-click 5-Bot Legal Team + War Room** (with `syncPrompts` template refresh) and **14 auto-attached `SKILL.md` packs**, encrypted backups (`backup-bothq.mjs --encrypt` with WAL sidecar zero-leak guard) + verified restore CLI (`npm run restore`), opt-in live MCP smoke suite (`npm run test:live-mcp`), and **17-fixture Multi-Turn Agentic Legal Eval Harness** (`npm run eval:legal-agentic`). |
| **Multi-bot orchestration & Scout Director** | Parallel `delegate_task` fan-out/fan-in with symlink-safe read-only workspace inbox handoffs and taint propagation, plus primary-only Director Scout tools (`search_directory`, `hire_directory_bot`, `configure_bot_tools`, `inspect_fleet_health`) and progressive on-demand `read_skill` disclosure. |
| **3-tier sandboxed compute** | Start at **Tier 1 Headless** (0 MB browser RAM), escalate on demand to **Tier 2 Chromium CDP** (~300 MB container with live screencast & co-driving) or **Tier 3 Full X11 Desktop** (VNC) with per-bot egress domain allowlists, or plug in **E2B** cloud desktops. |
| **Honest consent, dry-runs & per-bot governance** | Unified `PolicyBroker` with per-bot RBAC, 4-level provenance taint tracking, per-bot daily/monthly USD caps & toolkit scoping, untruncated ApprovalCards, editable DraftCards, mandatory **Supervised Dry-Run Gate** (`DryRunCard`) for staged routines, and automatic 3-failure **circuit breakers** with 1-click Director self-healing. |
| **Cognitive memory & self-evolution** | Optional **Ali Memory** cortex over loopback HTTP (cached prefix briefs, temporal graph, Morning Digests, Attention Inbox ratification, skill evolution) with automatic embedded SQLite fallback. |
| **Voice & Executive Standup** | Two-way realtime voice, TTS preview, and dictation via **OpenAI Realtime API** or **xAI**, plus a one-click morning standup that triages approvals and memory drafts by voice. |
| **DVR Eval Twin, CDP skills & blueprints** | Scrubbable DVR turn replay & fork-from-step, **DVR Shadow-Replay Eval Twin** for zero-mutation testing of skill evolutions and upstream template upgrades, live Fleet Reliability Scorecards, CDP demonstration-to-skill compiler, out-of-band signed-POST notifications (VAPID Web Push, Telegram, Slack, Webhook), and secret-free `.bot.yaml` / `bots/*.md` teammate contracts. |

## How it fits together

```mermaid
flowchart LR
  UI["Web Workbench (React · Vite · Tailwind v4)<br/>Chat · Legal Matter & SRL UX · Directory · Fleet · Approvals & FilingCheck · CDP/VNC · Voice"] <-->|"HTTP · Delta SSE · WS"| CP["Control Plane (Node 22 · Hono · SQLite WAL + FTS5)<br/>AuthVault · RunEngine · PolicyBroker · Legal Engine · Dry-Run · Delegations · Catalog"]
  CP --> RT["Agent Runtimes<br/>DirectApiRuntime · SubscriptionCliRuntime"]
  CP --> CMP["3-Tier Compute & Egress<br/>Headless · Rootless Docker CDP/X11 · Per-Bot Egress Proxy · E2B"]
  CP --> MEM["Memory<br/>Ali Memory (Loopback HTTP) · SQLite Fallback"]
  CP --> EXT["Integrations<br/>Outbound HTTP/Stdio MCP (CanLaw) · BotDirectory · Composio · Voice · Push"]
```

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full subsystem breakdown, trust boundaries, and data model.

## Quick start

Requires **Node.js >= 22**.

```bash
npm ci
cp .env.example .env
```

Edit `.env` and set at minimum:
- `SESSION_SECRET` — generate with `openssl rand -hex 32`
- `DEV_LOGIN=1` — for local loopback sign-in (or configure `OIDC_GOOGLE_*` / `OAUTH_GITHUB_*`)

Build and run:

```bash
npm run build
npm start
```

Or run in watch mode (API on `http://localhost:8787`, web dev server on `http://localhost:5173`):

```bash
npm run dev
```

Open the app, sign in, and configure at least one model provider in **Settings → Model Providers** (or enable local `claude` / `codex` CLI subscriptions in single-owner local mode).

### Optional Docker sandboxes (Tier 2 Browser & Tier 3 Desktop)

```bash
docker build -t bothq-bot-browser:latest docker/bot-browser
docker build -t bothq-bot-desktop:latest docker/bot-desktop
```

Set `COMPUTE_PROVIDER=docker` in `.env` (prefer rootless Docker via `DOCKER_HOST=unix:///run/user/$UID/docker.sock`).

## Testing and preflight

Run typechecking, production build, and all automated suites:

```bash
npm run typecheck
npm run build
npm test
```

Operational checks and backups:

```bash
npm run preflight                          # local readiness checks
npm run preflight -- --mode local --check-live
npm run preflight -- --mode public         # strict public deployment gate
npm run backup                             # online WAL-safe SQLite + key backup (--encrypt supported)
npm run restore -- --backup <dir> --dry-run # verify & restore encrypted/plain backup snapshots
npm run test:live-mcp                      # opt-in live CanLaw stdio + Graphiti loopback MCP check
```

See [deploy/DEPLOYMENT.md](deploy/DEPLOYMENT.md) for Tailscale HTTPS mobile access, Caddy reverse proxy, hardened `systemd` setup, and backup restoration.

## License & notices

Licensed under the [MIT License](LICENSE). Third-party attributions and licenses are documented in [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

All third-party product names, APIs, and trademarks referenced for interoperability belong to their respective owners and imply no affiliation or endorsement.

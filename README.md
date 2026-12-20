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
| **Zero-vendor local boot** | Runs out of the box with Node 22 + SQLite WAL + one model credential. Docker, Ali Memory, Composio, xAI, OpenAI Voice, and E2B are all optional feature flags. |
| **Multi-provider runtimes** | Native `DirectApiRuntime` (Anthropic, OpenAI, Venice AI, MiniMax OAuth/API, xAI, Gemini, OpenRouter, DeepSeek, Ollama/vLLM/Custom) plus single-owner `SubscriptionCliRuntime` (`claude` / `codex` CLI) with automatic quota fallback. |
| **3-tier sandboxed compute** | Start at **Tier 1 Headless** (0 MB browser RAM), escalate on demand to **Tier 2 Chromium CDP** (~300 MB container with live screencast & co-driving) or **Tier 3 Full X11 Desktop** (VNC), or plug in **E2B** cloud desktops. |
| **Honest consent & taint lattice** | Unified `PolicyBroker` with per-bot RBAC, 4-level provenance taint tracking, untruncated ApprovalCards, editable DraftCards, glob & Full Auto presets, and crash-safe durable `RunEngine` checkpoints. |
| **Cognitive memory & self-evolution** | Optional **Ali Memory** cortex over loopback HTTP (cached prefix briefs, temporal graph, Morning Digests, Attention Inbox ratification, skill evolution) with automatic embedded SQLite fallback. |
| **Voice & Executive Standup** | Two-way realtime voice, TTS preview, and dictation via **OpenAI Realtime API** or **xAI**, plus a one-click morning standup that triages approvals and memory drafts by voice. |
| **DVR, CDP skills & blueprints** | Scrubbable DVR turn replay & fork-from-step, CDP demonstration-to-skill compiler, out-of-band signed-POST notifications (VAPID Web Push, Telegram, Slack, Webhook), and secret-free `.bot.yaml` teammate blueprints. |

## How it fits together

```mermaid
flowchart LR
  UI["Web Workbench (React · Vite · Tailwind v4)<br/>Chat · Live Steer · Tasks & Inbox · Artifacts · CDP/VNC · Voice"] <-->|"HTTP · Delta SSE · WS"| CP["Control Plane (Node 22 · Hono · SQLite WAL + FTS5)<br/>AuthVault · RunEngine · PolicyBroker · Routines · Push"]
  CP --> RT["Agent Runtimes<br/>DirectApiRuntime · SubscriptionCliRuntime"]
  CP --> CMP["3-Tier Compute<br/>Headless · Docker CDP · Docker X11 · E2B"]
  CP --> MEM["Memory<br/>Ali Memory (Loopback HTTP) · SQLite Fallback"]
  CP --> EXT["Optional Integrations<br/>Composio Apps · OpenAI/xAI Voice · Web Push"]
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
npm run backup                             # online WAL-safe SQLite + key backup
```

See [deploy/DEPLOYMENT.md](deploy/DEPLOYMENT.md) for Tailscale HTTPS mobile access, Caddy reverse proxy, hardened `systemd` setup, and backup restoration.

## License & notices

Licensed under the [MIT License](LICENSE). Third-party attributions and licenses are documented in [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

All third-party product names, APIs, and trademarks referenced for interoperability belong to their respective owners and imply no affiliation or endorsement.

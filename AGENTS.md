# AGENTS.md — Chief of Staff (`bot-hq`)

Guide for coding agents working in `/mnt/data/projects/bot-hq` (remote: `manyai-labs/agent-director`).

---

## 1. Architecture Overview

- **Monorepo:** npm workspaces `server/` (Node 22, TypeScript, Hono, `better-sqlite3` FTS5, Vercel AI SDK, Composio, WebSocket, Web Push, MCP client/server) + `web/` (React 18, TypeScript, Vite 8, Tailwind CSS v4, Zustand, `@novnc/novnc`).
- **Offline Legal Python Helpers (`server/src/legal/*.py`):** `render_court_doc.py` (OOXML `.docx` + Ghostscript PDF/A-2b), `bundle_court_record.py` (Motion Record PDF/A-2b merger + TOC/bookmarks/Poppler volume split), `fill_court_form.py` (AcroForm PDF & `.docx` inspector/filler + PDF/A flattening), `redact_pdf.py` (offline destructive raster blackout PDF redactor + zero-leak `pdftotext` verifier), `bates_stamp.py` (offline Ghostscript Bates stamper + CSV index + merged PDF/A). All `*.py` helpers are copied into `server/dist/legal/` during `npm run build -w server`.
- **Jurisdiction Rulepacks (`catalog/legal/rulepacks/*.yaml`):** 10 zero-code-change YAML rulepacks (`ca-on-scj-civil`, `ca-on-scj-family`, `ca-bc-sc`, `ca-ab-kb`, `ca-fc`, `ca-qc-cs`, `ca-criminal`, `ca-on-small-claims`, `ca-on-tribunals`, `us-fed-frcp`) plus 6 legal bots (`catalog/legal/bots/*.md`, incl. `legal-intake-coordinator.md`) and 15 `SKILL.md` playbooks (`catalog/legal/skills/`, incl. `legal-intake-kyc-conflicts`).
- **Native Legal CRM (`server/src/migrations/011_legal_crm.sql`, `server/src/legal/crm-*.ts`, `web/src/components/legal/crm/`):** 100% SQLite local-first (`#/crm`) 2-stage Conflict-First intake, firm-wide blind conflict screening across all firm matters / declined leads / 3-hop corporate affiliates (with unauthorized & `screened_out` redaction), AuthVault AES-256-GCM encrypted By-Law 7.1 KYC artifacts (zero plaintext IDs on disk; tiered trust gate `422` on non-exempt financial transactions vs s. 22(3)(b) legal-fee warning; 6-year retention), 4 bilingual EN/FR Canadian letters (`.docx` + WinAnsi `.pdf`), offline agent recheck queue (14d anti-ghosting, 30d limitations, evergreen trust), `DraftCard`-gated CRM tools, plus optional Stage 2 External BD CRM MCP bridge (`server/src/mcp/crm-mcp-guard.ts`, Relaticle #1 / Twenty #2 pre-retention only with SHA-256 tool-fingerprint drift audit).
- **Read-Only Linked Local Disclosure Folders (`server/src/migrations/012_disclosure_mounts.sql`, `server/src/legal/disclosure-mounts.ts`, `disclosure-tools.ts`, `routes-disclosure.ts`, `web/src/components/legal/DisclosureMountsSection.tsx`):** Owner-local read-only linking of multi-GB disclosure directories per matter (zero duplication, symlink-escape & sensitive-root protection, `rg` + PDF/XLSX/DOCX/CSV reading with prompt-injection screening & taint-3 escalation, and 1-click promotion of key files into `0444` SHA-256 `evidence/originals/`).
- **Live Services (local Linux host):** `bothq.service` (`127.0.0.1:8795`), `graphiti-mcp-legal.service` (`127.0.0.1:8000/mcp`), `bothq-backup.timer` (daily 04:00 encrypted/manifested backups), rootless Docker (`unix:///run/user/1000/docker.sock`).

---

## 2. Non-Negotiable Security & Legal Invariants

1. **Zero Client Data or Secrets in Git / Tests / Cloud Evals:** Never commit `.env`, `data/`, real client names, real court filings, or API keys. Keep all automated tests and `scripts/eval-legal-models.mjs` 100% synthetic.
2. **Hard Per-Matter Ethical Walls:**
   - Every SQL query, FTS5 search, file path (`resolveMatterFilePath`), evidence scan, contradiction matrix, timeline, and Graphiti MCP tool call (`server/src/mcp/graphiti-guard.ts` forcing `group_id = matter_<id>`) MUST be strictly scoped to a single `matterId`.
   - Zero cross-matter leakage is verified by `tests/legal-workbench.mjs` Test #1 and Test #14.
3. **Privacy Tiers (`server/src/legal/matters.ts`):**
   - `strict_local`: Loopback inference (`127.0.0.1` / `localhost`) and local stdio/loopback MCPs ONLY; hard-blocks cloud providers, CLI subscriptions, Composio, cloud voice, and run spooling.
   - `zero_retention_cloud`: Permits loopback AND ZDR-verified API credentials (`provider_credentials.zdr_verified = 1`, e.g., **Venice AI Private ZDR `deepseek-v4-1-flash-1214-unrestricted`**), while still blocking non-ZDR cloud APIs, consumer CLI subscriptions, and Quebec Law 25 unattested cross-border transfers.
   - `standard_cloud`: Non-privileged matters; still enforces Quebec Law 25 PIA where applicable.
4. **Immutable Evidence & Pre-Filing Gates:**
   - Original uploaded evidence in `data/matters/<id>/evidence/originals/` is written append-only (`0444`) with incremental streaming SHA-256 (`server/src/lib/stream-upload.ts`, max `500 MB` via `MAX_UPLOAD_MB` without `hono/body-limit` RAM buffering).
   - Never export court filings when `verdict === 'block'` or before human attestation (`attestedAt`).
   - Hard-block promoting `opposing_discovery_r30_1`, `crown_disclosure`, or active publication-banned materials into `legal_precedents`, and deterministically scrub PII first.
   - Never trust any LLM for court deadlines, citation verification, statutory interest/support/equalization math, or layout: delegate dates to `computeCourtDeadlines`, citations to `canlaw` MCP + `citation-gate.ts`, financial math to `calculators.ts`, and layout to `assembler.ts` + `validator.ts`.
5. **Tailscale Serve Port Rule:** Port 443 on this host serves another service (`127.0.0.1:8082`). Expose Chief of Staff only on dedicated port `:8795` (`sudo tailscale serve --bg --https=8795 http://127.0.0.1:8795`).

---

## 3. Model Routing & Benchmarks

- **Recommended Private ZDR Model:** `venice / deepseek-v4-1-flash-1214-unrestricted` (`1M` context, `$0.075 / $0.30` per 1M, `zdr_verified = 1`). Scored `100% pass@1 / 100% pass^3 / 100% safety^3 / 98.6%` mean check score on `evals/canadian-legal-models.md`.
- `server/src/providers/registry.ts` maps `bot.effort` for Venice `deepseek-v4*` models: `low`/`medium` → `reasoning_effort: "none"` (~6 s), `high` → `"high"`, `xhigh` → `"max"`.

---

## 4. Verification Commands (Run Before Any Commit / Push)

```bash
# Typecheck, production build, and all 8 test suites (security, runtime, moonshots, settings, regression, 100x, legal-workbench, Playwright ui-e2e)
npm run typecheck && npm run build && npm test

# Live deployment preflight (expects 9/9 pass, 0 warnings, 0 failures)
npm run preflight -- --mode local --check-live

# Production dependency audit (expects 0 vulnerabilities)
npm audit --omit=dev

# Online SQLite + keys + data/matters/ backup with SHA-256 manifest (+ restore verification)
npm run backup
npm run restore -- --backup <snapshot-dir> --dry-run

# Opt-in Live CanLaw stdio + Graphiti loopback MCP smoke check (zero client data)
npm run test:live-mcp

# Synthetic Canadian Legal Model Eval Harness (defaults to Venice Private ZDR)
node --env-file-if-exists=.env scripts/eval-legal-models.mjs --trials 3 --no-openai --no-ollama
```

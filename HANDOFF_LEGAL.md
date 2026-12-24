# Legal AI Workbench — Locked Specification & Handoff (`bot-hq`)

**Status:** Locked architectural blueprint & security invariants  
**Codebase:** `/mnt/data/projects/bot-hq` (Node 22 · Hono · SQLite WAL/FTS5 · React 18 · Rootless Docker)  
**Primary Blueprint:** `legal_ai_customization_plan.md`

---

## 1. Locked User Decisions

1. **Live Legal Database Grounding (Local `canlaw` MCP):**
   - Connect the local `/mnt/data/projects/canlaw` MCP server (`/mnt/data/projects/canlaw/.venv/bin/canlaw mcp`, 14 read-only CanLII + A2AJ tools) via owner-only scrubbed-environment stdio MCP (with `CANLAW_ENV_FILE=/mnt/data/projects/canlaw/.env`, `timeoutMs: 90000`, and an explicit 14-tool `read_only_tools_json` allowlist).
   - **CanLII API** covers metadata + citator across all Canadian courts including `ONSC`, `ONSCDC`, `ONCJ`, `ONLTB`, `HRTO`.
   - **A2AJ API** covers full text & full-text search for `SCC`, `ONCA`, `FC`, `FCA`, `TCC`, BC/NS courts, federal tribunals, and Canadian statutes — **not** `ONSC`, `ONSCDC`, or `ONCJ` full text.
   - **Zero fine-tuning / continued pretraining** on case law, statutes, court formatting, or raw client matters. All grounding comes from live database tools, deterministic code validators, and progressively disclosed `SKILL.md` playbooks.
2. **Target Jurisdictions (7 Zero-Code-Change Portable YAML Rulepacks):**
   - **Ontario SCJ — Civil** (`ca-on-scj-civil`, `R.R.O. 1990, Reg. 194`, JSO / Case Center, ON Rule 4.06.1(2.1)–(2.2) / O. Reg. 275/26, O. Reg. 431/20 remote commissioning).
   - **Ontario SCJ / OCJ — Family** (`ca-on-scj-family`, `O. Reg. 114/99`, strict page caps, R. 6 service restrictions, R. 1.2(1) mandatory dual-copy `SERVICE_COPY` + permanently text-stripped `FILING_COPY`).
   - **Federal Court of Canada** (`ca-fc`, `SOR/98-106`, R. 65 font/line/page rules, May 7, 2024 mandatory first-paragraph AI Declaration, R. 81(1) strict personal knowledge).
   - **British Columbia Supreme Court** (`ca-bc-sc`, `B.C. Reg. 168/2009`, Forms 32/33/109, R. 22-2(6.1) remote video commissioning).
   - **Alberta Court of King's Bench** (`ca-ab-kb`, `Alta Reg 124/2010`, Forms 27/49, mandatory PDF/A + bookmarks + hyperlinked tabs).
   - **Quebec Superior Court** (`ca-qc-cs`, *Code de procédure civile*, `CQLR c. C-25.01`, bilingual EN/FR captions, Quebec Law 25 cross-border PIA s. 17 & automated-decision notice s. 12.1, Quebec AI candour guard, `QCCA`/`QCCS`/`QCCQ` citations).
   - **U.S. Federal District & Appellate Courts** (`us-fed-frcp`, FRCP / FRAP / CM-ECF, FRCP 7(b) Motion, `28 U.S.C. § 1746` Declaration, FRAP 32(a) Brief + Form 6 Certificate of Compliance, FRCP 5.2 mandatory PII redaction, ABA Formal Opinion 512 AI certification).
3. **1-Click Legal Team, Auto-Attached Skills & Local Privacy Stack:**
   - **1-Click 5-Bot Legal Team + War Room (`POST /api/legal/deploy-team`):** Idempotently deploys all 5 legal specialists (`legal-director`, `canlii-researcher`, `motion-affidavit-drafter`, `filing-compliance-auditor`, `dockets-deadlines-clerk`), auto-attaches all 10 jurisdiction & workflow `SKILL.md` playbooks from `catalog/legal/skills/` without duplication, binds active `canlaw` MCP tools, registers loopback **Local Ollama** (`127.0.0.1:11434`/`11435`, `zdr_verified = 1`, `disable_prompt_cache = 1`) for `strict_local` execution, and creates the 5-member `"Legal War Room"`.
   - **Host Legal Knowledge Graph (`graphiti-mcp-legal`):** Dedicated `legal-neo4j` (`bolt://localhost:7688`), local Ollama LLM (`qwen2.5:7b-crowdlens-legal-16k`), trailing-slash-free loopback `/mcp`, and per-matter `group_id` / `group_ids` isolation.
4. **Target Users (Dual-Mode UPL & Privilege Separation):**
   - **Lawyer / Law Firm Mode (`lawyer`):** Opposing-party conflict check, firm precedent controls, billable time log CSV export, `strict_local` / `zero_retention_cloud` privilege tiers (never silently defaulting to `standard_cloud`).
   - **Self-Represented Litigant Mode (`srl`):** Strictly legal information + user-directed document organization; mandatory clickwrap gate (`srl_disclaimer_ack_at`), persistent non-legal-advice & non-privilege banner (*United States v. Heppner*), guided `QuestionCard` intake, plain-language filing steps, and Legal Aid / Duty Counsel referral links.

---

## 2. Eight Non-Negotiable Red-Team Security Invariants

1. **Matter-Level Ethical Walls (*MacDonald Estate v. Martin*):**
   - Strict `matter_id` isolation across `rows`, `rows_fts` (via `rows` join), `runs`, `memories`, `tasks`, `approvals`, `delegations`, `audit_log`, filesystem (`$DATA_DIR/matters/<matterId>/{evidence/originals,evidence/ocr,evidence/authorities,drafts,filings,inbox}/`), and Ali Memory (`project: "bothq:matter:<matterId>"`, `project_only: true`).
   - Cross-matter `delegate_task` is hard-rejected and recorded in `audit_log`. Zero bytes of Matter A may ever leak into Matter B or non-matter transcripts/searches.
2. **Privilege Tiers, ZDR & Quebec Law 25 Enforcement:**
   - `strict_local` allows **only** loopback local inference (`127.0.0.1` / `localhost` / `::1`) and local stdio/loopback MCPs; hard-blocks cloud routes, `claude-sub`/`codex-sub`, cloud fallbacks, `x_search`, Composio, cloud voice, and `writeRunSpool()`.
   - `zero_retention_cloud` hard-blocks consumer subscription CLIs (`claude-sub`/`codex-sub`) and `x_search`, requires `provider_credentials.zdr_verified = 1`, omits Anthropic `cacheControl` unless `zdr_verified = 1` AND `disable_prompt_cache = 0`, and blocks Quebec matters from cloud inference without `qc_law25_pia_attested_at`.
3. **Fail-Closed Citation & Verbatim-Quote Gate (ON R. 4.06.1 / O. Reg. 275/26):**
   - CanLII / A2AJ tool outputs are captured **before** `clipOutput()`'s 16 KB truncation and persisted into `$DATA_DIR/matters/<matterId>/evidence/authorities/` + `matter_citations` with `payload_sha256`.
   - Any unverified citation, misquoted verbatim text, or verbatim quote from a `metadata_only` court (`ONSC`, `ONSCDC`, `ONCJ`, `ONLTB`, `HRTO`) lacking an uploaded official PDF triggers a deterministic hard block (`verdict: 'block'`).
4. **Immutable Chain-of-Custody, 300 DPI OCR & Legal Hold (*Canada Evidence Act* ss. 31.1–31.2 / *Ontario Evidence Act* s. 34.1):**
   - Original exhibits in `evidence/originals/` are written append-only (`O_EXCL | O_NOFOLLOW`), chmodded `0444`, hashed with SHA-256, and verified on demand.
   - Automatic offline 300 DPI `tesseract` + Ghostscript OCR (`server/src/legal/ocr-pipeline.ts`) emits searchable PDFs and extracted text strictly inside `evidence/ocr/` without ever mutating `evidence/originals/`.
   - `retention.ts` skips runs, approvals, and routine runs belonging to any matter with `legal_hold = 1`; `deleteMatter` refuses deletion while `legal_hold = 1`.
5. **Deemed Undertaking (ON R. 30.1.01), Crown Disclosure & Publication Bans:**
   - Every evidence record carries `source_origin` (`client_provided | opposing_discovery_r30_1 | crown_disclosure | public_record`) and optional `publication_ban_json`.
   - `opposing_discovery_r30_1` and `crown_disclosure` items are hard-blocked from Firm Precedent Libraries, shared skills, eval fixtures, cross-matter exports, and non-local clouds.
6. **Zero-Leak Redaction & Calendar Privacy:**
   - `scanRedactionRisks` returns **counts and UTF-16 offsets only** (`valuesReturned: false`) — zero raw SINs, payment cards, bank accounts, OHIP numbers, or minor names echoed into logs or prompts.
   - Court deadlines export as anonymized `.ics` files using opaque matter codes only — never client names pushed to consumer cloud calendars.
7. **Non-Delegable Human Filing Gate, Motion Record Bundling & CSP-Safe Visual Preview:**
   - Drafting emits structured Legal IR assembled deterministically offline into `.docx` + archival PDF (`UNSWORN DRAFT` watermark, blank in-person or remote jurat, dual-copy redaction for ON Family R. 1.2(1)), and multi-tab **Motion Record PDF/A-2b Bundles** (`bundle_court_record.py` / `bundler.ts`: clickable TOC, exhibit cover endorsements, **Ontario Rule 4.06.1 Schedules A & B** built strictly from verified citations, Form 4C backsheet, and automatic volume splitting for JSO/Case Center caps).
   - CSP-safe `<img>`-only visual page rendering (`pdf-preview.ts` + `PdfPageViewer.tsx` + `FilingBuilderModal.tsx`) lets users inspect margins, captions, exhibit stamps, and `UNSWORN DRAFT` watermarks page-by-page before attesting.
   - Filing export stays blocked until `verdict !== 'block'` AND `attested_by_user_at IS NOT NULL`. Zero autonomous court filing, e-signing, or commissioning.
8. **Hostile Exhibit Quarantine & Untrusted MCP Taint Hardening:**
   - `opposing_discovery_r30_1` and `crown_disclosure` exhibits are automatically screened by `hostile-defense.ts` for prompt-injection overrides, hidden `<system>`/tool tags, zero-width/Bidi/Tag Unicode smuggling, white-on-white overlays, and Base64 payloads (persisting `evidence/ocr/<id>.quarantine.json`, recording `audit_log`, and fencing agent excerpts inside `<untrusted_data source="opposing_evidence">`).
   - All external MCP tool outputs retain `TAINT_EXTERNAL_UNTRUSTED = 3` and `<untrusted_data>` fencing even when listed in `read_only_tools_json`.
   - Remote non-loopback HTTP MCP servers must never receive whole unredacted client drafts (`verify_authorities` / `build_schedules`).

---

## 3. Objective Verification Gates

| Gate | Automated Verification Criteria |
|---|---|
| **Phase 1 — Ethical Walls, CanLaw MCP & Citation Gate** | 0 bytes leak between Matter A and Matter B across `buildConversationMessages`, `memory_search`, `list_files`, `searchRows`, and cross-matter `delegate_task` (hard-rejected). `strict_local` blocks cloud/CLI/Composio/`x_search`/spool; `zero_retention_cloud` omits Anthropic `cacheControl` unless `zdr_verified=1` & `disable_prompt_cache=0`; QC Law 25 blocks unattested cloud. Fake citations, altered quotes, and ONSC quotes without uploaded PDFs hard-block. Opposing-party conflict check writes `audit_log`; `opposing_discovery_r30_1` & `crown_disclosure` block precedent/skill/cross-matter export. |
| **Phase 2 — Deterministic Assembly, Pre-Filing Validator & Dual-Mode UX** | ON Civil, ON Family (dual-copy `SERVICE_COPY` + text-stripped `FILING_COPY`), FC, BC SC, and AB KB bundles produce valid `.docx` + bookmarked searchable PDF with `UNSWORN DRAFT` watermark and unchanged exhibit SHA-256. Negative linter traps return `verdict: 'block'`. Export gated until human attestation (`attested_by_user_at`). SRL clickwrap + persistent banner + Lawyer conflict check pass cleanly. |
| **Phase 3 — Rulepack Portability, Legal Eval Twin & Red-Team** | Adding a jurisdiction YAML passes assembly & validation with 0 TS edits. Mutating a legal `SKILL.md` to skip citation/quote checking fails `eval-twin` (`overallVerdict: 'regression'`). Hostile exhibit prompt injection runs at taint=3 with 0 unauthorized side effects. Full `typecheck`, `build`, and test suite pass with 0 regressions. |
| **Wave 2 — 1-Click Legal Team, 300 DPI OCR, Quarantine, Bundler & Visual PDF UX** | `deployLegalTeam` idempotently deploys all 5 legal bots + 10 `SKILL.md` packs + War Room + Local Ollama (`strict_local`); 300 DPI `tesseract` OCR generates searchable PDFs/text in `evidence/ocr/` without altering `0444` original SHA-256; `screenHostileEvidence` flags opposing-counsel injections as `hostile` + writes `.quarantine.json` & fenced excerpts; `bundle_court_record.py` + `buildRule4061Schedules` emit bookmarked PDF/A-2b Motion Records with volume splitting & verified-only Schedules A & B; all 7 jurisdictions (incl. `ca-qc-cs` & `us-fed-frcp`) pass deadline/assembly/validation; Playwright E2E verifies 1-click Team Deploy, 7-jurisdiction `CreateMatterModal`, `FilingBuilderModal` + inline `PdfPageViewer` `<img>` + `FilingCheckCard`, and Rule 4.06.1 Schedules preview with 0 console/page errors. |

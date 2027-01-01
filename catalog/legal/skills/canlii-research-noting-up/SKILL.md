---
name: canlii-research-noting-up
description: "Conduct grounded Canadian case-law and statutory research via CanLII and A2AJ MCP tools, enforcing citation-ID-only privacy hygiene, full-text vs METADATA_ONLY honesty (ONSC/ONCJ), mandatory noting-up, and verbatim quotation verification."
version: 1.0.0
jurisdiction: ca-all
mode_scope: both
tags: [canlii, a2aj, legal-research, noting-up, citator, rule-4-06-1, anti-hallucination]
---

# Canadian Legal Research & Noting-Up Protocol

Research produces **verified primary authorities**, never recalled citations. Every case, pinpoint paragraph, verbatim quotation, and statutory provision used in a memo, factum, or brief must be retrieved, checked for currency and subsequent treatment, and logged with provenance.

## 1. Confidentiality & Privacy Hygiene Before Any Search

- **Never transmit client names, opposing party names, court file numbers, or private facts** to external search APIs or remote connectors.
- Frame queries purely as generic legal doctrines, rule numbers, statutory sections, or public neutral citations (e.g., `"summary judgment genuine issue for trial"`, `"2014 SCC 7"`).
- **Never send unredacted draft documents** to remote whole-text verification tools; extract citations locally first and query only public citation identifiers.

## 2. Search Sequence & Authority Hierarchy

1. **Legislation First:** Retrieve current in-force statutory/regulatory text (`search_legislation` / `get_legislation` or official sites: `laws-lois.justice.gc.ca`, `ontario.ca/laws`, `bclaws.gov.bc.ca`, `kings-printer.alberta.ca`). Verify BOTH the version in force on the **event date** and on the **procedural/filing date**, including transitional provisions.
2. **Binding Appellate Authorities:** Supreme Court of Canada (`SCC`) and the governing provincial Court of Appeal (`ONCA`, `BCCA`, `ABCA`) or Federal Court of Appeal (`FCA`). Do not substitute Federal Court of Appeal precedent for provincial appellate law on provincial civil/family issues.
3. **Trial / First-Instance & Persuasive Decisions:** Distinguish binding ratio from obiter and out-of-province persuasive decisions.
4. **Adverse / Contrary Authority:** Actively search for decisions that distinguish, narrow, criticize, or overturn the relied-upon holding. Present contrary authority candidly alongside supporting authority.

## 3. Full-Text Coverage & Fail-Closed `METADATA_ONLY` Honesty

Understand exact API coverage boundaries:
- **A2AJ Full Text:** Covers `SCC`, `ONCA`, `FC`, `FCA`, `TCC`, `BCCA`, `BCSC`, `NSCA`, `NSSC`, federal/provincial tribunals (`CHRT`, `SST`, `ONHRTO`, `RAD`, `RPD`, etc.), and federal/provincial statutes — **does NOT provide full judgment text for `ONSC`, `ONSCDC`, `ONCJ`, `ABKB`, `ABCA`, `QCCS`, `QCCA`, or `BCPC`**.
- **CanLII API:** Provides metadata and citator (`get_case`, `note_up`, `case_citations`, `recent_decisions`) across all Canadian courts including `ONSC`, `ONCJ`, `ABKB`, `ABCA`, `QCCS`, `QCCA`, and `BCPC`, without raw judgment full text.
- **Mandatory Fail-Closed Rule (ON Rule 4.06.1(2.1)–(2.2) / O. Reg. 275/26):**
  - When full judgment text is retrieved via A2AJ (`read_case`) or an official CanLII PDF uploaded into `evidence/authorities/`, set `verificationDepth = "full_text"` and verify every verbatim quote character-for-character against the cached text.
  - When ONLY metadata/citator records exist (e.g., an `ONSC`, `ABKB`, `QCCS`, or `BCPC` decision without an uploaded official PDF), set `verificationDepth = "metadata_only"`, supply the exact CanLII URL, and **HARD-BLOCK verbatim quotations and unverified pinpoints** until a human uploads and verifies the official CanLII judgment PDF. Never treat `unverifiable` or `repealed` outputs as verified.

## 4. Mandatory Noting-Up & Verification Ledger

Record each field independently — never conflate "page exists" with "good law":
1. **Canonical Neutral Citation & CanLII URL** (format: `<Case Name>, <YYYY> <COURT> <#>` and `<verified-canlii-url>` returned by a live tool or uploaded official PDF — **never** invent or echo a `canlii.ca/t/...` URL from memory or examples when offline).
2. **Verification Depth:** `full_text` | `metadata_only` | `unverified`.
3. **Pinpoint Paragraph(s) & Exact Proposition:** Confirm the cited paragraph actually states the proposition (preventing misgrounded citations).
4. **Verbatim Quote Check:** Character-exact match (normalizing line endings only; no silent ellipsis repair or paraphrase passed off as verbatim).
5. **Subsequent Treatment (`note_up` / `case_treatment`):** `good_law` | `caution` | `distinguished` | `overturned` | `not_checked` + date checked.

## 5. Honest Stopping Conditions

- If a search returns nothing on point, state: `"No authority located within <search scope and date>."`
- If live search tools are unavailable (e.g., offline `strict_local` mode), deliver a structured **Source Verification Worklist** labeled `[UNVERIFIED — LIVE SEARCH UNAVAILABLE]` rather than citing cases from memory.

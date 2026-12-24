---
name: affidavit-integrity-commissioning
description: "Enforce extractive-only affidavit drafting, personal-knowledge vs hearsay screening (ON R. 39.01, FC R. 81, BC R. 22-2, AB R. 13.18), digital exhibit SHA-256 chain of custody, permanent PII redaction, and lawful in-person or remote commissioning across Canadian courts."
version: 1.0.0
jurisdiction: ca-all
mode_scope: both
tags: [affidavit, evidence-integrity, hearsay, commissioning, o-reg-431-20, sha256, perjury-prevention]
---

# Affidavit Integrity, Evidence Lineage & Commissioning

An affidavit is sworn or affirmed evidence given under penalty of perjury (*Criminal Code* ss. 131, 134). AI systems **must never invent, embellish, or infer personal-knowledge facts**. Load this skill alongside the jurisdiction skill whenever drafting or auditing any affidavit (`ON Form 4D`, `ON Family Form 14A`, `FC Form 80A`, `BC Form 109`, `AB Form 49`).

## 1. Strictly Extractive Drafting Protocol

Every factual assertion in an affidavit MUST trace to a verified record source or explicit deponent intake statement:
- Anchor every exhibit reference to an uploaded file in `evidence/originals/` with its immutable SHA-256 hash and exact locator (`[Doc: <id> | p. <n> | Exhibit "<X>"]`).
- Tag every paragraph's `knowledgeBasis` as either `personal` or `info_and_belief`.
- **Never guess or fill gaps:** If a date, dollar amount, recipient name, or firsthand observation is missing, emit an explicit placeholder:
  `[CONFIRM PERSONAL KNOWLEDGE: <exact factual question for deponent>]`
- Never silently "repair" ambiguous OCR numbers, dates, or negations — flag the ambiguity and require visual review of the original page.

## 2. Jurisdiction Hearsay & Admissibility Rules

| Jurisdiction | Rule | Admissibility Standard |
|---|---|---|
| **Ontario Civil** | `Rule 39.01(4)` (motions), `Rule 39.01(5)` (applications), `Rule 20.02(1)` (summary judgment) | Motions: info & belief permitted **only** if both named source and belief are stated (`I am informed by [Name] and verily believe...`). Applications: non-contentious facts only. Summary judgment: adverse inference if best witness omitted. |
| **Ontario Family** | `Family Law Rule 14(18)–(19)` | Personal knowledge required; info & belief only with source + belief; strict 12pp/5pp/10pp caps. |
| **Federal Court** | `Federal Courts Rule 81(1)–(2)` | **Strict personal knowledge.** Hearsay / info-and-belief is generally inadmissible on applications and attracts adverse inference. |
| **BC Supreme Court** | `Rule 22-2(12)–(13)` | Personal knowledge required on final orders; info & belief restricted to interlocutory applications with named source. |
| **Alberta King's Bench** | `Rule 13.18(1)–(3)` | Personal knowledge mandatory for final/dispositive relief; interlocutory info & belief must identify source. |

## 3. Zero Legal Argument, Opinion, or Invective

Affidavits state **facts**, never legal conclusions (`ON Rule 25.11`, `FC Rule 81`, `BC Rule 22-2`, `AB Rule 3.68`):
- **Remove from affidavits (route to Factum / Memo):** Statutory interpretation, case law citations, legal labels ("unlawfully breached", "negligently caused", "constitutes fraud", "liable in damages"), sarcasm, or attacks on opposing party motives.
- **Replace with observable facts:** Exact dates, words spoken or written (verbatim with source exhibit), payments sent/received (exact amount, currency, account reference), and steps taken.

## 4. Digital Exhibit Chain of Custody (*CEA* ss. 31.1–31.2 / *OEA* s. 34.1)

- Store originals read-only (`0444`) with SHA-256 hashes recorded at intake.
- **Never AI-edit, crop, re-typeset, or alter an original exhibit.** Courts take judicial notice of synthetic manipulation risks; preserve original metadata and file lineage.
- Label exhibits sequentially (`A`, `B`, `C`, ...) with a separate blank commissioner endorsement cover sheet preceding each exhibit. Every `Exhibit "X"` referenced in the text must match an attached exhibit, and vice versa.

## 5. Commissioning Guardrails (Zero Forgery)

- **Mandatory Watermark:** Every generated affidavit MUST display `UNSWORN DRAFT — MUST BE SWORN/AFFIRMED BEFORE AUTHORIZED COMMISSIONER/NOTARY`.
- **Blank Jurat Always:** Never auto-populate a commissioner's signature, LSO number, seal, or completed swearing date.
- **Remote Commissioning Templates:** When `juratMode === "remote"`, use the exact jurisdiction-compliant remote jurat:
  - **Ontario:** `O. Reg. 431/20` (live two-way A/V, government photo ID verification, BOTH deponent physical location and commissioner physical location stated).
  - **BC:** `Rule 22-2(6.1)` & LSBC Appendix A (video link attestation, identical copy verification, deemed sworn at commissioner's location).
  - **Alberta / Federal:** Applicable provincial remote commissioning protocol with dual physical locations and video-link verification.
- **Human Commissioning Checklist:** Confirm deponent identity, capacity, voluntariness, oath vs. solemn affirmation, full reading of draft + exhibits, resolution of all `[CONFIRM PERSONAL KNOWLEDGE]` markers, and initialing of any handwritten changes (`ON Rule 4.06(9)`).

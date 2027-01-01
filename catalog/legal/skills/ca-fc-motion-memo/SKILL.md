---
name: ca-fc-motion-memo
description: "Draft and audit Federal Court of Canada motion records (Form 359), affidavits (Form 80A), proof of service (Form 146A), and Memoranda of Fact and Law under SOR/98-106, enforcing Rule 65 fonts/30-line cap, Rule 70(4) 30pp cap, Rule 81(1) strict personal knowledge, and mandatory Paragraph 1 AI Declaration."
version: 1.0.0
jurisdiction: ca-fc
mode_scope: both
tags: [federal-court, sor-98-106, form-66, form-80a, form-359, rule-65, rule-81, ai-declaration]
---

# Federal Court of Canada — Motions & Memoranda (`ca-fc`)

Use this playbook for oral motions (`Rule 364`), motions in writing (`Rule 369`), affidavits (`Rule 80–81`), and Memoranda of Fact and Law (`Rule 70`) in the Federal Court of Canada under the *Federal Courts Rules* (`SOR/98-106`) and the *Amended Consolidated General Practice Guidelines*.

## 1. Mandatory First-Paragraph AI Declaration (May 7, 2024 Notice / Guidelines §17)

Whenever generative AI is used to prepare or generate content in a document filed with the Federal Court (excluding mere spellcheck, formatting, or grammar checks; excluding Certified Tribunal Records and Rule 52.2 expert reports), the document **MUST include an explicit Declaration in the VERY FIRST PARAGRAPH**:

> *"Artificial intelligence (AI) was used to generate content in this document. All AI-generated content, legal authorities, and quotations have been verified by a human against reliable legal databases and primary sources in accordance with the Federal Court's Notice to the Parties and the Profession (May 7, 2024)."*

The Federal Court expressly affirms there is **no adverse inference** from transparent disclosure, but non-disclosure or unverified citations invite severe judicial sanctions.

## 2. Strict Rule 65 Typography & Layout (Top Clerk Rejection Trap)

| Element | Strict Federal Court Rule 65 Requirement |
|---|---|
| Allowed Fonts | **Times New Roman, Arial, or Tahoma ONLY** — default **Calibri is FORBIDDEN** and fails compliance |
| Font Size | **≥ 12 point** throughout body text |
| Line Count | **≤ 30 lines per page** (excluding headings; double-spaced) |
| Margins | **Top/Bottom ≥ 2.5 cm (25 mm); Left/Right ≥ 3.5 cm (35 mm)** |
| Originating Party Names | Originating document party family/corporate names in **BOLD CAPS** (`Rule 66`) |
| Memo Length Cap | **≤ 30 pages** for Memorandum of Fact and Law (`Rule 70(4)`) |

## 3. Core Forms & Affidavit Rule 81(1) Strict Personal Knowledge

- **Form 66:** General Heading (`Rule 66`).
- **Form 359:** Notice of Motion (`Rule 359`).
- **Form 80A:** Affidavit (`Rule 80`; use Forms `80B`/`80C` where an interpreter is required).
- **Form 146A / 146B:** Affidavit of Service / Solicitor's Certificate of Service (`Rule 146`).
- **Personal Knowledge vs. Interlocutory Motions (`Rule 81(1)`):** Federal Court affidavits MUST be confined to facts within the **personal knowledge** of the deponent on applications (including judicial reviews), summary judgment/trial motions, and final dispositions. On ordinary interlocutory motions only, statements on information and belief may be included with named grounds, though `Rule 81(2)` permits an adverse inference if a firsthand witness was available. Flag any unattributed hearsay or hearsay on an application as a blocking defect.

## 4. E-Filing Portal & Deadlines

- **Portal Requirements:** Unlocked PDF only, **≤ 100 MB** per upload (~500 pages; split into Volumes if larger), searchable OCR text on every page, **Level-1 bookmarks at every tab and exhibit**, hyperlinked TOC, and hyperlinked CanLII / neutral citations (`YYYY FC #`, `YYYY FCA #`, `YYYY SCC #`).
- **Oral & Written Motions (`Rules 364, 365, 369`):** Oral motion moving record ≥ **3 days** before hearing (`R. 364(3)`); oral responding record by 2:00 p.m. **2 days** before hearing (`R. 365(1)(a)`). Written motions (`R. 369`): responding record within **10 days** of service (`R. 369(2)`); reply within **4 days** (`R. 369(3)`).
- **Rule 6 Time Computation:** Under `Rule 6(2)`, periods `< 7 days` exclude Saturdays, Sundays, and holidays. Under **Seasonal Recess (`Rule 6(3)`)**, December 21 through January 7 is excluded from computation of time — always use `compute_court_deadline` when timelines cross December/January.
- **Human Verification Gate:** Every authority must be verified via `canlaw` MCP (`read_case` + `case_treatment`) and attested by a human before filing.

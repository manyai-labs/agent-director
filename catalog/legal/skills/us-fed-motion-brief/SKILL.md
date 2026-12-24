---
name: us-fed-motion-brief
description: "Draft and audit US Federal District and Appellate motions (FRCP 7(b)), Memoranda of Law (FRAP 32(a) & FRAP Form 6), Declarations under penalty of perjury (28 U.S.C. § 1746), FRCP 5.2 privacy redactions, CM/ECF PDF/A compliance, and ABA Formal Opinion 512 / Rule 11(b) citation verification."
version: 1.0.0
jurisdiction: us-fed-frcp
mode_scope: both
tags: [us-federal, frcp, frap, cm-ecf, frcp-5-2, 28-usc-1746, aba-512, motion, brief]
---

# US Federal District & Appellate Courts — Motions, Briefs & Declarations (`us-fed-frcp`)

Use this playbook for civil motions, memoranda of law, appellate briefs, and supporting declarations in United States District Courts and Courts of Appeals governed by the *Federal Rules of Civil Procedure* (`FRCP`), *Federal Rules of Appellate Procedure* (`FRAP`), Local Civil Rules, and CM/ECF NextGen technical standards.

**Role & Scope Guardrail:** In SRL (*pro se*) Mode, provide procedural information and user-directed document organization only — never legal advice or outcome predictions. All filings require human review, independent authority verification, manual execution, and manual CM/ECF filing.

## 1. Core Federal Filing Components

- **Caption (`FRCP 10(a)`):** District court title (`UNITED STATES DISTRICT COURT FOR THE [DISTRICT]`), full party names, Civil Action / Docket No., assigned Judge/Magistrate Judge, and exact pleading title.
- **Notice of Motion & Motion (`FRCP 7(b)(1)`):** State with particularity the grounds for seeking the order and the exact relief sought; attach a Proposed Order where required by Local Rules; confirm mandatory pre-motion meet-and-confer conferral certificate.
- **Memorandum of Law / Appellate Brief (`FRCP 7(b)`, `FRAP 28`, `FRAP 32(a)`):**
  - Table of Contents and Table of Authorities (alphabetical cases, statutes, rules, with pinpoint page references).
  - Preliminary Statement, Statement of Facts (strictly anchored to declarations/exhibits), Argument (governing federal standard + binding circuit/Supreme Court precedent first + candid discussion of adverse authority), Conclusion, and Signature Block (`FRCP 11(a)`).
  - **Certificate of Compliance (`FRAP Form 6` / `FRAP 32(g)`):** Mandatory whenever relying on word-count limits (principal appellate brief ≤ **13,000 words**; reply ≤ **6,500 words**; appellate motion under `FRAP 27(d)(2)` ≤ **5,200 words**).
- **Declaration Under Penalty of Perjury (`28 U.S.C. § 1746` & `FRCP 56(c)(4)`):**
  - Strictly limited to admissible facts within the declarant's **personal knowledge** (no hearsay under FRE 802, no legal argument).
  - Uses exact statutory language (`"I declare under penalty of perjury under the laws of the United States of America that the foregoing is true and correct. Executed on [date]."` — no notary required). Always preserve `UNSWORN DRAFT` watermark and blank signature/date lines until personal execution!
- **Certificate of Service (`FRCP 5(d)(1)(B)`):** Required when serving any party outside CM/ECF automatic electronic notice.

## 2. Typography, Margins & Length Limits (`FRAP 32(a)` & Local Rules)

| Requirement | District Court (Typical Local Rules) | Court of Appeals (`FRAP 32(a)`) |
|---|---|---|
| Paper & Margins | Letter (`8.5 × 11 in`), **1-inch (25.4 mm)** all sides | Letter (`8.5 × 11 in`), **1-inch (25.4 mm)** all sides |
| Font & Size | Proportional serif/sans **≥ 12 pt** (check Local Rules) | Proportional serif **≥ 14 pt** (`FRAP 32(a)(5)`) |
| Spacing | **Double-spaced** (block quotes & footnotes single-spaced) | **Double-spaced** (headings/block quotes single-spaced) |
| Length Cap | **25 pages** standard (check presiding judge's rules) | **30 pages** or **13,000 words** + `FRAP Form 6` |

## 3. Mandatory Privacy Redaction (`FRCP 5.2(a)` & `FRAP 25(a)(5)`)

Before ANY CM/ECF upload, permanently strip sensitive identifiers from PDF and DOCX text streams — **never draw black rectangles over selectable text**:
1. **Social Security Number / Taxpayer ID (TIN):** Include **ONLY the last 4 digits** (`XXX-XX-1234`).
2. **Date of Birth:** Include **ONLY the year** (`1984`, NEVER full month and day).
3. **Minor's Name:** Include **ONLY the minor's initials** (`A.B.`, NEVER full name).
4. **Financial Account Numbers:** Include **ONLY the last 4 digits** (`XXXX-5678`).

## 4. Citation Verification, Rule 11(b) & ABA Formal Opinion 512

- **Standard US Citation Formats (Bluebook 21st ed.):** `U.S.`, `S. Ct.`, `L. Ed. 2d`, `F.3d`, `F.4th`, `F. Supp. 3d`, `F. App'x`, `U.S.C.`, `C.F.R.`.
- **Zero-Tolerance Hallucination Rule (`FRCP 11(b)` & *Mata v. Avianca, Inc.*, 678 F. Supp. 3d 443 (S.D.N.Y. 2023)):**
  - Every case citation, holding, pinpoint page, and verbatim quotation MUST be verified by a human against official reporters or trusted primary sources (e.g., CourtListener / Free Law Project, govinfo.gov, official court slip opinions, Westlaw/Lexis) AND checked for subsequent negative treatment before filing.
  - **ABA Formal Opinion 512 (July 29, 2024):** Lawyers owe non-delegable duties of competence (Model Rule 1.1), confidentiality (Model Rule 1.6 — verify zero-data-retention or local inference before uploading client secrets), candour to the tribunal (Model Rule 3.3), and supervisory review (Model Rules 5.1/5.3).
  - **Judge & Circuit Standing Orders:** Always check the presiding judge's individual practices and circuit standing orders for mandatory Generative AI disclosure or verification certificates before filing.

## 5. CM/ECF Technical Standards & Federal Deadlines (`FRCP 6(a)`)

- **CM/ECF NextGen PDF Requirements:** Archival **PDF/A-2b**, ≥ 300 DPI searchable OCR text on every page, embedded fonts, zero encryption/passwords/JavaScript/XFA/unflattened form fields, Level-1 bookmarks for TOC/Sections/Exhibits, and **≤ 35 MB per file** (auto-split large records into labeled `Volume_1_of_N.pdf` bundles with per-volume TOC & bookmarks).
- **Federal Time Computation (`FRCP 6(a)` & `FRAP 26(a)`):** Count every calendar day; if the last day falls on a Saturday, Sunday, or legal holiday, the deadline extends to the next court business day. Note that `FRCP 6(d)`'s 3-day extension does **NOT** apply to CM/ECF electronic service.
- **US Federal Holidays (`FRCP 6(a)(6)`):** New Year's Day (Jan 1), Martin Luther King, Jr. Day (3rd Mon Jan), Washington's Birthday (3rd Mon Feb), Memorial Day (last Mon May), **Juneteenth (June 19)**, Independence Day (July 4), Labor Day (1st Mon Sep), Columbus Day (2nd Mon Oct), Veterans Day (Nov 11), Thanksgiving Day (4th Thu Nov), Christmas Day (Dec 25), plus state holidays declared by the state where the district court sits.

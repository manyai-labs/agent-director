---
name: ca-on-family-motion
description: "Draft and audit Ontario Family Court motions (Forms 14, 14A, 14B, 14C, 6B) under O. Reg. 114/99, enforcing strict 12pp/5pp/10pp page caps, Rule 6 service restrictions, and Rule 1.2(1) mandatory dual-copy permanent PII redaction."
version: 1.0.0
jurisdiction: ca-on-scj-family
mode_scope: both
tags: [ontario, family, form-14, form-14a, form-14c, form-6b, rule-1-2, dual-copy-redaction]
---

# Ontario Family Court — Motions & Affidavits (`ca-on-scj-family`)

Use this playbook for family law motions in the Ontario Superior Court of Justice / Family Court or Ontario Court of Justice governed by the *Family Law Rules* (`O. Reg. 114/99`) and the *Consolidated Provincial Practice Direction for Family Proceedings*.

**Privacy Tier Mandate:** Family matters frequently involve minors, financial statements, and sensitive personal allegations. Default to `strict_local` compute whenever available and treat all child/financial identifiers as high-sensitivity PII.

## 1. Mandatory Official Forms

- **Form 14:** Notice of Motion (regular opposed or contested temporary relief).
- **Form 14A:** Affidavit (General) — primary factual evidence supporting or responding to a motion.
- **Form 14B:** Motion Form — procedural, uncomplicated, or consent orders (often decided in writing without attendance).
- **Form 14C:** Confirmation of Motion — **mandatory conferral** with opposing party/counsel required before filing.
- **Form 6B:** Affidavit of Service — proof of service.

## 2. Strict Page & Exhibit Caps (Consolidated Family PD)

Court clerks and motion judges routinely refuse or strike over-length materials without prior judicial leave:
- **Primary Form 14A Narrative:** **≤ 12 pages** (double-spaced, ≥ 12 pt font, 25.4 mm margins; up to 20 pages only for long/summary-judgment motions with leave).
- **Reply or Non-Party Affidavit:** **≤ 5 pages**.
- **Exhibits:** **≤ 10 pages** of strictly relevant excerpts — **NO raw multi-page text-message, WhatsApp, or email dumps** without leave.
- **Long Motion Factum:** **≤ 20 pages**, accompanied by `.docx` upload to Case Center and authenticity/quotation certification.

## 3. Mandatory Rule 1.2(1) Dual-Copy Redaction (`SERVICE_COPY` + `FILING_COPY`)

Under **Family Law Rule 1.2(1)**, sensitive personal and financial identifiers MUST be omitted or permanently redacted **after service and before filing**:
- Social Insurance Numbers (SIN)
- Bank account, transit, investment, credit card, and loan account numbers
- Protected minor full names where subject to sealing, youth/child-protection confidentiality, or publication bans (use initials e.g. `A.B.`)

**Mandatory Dual-Copy Workflow:**
1. **`SERVICE_COPY`:** Unredacted copy served on the opposing party and retained for the presiding judge if requested.
2. **`FILING_COPY`:** Permanently text-stripped copy uploaded to JSO / Family Submissions Online and Case Center. **NEVER** draw visual black rectangles over live text — strip identifiers from source text before PDF and `.docx` generation so zero underlying characters survive in `pdftotext` or PDF content streams.

## 4. Service Prohibitions & Timelines

- **Rule 6 Prohibition:** A **party CANNOT personally carry out special service** of originating/motion materials (`Rule 6(3)`). Service must be performed by an adult non-party (e.g., process server or third-party adult) who swears **Form 6B**.
- **Deadlines (`Family Law Rule 3(2)` excludes weekends & holidays for periods < 7 days):**
  - Serve Form 14 & Form 14A (`SERVICE_COPY`): **≥ 6 days** before hearing (`Rule 14(11)(a)`).
  - File Form 14, permanently redacted Form 14A (`FILING_COPY`), and Form 6B: **≥ 4 days** before hearing (`Rule 14(11)(b)`).
  - Serve & file Responding Form 14A: **≥ 4 days** before hearing (`Rule 14(11.1)`).
  - File Confirmation of Motion (**Form 14C**): **by 2:00 p.m., 3 business days before hearing** (`Rule 14(11.3)`). Missing Form 14C results in the motion being struck from the list.

## 5. Affidavit Tone & Commissioning

- Keep Form 14A strictly factual, chronological, child-focused, and free of legal argument, speculation, or personal invective (`Rule 14(18)`).
- Always emit with `UNSWORN DRAFT — MUST BE SWORN/AFFIRMED BEFORE AUTHORIZED COMMISSIONER/NOTARY` watermark and blank in-person or `O. Reg. 431/20` remote jurat.

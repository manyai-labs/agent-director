---
name: ca-bc-sc-application
description: "Draft and audit BC Supreme Court Notices of Application (Form 32), Application Responses (Form 33), and Affidavits (Form 109) under B.C. Reg. 168/2009, enforcing 10pp caps, R. 22-2 corner endorsement & consecutive exhibit pagination, R. 22-2(6.1) remote commissioning, and R. 8-1 business-day timelines."
version: 1.0.0
jurisdiction: ca-bc-sc
mode_scope: both
tags: [british-columbia, bcsc, form-32, form-33, form-109, rule-8-1, rule-22-2, cso]
---

# Supreme Court of British Columbia — Applications & Affidavits (`ca-bc-sc`)

Use this playbook for chambers applications, responses, and supporting affidavits in the Supreme Court of British Columbia governed by the *Supreme Court Civil Rules* (`B.C. Reg. 168/2009`), Court Services Online (CSO) e-filing standards, and the Canadian Judicial Council (CJC) AI Guidelines.

## 1. Mandatory Forms & Page Caps

- **Form 32 — Notice of Application (`Rule 8-1(4)`):** BC uses *Notice of Application* (not "Notice of Motion"). Strictly capped at **≤ 10 pages** (excluding draft order). Must organize Parts 1–4:
  - Part 1: Order(s) Sought
  - Part 2: Factual Basis (concise summary anchored to affidavits)
  - Part 3: Legal Basis (rules, statutes, and verified case authorities with pinpoint paragraphs)
  - Part 4: Material to be Relied On (numbered list of affidavits/pleadings)
- **Form 33 — Application Response (`Rule 8-1(9)–(10)`):** Strictly capped at **≤ 10 pages**.
- **Form 109 — Affidavit (`Rule 22-2`):** Supporting sworn/affirmed factual evidence.
- **Form 15 — Affidavit of Personal Service (`Rule 4-6`).**

## 2. BC-Specific Affidavit Rules (`Rule 22-2` — Frequent Rejection Causes)

1. **Mandatory Upper-Right Corner Endorsement on Page 1 (`Rule 22-2(2)`):** Must state the sequential number of the affidavit by that deponent, the deponent's name, and the date made, e.g.:
   `This is the 1st affidavit of [Deponent Name] in this case and was made on [Date]`
2. **Consecutive Page Numbering Across Affidavit AND Exhibits (`Rule 22-2` / CSO):** Page numbering must run consecutively from page 1 of the affidavit straight through the last page of the final exhibit, and **PDF `/PageLabels` MUST match the physical top-center printed page numbers**.
3. **Personal Knowledge & Hearsay (`Rule 22-2(12)–(13)`):** Affidavits must state only what a person swearing/affirming the affidavit would be permitted to state in evidence at a trial; statements on information and belief are restricted to non-final applications and MUST explicitly identify the source.
4. **Remote Video Commissioning (`Rule 22-2(6.1)` & LSBC Appendix A):** Where sworn/affirmed remotely via video technology, the jurat MUST state that the deponent was not physically present but linked by video technology, specify both locations (deemed sworn at the commissioner's location), and confirm identical copies were compared. Always keep the `UNSWORN DRAFT` watermark and blank signature lines until actual commissioning.

## 3. Strict Business-Day Timelines (`Rule 8-1` & `Rule 1-1(1)`)

Unlike Ontario Civil's `≤ 7 days` rule (`R. 3.01(1)(b)`), BC Chambers timelines are counted strictly in **business days** (excluding Saturdays, Sundays, and BC court holidays):
- **Standard Application (Form 32 + Form 109):** File and serve at least **8 business days** before the hearing (`Rule 8-1(7)`).
- **Summary Trial Application (`Rule 9-7`):** File and serve at least **12 business days** before the hearing (`Rule 8-1(7)(a)`).
- **Application Response (Form 33):** File and serve within **5 business days** after service of Form 32 (`Rule 8-1(9)`), or 8 business days for Rule 9-7.
- **Application Record (`Rule 8-1(15)`):** Provide to registry no later than **4:00 p.m.** on the business day that is one full business day before the hearing (effectively 2 business days before at 4:00 p.m.).

## 4. CSO Technical & Citation Integrity (`Zhang v. Chen`, 2024 BCSC 285)

- Unlocked, unencrypted PDF, **≥ 300 DPI OCR** searchable text on every page, descriptive bookmarks for every section and exhibit, synchronized `/PageLabels`, within CSO size caps (50 MB chambers pilot / 100 MB standard).
- **Zero-Tolerance Hallucination Rule:** In *Zhang v. Chen*, 2024 BCSC 285, the BC Supreme Court ordered personal costs against counsel for submitting AI-hallucinated cases. Every citation and verbatim quotation MUST resolve against verified CanLII / A2AJ full text before human review and export.

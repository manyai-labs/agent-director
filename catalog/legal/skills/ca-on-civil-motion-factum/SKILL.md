---
name: ca-on-civil-motion-factum
description: "Draft and audit Ontario Superior Court of Justice Civil motion notices (Form 37A), confirmations (Form 37B), affidavits (Form 4D), backsheets (Form 4C), and factums in strict compliance with R.R.O. 1990, Reg. 194, Rule 4.06.1(2.1)-(2.2) / O. Reg. 275/26, JSO, and Case Center."
version: 1.0.0
jurisdiction: ca-on-scj-civil
mode_scope: both
tags: [ontario, civil, motion, factum, form-37a, form-37b, rule-4-06-1, case-center]
---

# Ontario SCJ Civil — Motions & Factums (`ca-on-scj-civil`)

Use this playbook for civil motions, applications, and factums in the Ontario Superior Court of Justice governed by the *Rules of Civil Procedure* (`R.R.O. 1990, Reg. 194`) and the *Consolidated Provincial Practice Direction for Civil Proceedings*.

**Role & Scope Guardrail:** In SRL Mode, provide procedural information and user-directed document organization only — never legal advice or outcome predictions. All drafts require human verification, signature, and manual filing.

## 1. Mandatory Forms & Caption Integrity

- **Heading:** Form `4A` (Actions) or Form `4B` (Applications) — never mix action and application headings.
- **Backsheet:** Form `4C` mandatory on every filed court document (`Rule 4.02(3)`). Court file number, court location, title of proceeding, and counsel LSO # (or SRL contact block) must match the heading verbatim.
- **Core Motion Forms:** Form `37A` (Notice of Motion), Form `4D` (Affidavit), Form `37B` (Confirmation of Motion), Form `16B` (Affidavit of Service) or Form `16B.1` (Lawyer's Certificate of Service).
- **Factum:** No numbered form exists (ignore references to nonexistent Forms 36A/36B). Governed by `Rules 37.10`, `38.09`, `61.11–61.12`, and `4.06.1`.

## 2. Typography, Margins & Length Caps (Rule 4.01)

| Requirement | Rule / Standard |
|---|---|
| Paper & Font | Letter (216 × 279 mm), **≥ 12 pt** (Times New Roman or Arial preferred) |
| Spacing | **Double-spaced** (block quotes > 4 lines and footnotes may be single-spaced) |
| Margins | **Left margin ≥ 40 mm**; top/bottom/right 25.4 mm |
| Paragraphs | Consecutively numbered paragraphs throughout |
| Motion Factum Limit | **20 pages** province-wide (**25 pages** in Toronto Region) without leave |
| Appeal Factum Limit | **40 pages AND 9,200 words** maximum (`Rules 61.11–61.12`) |

## 3. Factum Structure & Schedules

1. **Part I — Overview & Nature of Motion:** Relief sought, moving party, consent/opposed status, procedural posture.
2. **Part II — Summary of Facts:** Chronological, neutral, anchored strictly to record evidence (`[Affidavit of <Name>, para. <n>, Exhibit "<X>"]`). Separate verified record facts `[K]`, party allegations `[A]`, inferences `[I]`, and open verification items `[C]`.
3. **Part III — Statement of Issues, Law & Authorities:** State each issue, the governing legal test, binding authorities first, pinpoint paragraphs (`at paras. 24–25`), and explicitly address adverse authority.
4. **Part IV — Order Requested:** Precise draft order relief and costs submissions.
5. **Part V — Time Estimate:** Moving party, responding party, and reply oral argument estimates.
6. **Schedule "A" — List of Authorities:** Neutral citation hierarchy (`YYYY ONCA #` → official reporter → CanLII) with paragraphs cited and clickable CanLII URLs (`Rule 4.06.1(2)`).
7. **Schedule "B" — Text of Statutes, Regulations & Rules:** Actual text of relied-upon in-force statutory/rule provisions.

## 4. Mandatory Authenticity & Verbatim Quotation Certificate (Rule 4.06.1(2.1)–(2.2))

Under `O. Reg. 384/24` and `O. Reg. 275/26` (effective Sept 1, 2026), **every factum** — whether filed by a licensed lawyer, authorized representative, or self-represented litigant — MUST include a signed certificate attesting to BOTH:
1. **Authenticity of every cited authority** (presumed authentic if retrieved from CanLII, an official court/government website, or recognized commercial publisher), AND
2. **Verbatim accuracy of every quotation** reproduced in the factum.

**ONSC / ONSCDC / ONCJ Fail-Closed Rule:** Because open full-text APIs do not cover ONSC/ONSCDC/ONCJ judgments, any verbatim quote from an Ontario trial/Divisional decision MUST be verified against an uploaded official CanLII PDF in `evidence/authorities/`; otherwise block verbatim quotation and mark `METADATA_ONLY — upload official CanLII PDF to verify`.

## 5. E-Filing, Case Center & Deadlines

- **JSO / OCPP:** Max **30 MB/file** (100 MB/submission). Searchable OCR PDF (≥ 300 DPI), zero encryption/JS/XFA, embedded fonts, synchronized `/PageLabels`.
- **Case Center:** Max **500 pages / 2 GB per PDF** (split volumes with **Level-1 bookmarks**); **Factums MUST also be uploaded in Word (`.docx`) format**; follow Standard Document Naming Protocol (`[Doc Type] - [Party Role] - [Name] - [DD-MMM-YYYY]`).
- **Deadlines (`Rule 3.01(1)(b)` excludes weekends & Ontario court holidays when period ≤ 7 days):**
  - Moving party's Notice of Motion (Form 37A), Motion Record & Factum: **≥ 7 days** before hearing (`Rules 37.07(6), 37.10(1)`).
  - Responding party's Motion Record & Factum: **≥ 4 days** before hearing (`Rule 37.10(3)`).
  - Confirmation of Motion (**Form 37B**): **by 2:00 p.m., 5 days before hearing** (`Rule 37.10.1`, mandatory conferral; confirm regional Toronto 10-day/30-day practice directions).
- **Human Gate:** Never pre-sign certificates or jurats. Emit `CourtDocumentSpec` for deterministic `.docx` + PDF assembly and independent `Filing Compliance Auditor` validation.

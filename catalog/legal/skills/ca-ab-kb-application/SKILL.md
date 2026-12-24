---
name: ca-ab-kb-application
description: "Draft and audit Alberta Court of King's Bench Applications (Form 27), Affidavits (Form 49), and Special Chambers Briefs under Alta. Reg. 124/2010 and Civil Practice Note 2, enforcing 5-day notice, mandatory PDF/A-2b + bookmarks + hyperlinked tabs, and Alberta LLM integrity standards."
version: 1.0.0
jurisdiction: ca-ab-kb
mode_scope: both
tags: [alberta, abkb, form-27, form-49, cpn2, pdf-a, fds, bookmarks]
---

# Court of King's Bench of Alberta — Applications & Affidavits (`ca-ab-kb`)

Use this playbook for regular chambers applications, special chambers applications (> 20 minutes), and affidavits in the Court of King's Bench of Alberta governed by the *Alberta Rules of Court* (`Alta. Reg. 124/2010`), *Civil Practice Note 2* (CPN2), Filing Digital Service (FDS) technical rules, and the Alberta Tri-Court Notice on Large Language Models (Oct 6, 2023).

## 1. Mandatory Official Forms & Structure

- **Form 27 — Application (`Rule 6.3`):** Must state the exact remedy claimed, the grounds for making the application, the material or evidence to be relied on (referencing filed affidavits), any applicable Acts/regulations/rules, and the hearing date/location/time estimate.
- **Form 49 — Affidavit (`Rule 13.19`):** Sworn or affirmed evidence complying with `Rules 13.13, 13.18–13.21`.
- **Special Chambers Brief (CPN2):** Required for contested applications estimated to take more than 20 minutes. Capped at **≤ 20 pages** without leave of the Court.

## 2. Mandatory Archival PDF/A-2b, Bookmarks & Hyperlinked Tabs (FDS)

Alberta Filing Digital Service (FDS) and CPN2 enforce strict electronic document hygiene:
- **Mandatory PDF/A (`PDF/A-2b`):** Archival PDF standard with 100% embedded fonts, zero encryption/passwords, zero JavaScript, zero XFA/unflattened AcroForm fields.
- **Searchable OCR Text:** Every page (including scanned exhibits) must contain searchable OCR text (≥ 300 DPI).
- **Descriptive Bookmarks & Hyperlinked Tabs:** Level-1 bookmarks required for every major section, tab, and exhibit; Table of Contents and cited authorities must carry clickable hyperlinks (to verified CanLII URLs for case law and official King's Printer / Justice Laws URLs for legislation).
- **File Size:** ≤ 100 MB per upload.

## 3. Affidavit Evidence & Exhibit Endorsements (`Rules 13.18 & 13.21`)

- **Personal Knowledge (`Rule 13.18`):** Affidavits used to support final orders or dispositive relief (e.g., summary judgment) MUST be based on personal knowledge. Information and belief is restricted to non-dispositive interlocutory applications and MUST explicitly identify the source of the information.
- **No Legal Argument:** Legal submissions belong strictly in Form 27 (grounds) or the CPN2 Brief of Law, never inside Form 49.
- **Exhibit Endorsements (`Rule 13.21`):** Every exhibit must have a commissioner's endorsement certificate identifying the exhibit letter, deponent name, and swearing date — kept **blank** until live commissioning (in person or via Alberta KB Remote Commissioning Protocol videoconferencing with photo ID verification). Always preserve the `UNSWORN DRAFT` watermark until sworn.

## 4. Deadlines & Alberta LLM Integrity Notice

- **Regular Chambers (`Rule 6.3(3)`):** File and serve Form 27 and supporting Form 49 Affidavit at least **5 days** before the scheduled hearing date (rolling back to prior business day if landing on a weekend or Alberta court holiday under `Rule 13.4`).
- **Special Chambers (CPN2):** Confirm judicial centre CPN2 schedule (typically Applicant's brief & authorities filed ~1 month prior; Respondent's ~2 weeks prior).
- **Candour & Verification (Alberta Tri-Court Notice, Oct 6, 2023; *LSA v. Tiwan*, 2026 ABLS 7):** Courts require rigorous human verification of all AI-assisted submissions against official databases (CanLII, King's Printer, court websites). Unverified citations or altered quotations trigger hard blocks in the Pre-Filing Validator.

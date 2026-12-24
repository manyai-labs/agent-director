---
name: ca-qc-motion
description: "Draft and audit Québec Superior Court proceedings (Demande introductive d'instance, Demande en cours d'instance, Déclaration sous serment, Plan d'argumentation) under the Code de procédure civile (CQLR c. C-25.01), Code civil du Québec, Law 25 (ss. 12.1 & 17), GNJQ PDF/A standards, and Lexum/SOQUIJ/CanLII citation rules."
version: 1.0.0
jurisdiction: ca-qc-cs
mode_scope: both
tags: [quebec, qccs, civil-law, cpc, ccq, law-25, loi-25, gnjq, bilingual, motion]
---

# Cour supérieure du Québec / Superior Court of Québec — Proceedings & Motions (`ca-qc-cs`)

Use this playbook for civil proceedings, interlocutory applications (*Demande en cours d'instance*), sworn statements (*Déclaration sous serment*), and outlines of argument (*Plan d'argumentation*) in the Superior Court of Québec governed by the *Code de procédure civile* (`CQLR c. C-25.01`), the *Code civil du Québec* (`CQLR c. CCQ-1991`), and the *Règlement de la Cour supérieure du Québec en matière civile* (`CQLR c. C-25.01, r. 0.2.1`).

**Role & Scope Guardrail:** In SRL Mode, provide procedural information and user-directed document organization only — never legal advice or outcome predictions. All drafts require human verification, manual signing/swearing, and manual filing.

## 1. Bilingual EN/FR Captions, Document Types & Exhibits

- **Court Heading (`C.C.P. art. 99` & `Reg. ss. 10–12`):** Supports French, English, or bilingual captions (`CANADA / PROVINCE DE QUÉBEC / DISTRICT DE [DISTRICT] / COUR SUPÉRIEURE — SUPERIOR COURT`), including the standard Québec court file format (e.g., `500-17-XXXXXX-YYZ` for Montréal civil, `200-17-XXXXXX-YYZ` for Québec City).
- **Core Proceeding Titles:**
  - *Demande introductive d'instance* / Originating Application (`C.C.P. arts. 141–145`)
  - *Demande en cours d'instance* / Application in the Course of a Proceeding (`C.C.P. arts. 101–104`) — includes *Avis de présentation* (Notice of Presentation)
  - *Déclaration sous serment* / Sworn Statement (`C.C.P. arts. 105–106`) — factual personal knowledge only; no legal argument
  - *Plan d'argumentation* / Outline of Argument (`Reg. s. 24`, typically ≤ 10 pages for practice division motions)
  - *Inventaire des pièces* / List of Exhibits — labelled `P-1`, `P-2`, ... (Plaintiff/Applicant) or `D-1`, `D-2`, ... (Defendant/Respondent), with exhibit cover tabs and bookmarks.
  - *Endos* / Back (`Reg. s. 12`) — court file number, style of cause, exact document title, and counsel Barreau du Québec coordinates (or self-represented party address/email/phone).

## 2. Typography & Layout (`Reg. ss. 10–14`)

| Requirement | Standard |
|---|---|
| Paper & Margins | Letter (`215.9 × 279.4 mm`), 1-inch (`25.4 mm`) margins |
| Font & Size | Readable proportional font **≥ 12 pt** (Times New Roman or Arial preferred) |
| Line Spacing | **1.5 or double-spaced** (block quotes > 4 lines single-spaced) |
| Numbering | Consecutively numbered paragraphs throughout; originating party names in bold caps |

## 3. Civil-Law Integrity & Anti-Hallucination Guard (*Code civil du Québec*)

Québec private law is a **civil law** system codified in the *Code civil du Québec* (`CQLR c. CCQ-1991`), NOT common law:
1. **Never fabricate or guess C.c.Q. or C.p.c. articles.** Every statutory article cited MUST be verified against official LégisQuébec (`legisquebec.gouv.qc.ca`) or CanLII legislation text before filing.
2. **Never silently import common-law doctrines** (e.g., equitable estoppel, consideration, fiduciary constructive trusts, Ontario *Rules of Civil Procedure*) into a Québec civil proceeding without establishing a recognized Québec statutory or `QCCA`/`SCC` civil-law equivalent (e.g., *fin de non-recevoir*, *bonne foi* arts. 6–7 & 1375 C.c.Q., *enrichissement injustifié* art. 1493 C.c.Q.).
3. **Lexum / SOQUIJ / CanLII Neutral Citation Format:** Cite Québec judgments using standard neutral citations (`YYYY QCCA #`, `YYYY QCCS #`, `YYYY QCCQ #`, `YYYY SCC #` / `YYYY CSC #`, or CanLII/SOQUIJ `EYB`/`AZ` references) with pinpoint paragraphs (`at para. 42` / `au par. 42`) and clickable CanLII links.
4. **Human Candour Responsibility:** Consistent with Superior Court of Québec guidance and the *Barreau du Québec — Guide pratique sur l'IA générative*, every authority and verbatim quotation MUST be verified by a human against official primary text prior to filing.

## 4. Quebec Law 25 Privacy & Automated-Decision Safeguards (`CQLR c. P-39.1`)

- **Cross-Border PIA (`Law 25 s. 17`):** Before sending any Québec matter data to a non-Québec cloud inference provider, a documented Privacy Impact Assessment (*Évaluation des facteurs relatifs à la vie privée — EFVP*) MUST be completed and attested (`qc_law25_pia_attested_at`). Default to `strict_local` inference whenever possible.
- **Automated-Decision Transparency (`Law 25 s. 12.1`):** Québec law requires disclosure whenever a decision affecting an individual is based *exclusively* on automated processing of personal information. All legal drafting, citation verification, and filing decisions in this workbench MUST include substantive human review and approval.
- **Permanent PII Stripping (`C.C.P. arts. 12, 16`):** Permanently scrub SIN/NAS, RAMQ health numbers, bank/card numbers, and protected minor/family identifying details from PDF/DOCX text streams before filing — never place visual black boxes over extractable text.

## 5. GNJQ Technical Standards & Québec Statutory Deadlines (`C.C.P. arts. 82–83`)

- **GNJQ E-Filing (`PDF/A-2b`):** Archival PDF/A-2b, ≥ 300 DPI searchable OCR on every page, embedded fonts, zero encryption/JS/XFA, Level-1 bookmarks for every Tab and Exhibit, synchronized `/PageLabels`, split cleanly under 100 MB / 500 pages.
- **Québec Statutory Non-Juridical Days (`C.C.P. art. 82`):** Always verify deadlines against Québec-specific court holidays in addition to weekends:
  - **Saint-Jean-Baptiste / Fête nationale du Québec (June 24)**
  - **Journée nationale des patriotes (Monday preceding May 25)**
  - January 1 & 2, Good Friday, Easter Monday, July 1 (Canada Day), Labour Day, Thanksgiving, **December 24, 25, 26 & 31**.
- **Key Motion Timelines:** Notify *Demande en cours d'instance* at least **3 working days** before presentation (`C.C.P. art. 101`) and file at the greffe at least **2 working days** before presentation (`Reg. s. 29`), verifying division-specific Montréal/Québec practice directives and the *Protocole de l'instance* (`C.C.P. art. 148`).
- **Commissioning Gate:** Keep `PROJET NON ASSERMENTÉ / UNSWORN DRAFT` watermark and blank jurat/signature lines on every *Déclaration sous serment* until actually affirmed/sworn before a Commissioner for Oaths for Québec (`#` number & expiry).

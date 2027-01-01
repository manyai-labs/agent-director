---
name: ca-criminal-charter-motion
description: "Draft and audit Canadian criminal pre-trial & Charter applications (ss. 7, 8, 9, 10, 11(b) Jordan, s. 24(2) Grant, Garofoli) with strict_local privacy, Crown Stinchcombe disclosure locks, and s. 486.4/517/539 & YCJA s. 110 publication-ban safeguards."
version: 1.0.0
jurisdiction: ca-criminal
mode_scope: both
tags: [canada, criminal, charter, jordan, garofoli, disclosure, publication-ban, strict-local]
---

# Canadian Criminal & Charter Applications (`ca-criminal`)

Use this playbook for criminal pre-trial motions, *Charter* applications (ss. 7, 8, 9, 10(b), 11(b), 24(2)), *Garofoli* wiretap/ITO challenges, and *Stinchcombe* / *O'Connor* disclosure applications under the *Criminal Code* (`R.S.C. 1985, c. C-46`) and *Ontario Criminal Proceedings Rules* (`SI/2012-7`).

## 1. Non-Negotiable Criminal Privilege, Disclosure & Publication-Ban Locks

1. **Privacy Tier:** Criminal matters MUST default to `strict_local` (or explicitly reviewed `zero_retention_cloud` only with informed consent) — NEVER expose privileged criminal defence strategy or Crown disclosure to non-ZDR cloud services.
2. **Crown Disclosure (`crown_disclosure`):** Tag ALL *Stinchcombe* disclosure materials (police notes, body-worn video transcripts, ITOs, witness statements) as `sourceOrigin: 'crown_disclosure'`. Hard-blocked from Precedent Libraries, shared skills, evals, and cross-matter reuse.
3. **Mandatory Publication Bans:** Immediately verify and tag any ban under **Criminal Code s. 486.4** (sexual offences — complainant/witness identity), **s. 486.5**, **s. 517** (bail hearings), **s. 539** (preliminary inquiries), or **YCJA s. 110** (young persons). Run destructive burn-in PDF redaction before filing public versions.
4. **Right Against Self-Incrimination:** Never draft an affidavit sworn by the accused unless explicitly instructed by defence counsel after advising on cross-examination exposure; use agreed statements of fact, counsel summaries, or third-party/disclosure exhibits where appropriate.

## 2. Core Charter Application Frameworks & Deadlines

- **Notice Timing & Forms:** Under Ontario `CPR Rule 27.04(1)` / `Rule 30.05`, serve and file the Notice of Application (**Form 5**), Application Record, and Factum (max **30 pages**) at least **30 days** before the scheduled hearing (or per judicial pre-trial order); Respondent's materials due at least **10 days** before hearing (`Rule 27.05(2)`). Notice dual-copy publication-ban redaction is automatically enabled for `ca-criminal`.
- **Constitutional Validity (`CJA s. 109`):** If challenging the constitutional validity or applicability of any statute/regulation, serve a **Notice of Constitutional Question** on the Attorneys General of Canada and Ontario at least **15 days** before argument.
- **Section 11(b) (*R. v. Jordan*, 2016 SCC 27):** Calculate net delay = Total delay (information sworn → anticipated end of trial) minus defence delay; compare against ceilings (**18 months** provincial court, **30 months** superior court / preliminary inquiry) and address discrete exceptional events.
- **Section 24(2) (*R. v. Grant*, 2009 SCC 32):** Structure submissions rigorously across all three lines of inquiry: (1) seriousness of the *Charter*-infringing state conduct, (2) impact on the *Charter*-protected interests of the accused, and (3) society's interest in adjudication on the merits.
- **Authority Verification:** Verify every SCC / ONCA / trial judgment via `canlaw` MCP; never cite an unverified *Charter* case or alter a quotation.

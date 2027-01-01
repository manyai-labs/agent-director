---
name: legal-evidence-ocr-redaction-bates
description: "Run offline 300 DPI OCR, local Whisper audio/video transcription, destructive burn-in PDF PII redaction (zero-leak verified), sequential Bates stamping + index CSV, and court-portal ZIP packaging while preserving immutable 0444 originals."
version: 1.0.0
jurisdiction: ca-all
mode_scope: both
tags: [ocr, redaction, bates, transcription, evidence, portal-zip]
---

# Evidence Processing, Destructive Redaction & Bates Stamping

Use this playbook to turn raw uploaded exhibits into court-ready, searchable, properly redacted, and Bates-stamped productions without ever altering immutable `0444` originals.

## 1. Searchable Text First (`ocr_evidence` & `transcribe_media_evidence`)

1. Inspect `list_matter_evidence` to see which exhibits lack searchable OCR text (`hasOcrText: false`).
2. For scanned PDFs or photos, run `ocr_evidence` (300 DPI offline Tesseract).
3. For audio/video exhibits (calls, body-worn video, voicemails), run `transcribe_media_evidence` (strictly offline local Whisper or attach a verified manual transcript) so spoken facts feed `build_evidence_timeline` and `find_contradictions`.
4. For opposing discovery or Crown disclosure, always run `screen_hostile_evidence` before quoting excerpts into drafts.

## 2. Destructive Burn-In Redaction (`redact_exhibit_pdf`)

- Never rely on visual black boxes over selectable text. Call `redact_exhibit_pdf` to rasterize, permanently black out PII (`sin`, `ohip`, `ramq`, `ssn`, `credit_card`, `account`, `email`, `phone`, `dob`, plus protected party/minor names and custom terms), rebuild archival PDF/A-2b, and verify zero surviving tokens via `pdftotext`.
- Preserves the `0444` original as `SERVICE_COPY` and registers a `FilingCheckCard` for mandatory human visual inspection and attestation before export.

## 3. Sequential Bates Stamping & Portal Packaging

- Call `bates_stamp_exhibits` with an ordered list of PDF `evidence_ids`, prefix (e.g., `PLF-` or `DEF-`), start number, and stamp position to generate stamped PDFs, `00_Bates_Index.csv`, merged PDF/A, and ZIP.
- Before e-filing, call `preview_portal_package` to confirm all filings are attested (`verdict !== 'block'`) and within portal size/page caps.

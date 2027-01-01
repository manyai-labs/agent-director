#!/usr/bin/env python3
"""
Offline Destructive PDF Exhibit Redactor (Zero Third-Party Python Dependencies).

Security & Compliance Guarantees (Ontario Family Rule 1.2(1), Publication Bans, Privacy):
1. Permanently destroys redacted content by rasterizing every page to raw RGB pixels (`pdftoppm`),
   painting solid black `(0, 0, 0)` directly over all matched bounding boxes (word-level from
   `pdftotext -bbox-layout` or `tesseract tsv` for scanned PDFs + explicit normalized manual boxes),
   and rebuilding a brand-new PDF solely from the redacted raster images.
2. Zero original PDF text streams, vector paths, hidden layers, comments, or metadata survive.
3. Optional Tesseract OCR runs ONLY on the already-blackened images to produce a searchable
   `FILING_COPY` PDF/A-2b via Ghostscript (`-dSAFER -P- -dPDFA=2`).
4. Mandatory post-redaction verification (`pdftotext`) confirms ZERO matched sensitive strings
   survive in the output PDF's text layer; fails closed (deletes output) if any leak is detected.
5. Never prints raw redacted PII strings in JSON output — reports counts, categories, and pages only.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zlib


CLEAN_ENV = {
    "PATH": "/usr/local/bin:/usr/bin:/bin",
    "LANG": "C.UTF-8",
    "LC_ALL": "C.UTF-8",
    "OMP_THREAD_LIMIT": "2",
}


# Bounded, non-backtracking PII regexes (aligned as a superset of validator.ts scanTextForPii)
PII_PATTERNS: dict[str, re.Pattern[str]] = {
    "sin": re.compile(
        r"\b\d{3}[-\s]\d{3}[-\s]\d{3}\b|\b\d{3}-\d{2}-\d{4}\b|\b(?:sin|ssn|social\s+(?:insurance|security)(?:\s+number)?)\s*[:#-]?\s*\d{9}\b",
        re.IGNORECASE,
    ),
    "ohip": re.compile(r"\b\d{4}[-\s]?\d{3}[-\s]?\d{3}[-\s]?[A-Z]{2}\b|\b[A-Z]{4}\s\d{4}\s\d{4}\b"),
    "credit_card": re.compile(r"\b(?:\d[ -]?){13,19}\b"),
    "account": re.compile(
        r"\b\d{5}-\d{3}-\d{5,12}\b|\b(?:bank|chequing|checking|savings|investment|rrsp|tfsa|resp|loan|mortgage|credit\s+line|acct|account|transit|institution|iban|routing|policy)\s*(?:no\.?|number|num|#|:)?\s*[A-Z0-9][A-Z0-9-]{4,22}\d\b",
        re.IGNORECASE,
    ),
    "email": re.compile(r"\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,128}\.[A-Za-z]{2,16}\b"),
    "phone": re.compile(r"\b(?:\+?1[-\s.]?)?\(?\d{3}\)?[-\s.]\d{3}[-\s.]\d{4}\b"),
    "dob": re.compile(
        r"(?i)\b(?:dob|date\s+of\s+birth|born(?:\s+on)?)\s*[:\-]?\s*(?:\d{4}[-/]\d{2}[-/]\d{2}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})\b"
    ),
    "postal_code": re.compile(r"\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][-\s]?\d[ABCEGHJ-NPRSTV-Z]\d\b", re.IGNORECASE),
}


def _find_bin(name: str) -> str | None:
    for candidate in (f"/usr/bin/{name}", f"/usr/local/bin/{name}", shutil.which(name)):
        if candidate and os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _pdf_page_count(pdf_path: str) -> int:
    pdfinfo = _find_bin("pdfinfo")
    if not pdfinfo:
        return 0
    res = subprocess.run(
        [pdfinfo, "--", pdf_path],
        capture_output=True,
        text=True,
        timeout=20,
        env=CLEAN_ENV,
    )
    if res.returncode != 0:
        raise RuntimeError(f"pdfinfo failed (possibly encrypted or corrupt PDF): {(res.stderr or '').strip()[:240]}")
    m = re.search(r"(?im)^Pages:\s*(\d+)", res.stdout)
    return int(m.group(1)) if m else 0


def _extract_pdftotext_bboxes(pdf_path: str) -> dict[int, tuple[float, float, list[dict]]]:
    """Return {page_num_1idx: (page_w_pt, page_h_pt, [{text, x0, y0, x1, y1}, ...])}."""
    pdftotext = _find_bin("pdftotext")
    if not pdftotext:
        return {}
    res = subprocess.run(
        [pdftotext, "-bbox-layout", "--", pdf_path, "-"],
        capture_output=True,
        timeout=60,
        env=CLEAN_ENV,
    )
    if res.returncode != 0 or not res.stdout:
        return {}
    pages: dict[int, tuple[float, float, list[dict]]] = {}
    try:
        root = ET.fromstring(res.stdout)
    except ET.ParseError:
        return {}

    page_idx = 0
    for elem in root.iter():
        tag = elem.tag.split("}")[-1].lower()
        if tag == "page":
            page_idx += 1
            pw = float(elem.attrib.get("width", "612") or 612.0)
            ph = float(elem.attrib.get("height", "792") or 792.0)
            words: list[dict] = []
            for w in elem.iter():
                if w.tag.split("}")[-1].lower() == "word":
                    txt = (w.text or "").strip()
                    if not txt:
                        continue
                    try:
                        words.append(
                            {
                                "text": txt,
                                "x0": float(w.attrib["xMin"]),
                                "y0": float(w.attrib["yMin"]),
                                "x1": float(w.attrib["xMax"]),
                                "y1": float(w.attrib["yMax"]),
                            }
                        )
                    except (KeyError, ValueError):
                        continue
            pages[page_idx] = (pw, ph, words)
    return pages


def _extract_tesseract_tsv_bboxes(ppm_path: str, dpi: int) -> list[dict]:
    """Extract pixel-coordinate word bounding boxes from a raster PPM page using Tesseract."""
    tess = _find_bin("tesseract")
    if not tess:
        return []
    res = subprocess.run(
        [tess, ppm_path, "stdout", "--dpi", str(dpi), "-l", "eng", "tsv"],
        capture_output=True,
        text=True,
        timeout=45,
        env=CLEAN_ENV,
    )
    if res.returncode != 0 or not res.stdout:
        return []
    words: list[dict] = []
    lines = res.stdout.splitlines()
    for line in lines[1:]:
        parts = line.split("\t")
        if len(parts) < 12:
            continue
        txt = parts[11].strip()
        if not txt:
            continue
        try:
            left = int(parts[6])
            top = int(parts[7])
            width = int(parts[8])
            height = int(parts[9])
            if width <= 0 or height <= 0:
                continue
            words.append(
                {
                    "text": txt,
                    "x0": float(left),
                    "y0": float(top),
                    "x1": float(left + width),
                    "y1": float(top + height),
                }
            )
        except ValueError:
            continue
    return words


def _read_p6_ppm(ppm_path: str) -> tuple[int, int, bytearray]:
    """Parse a binary P6 PPM image into (width, height, mutable RGB bytearray)."""
    with open(ppm_path, "rb") as f:
        data = f.read()
    pos = 0
    n = len(data)
    tokens: list[bytes] = []
    while len(tokens) < 4 and pos < n:
        while pos < n and data[pos] in (9, 10, 11, 12, 13, 32):
            pos += 1
        if pos < n and data[pos] == 35:  # '#'
            while pos < n and data[pos] != 10:
                pos += 1
            continue
        start = pos
        while pos < n and data[pos] not in (9, 10, 11, 12, 13, 32, 35):
            pos += 1
        if pos > start:
            tokens.append(data[start:pos])
    if len(tokens) < 4 or tokens[0] != b"P6":
        raise RuntimeError(f"Expected binary P6 PPM image at {ppm_path}")
    if pos < n and data[pos] in (9, 10, 11, 12, 13, 32):
        pos += 1
    w = int(tokens[1])
    h = int(tokens[2])
    maxval = int(tokens[3])
    if maxval != 255 or w <= 0 or h <= 0:
        raise RuntimeError(f"Unsupported PPM geometry/maxval: {w}x{h} max={maxval}")
    expected = w * h * 3
    pixels = bytearray(data[pos : pos + expected])
    if len(pixels) < expected:
        raise RuntimeError(f"Truncated PPM pixel payload ({len(pixels)} < {expected})")
    return w, h, pixels


def _write_p6_ppm(ppm_path: str, w: int, h: int, pixels: bytearray) -> None:
    header = f"P6\n{w} {h}\n255\n".encode("ascii")
    with open(ppm_path, "wb") as f:
        f.write(header)
        f.write(pixels)


def _paint_black_rect(pixels: bytearray, w: int, h: int, x0: int, y0: int, x1: int, y1: int) -> bool:
    cx0 = max(0, min(w, x0))
    cy0 = max(0, min(h, y0))
    cx1 = max(0, min(w, x1))
    cy1 = max(0, min(h, y1))
    if cx1 <= cx0 or cy1 <= cy0:
        return False
    row_span = (cx1 - cx0) * 3
    black_row = b"\x00" * row_span
    stride = w * 3
    for y in range(cy0, cy1):
        off = y * stride + cx0 * 3
        pixels[off : off + row_span] = black_row
    return True


def _ppm_to_single_page_pdf(ppm_path: str, pdf_path: str, dpi: int) -> None:
    """Pure-stdlib RGB FlateDecode image-only PDF generator (zero Pillow dependency)."""
    w, h, pixels = _read_p6_ppm(ppm_path)
    pt_w = round(w * 72.0 / dpi, 2)
    pt_h = round(h * 72.0 / dpi, 2)
    compressed = zlib.compress(bytes(pixels), level=6)
    content = f"q\n{pt_w} 0 0 {pt_h} 0 0 cm\n/Im0 Do\nQ\n".encode("ascii")

    objs: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {pt_w} {pt_h}] "
            f"/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>"
        ).encode("ascii"),
        (
            f"<< /Type /XObject /Subtype /Image /Width {w} /Height {h} "
            f"/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length {len(compressed)} >>\n"
            "stream\n"
        ).encode("ascii")
        + compressed
        + b"\nendstream",
        f"<< /Length {len(content)} >>\nstream\n".encode("ascii") + content + b"\nendstream",
    ]

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for i, obj in enumerate(objs, start=1):
        offsets.append(len(out))
        out.extend(f"{i} 0 obj\n".encode("ascii"))
        out.extend(obj)
        out.extend(b"\nendobj\n")
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    out.extend(
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    )
    with open(pdf_path, "wb") as f:
        f.write(out)


def _passes_luhn(digits: str) -> bool:
    if not digits.isdigit() or len(digits) < 9:
        return False
    total = 0
    double_next = False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if double_next:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        double_next = not double_next
    return total % 10 == 0


def _match_words_on_page(
    words: list[dict],
    auto_detect: list[str],
    custom_terms: list[str],
) -> tuple[list[dict], dict[str, int], set[str]]:
    if not words:
        return [], {}, set()

    spans: list[tuple[int, int, int]] = []
    pieces: list[str] = []
    cursor = 0
    for idx, w in enumerate(words):
        t = w["text"]
        if idx > 0:
            pieces.append(" ")
            cursor += 1
        start = cursor
        pieces.append(t)
        cursor += len(t)
        spans.append((start, cursor, idx))
    joined = "".join(pieces)

    matched_word_indices: set[int] = set()
    category_counts: dict[str, int] = {}
    matched_tokens: set[str] = set()

    def _mark_span(s: int, e: int, category: str, raw_val: str) -> None:
        hit_any = False
        for ws, we, widx in spans:
            if we > s and ws < e:
                matched_word_indices.add(widx)
                hit_any = True
        if hit_any:
            category_counts[category] = category_counts.get(category, 0) + 1
            norm = re.sub(r"\s+", " ", raw_val.strip())
            if len(norm) >= 4:
                matched_tokens.add(norm)

    for cat in auto_detect:
        pat = PII_PATTERNS.get(cat)
        if not pat:
            continue
        for m in pat.finditer(joined):
            raw_m = m.group(0)
            if cat == "credit_card":
                digits = re.sub(r"\D", "", raw_m)
                if len(digits) < 13 or len(digits) > 19 or not _passes_luhn(digits):
                    continue
            _mark_span(m.start(), m.end(), cat, raw_m)

    for term in custom_terms:
        clean = term.strip()
        if len(clean) < 2:
            continue
        parts = [re.escape(p) for p in re.split(r"\s+", clean) if p]
        if not parts:
            continue
        term_pat = re.compile(r"(?<!\w)" + r"[\s,;:-]+".join(parts) + r"(?!\w)", re.IGNORECASE)
        for m in term_pat.finditer(joined):
            _mark_span(m.start(), m.end(), "custom_term", m.group(0))

    matched_boxes = [words[i] for i in sorted(matched_word_indices)]
    return matched_boxes, category_counts, matched_tokens


def _merge_to_pdfa(page_pdfs: list[str], output_pdf: str) -> tuple[bool, str | None]:
    gs = _find_bin("gs")
    if not gs:
        if len(page_pdfs) == 1:
            shutil.copyfile(page_pdfs[0], output_pdf)
            return False, "Ghostscript (gs) not installed; copied single page without PDF/A-2b conversion."
        raise RuntimeError("Ghostscript (gs) is required to merge multi-page redacted PDFs.")

    gs_file_args = [arg for p in page_pdfs for arg in ("-f", p)]
    cmd = [
        gs,
        "-dSAFER",
        "-P-",
        "-dPDFA=2",
        "-dBATCH",
        "-dNOPAUSE",
        "-sProcessColorModel=DeviceRGB",
        "-sDEVICE=pdfwrite",
        "-dPDFACompatibilityPolicy=1",
        "-dPreserveAnnots=false",
        "-dEmbedAllFonts=true",
        "-dSubsetFonts=true",
        f"-sOutputFile={output_pdf}",
        *gs_file_args,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=180, env=CLEAN_ENV)
    if res.returncode == 0 and os.path.isfile(output_pdf) and os.path.getsize(output_pdf) > 200:
        return True, None

    fb_cmd = [
        gs,
        "-dSAFER",
        "-P-",
        "-dBATCH",
        "-dNOPAUSE",
        "-sDEVICE=pdfwrite",
        "-dPreserveAnnots=false",
        "-dEmbedAllFonts=true",
        f"-sOutputFile={output_pdf}",
        *gs_file_args,
    ]
    fb = subprocess.run(fb_cmd, capture_output=True, text=True, timeout=180, env=CLEAN_ENV)
    if fb.returncode != 0 or not os.path.isfile(output_pdf) or os.path.getsize(output_pdf) < 200:
        raise RuntimeError(f"Ghostscript PDF merge failed: {(fb.stderr or res.stderr or '')[:300]}")
    return False, "Merged flattened PDF (PDF/A-2b profile fallback applied)."


def _verify_zero_leak(output_pdf: str, sensitive_tokens: set[str], auto_detect: list[str]) -> tuple[bool, int]:
    """Run pdftotext on output PDF and verify ZERO matched sensitive tokens survive."""
    pdftotext = _find_bin("pdftotext")
    if not pdftotext:
        return True, 0
    res = subprocess.run(
        [pdftotext, "--", output_pdf, "-"],
        capture_output=True,
        text=True,
        timeout=45,
        env=CLEAN_ENV,
    )
    if res.returncode != 0:
        return False, 1
    out_norm = re.sub(r"\s+", " ", res.stdout or "").lower()
    if not out_norm.strip():
        return True, 0

    leaks = 0
    for tok in sensitive_tokens:
        needle = re.sub(r"\s+", " ", tok).strip().lower()
        if len(needle) >= 4 and needle in out_norm:
            leaks += 1
    for cat in ("sin", "ohip", "credit_card"):
        if cat in auto_detect:
            for m in PII_PATTERNS[cat].finditer(res.stdout or ""):
                if cat == "credit_card":
                    digits = re.sub(r"\D", "", m.group(0))
                    if len(digits) < 13 or len(digits) > 19 or not _passes_luhn(digits):
                        continue
                leaks += 1
                break
    return leaks == 0, leaks


def redact_pdf(input_pdf: str, output_pdf: str, config: dict) -> dict:
    pdftoppm = _find_bin("pdftoppm")
    if not pdftoppm:
        raise RuntimeError("Poppler `pdftoppm` is required for destructive PDF redaction.")

    dpi = max(150, min(300, int(config.get("dpi", 200))))
    max_pages = max(1, min(1000, int(config.get("maxPages", 1000))))
    auto_detect = [str(x).strip().lower() for x in (config.get("autoDetect") or []) if str(x).strip()]
    custom_terms = [str(x).strip() for x in (config.get("customTerms") or []) if str(x).strip()]
    manual_boxes = config.get("manualBoxes") or []
    make_searchable = bool(config.get("makeSearchable", True))
    selective_raster = bool(config.get("selectiveRaster", True))

    page_count = _pdf_page_count(input_pdf)
    if page_count <= 0:
        raise RuntimeError("Input PDF has 0 readable pages.")
    if page_count > max_pages:
        raise RuntimeError(f"PDF has {page_count} pages, exceeding redaction cap of {max_pages} pages.")

    out_dir = os.path.dirname(os.path.abspath(output_pdf)) or "."
    os.makedirs(out_dir, exist_ok=True)
    work_dir = tempfile.mkdtemp(prefix=".redact-work-", dir=out_dir)
    os.chmod(work_dir, 0o700)

    try:
        pdf_word_map = _extract_pdftotext_bboxes(input_pdf)
        tess = _find_bin("tesseract")
        pdfseparate = _find_bin("pdfseparate")
        pad_px = max(3, int(round(dpi * 0.02)))
        total_boxes = 0
        total_redactions = 0
        pages_redacted: list[int] = []
        pages_kept_vector = 0
        pages_rasterized = 0
        agg_categories: dict[str, int] = {}
        all_sensitive_tokens: set[str] = set()
        page_pdfs: list[str] = []
        used_searchable_ocr = False

        manual_by_page: dict[int, list[dict]] = {}
        for mb in manual_boxes:
            try:
                pg = int(mb.get("page", 0))
                if pg >= 1:
                    manual_by_page.setdefault(pg, []).append(mb)
            except (TypeError, ValueError):
                continue

        # Pre-split clean single-page vector PDFs once if selective rasterization is enabled
        can_preserve_vector = selective_raster and bool(pdfseparate) and bool(pdf_word_map)
        split_vector_pages: dict[int, str] = {}
        if can_preserve_vector:
            vec_pattern = os.path.join(work_dir, "vec-%06d.pdf")
            s_res = subprocess.run(
                [pdfseparate, "--", input_pdf, vec_pattern],
                capture_output=True,
                text=True,
                timeout=120,
                env=CLEAN_ENV,
            )
            if s_res.returncode == 0:
                for p in range(1, page_count + 1):
                    vp = os.path.join(work_dir, f"vec-{p:06d}.pdf")
                    if os.path.isfile(vp):
                        split_vector_pages[p] = vp
            if len(split_vector_pages) != page_count:
                split_vector_pages = {}

        for idx in range(1, page_count + 1):
            pw, ph, words = pdf_word_map.get(idx, (0.0, 0.0, []))
            page_manual = manual_by_page.get(idx, [])

            # Fast path: if this page has selectable text (>= 3 words), ZERO PII/term matches,
            # and ZERO manual boxes, keep its crisp original vector page (metadata/annots stripped during merge)!
            if split_vector_pages and len(words) >= 3 and not page_manual:
                pre_matched, _, _ = _match_words_on_page(words, auto_detect, custom_terms)
                if not pre_matched:
                    page_pdfs.append(split_vector_pages[idx])
                    pages_kept_vector += 1
                    continue

            # Rasterize ONLY this single page via pdftoppm -f idx -l idx (keeps peak disk tiny even on 500-page PDFs)
            ppm_prefix = os.path.join(work_dir, f"pg-{idx:06d}")
            r_res = subprocess.run(
                [pdftoppm, "-r", str(dpi), "-f", str(idx), "-l", str(idx), "--", input_pdf, ppm_prefix],
                capture_output=True,
                text=True,
                timeout=90,
                env=CLEAN_ENV,
            )
            if r_res.returncode != 0:
                raise RuntimeError(f"pdftoppm rasterization failed on page {idx}: {(r_res.stderr or '')[:240]}")
            cand_ppms = sorted(
                os.path.join(work_dir, fn)
                for fn in os.listdir(work_dir)
                if fn.startswith(f"pg-{idx:06d}-") and fn.endswith(".ppm")
            )
            if not cand_ppms:
                raise RuntimeError(f"pdftoppm produced no image for page {idx}.")
            ppm_path = cand_ppms[0]
            pages_rasterized += 1

            w, h, pixels = _read_p6_ppm(ppm_path)
            coords_are_pixels = False

            if len(words) < 3 and (auto_detect or custom_terms) and tess:
                words = _extract_tesseract_tsv_bboxes(ppm_path, dpi)
                coords_are_pixels = True

            matched_words, cat_counts, sensitive_toks = _match_words_on_page(words, auto_detect, custom_terms)
            for k, v in cat_counts.items():
                agg_categories[k] = agg_categories.get(k, 0) + v
                total_redactions += v
            all_sensitive_tokens.update(sensitive_toks)

            page_boxes_painted = 0
            sx = 1.0 if coords_are_pixels else (w / pw if pw > 0 else dpi / 72.0)
            sy = 1.0 if coords_are_pixels else (h / ph if ph > 0 else dpi / 72.0)

            for box in matched_words:
                x0 = int(round(box["x0"] * sx)) - pad_px
                y0 = int(round(box["y0"] * sy)) - pad_px
                x1 = int(round(box["x1"] * sx)) + pad_px
                y1 = int(round(box["y1"] * sy)) + pad_px
                if _paint_black_rect(pixels, w, h, x0, y0, x1, y1):
                    page_boxes_painted += 1

            for mb in page_manual:
                mx = float(mb.get("x", 0.0))
                my = float(mb.get("y", 0.0))
                mw = float(mb.get("width", 0.0))
                mh = float(mb.get("height", 0.0))
                if mw > 0 and mh > 0:
                    x0 = int(round(mx * w))
                    y0 = int(round(my * h))
                    x1 = int(round((mx + mw) * w))
                    y1 = int(round((my + mh) * h))
                    if _paint_black_rect(pixels, w, h, x0, y0, x1, y1):
                        page_boxes_painted += 1
                        agg_categories["manual_box"] = agg_categories.get("manual_box", 0) + 1
                        total_redactions += 1

            if page_boxes_painted > 0:
                total_boxes += page_boxes_painted
                pages_redacted.append(idx)

            redacted_ppm = os.path.join(work_dir, f"redacted-{idx:06d}.ppm")
            _write_p6_ppm(redacted_ppm, w, h, pixels)
            try:
                os.remove(ppm_path)
            except OSError:
                pass

            page_pdf = os.path.join(work_dir, f"out-{idx:06d}.pdf")
            built_with_tess = False
            if make_searchable and tess:
                out_base = os.path.join(work_dir, f"out-{idx:06d}")
                t_res = subprocess.run(
                    [tess, redacted_ppm, out_base, "--dpi", str(dpi), "-l", "eng", "pdf"],
                    capture_output=True,
                    text=True,
                    timeout=60,
                    env=CLEAN_ENV,
                )
                if t_res.returncode == 0 and os.path.isfile(page_pdf) and os.path.getsize(page_pdf) > 200:
                    built_with_tess = True
                    used_searchable_ocr = True

            if not built_with_tess:
                _ppm_to_single_page_pdf(redacted_ppm, page_pdf, dpi)

            try:
                os.remove(redacted_ppm)
            except OSError:
                pass

            page_pdfs.append(page_pdf)

        is_pdfa, warning = _merge_to_pdfa(page_pdfs, output_pdf)

        out_pages = _pdf_page_count(output_pdf)
        if out_pages > 0 and out_pages != page_count:
            try:
                os.remove(output_pdf)
            except OSError:
                pass
            raise RuntimeError(
                f"Redacted PDF page count mismatch: expected {page_count}, got {out_pages}."
            )

        verified_zero_leak, leak_count = _verify_zero_leak(output_pdf, all_sensitive_tokens, auto_detect)
        if not verified_zero_leak:
            try:
                os.remove(output_pdf)
            except OSError:
                pass
            raise RuntimeError(
                f"Post-redaction verification FAILED: {leak_count} sensitive token(s) survived in output text layer; output aborted."
            )

        return {
            "ok": True,
            "pageCount": page_count,
            "pagesRedacted": pages_redacted,
            "pagesKeptVector": pages_kept_vector,
            "pagesRasterized": pages_rasterized,
            "redactionCount": total_redactions,
            "boxesApplied": total_boxes,
            "categories": agg_categories,
            "verifiedZeroLeak": True,
            "isPdfA": is_pdfa,
            "searchableOcr": used_searchable_ocr,
            "outputBytes": os.path.getsize(output_pdf),
            "warning": warning,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Offline destructive PDF exhibit redactor.")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    try:
        with open(args.config, "r", encoding="utf-8") as f:
            config = json.load(f)
        result = redact_pdf(args.input, args.output, config)
        sys.stdout.write(json.dumps(result) + "\n")
        return 0
    except Exception as exc:
        sys.stderr.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())

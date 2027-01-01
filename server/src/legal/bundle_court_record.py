#!/usr/bin/env python3
"""
Deterministic Offline Court Motion Record & Book of Authorities Bundler.

Zero third-party Python package dependencies (Python 3 stdlib only) + Ghostscript (`gs`)
+ Poppler (`pdfinfo`, optional `pdftotext`).

Capabilities:
- Generates a court-styled Table of Contents (TOC) PDF with exact starting page numbers
  for every Tab, Exhibit, Schedule A, Schedule B, and Backsheet.
- Auto-detects exhibits lacking an Exhibit Cover Endorsement page and prepends a court-styled
  endorsement cover ("This is Exhibit \"A\" referred to in the Affidavit of ...").
- Optionally renders Rule 4.06.1 Schedule A (List of Authorities with clickable CanLII URI
  annotations and FULL_TEXT / METADATA_ONLY verification badges) and Schedule B (Statutes,
  Regulations & Rules).
- Optionally appends a court Backsheet (e.g., Ontario Form 4C Backsheet).
- Merges all components via Ghostscript (`gs -dSAFER -dPDFA=2 -dBATCH -dNOPAUSE -sDEVICE=pdfwrite`)
  into archival PDF/A-2b with:
    * pdfmark Level-1 `/OUT` outline bookmarks pointing to the exact starting page of every tab/exhibit
    * pdfmark clickable TOC `/LNK` link annotations pointing to exact target pages
    * synchronized `/PageLabels` and `/PageMode /UseOutlines`
- Automatic Volume Splitting:
    * Splits cleanly into `Volume_1_of_N.pdf`, `Volume_2_of_N.pdf`, ... whenever total pages
      exceed `volumeCapPages` (e.g., 500 for Case Center) OR resulting file exceeds `volumeCapMb`
      (e.g., 30 MB for Ontario JSO / 35 MB for US CM/ECF), with per-volume TOC, bookmarks,
      and clickable TOC links!

ZERO network access. Reads JSON manifest from stdin or `--input <file>` and writes
JSON summary to stdout.
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zlib
from datetime import datetime, timezone
from xml.sax.saxutils import escape as xml_escape

LETTER_W = 612.0  # 8.5 in
LETTER_H = 792.0  # 11.0 in

NARROW_CHARS = set("ilI1.,;:'|!()[]` ")
MEDIUM_NARROW = set("fjrt-\\\"/")
WIDE_CHARS = set("mwMW@#%&QOGD")


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def to_winansi_bytes(text: str) -> bytes:
    replacements = {
        "\u2014": "\u2014",
        "\u2013": "\u2013",
        "\u2018": "\u2018",
        "\u2019": "\u2019",
        "\u201c": "\u201c",
        "\u201d": "\u201d",
        "\u00a0": " ",
        "\u2022": "\u2022",
        "\u2264": "<=",
        "\u2265": ">=",
        "\u2260": "!=",
        "\u2192": "->",
    }
    cleaned = []
    for ch in text:
        if ch in replacements:
            cleaned.append(replacements[ch])
        else:
            try:
                ch.encode("cp1252")
                cleaned.append(ch)
            except UnicodeEncodeError:
                cleaned.append("?")
    return "".join(cleaned).encode("cp1252", errors="replace")


def pdf_escape_bytes(raw: bytes) -> bytes:
    out = bytearray()
    for b in raw:
        if b == 0x5C:
            out.extend(b"\\\\")
        elif b == 0x28:
            out.extend(b"\\(")
        elif b == 0x29:
            out.extend(b"\\)")
        elif b == 0x0D:
            out.extend(b"\\r")
        elif b == 0x0A:
            out.extend(b"\\n")
        elif b < 0x20 or b >= 0x7F:
            out.extend(f"\\{b:03o}".encode("ascii"))
        else:
            out.append(b)
    return bytes(out)


def pdf_str(text: str) -> bytes:
    return b"(" + pdf_escape_bytes(to_winansi_bytes(text)) + b")"


def pdf_ascii_str(text: str) -> bytes:
    safe = text.encode("ascii", errors="replace")
    return b"(" + pdf_escape_bytes(safe) + b")"


def ps_pdfmark_str(text: str) -> str:
    """Encode string safely as a PostScript literal string for pdfmark (/Title, /DOCINFO)."""
    raw = to_winansi_bytes(text)
    escaped = pdf_escape_bytes(raw).decode("ascii")
    return f"({escaped})"


def approx_char_width(ch: str, bold: bool = False, sans: bool = False) -> float:
    if ch == " ":
        base = 0.27 if not sans else 0.28
    elif ch in NARROW_CHARS:
        base = 0.28
    elif ch in MEDIUM_NARROW:
        base = 0.34
    elif ch in WIDE_CHARS:
        base = 0.78 if not sans else 0.80
    elif ch.isupper():
        base = 0.66 if not sans else 0.68
    elif ch.isdigit():
        base = 0.52 if not sans else 0.56
    else:
        base = 0.47 if not sans else 0.52
    return base * (1.05 if bold else 1.0)


def measure_text_pt(text: str, font_size: float, bold: bool = False, sans: bool = False) -> float:
    return sum(approx_char_width(ch, bold=bold, sans=sans) for ch in text) * font_size


def wrap_text_lines(
    text: str,
    max_width_pt: float,
    font_size: float,
    bold: bool = False,
    sans: bool = False,
) -> list[str]:
    result: list[str] = []
    for raw_line in text.split("\n"):
        if not raw_line.strip():
            result.append("")
            continue
        words = raw_line.split(" ")
        cur = ""
        for word in words:
            candidate = word if not cur else f"{cur} {word}"
            if measure_text_pt(candidate, font_size, bold=bold, sans=sans) <= max_width_pt:
                cur = candidate
            else:
                if cur:
                    result.append(cur)
                if measure_text_pt(word, font_size, bold=bold, sans=sans) > max_width_pt:
                    chunk = ""
                    for ch in word:
                        if measure_text_pt(chunk + ch, font_size, bold=bold, sans=sans) > max_width_pt and chunk:
                            result.append(chunk)
                            chunk = ch
                        else:
                            chunk += ch
                    cur = chunk
                else:
                    cur = word
        if cur:
            result.append(cur)
    return result or [""]


def scrubbed_env() -> dict[str, str]:
    return {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "TZ": "UTC",
        "HTTP_PROXY": "",
        "HTTPS_PROXY": "",
        "ALL_PROXY": "",
    }


def get_pdf_page_count(pdf_path: str) -> int:
    """Count PDF pages using `pdfinfo`, falling back to raw PDF object inspection."""
    pdfinfo_bin = shutil.which("pdfinfo")
    if pdfinfo_bin:
        try:
            proc = subprocess.run(
                [pdfinfo_bin, pdf_path],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=15,
                check=False,
                env=scrubbed_env(),
            )
            if proc.returncode == 0:
                out = proc.stdout.decode("utf-8", errors="replace")
                m = re.search(r"^Pages:\s+(\d+)", out, re.MULTILINE)
                if m:
                    return max(1, int(m.group(1)))
        except Exception:
            pass

    # Pure-Python fallback
    with open(pdf_path, "rb") as f:
        raw = f.read().decode("latin1")
    pages = re.findall(r"/Type\s*/Page\b(?!s)", raw)
    if pages:
        return len(pages)
    m_count = re.search(r"/Count\s+(\d+)", raw)
    if m_count:
        return max(1, int(m_count.group(1)))
    return 1


def extract_first_page_text(pdf_path: str) -> str:
    pdftotext_bin = shutil.which("pdftotext")
    if not pdftotext_bin:
        return ""
    try:
        proc = subprocess.run(
            [pdftotext_bin, "-f", "1", "-l", "1", pdf_path, "-"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=10,
            check=False,
            env=scrubbed_env(),
        )
        if proc.returncode == 0:
            return proc.stdout.decode("utf-8", errors="replace")
    except Exception:
        pass
    return ""


def exhibit_has_endorsement_page(pdf_path: str, exhibit_letter: str) -> bool:
    """Detect whether page 1 of an exhibit PDF already contains an exhibit cover endorsement."""
    txt = extract_first_page_text(pdf_path)
    if not txt.strip():
        return False
    letter_esc = re.escape(exhibit_letter.strip())
    patterns = [
        rf'this\s+is\s+exhibit\s+["\'\u201c\u201d]?{letter_esc}["\'\u201c\u201d]?\s+referred\s+to\s+in',
        rf'pi[èe]ce\s+[«"\']?\s*{letter_esc}\s*[»"\']?\s+mentionn[ée]e\s+dans',
        rf'exhibit\s+["\'\u201c\u201d]?{letter_esc}["\'\u201c\u201d]?[\s\S]{{0,120}}(?:affidavit\s+of|declaration\s+of)',
    ]
    for pat in patterns:
        if re.search(pat, txt, re.IGNORECASE):
            return True
    return False


def detect_pdfa_markers(pdf_path: str) -> bool:
    """Verify archival PDF/A markers (OutputIntents + XMP pdfaid:part or GTS_PDFA1)."""
    try:
        with open(pdf_path, "rb") as f:
            raw = f.read()
        latin1 = raw.decode("latin1")
        if "pdfaid:part" in latin1 or "/GTS_PDFA1" in latin1:
            return True
        if "/OutputIntents" in latin1 and "/Metadata" in latin1:
            return True
    except Exception:
        pass
    return False


# ==============================================================================
# PURE-PYTHON COURT PDF GENERATOR (TOC, EXHIBIT COVERS, SCHEDULES, BACKSHEET)
# ==============================================================================

class SimpleCourtPdf:
    """Lightweight deterministic Letter-size PDF 1.7 writer for court cover/TOC/schedule pages."""

    def __init__(
        self,
        *,
        title: str,
        watermark: str = "",
        left_margin: float = 72.0,
        right_margin: float = 72.0,
        top_margin: float = 72.0,
        bottom_margin: float = 72.0,
        show_page_numbers: bool = False,
    ):
        self.title = title
        self.watermark = watermark
        self.page_w = LETTER_W
        self.page_h = LETTER_H
        self.left_m = left_margin
        self.right_m = right_margin
        self.top_m = top_margin
        self.bottom_m = bottom_margin
        self.content_w = self.page_w - self.left_m - self.right_m
        self.show_page_numbers = show_page_numbers
        self.pages: list[dict] = []
        self.new_page()

    def current_page(self) -> dict:
        return self.pages[-1]

    def new_page(self) -> None:
        pnum = len(self.pages) + 1
        page = {"number": pnum, "ops": [], "annots": []}
        self.pages.append(page)
        self.y = self.page_h - self.top_m

        if self.watermark:
            hdr_y = self.page_h - 32.0
            wm_w = measure_text_pt(self.watermark, 8.0, bold=True, sans=False)
            wm_x = max(24.0, (self.page_w - wm_w) / 2.0)
            page["ops"].append(
                b"q 0.55 0.05 0.05 rg BT /F2 8 Tf "
                + f"{wm_x:.2f} {hdr_y:.2f} Td ".encode("ascii")
                + pdf_str(self.watermark)
                + b" Tj ET Q\n"
            )
            angle = math.radians(38.0)
            c, s = math.cos(angle), math.sin(angle)
            short_wm = "UNSWORN DRAFT" if "UNSWORN" in self.watermark.upper() else "DRAFT"
            page["ops"].append(
                b"q 0.90 0.90 0.90 rg BT /F2 42 Tf "
                + f"{c:.4f} {s:.4f} {-s:.4f} {c:.4f} 145 260 Tm ".encode("ascii")
                + pdf_str(short_wm)
                + b" Tj ET Q\n"
            )

        if self.show_page_numbers:
            lbl = f"- {pnum} -"
            lw = measure_text_pt(lbl, 10.0)
            lx = (self.page_w - lw) / 2.0
            page["ops"].append(
                b"q 0.30 0.30 0.30 rg BT /F1 10 Tf "
                + f"{lx:.2f} 34.00 Td ".encode("ascii")
                + pdf_str(lbl)
                + b" Tj ET Q\n"
            )

    def ensure_space(self, needed_pt: float) -> None:
        if (self.y - needed_pt) < self.bottom_m:
            self.new_page()

    def draw_rule(self, thickness: float = 0.75, color_rgb: tuple[float, float, float] = (0.15, 0.15, 0.15), space_after: float = 8.0) -> None:
        self.ensure_space(thickness + space_after + 4.0)
        page = self.current_page()
        r, g, b = color_rgb
        y_line = self.y - 2.0
        page["ops"].append(
            f"q {r:.3f} {g:.3f} {b:.3f} RG {thickness:.2f} w {self.left_m:.2f} {y_line:.2f} m {self.page_w - self.right_m:.2f} {y_line:.2f} l S Q\n".encode("ascii")
        )
        self.y -= space_after

    def draw_text(
        self,
        text: str,
        *,
        align: str = "left",
        bold: bool = False,
        italic: bool = False,
        font_size: float = 12.0,
        leading_mult: float = 1.35,
        indent_left: float = 0.0,
        hanging: float = 0.0,
        space_before: float = 0.0,
        space_after: float = 6.0,
        color_rgb: tuple[float, float, float] = (0.0, 0.0, 0.0),
        uri_url: str | None = None,
    ) -> list[tuple[int, tuple[float, float, float, float]]]:
        """Draw wrapped text and return list of (page_number, bbox) for each drawn line."""
        if space_before > 0 and self.y < (self.page_h - self.top_m - 1.0):
            self.y -= space_before
        leading = font_size * leading_mult
        avail_w = max(80.0, self.content_w - indent_left)
        lines = wrap_text_lines(text, avail_w, font_size, bold=bold)
        fkey = b"/F2" if bold else (b"/F3" if italic else b"/F1")
        r, g, b = color_rgb
        boxes: list[tuple[int, tuple[float, float, float, float]]] = []

        for idx, line in enumerate(lines):
            self.ensure_space(leading)
            page = self.current_page()
            x_base = self.left_m + indent_left - (hanging if idx == 0 else 0.0)
            line_w = measure_text_pt(line, font_size, bold=bold)
            if align == "center":
                x = self.left_m + max(0.0, (self.content_w - line_w) / 2.0)
            elif align == "right":
                x = self.page_w - self.right_m - line_w
            else:
                x = x_base

            baseline_y = self.y - font_size
            page["ops"].append(
                f"q {r:.3f} {g:.3f} {b:.3f} rg BT ".encode("ascii")
                + fkey
                + f" {font_size:.2f} Tf {x:.2f} {baseline_y:.2f} Td ".encode("ascii")
                + pdf_str(line)
                + b" Tj ET Q\n"
            )
            rect = (x, baseline_y - 2.0, min(self.page_w - self.right_m, x + max(line_w, 40.0)), baseline_y + font_size)
            boxes.append((page["number"], rect))

            if uri_url and line.strip():
                page["ops"].append(
                    f"q {r:.3f} {g:.3f} {b:.3f} RG 0.6 w {rect[0]:.2f} {baseline_y - 1.5:.2f} m {rect[2]:.2f} {baseline_y - 1.5:.2f} l S Q\n".encode("ascii")
                )
                page["annots"].append({"rect": rect, "url": uri_url})

            self.y -= leading

        self.y -= space_after
        return boxes

    def draw_toc_row(
        self,
        tab_col: str,
        desc_col: str,
        page_col: str,
        *,
        font_size: float = 11.0,
        bold: bool = False,
        is_header: bool = False,
    ) -> tuple[int, tuple[float, float, float, float]]:
        """Draw a structured 3-column TOC row and return (page_num, clickable_rect)."""
        col1_x = self.left_m
        col1_w = 104.0
        col3_w = 46.0
        col2_x = col1_x + col1_w + 8.0
        col2_w = self.content_w - col1_w - col3_w - 16.0
        col3_right_x = self.page_w - self.right_m

        desc_lines = wrap_text_lines(desc_col, col2_w, font_size, bold=bold)
        tab_lines = wrap_text_lines(tab_col, col1_w, font_size, bold=True if not is_header else bold)
        row_lines = max(len(desc_lines), len(tab_lines), 1)
        leading = font_size * 1.35
        row_height = row_lines * leading + 6.0

        self.ensure_space(row_height)
        page = self.current_page()
        top_y = self.y
        r, g, b = (0.08, 0.08, 0.08) if is_header else (0.0, 0.0, 0.0)
        desc_color = (0.08, 0.08, 0.08) if is_header else (0.04, 0.22, 0.56)

        if is_header:
            # Subtle header shading bar (opaque light gray — PDF/A-2b safe!)
            page["ops"].append(
                f"q 0.93 0.94 0.96 rg {self.left_m - 4.0:.2f} {top_y - row_height + 3.0:.2f} {self.content_w + 8.0:.2f} {row_height:.2f} re f Q\n".encode("ascii")
            )

        for i in range(row_lines):
            baseline_y = top_y - (i + 1) * font_size - i * (leading - font_size) - 1.0
            if i < len(tab_lines):
                fkey_t = b"/F2"
                page["ops"].append(
                    f"q {r:.3f} {g:.3f} {b:.3f} rg BT ".encode("ascii")
                    + fkey_t
                    + f" {font_size:.2f} Tf {col1_x:.2f} {baseline_y:.2f} Td ".encode("ascii")
                    + pdf_str(tab_lines[i])
                    + b" Tj ET Q\n"
                )
            if i < len(desc_lines):
                fkey_d = b"/F2" if (bold or is_header) else b"/F1"
                dr, dg, db = desc_color
                page["ops"].append(
                    f"q {dr:.3f} {dg:.3f} {db:.3f} rg BT ".encode("ascii")
                    + fkey_d
                    + f" {font_size:.2f} Tf {col2_x:.2f} {baseline_y:.2f} Td ".encode("ascii")
                    + pdf_str(desc_lines[i])
                    + b" Tj ET Q\n"
                )
            if i == 0:
                fkey_p = b"/F2" if (bold or is_header) else b"/F1"
                pw = measure_text_pt(page_col, font_size, bold=(bold or is_header))
                px = col3_right_x - pw
                page["ops"].append(
                    f"q {r:.3f} {g:.3f} {b:.3f} rg BT ".encode("ascii")
                    + fkey_p
                    + f" {font_size:.2f} Tf {px:.2f} {baseline_y:.2f} Td ".encode("ascii")
                    + pdf_str(page_col)
                    + b" Tj ET Q\n"
                )

        # Light bottom hairline separator
        sep_y = top_y - row_height + 2.0
        line_w = 0.8 if is_header else 0.35
        line_c = 0.25 if is_header else 0.80
        page["ops"].append(
            f"q {line_c:.2f} {line_c:.2f} {line_c:.2f} RG {line_w:.2f} w {self.left_m:.2f} {sep_y:.2f} m {self.page_w - self.right_m:.2f} {sep_y:.2f} l S Q\n".encode("ascii")
        )

        self.y -= row_height + 2.0
        rect = (self.left_m, sep_y, self.page_w - self.right_m, top_y)
        return (page["number"], rect)

    def write(self, output_path: str) -> None:
        objects: list[bytes] = []

        def add_obj(data: bytes) -> int:
            objects.append(data)
            return len(objects)

        f1_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>")
        f2_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding >>")
        f3_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic /Encoding /WinAnsiEncoding >>")

        pages_id = add_obj(b"")
        page_ids: list[int] = []
        for page in self.pages:
            raw_stream = b"".join(page["ops"])
            compressed = zlib.compress(raw_stream, level=6)
            cid = add_obj(
                f"<< /Length {len(compressed)} /Filter /FlateDecode >>\nstream\n".encode("ascii")
                + compressed
                + b"\nendstream"
            )
            annot_ids: list[int] = []
            for an in page["annots"]:
                x1, y1, x2, y2 = an["rect"]
                aid = add_obj(
                    f"<< /Type /Annot /Subtype /Link /F 4 /Rect [{x1:.2f} {y1:.2f} {x2:.2f} {y2:.2f}] /Border [0 0 0] /A << /S /URI /URI ".encode("ascii")
                    + pdf_ascii_str(an["url"])
                    + b" >> >>"
                )
                annot_ids.append(aid)
            annots_str = (
                b" /Annots [" + b" ".join(f"{aid} 0 R".encode("ascii") for aid in annot_ids) + b"]"
                if annot_ids
                else b""
            )
            pid = add_obj(
                f"<< /Type /Page /Parent {pages_id} 0 R "
                f"/MediaBox [0 0 {self.page_w:.2f} {self.page_h:.2f}] "
                f"/Resources << /Font << /F1 {f1_id} 0 R /F2 {f2_id} 0 R /F3 {f3_id} 0 R >> >> "
                f"/Contents {cid} 0 R".encode("ascii")
                + annots_str
                + b" >>"
            )
            page_ids.append(pid)

        kids = b" ".join(f"{pid} 0 R".encode("ascii") for pid in page_ids)
        objects[pages_id - 1] = b"<< /Type /Pages /Kids [" + kids + f"] /Count {len(page_ids)} >>".encode("ascii")

        catalog_id = add_obj(f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode("ascii"))
        info_id = add_obj(
            b"<< /Title " + pdf_str(self.title)
            + b" /Creator " + pdf_str("Agent Director Legal Workbench Motion Record Bundler")
            + b" >>"
        )

        out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
        offsets = [0]
        for idx, body in enumerate(objects, 1):
            offsets.append(len(out))
            out.extend(f"{idx} 0 obj\n".encode("ascii"))
            out.extend(body)
            out.extend(b"\nendobj\n")

        xref_pos = len(out)
        out.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode("ascii"))
        for off in offsets[1:]:
            out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
        out.extend(
            f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R /Info {info_id} 0 R >>\n"
            f"startxref\n{xref_pos}\n%%EOF\n".encode("ascii")
        )
        with open(output_path, "wb") as f:
            f.write(out)


# ==============================================================================
# COURT PAGE RENDERERS (STYLE OF CAUSE, EXHIBIT COVERS, SCHEDULES, TOC, BACKSHEET)
# ==============================================================================

def normalize_watermark(val) -> str:
    if isinstance(val, str):
        return val.strip()
    if val is True:
        return "UNSWORN DRAFT — FOR HUMAN REVIEW AND VERIFICATION BEFORE FILING"
    return ""


def draw_caption_header(pdf: SimpleCourtPdf, manifest: dict) -> None:
    court_file = (manifest.get("courtFileNumber") or "").strip()
    court_name = (manifest.get("courtName") or "COURT RECORD").strip()
    jurisdiction = (manifest.get("jurisdiction") or "").strip()

    if court_file:
        pdf.draw_text(f"Court File No.: {court_file}", align="right", bold=True, font_size=11.0, space_after=4.0)
    if jurisdiction:
        pdf.draw_text(f"Jurisdiction: {jurisdiction}", align="right", italic=True, font_size=9.5, space_after=6.0)

    pdf.draw_text(court_name.upper(), align="center", bold=True, font_size=13.0, space_after=8.0)

    soc = manifest.get("styleOfCause")
    if isinstance(soc, str) and soc.strip():
        pdf.draw_text(soc.strip(), align="center", bold=True, font_size=11.0, space_after=10.0)
    elif isinstance(soc, dict):
        applicants = soc.get("applicants") or soc.get("applicantsOrPlaintiffs") or []
        respondents = soc.get("respondents") or soc.get("respondentsOrDefendants") or []
        app_role = soc.get("applicantRole") or soc.get("applicantRoleLabel") or "Moving Party / Applicant"
        resp_role = soc.get("respondentRole") or soc.get("respondentRoleLabel") or "Responding Party / Respondent"
        if applicants or respondents:
            pdf.draw_text("BETWEEN:", align="left", bold=True, font_size=10.5, space_after=3.0)
            for a in applicants:
                pdf.draw_text(str(a), align="center", bold=True, font_size=11.0, space_after=2.0)
            pdf.draw_text(str(app_role), align="right", italic=True, font_size=10.0, space_after=4.0)
            pdf.draw_text("- and -", align="center", font_size=10.5, space_after=4.0)
            for r in respondents:
                pdf.draw_text(str(r), align="center", bold=True, font_size=11.0, space_after=2.0)
            pdf.draw_text(str(resp_role), align="right", italic=True, font_size=10.0, space_after=10.0)


def render_exhibit_cover_pdf(output_path: str, manifest: dict, tab: dict, watermark: str) -> None:
    letter = str(tab.get("exhibitLetter") or "A").strip().upper()
    label = str(tab.get("label") or f'Exhibit "{letter}"').strip()
    deponent = str(tab.get("deponentName") or manifest.get("deponentName") or "[DEPONENT NAME]").strip()
    municipality = str(manifest.get("deponentMunicipality") or "[City/Town of ________]").strip()
    province = str(manifest.get("deponentProvince") or "Ontario").strip()

    pdf = SimpleCourtPdf(title=f'Exhibit "{letter}" Cover Endorsement', watermark=watermark)
    draw_caption_header(pdf, manifest)
    pdf.draw_rule(thickness=0.75, space_after=28.0)

    pdf.y = min(pdf.y, 540.0)
    pdf.draw_text(f'EXHIBIT "{letter}"', align="center", bold=True, font_size=16.0, space_after=10.0)
    pdf.draw_text(label, align="center", bold=True, font_size=12.5, space_after=24.0)

    template = manifest.get("exhibitEndorsementTemplate")
    if isinstance(template, str) and template.strip():
        endorsement = (
            template.replace("{letter}", letter)
            .replace("{deponent_name}", deponent)
            .replace("{municipality}", municipality)
            .replace("{province}", province)
        )
    else:
        endorsement = (
            f'This is Exhibit "{letter}" referred to in the Affidavit of {deponent},\n'
            f"sworn (or affirmed) before me at the {municipality}, in the Province of {province},\n"
            f"this _____ day of ________________, 20____.\n\n"
            f"_____________________________________________\n"
            f"A Commissioner for Taking Affidavits (or as may be)"
        )

    pdf.draw_text(endorsement, align="center", font_size=12.0, leading_mult=1.5, space_after=26.0)

    meta_parts = []
    if tab.get("sourceFilename"):
        meta_parts.append(f"Original Exhibit File: {tab['sourceFilename']}")
    if tab.get("sha256"):
        meta_parts.append(f"Original SHA-256: {tab['sha256']}")
    if meta_parts:
        pdf.draw_text("\n".join(meta_parts), align="center", italic=True, font_size=9.5, color_rgb=(0.25, 0.25, 0.25), space_after=6.0)

    pdf.write(output_path)


def render_schedule_a_pdf(output_path: str, manifest: dict, schedule_a: list[dict], watermark: str) -> None:
    pdf = SimpleCourtPdf(title='Schedule "A" — List of Authorities', watermark=watermark)
    draw_caption_header(pdf, manifest)
    pdf.draw_rule(thickness=0.75, space_after=12.0)
    pdf.draw_text('SCHEDULE "A" — LIST OF AUTHORITIES', align="center", bold=True, font_size=13.0, space_after=6.0)
    pdf.draw_text(
        "Rule 4.06.1 Verified Authorities Only (Unverified Citations Excluded)",
        align="center",
        italic=True,
        font_size=10.0,
        color_rgb=(0.25, 0.25, 0.25),
        space_after=14.0,
    )

    if not schedule_a:
        pdf.draw_text("No verified case authorities recorded for this matter.", font_size=11.5, space_after=10.0)
    else:
        for idx, item in enumerate(schedule_a, 1):
            cite = str(item.get("citation") or item.get("canonicalCitation") or "").strip()
            case_name = str(item.get("caseName") or "").strip()
            pins = str(item.get("pinpointsFormatted") or "").strip()
            badge = str(item.get("verificationBadge") or item.get("verificationDepth") or "").strip()
            url = item.get("canliiUrl")
            treatment = str(item.get("treatmentStatus") or "").strip()

            heading_line = f"{idx}.  "
            if case_name and case_name.lower() != cite.lower():
                heading_line += f"{case_name}, {cite}"
            else:
                heading_line += cite
            if pins:
                heading_line += f" — {pins}"

            pdf.draw_text(
                heading_line,
                bold=True,
                font_size=11.5,
                indent_left=22.0,
                hanging=22.0,
                space_after=2.0,
                color_rgb=(0.02, 0.25, 0.65) if url else (0.0, 0.0, 0.0),
                uri_url=url if isinstance(url, str) and url.startswith("https://") else None,
            )

            meta_bits = []
            if badge:
                meta_bits.append(f"Verification: [{badge}]")
            if treatment and treatment != "unknown":
                meta_bits.append(f"Treatment: {treatment}")
            if url:
                meta_bits.append(f"Link: {url}")
            if meta_bits:
                pdf.draw_text(
                    " | ".join(meta_bits),
                    italic=True,
                    font_size=9.5,
                    indent_left=22.0,
                    space_after=8.0,
                    color_rgb=(0.28, 0.28, 0.28),
                )

    pdf.write(output_path)


def render_schedule_b_pdf(output_path: str, manifest: dict, schedule_b: list[dict], watermark: str) -> None:
    pdf = SimpleCourtPdf(title='Schedule "B" — Text of Statutes, Regulations and Rules', watermark=watermark)
    draw_caption_header(pdf, manifest)
    pdf.draw_rule(thickness=0.75, space_after=12.0)
    pdf.draw_text('SCHEDULE "B" — TEXT OF STATUTES, REGULATIONS AND RULES', align="center", bold=True, font_size=13.0, space_after=14.0)

    if not schedule_b:
        pdf.draw_text("No verified legislation or statutory rules recorded for this matter.", font_size=11.5, space_after=10.0)
    else:
        for idx, st in enumerate(schedule_b, 1):
            title = str(st.get("title") or st.get("citation") or f"Provision {idx}").strip()
            badge = str(st.get("verificationBadge") or "").strip()
            url = st.get("canliiUrl")
            body = str(st.get("text") or "").strip()

            hdr = f"{idx}.  {title}" + (f"  [{badge}]" if badge else "")
            pdf.draw_text(
                hdr,
                bold=True,
                font_size=11.5,
                space_before=6.0,
                space_after=4.0,
                color_rgb=(0.02, 0.25, 0.65) if url else (0.0, 0.0, 0.0),
                uri_url=url if isinstance(url, str) and url.startswith("https://") else None,
            )
            if body:
                pdf.draw_text(body, font_size=10.5, indent_left=16.0, leading_mult=1.3, space_after=10.0)
            else:
                pdf.draw_text(
                    "[Verified metadata only — retrieve and attach official in-force statutory text prior to filing.]",
                    italic=True,
                    font_size=10.0,
                    indent_left=16.0,
                    color_rgb=(0.45, 0.20, 0.05),
                    space_after=10.0,
                )

    pdf.write(output_path)


def render_backsheet_pdf(
    output_path: str,
    manifest: dict,
    backsheet_cfg: dict,
    volume_num: int,
    total_volumes: int,
    watermark: str,
) -> None:
    jurisdiction = str(manifest.get("jurisdiction") or "").lower()
    form_code = str(backsheet_cfg.get("formCode") or ("4C" if jurisdiction == "ca-on-scj-civil" else "")).strip()
    doc_title = str(backsheet_cfg.get("documentTitle") or manifest.get("title") or "MOTION RECORD").strip()
    if total_volumes > 1:
        doc_title = f"{doc_title} (VOLUME {volume_num} OF {total_volumes})"

    heading = f"FORM {form_code} — BACKSHEET" if form_code else "BACKSHEET"
    pdf = SimpleCourtPdf(title=heading, watermark=watermark)

    court_file = (manifest.get("courtFileNumber") or "[TO BE ASSIGNED]").strip()
    court_name = (manifest.get("courtName") or "COURT RECORD").strip()

    pdf.draw_text(heading, align="center", bold=True, font_size=13.0, space_after=10.0)
    pdf.draw_text(f"Court File No.: {court_file}", align="right", bold=True, font_size=11.5, space_after=14.0)
    pdf.draw_text(court_name.upper(), align="center", bold=True, font_size=12.5, space_after=10.0)

    soc = manifest.get("styleOfCause")
    if isinstance(soc, str) and soc.strip():
        pdf.draw_text(soc.strip(), align="center", font_size=11.5, space_after=18.0)
    elif isinstance(soc, dict):
        apps = soc.get("applicants") or soc.get("applicantsOrPlaintiffs") or []
        resps = soc.get("respondents") or soc.get("respondentsOrDefendants") or []
        if apps or resps:
            pdf.draw_text(f"{', '.join(map(str, apps))}  v.  {', '.join(map(str, resps))}", align="center", font_size=11.5, space_after=18.0)

    pdf.draw_rule(thickness=1.0, space_after=22.0)
    pdf.draw_text(doc_title.upper(), align="center", bold=True, font_size=14.0, space_after=22.0)
    pdf.draw_rule(thickness=1.0, space_after=28.0)

    filer = backsheet_cfg.get("filer") or manifest.get("filer") or {}
    filer_lines = [
        filer.get("name") or "[LAWYER / SELF-REPRESENTED LITIGANT NAME]",
        filer.get("firmOrRole") or "[Firm Name / Self-Represented Litigant]",
        f"Bar / LSO #: {filer['barNumber']}" if filer.get("barNumber") else "Counsel / Self-Represented Litigant Contact Information",
        filer.get("address") or "[Street Address, City, Province/State, Postal/ZIP Code]",
        f"Tel: {filer.get('phone') or '[Phone]'} | Email: {filer.get('email') or '[Email]'}",
    ]
    pdf.draw_text("\n".join(filer_lines), align="left", font_size=11.5, leading_mult=1.45, space_after=10.0)
    pdf.write(output_path)


def render_toc_pdf(
    output_path: str,
    manifest: dict,
    entries: list[dict],
    volume_num: int,
    total_volumes: int,
    watermark: str,
) -> tuple[int, list[dict]]:
    """
    Render the Table of Contents PDF and return `(toc_page_count, link_specs)` where each
    link_spec is `{ srcPage, rect, targetPage, label }`.
    """
    title = str(manifest.get("title") or "MOTION RECORD").strip()
    pdf = SimpleCourtPdf(title=f"{title} — Table of Contents", watermark=watermark)
    draw_caption_header(pdf, manifest)
    pdf.draw_rule(thickness=1.0, space_after=10.0)

    heading = title.upper()
    if total_volumes > 1:
        heading = f"{heading} — VOLUME {volume_num} OF {total_volumes}"
    pdf.draw_text(heading, align="center", bold=True, font_size=14.0, space_after=4.0)
    pdf.draw_text("TABLE OF CONTENTS / INDEX", align="center", bold=True, font_size=12.0, space_after=12.0)

    pdf.draw_toc_row("TAB / ITEM", "DOCUMENT DESCRIPTION", "PAGE", font_size=10.5, bold=True, is_header=True)

    link_specs: list[dict] = []
    for ent in entries:
        src_pg, rect = pdf.draw_toc_row(
            ent["colTab"],
            ent["colDesc"],
            str(ent["startPage"]),
            font_size=10.5,
            bold=False,
            is_header=False,
        )
        link_specs.append(
            {
                "srcPage": src_pg,
                "rect": rect,
                "targetPage": ent["startPage"],
                "label": ent["bookmarkLabel"],
            }
        )

    pdf.write(output_path)
    return (len(pdf.pages), link_specs)


# ==============================================================================
# GHOSTSCRIPT SLICING & PDF/A-2b MERGE WITH PDFMARK /OUT & /LNK
# ==============================================================================

def slice_pdf_pages(src_pdf: str, dst_pdf: str, first_page: int, last_page: int) -> None:
    """Slice [first_page..last_page] quickly using Poppler pdfseparate+pdfunite, falling back to Ghostscript."""
    pdfsep = shutil.which("pdfseparate")
    pdfunite = shutil.which("pdfunite")
    if pdfsep and pdfunite:
        slice_dir = tempfile.mkdtemp(prefix=".slice-", dir=os.path.dirname(os.path.abspath(dst_pdf)) or ".")
        try:
            pattern = os.path.join(slice_dir, "p-%06d.pdf")
            p1 = subprocess.run(
                [pdfsep, "-f", str(first_page), "-l", str(last_page), "--", src_pdf, pattern],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=60,
                check=False,
                env=scrubbed_env(),
            )
            if p1.returncode == 0:
                parts = sorted(
                    os.path.join(slice_dir, fn)
                    for fn in os.listdir(slice_dir)
                    if fn.startswith("p-") and fn.endswith(".pdf")
                )
                if len(parts) == 1:
                    shutil.copyfile(parts[0], dst_pdf)
                    return
                if len(parts) > 1:
                    p2 = subprocess.run(
                        [pdfunite, *parts, dst_pdf],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        timeout=60,
                        check=False,
                        env=scrubbed_env(),
                    )
                    if p2.returncode == 0 and os.path.isfile(dst_pdf) and os.path.getsize(dst_pdf) > 200:
                        return
        finally:
            shutil.rmtree(slice_dir, ignore_errors=True)

    gs_bin = shutil.which("gs")
    if not gs_bin:
        raise RuntimeError("Ghostscript (`gs`) is required to slice PDF page ranges.")
    cmd = [
        gs_bin,
        "-dSAFER",
        "-P-",
        "-dBATCH",
        "-dNOPAUSE",
        "-q",
        "-sDEVICE=pdfwrite",
        "-dDetectDuplicateImages=true",
        f"-dFirstPage={first_page}",
        f"-dLastPage={last_page}",
        f"-sOutputFile={dst_pdf}",
        "-f",
        src_pdf,
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120, check=False, env=scrubbed_env())
    if proc.returncode != 0 or not os.path.exists(dst_pdf):
        raise RuntimeError(f"Ghostscript page slice failed ({first_page}-{last_page}): {proc.stderr.decode('utf-8', errors='replace')[:300]}")


def merge_volume_with_gs(
    input_pdfs: list[str],
    output_pdf: str,
    *,
    title: str,
    bookmarks: list[dict],
    toc_links: list[dict],
    temp_dir: str,
    prefer_pdfa: bool = True,
) -> tuple[bool, list[str]]:
    """
    Merge `input_pdfs` into `output_pdf` via Ghostscript with PDF/A-2b, `/OUT` bookmarks,
    clickable TOC `/LNK` annotations, and `/PageLabels`.
    Returns `(is_pdfa, warnings)`.
    """
    gs_bin = shutil.which("gs")
    if not gs_bin:
        raise RuntimeError("Ghostscript (`gs`) binary not found in PATH.")

    warnings: list[str] = []
    icc_candidates = sorted(glob.glob("/usr/share/ghostscript/*/iccprofiles/default_rgb.icc"))
    icc_path = icc_candidates[-1] if (prefer_pdfa and icc_candidates) else None

    pdfa_def_path = os.path.join(temp_dir, "PDFA_def.ps")
    marks_path = os.path.join(temp_dir, "pdfmarks.ps")

    if icc_path:
        pdfa_ps = f"""%!
/ICCProfile ({icc_path}) def
[/_objdef {{icc_PDFA}} /type /stream /OBJ pdfmark
[{{icc_PDFA}} <</N 3 >> /PUT pdfmark
[{{icc_PDFA}} ICCProfile (r) file /PUT pdfmark
[/_objdef {{OutputIntent_PDFA}} /type /dict /OBJ pdfmark
[{{OutputIntent_PDFA}} <<
  /Type /OutputIntent
  /S /GTS_PDFA1
  /DestOutputProfile {{icc_PDFA}}
  /OutputConditionIdentifier (sRGB IEC61966-2.1)
>> /PUT pdfmark
[{{Catalog}} <<
  /OutputIntents [{{OutputIntent_PDFA}}]
  /PageMode /UseOutlines
  /PageLabels << /Nums [0 << /S /D /St 1 >>] >>
>> /PUT pdfmark
[ /Title {ps_pdfmark_str(title)}
  /Creator (Agent Director Legal Workbench Motion Record Bundler)
  /DOCINFO pdfmark
"""
    else:
        pdfa_ps = f"""%!
[{{Catalog}} <<
  /PageMode /UseOutlines
  /PageLabels << /Nums [0 << /S /D /St 1 >>] >>
>> /PUT pdfmark
[ /Title {ps_pdfmark_str(title)}
  /Creator (Agent Director Legal Workbench Motion Record Bundler)
  /DOCINFO pdfmark
"""
    with open(pdfa_def_path, "w", encoding="ascii") as f:
        f.write(pdfa_ps)

    mark_lines = ["%!"]
    # Level-1 /OUT outline bookmarks pointing to exact 1-based page
    for bm in bookmarks:
        pg = max(1, int(bm["page"]))
        mark_lines.append(f"[ /Page {pg} /View [/FitH 792] /Title {ps_pdfmark_str(bm['label'])} /OUT pdfmark")

    # Clickable TOC /LNK annotations (with /F 4 Print flag for PDF/A-2b compliance!)
    for lnk in toc_links:
        src_pg = max(1, int(lnk["srcPage"]))
        dst_pg = max(1, int(lnk["targetPage"]))
        x1, y1, x2, y2 = lnk["rect"]
        mark_lines.append(
            f"[ /SrcPg {src_pg} /Rect [{x1:.2f} {y1:.2f} {x2:.2f} {y2:.2f}] "
            f"/Border [0 0 0] /F 4 /Page {dst_pg} /View [/FitH 792] /LNK pdfmark"
        )

    with open(marks_path, "w", encoding="ascii") as f:
        f.write("\n".join(mark_lines) + "\n")

    # Preserve court-mandated 300 DPI scan clarity while deduplicating repeated embedded images;
    # automatic volume splitting handles court portal single-file size caps without degrading legibility.
    opt_flags = ["-dDetectDuplicateImages=true"]

    # Attempt 1: PDF/A-2b merge
    if icc_path:
        icc_dir = os.path.dirname(icc_path)
        all_gs_inputs = [pdfa_def_path, *input_pdfs, marks_path]
        gs_file_args = [arg for p in all_gs_inputs for arg in ("-f", p)]
        cmd_pdfa = [
            gs_bin,
            "-dSAFER",
            "-P-",
            "-dPDFA=2",
            "-dBATCH",
            "-dNOPAUSE",
            "-dPDFACompatibilityPolicy=1",
            "-sColorConversionStrategy=RGB",
            "-sDEVICE=pdfwrite",
            "-dEmbedAllFonts=true",
            "-dSubsetFonts=true",
            "-dPreserveAnnots=true",
            *opt_flags,
            f"--permit-file-read={icc_dir}/",
            f"-sOutputFile={output_pdf}",
            *gs_file_args,
        ]
        proc = subprocess.run(cmd_pdfa, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=240, check=False, env=scrubbed_env())
        if proc.returncode == 0 and os.path.exists(output_pdf) and os.path.getsize(output_pdf) > 512:
            return (detect_pdfa_markers(output_pdf), warnings)
        warnings.append(
            f"PDF/A-2b pass fell back to standard PDF merge: {proc.stderr.decode('utf-8', errors='replace').strip()[:200]}"
        )

    # Attempt 2: Standard PDF-1.7 Ghostscript merge with bookmarks & links
    all_std_inputs = [pdfa_def_path, *input_pdfs, marks_path]
    std_file_args = [arg for p in all_std_inputs for arg in ("-f", p)]
    cmd_std = [
        gs_bin,
        "-dSAFER",
        "-P-",
        "-dBATCH",
        "-dNOPAUSE",
        "-sDEVICE=pdfwrite",
        "-dEmbedAllFonts=true",
        "-dSubsetFonts=true",
        "-dPreserveAnnots=true",
        *opt_flags,
        f"-sOutputFile={output_pdf}",
        *std_file_args,
    ]
    proc2 = subprocess.run(cmd_std, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=240, check=False, env=scrubbed_env())
    if proc2.returncode != 0 or not os.path.exists(output_pdf):
        raise RuntimeError(
            f"Ghostscript merge failed (rc={proc2.returncode}): {proc2.stderr.decode('utf-8', errors='replace')[:400]}"
        )
    return (detect_pdfa_markers(output_pdf), warnings)


# ==============================================================================
# VOLUME PACKING & AUTOMATIC SPLITTING (PAGES + MB)
# ==============================================================================

def sanitize_filename(name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._ ()'-]+", "_", name).strip()
    return cleaned[:100] or "Motion_Record"


def build_units(manifest: dict, work_dir: str, watermark: str) -> list[dict]:
    """
    Convert manifest tabs (+ optional Rule 4.06.1 Schedule A & B) into concrete PDF units.
    Each unit has:
      colTab, colDesc, bookmarkLabel, pdfPaths: list[str], pageCount: int, estBytes: int, splittablePdf: str | None
    """
    units: list[dict] = []
    tabs = manifest.get("tabs") or []
    for idx, tab in enumerate(tabs, 1):
        pdf_path = str(tab.get("pdfPath") or "").strip()
        if not pdf_path or not os.path.isfile(pdf_path):
            raise FileNotFoundError(f"Tab {idx} PDF not found: {pdf_path}")

        tab_num = tab.get("tabNumber") if tab.get("tabNumber") is not None else idx
        exhibit_letter = (tab.get("exhibitLetter") or "").strip().upper() or None
        label = str(tab.get("label") or f"Tab {tab_num}").strip()

        pdf_list: list[str] = []
        cover_pages = 0
        cover_bytes = 0

        if exhibit_letter:
            has_cover = bool(tab.get("hasExhibitCover", False)) or exhibit_has_endorsement_page(pdf_path, exhibit_letter)
            if not has_cover:
                cover_path = os.path.join(work_dir, f"exhibit_cover_{idx}_{exhibit_letter}.pdf")
                render_exhibit_cover_pdf(cover_path, manifest, tab, watermark)
                pdf_list.append(cover_path)
                cover_pages = get_pdf_page_count(cover_path)
                cover_bytes = os.path.getsize(cover_path)

            col_tab = f'Exhibit "{exhibit_letter}"'
            bookmark_label = f'Exhibit "{exhibit_letter}" — {label}' if not label.lower().startswith("exhibit") else label
        else:
            col_tab = f"Tab {tab_num}"
            bookmark_label = f"Tab {tab_num} — {label}" if not re.match(r"^(?:tab|schedule)\s", label, re.IGNORECASE) else label

        body_pages = get_pdf_page_count(pdf_path)
        body_bytes = os.path.getsize(pdf_path)
        pdf_list.append(pdf_path)

        units.append(
            {
                "colTab": col_tab,
                "colDesc": label,
                "bookmarkLabel": bookmark_label,
                "pdfPaths": pdf_list,
                "coverPath": pdf_list[0] if len(pdf_list) == 2 else None,
                "bodyPath": pdf_path,
                "coverPages": cover_pages,
                "bodyPages": body_pages,
                "pageCount": cover_pages + body_pages,
                "estBytes": cover_bytes + body_bytes,
            }
        )

    # Optional Rule 4.06.1 Schedule A & Schedule B rendered cleanly as dedicated tabs
    schedules = manifest.get("schedules")
    if isinstance(schedules, dict):
        sched_a = schedules.get("scheduleA")
        sched_b = schedules.get("scheduleB")
        if isinstance(sched_a, list):
            sa_path = os.path.join(work_dir, "schedule_a_authorities.pdf")
            render_schedule_a_pdf(sa_path, manifest, sched_a, watermark)
            sa_pages = get_pdf_page_count(sa_path)
            units.append(
                {
                    "colTab": "Schedule A",
                    "colDesc": "List of Authorities",
                    "bookmarkLabel": "Schedule A — List of Authorities",
                    "pdfPaths": [sa_path],
                    "coverPath": None,
                    "bodyPath": sa_path,
                    "coverPages": 0,
                    "bodyPages": sa_pages,
                    "pageCount": sa_pages,
                    "estBytes": os.path.getsize(sa_path),
                }
            )
        if isinstance(sched_b, list):
            sb_path = os.path.join(work_dir, "schedule_b_legislation.pdf")
            render_schedule_b_pdf(sb_path, manifest, sched_b, watermark)
            sb_pages = get_pdf_page_count(sb_path)
            units.append(
                {
                    "colTab": "Schedule B",
                    "colDesc": "Text of Statutes, Regulations and Rules",
                    "bookmarkLabel": "Schedule B — Text of Statutes, Regulations and Rules",
                    "pdfPaths": [sb_path],
                    "coverPath": None,
                    "bodyPath": sb_path,
                    "coverPages": 0,
                    "bodyPages": sb_pages,
                    "pageCount": sb_pages,
                    "estBytes": os.path.getsize(sb_path),
                }
            )

    return units


def split_unit_by_pages(unit: dict, max_pages: int, work_dir: str, split_counter: list[int]) -> list[dict]:
    """Slice an oversized single PDF unit into <= max_pages sub-units."""
    if unit["pageCount"] <= max_pages or unit["bodyPages"] <= 1:
        return [unit]

    parts: list[dict] = []
    first_budget = max(1, max_pages - unit["coverPages"])
    cur = 1
    part_idx = 1
    total_body = unit["bodyPages"]
    while cur <= total_body:
        budget = first_budget if part_idx == 1 else max(1, max_pages)
        end = min(total_body, cur + budget - 1)
        split_counter[0] += 1
        sliced_path = os.path.join(work_dir, f"slice_{split_counter[0]}_{cur}_{end}.pdf")
        slice_pdf_pages(unit["bodyPath"], sliced_path, cur, end)
        p_list = ([unit["coverPath"]] if (part_idx == 1 and unit["coverPath"]) else []) + [sliced_path]
        c_pages = unit["coverPages"] if part_idx == 1 else 0
        b_pages = end - cur + 1
        suffix = f" (Part {part_idx}, pp. {cur}-{end})"
        parts.append(
            {
                "colTab": unit["colTab"] if part_idx == 1 else f"{unit['colTab']} (cont.)",
                "colDesc": f"{unit['colDesc']}{suffix}",
                "bookmarkLabel": f"{unit['bookmarkLabel']}{suffix}",
                "pdfPaths": p_list,
                "coverPath": unit["coverPath"] if part_idx == 1 else None,
                "bodyPath": sliced_path,
                "coverPages": c_pages,
                "bodyPages": b_pages,
                "pageCount": c_pages + b_pages,
                "estBytes": os.path.getsize(sliced_path) + (os.path.getsize(unit["coverPath"]) if (part_idx == 1 and unit["coverPath"]) else 0),
            }
        )
        cur = end + 1
        part_idx += 1
    return parts


def pack_units_into_volumes(
    units: list[dict],
    *,
    cap_pages: int | None,
    cap_bytes: int | None,
    has_backsheet: bool,
    work_dir: str,
    split_counter: list[int],
) -> list[list[dict]]:
    # Reserve 1 TOC page + optional 1 backsheet page per volume
    overhead_pages = 1 + (1 if has_backsheet else 0)
    page_budget = max(1, cap_pages - overhead_pages) if cap_pages else None
    # Proactive byte threshold (88% of cap to account for TOC/backsheet/font embedding overhead)
    byte_budget = int(cap_bytes * 0.88) if cap_bytes else None

    expanded: list[dict] = []
    for u in units:
        target_pages = page_budget
        # Proactively estimate a page cap when a single exhibit exceeds the portal byte cap
        if byte_budget and u["estBytes"] > byte_budget and u["bodyPages"] > 1:
            est_for_bytes = max(1, int(u["pageCount"] * (byte_budget / float(u["estBytes"])) * 0.90))
            target_pages = min(target_pages, est_for_bytes) if target_pages is not None else est_for_bytes
        if target_pages and u["pageCount"] > target_pages:
            expanded.extend(split_unit_by_pages(u, target_pages, work_dir, split_counter))
        else:
            expanded.append(u)

    volumes: list[list[dict]] = []
    cur_vol: list[dict] = []
    cur_pages = 0
    cur_bytes = 0

    for u in expanded:
        exceeds_pages = page_budget is not None and cur_vol and (cur_pages + u["pageCount"] > page_budget)
        exceeds_bytes = byte_budget is not None and cur_vol and (cur_bytes + u["estBytes"] > byte_budget)
        if exceeds_pages or exceeds_bytes:
            volumes.append(cur_vol)
            cur_vol = []
            cur_pages = 0
            cur_bytes = 0
        cur_vol.append(u)
        cur_pages += u["pageCount"]
        cur_bytes += u["estBytes"]

    if cur_vol:
        volumes.append(cur_vol)

    return volumes or [[]]


def render_volume_group(
    vol_units: list[dict],
    *,
    manifest: dict,
    volume_num: int,
    total_volumes: int,
    backsheet_cfg: dict | None,
    watermark: str,
    output_pdf: str,
    work_dir: str,
) -> dict:
    vol_work = os.path.join(work_dir, f"vol_{volume_num}_of_{total_volumes}")
    os.makedirs(vol_work, exist_ok=True)

    backsheet_path = None
    backsheet_pages = 0
    backsheet_label = "Backsheet (Form 4C)" if (backsheet_cfg and (backsheet_cfg.get("formCode") == "4C" or str(manifest.get("jurisdiction") or "").lower() == "ca-on-scj-civil")) else "Backsheet"
    if backsheet_cfg is not None:
        backsheet_path = os.path.join(vol_work, "backsheet.pdf")
        render_backsheet_pdf(backsheet_path, manifest, backsheet_cfg, volume_num, total_volumes, watermark)
        backsheet_pages = get_pdf_page_count(backsheet_path)

    # Two-pass TOC convergence so multi-page TOCs have mathematically exact starting page numbers
    toc_pages_est = 1
    toc_path = os.path.join(vol_work, "toc.pdf")
    link_specs: list[dict] = []
    toc_entries: list[dict] = []

    for _ in range(3):
        cursor_page = toc_pages_est + 1
        toc_entries = []
        for u in vol_units:
            toc_entries.append(
                {
                    "colTab": u["colTab"],
                    "colDesc": u["colDesc"],
                    "bookmarkLabel": u["bookmarkLabel"],
                    "startPage": cursor_page,
                }
            )
            cursor_page += u["pageCount"]
        if backsheet_path is not None:
            toc_entries.append(
                {
                    "colTab": "Backsheet",
                    "colDesc": backsheet_label,
                    "bookmarkLabel": backsheet_label,
                    "startPage": cursor_page,
                }
            )
            cursor_page += backsheet_pages

        actual_toc_pages, link_specs = render_toc_pdf(
            toc_path, manifest, toc_entries, volume_num, total_volumes, watermark
        )
        if actual_toc_pages == toc_pages_est:
            break
        toc_pages_est = actual_toc_pages

    # Assemble input PDF sequence & bookmarks for this volume
    input_pdfs = [toc_path]
    for u in vol_units:
        input_pdfs.extend(u["pdfPaths"])
    if backsheet_path is not None:
        input_pdfs.append(backsheet_path)

    bookmarks = [{"label": "Table of Contents", "page": 1}]
    for ent in toc_entries:
        bookmarks.append({"label": ent["bookmarkLabel"], "page": ent["startPage"]})

    vol_title = str(manifest.get("title") or "Motion Record").strip()
    if total_volumes > 1:
        vol_title = f"{vol_title} — Volume {volume_num} of {total_volumes}"

    is_pdfa, warnings = merge_volume_with_gs(
        input_pdfs,
        output_pdf,
        title=vol_title,
        bookmarks=bookmarks,
        toc_links=link_specs,
        temp_dir=vol_work,
        prefer_pdfa=True,
    )

    actual_pages = get_pdf_page_count(output_pdf)
    byte_size = os.path.getsize(output_pdf)
    return {
        "volumeNumber": volume_num,
        "totalVolumes": total_volumes,
        "path": output_pdf,
        "pageCount": actual_pages,
        "byteSize": byte_size,
        "sha256": sha256_file(output_pdf),
        "isPdfA": is_pdfa,
        "bookmarks": bookmarks,
        "warnings": warnings,
    }


def bundle_court_record(manifest: dict) -> dict:
    output_dir = str(manifest.get("outputDir") or "").strip()
    if not output_dir:
        raise ValueError("manifest.outputDir is required")
    os.makedirs(output_dir, exist_ok=True)

    title = str(manifest.get("title") or "Motion Record").strip()
    raw_base = manifest.get("baseFilename")
    base_prefix = sanitize_filename(str(raw_base)) if isinstance(raw_base, str) and raw_base.strip() else ""

    cap_pages_raw = manifest.get("volumeCapPages")
    cap_pages = int(cap_pages_raw) if cap_pages_raw is not None and int(cap_pages_raw) > 0 else None

    cap_mb_raw = manifest.get("volumeCapMb")
    cap_bytes = int(float(cap_mb_raw) * 1024 * 1024) if cap_mb_raw is not None and float(cap_mb_raw) > 0 else None

    raw_backsheet = manifest.get("backsheet")
    backsheet_cfg: dict | None = None
    if raw_backsheet is True:
        backsheet_cfg = {"enabled": True}
    elif isinstance(raw_backsheet, dict) and raw_backsheet.get("enabled", True):
        backsheet_cfg = raw_backsheet

    watermark = normalize_watermark(manifest.get("unswornWatermark"))

    all_warnings: list[str] = []
    split_counter = [0]

    with tempfile.TemporaryDirectory(prefix=".court-bundle-", dir=output_dir) as work_dir:
        try:
            os.chmod(work_dir, 0o700)
        except OSError:
            pass
        units = build_units(manifest, work_dir, watermark)
        if not units:
            raise ValueError("Manifest must include at least one tab or schedule to bundle.")

        groups = pack_units_into_volumes(
            units,
            cap_pages=cap_pages,
            cap_bytes=cap_bytes,
            has_backsheet=(backsheet_cfg is not None),
            work_dir=work_dir,
            split_counter=split_counter,
        )

        # Phase 2 Incremental Volume Bisection:
        # Step A: Size-test each candidate group independently in temp scratch (caching by unit
        # signature so sibling volumes are NEVER re-merged while bisecting an oversized volume).
        probe_cache: dict[tuple[str, ...], dict] = {}
        probe_warnings: list[str] = []

        def group_sig(vol_units: list[dict]) -> tuple[str, ...]:
            return tuple(
                f"{u['colTab']}|{u['bodyPath']}|{u['pageCount']}"
                for u in vol_units
            )

        for attempt in range(8):
            oversized_idx: int | None = None
            for idx, vol_units in enumerate(groups):
                sig = group_sig(vol_units)
                probe = probe_cache.get(sig)
                if probe is None:
                    probe_pdf = os.path.join(work_dir, f"probe_{attempt}_{idx}.pdf")
                    res = render_volume_group(
                        vol_units,
                        manifest=manifest,
                        volume_num=idx + 1,
                        total_volumes=len(groups),
                        backsheet_cfg=backsheet_cfg,
                        watermark=watermark,
                        output_pdf=probe_pdf,
                        work_dir=os.path.join(work_dir, f"probe_w_{attempt}_{idx}"),
                    )
                    probe_warnings.extend(res.pop("warnings", []))
                    probe = {
                        "pageCount": res["pageCount"],
                        "byteSize": res["byteSize"],
                        "pdfPath": probe_pdf,
                        "totalVolumesAtRender": len(groups),
                        "volNumAtRender": idx + 1,
                        "meta": res,
                    }
                    probe_cache[sig] = probe

                over_pages = cap_pages is not None and probe["pageCount"] > cap_pages
                over_bytes = cap_bytes is not None and probe["byteSize"] > cap_bytes
                if over_pages or over_bytes:
                    oversized_idx = idx
                    break

            if oversized_idx is None:
                break

            bad_group = groups[oversized_idx]
            if len(bad_group) > 1:
                mid = max(1, len(bad_group) // 2)
                groups = groups[:oversized_idx] + [bad_group[:mid], bad_group[mid:]] + groups[oversized_idx + 1 :]
            elif len(bad_group) == 1 and bad_group[0]["bodyPages"] > 1:
                half_pages = max(1, bad_group[0]["bodyPages"] // 2)
                sub_units = split_unit_by_pages(bad_group[0], half_pages, work_dir, split_counter)
                if len(sub_units) > 1:
                    groups = groups[:oversized_idx] + [[su] for su in sub_units] + groups[oversized_idx + 1 :]
                else:
                    probe_warnings.append(
                        f"Volume {oversized_idx + 1} could not be split further under cap (single page exceeds cap)."
                    )
                    break
            else:
                probe_warnings.append(
                    f"Volume {oversized_idx + 1} contains a single indivisible page exceeding the configured cap."
                )
                break

        # Step B: Finalize exact Volume_X_of_N outputs — reuse cached probe PDF directly whenever
        # volume_num & total_volumes already match, avoiding duplicate Ghostscript passes!
        rendered_vols: list[dict] = []
        total_vols = len(groups)
        final_warnings: list[str] = list(dict.fromkeys(probe_warnings))

        for idx, vol_units in enumerate(groups, 1):
            if total_vols == 1:
                fname = f"{base_prefix or sanitize_filename(title)}.pdf"
            else:
                fname = f"{base_prefix + '_' if base_prefix else ''}Volume_{idx}_of_{total_vols}.pdf"
            out_pdf = os.path.join(output_dir, fname)

            sig = group_sig(vol_units)
            cached = probe_cache.get(sig)
            if (
                cached is not None
                and cached["totalVolumesAtRender"] == total_vols
                and cached["volNumAtRender"] == idx
                and os.path.isfile(cached["pdfPath"])
            ):
                shutil.move(cached["pdfPath"], out_pdf)
                meta = dict(cached["meta"])
                meta["path"] = out_pdf
                rendered_vols.append(meta)
            else:
                res = render_volume_group(
                    vol_units,
                    manifest=manifest,
                    volume_num=idx,
                    total_volumes=total_vols,
                    backsheet_cfg=backsheet_cfg,
                    watermark=watermark,
                    output_pdf=out_pdf,
                    work_dir=os.path.join(work_dir, f"final_{idx}"),
                )
                final_warnings.extend(res.pop("warnings", []))
                rendered_vols.append(res)

        all_warnings = list(dict.fromkeys(final_warnings))

        total_pages = sum(v["pageCount"] for v in rendered_vols)
        flat_bookmarks: list[dict] = []
        for v in rendered_vols:
            for bm in v["bookmarks"]:
                flat_bookmarks.append(
                    {
                        "label": bm["label"],
                        "page": bm["page"],
                        "volume": v["volumeNumber"],
                    }
                )

        return {
            "ok": True,
            "volumes": rendered_vols,
            "totalPages": total_pages,
            "bookmarks": flat_bookmarks,
            "warnings": all_warnings,
        }


def main() -> int:
    parser = argparse.ArgumentParser(description="Deterministic offline court Motion Record & Authorities bundler")
    parser.add_argument("--input", help="Optional path to JSON manifest file (default: stdin)")
    args = parser.parse_args()

    try:
        if args.input:
            with open(args.input, "r", encoding="utf-8") as f:
                manifest = json.load(f)
        else:
            manifest = json.load(sys.stdin)

        result = bundle_court_record(manifest)
        sys.stdout.write(json.dumps(result))
        return 0
    except Exception as exc:
        err_payload = {"ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps(err_payload))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

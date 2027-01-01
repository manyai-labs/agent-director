#!/usr/bin/env python3
"""
Deterministic Offline Court Document Assembler (OOXML .docx + Archival PDF / PDF/A-2b).

Zero third-party Python package dependencies (Python 3 stdlib only).
Optionally uses Ghostscript (`gs -dSAFER -dPDFA=2`) when installed to produce
embedded-font PDF/A-2b archival output while preserving bookmarks, /PageLabels,
searchable text, and clickable CanLII URI annotations.

ZERO network access. Reads JSON payload from stdin or --input <file> and prints
a structured JSON manifest to stdout.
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
import zipfile
import zlib
from datetime import datetime, timezone
from xml.sax.saxutils import escape as xml_escape

PT_PER_MM = 72.0 / 25.4
TWIPS_PER_MM = 1440.0 / 25.4


def mm_to_pt(mm: float) -> float:
    return float(mm) * PT_PER_MM


def mm_to_twips(mm: float) -> int:
    return int(round(float(mm) * TWIPS_PER_MM))


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


# WinAnsi (CP1252) safe encoder for PDF literal strings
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
        if b == 0x5C:  # \
            out.extend(b"\\\\")
        elif b == 0x28:  # (
            out.extend(b"\\(")
        elif b == 0x29:  # )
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


# Approximate proportional character widths (in thousandths of font size) for Times-Roman & Helvetica
NARROW_CHARS = set("ilI1.,;:'|!()[]` ")
MEDIUM_NARROW = set("fjrt-\\\"/")
WIDE_CHARS = set("mwMW@#%&QOGD")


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
            if not cur:
                candidate = word
            else:
                candidate = cur + " " + word
            if measure_text_pt(candidate, font_size, bold=bold, sans=sans) <= max_width_pt:
                cur = candidate
            else:
                if cur:
                    result.append(cur)
                # Break extra-long tokens (like URLs or SHA-256 hashes) cleanly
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


def render_template_vars(template: str, variables: dict[str, str]) -> str:
    out = template
    for k, v in variables.items():
        out = out.replace("{" + k + "}", v)
    return out


def format_party_name(name: str, bold_caps: bool) -> str:
    return name.upper() if bold_caps else name


def build_document_model(spec: dict, rulepack: dict, copy_variant: str) -> dict:
    """Build normalized structured layout blocks shared by BOTH DOCX and PDF renderers."""
    typo = rulepack["typography"]
    font_family = spec.get("fontFamily") or typo.get("default_font", "Times New Roman")
    font_size_pt = float(spec.get("fontSizePt") or typo.get("min_font_pt", 12))
    line_spacing = float(spec.get("lineSpacing") or typo.get("line_spacing", 2.0))
    margins_mm = dict(typo["margins_mm"])
    if isinstance(spec.get("marginsMm"), dict):
        for k in ("top", "bottom", "left", "right"):
            if spec["marginsMm"].get(k) is not None:
                margins_mm[k] = float(spec["marginsMm"][k])

    doc_type = spec["documentType"]
    is_affidavit = doc_type in ("affidavit", "service_affidavit")
    is_factum_or_memo = doc_type in ("factum", "memo_of_fact_and_law")

    forms = rulepack.get("forms", {})
    form_def = forms.get(doc_type) or {}
    form_code = spec.get("formCode") or form_def.get("code") or doc_type.upper()
    form_title = spec.get("title") or form_def.get("title") or doc_type.replace("_", " ").title()

    # Watermark rules: affidavits ALWAYS keep UNSWORN DRAFT watermark (never pre-forged!)
    commissioning = rulepack["commissioning"]
    if copy_variant == "service_copy":
        watermark = "SERVICE COPY — CONTAINS UNREDACTED PERSONAL IDENTIFIERS (DO NOT FILE WITHOUT RULE 1.2 REDACTION)"
    elif is_affidavit:
        watermark = commissioning["draft_watermark"]
    elif spec.get("isDraft", True):
        watermark = "DRAFT — FOR HUMAN REVIEW AND VERIFICATION BEFORE FILING"
    else:
        watermark = ""

    # BC R. 22-2 upper-right corner endorsement on page 1 of affidavits
    corner_endorsement = None
    if is_affidavit and typo.get("affidavit_corner_endorsement"):
        dep = spec.get("deponent") or {}
        seq_ord = dep.get("affidavitOrdinal") or "1st"
        dep_name = dep.get("fullName") or "[DEPONENT NAME]"
        made_date = dep.get("madeDate") or "[DATE TO BE COMPLETED UPON SWEARING]"
        corner_endorsement = [
            f"This is the {seq_ord} affidavit of {dep_name}",
            f"in this case and was made on {made_date}",
        ]

    # Federal Court mandatory Paragraph 1 AI Declaration
    ai_decl_cfg = rulepack.get("citations_and_ai", {}).get("ai_declaration") or {}
    ai_declaration_text = None
    if ai_decl_cfg.get("required") and spec.get("aiAssisted", True):
        ai_declaration_text = spec.get("aiDeclarationOverride") or ai_decl_cfg.get("boilerplate")

    # ON Rule 4.06.1(2.1)-(2.2) / O. Reg. 275/26 Authenticity & Verbatim Quotation Certificate
    auth_cert_cfg = rulepack.get("citations_and_ai", {}).get("factum_authenticity_cert") or {}
    authenticity_cert_text = None
    if is_factum_or_memo and auth_cert_cfg.get("required") and auth_cert_cfg.get("boilerplate"):
        authenticity_cert_text = auth_cert_cfg["boilerplate"]

    # Jurat block for affidavits (ALWAYS blank date/signature/commissioner lines!)
    jurat_text = None
    if is_affidavit:
        dep = spec.get("deponent") or {}
        jurat_mode = spec.get("juratMode", "in_person")
        vars_map = {
            "deponent_name": dep.get("fullName") or "[DEPONENT NAME]",
            "municipality": dep.get("municipality") or "[City/Town of ________]",
            "province": dep.get("province") or "Ontario",
            "deponent_location": dep.get("remoteDeponentLocation") or "[Deponent Physical City/Province]",
            "commissioner_location": dep.get("remoteCommissionerLocation") or "[Commissioner Physical City/Province]",
            "video_platform": dep.get("remoteVideoPlatform") or "[Live Two-Way Audio-Video Platform]",
        }
        if jurat_mode == "remote":
            jurat_text = render_template_vars(commissioning["remote_jurat_template"], vars_map)
        else:
            jurat_text = render_template_vars(commissioning["in_person_jurat_template"], vars_map)

    return {
        "fontFamily": font_family,
        "fontSizePt": font_size_pt,
        "lineSpacing": line_spacing,
        "marginsMm": margins_mm,
        "pageWidthMm": float(typo.get("width_mm", 215.9)),
        "pageHeightMm": float(typo.get("height_mm", 279.4)),
        "maxLinesPerPage": typo.get("max_lines_per_page"),
        "originatingBoldCaps": bool(typo.get("originating_party_bold_caps", False)),
        "consecutiveExhibitPagination": bool(typo.get("consecutive_exhibit_pagination", False)),
        "docType": doc_type,
        "isAffidavit": is_affidavit,
        "isFactumOrMemo": is_factum_or_memo,
        "formCode": form_code,
        "formTitle": form_title,
        "watermark": watermark,
        "cornerEndorsement": corner_endorsement,
        "aiDeclarationText": ai_declaration_text,
        "authenticityCertText": authenticity_cert_text,
        "juratText": jurat_text,
        "includeBacksheet": bool(forms.get("backsheet", {}).get("required", False)),
        "copyVariant": copy_variant,
    }


# ==============================================================================
# PURE-PYTHON OOXML (.docx) GENERATOR
# ==============================================================================

def generate_docx(output_path: str, spec: dict, rulepack: dict, model: dict) -> list[dict]:
    """Generate a spec-compliant Word OOXML .docx document with locked styles & CanLII hyperlinks."""
    font_family = model["fontFamily"]
    half_pts = str(int(round(model["fontSizePt"] * 2)))
    line_twips = str(int(round(model["lineSpacing"] * 240)))
    margins = model["marginsMm"]

    rel_entries: list[tuple[str, str, str, bool]] = [
        ("rId1", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles", "styles.xml", False),
        ("rId2", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header", "header1.xml", False),
        ("rId3", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer", "footer1.xml", False),
    ]
    url_to_rid: dict[str, str] = {}
    recorded_links: list[dict] = []

    def register_hyperlink(url: str, label: str) -> str:
        if url in url_to_rid:
            return url_to_rid[url]
        rid = f"rId{len(rel_entries) + 1}"
        url_to_rid[url] = rid
        rel_entries.append(
            (rid, "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink", url, True)
        )
        recorded_links.append({"url": url, "label": label})
        return rid

    def rpr_xml(bold: bool = False, italic: bool = False, underline: bool = False, color: str | None = None, size_hp: str | None = None) -> str:
        sz = size_hp or half_pts
        parts = [
            f'<w:rFonts w:ascii="{xml_escape(font_family)}" w:hAnsi="{xml_escape(font_family)}" w:cs="{xml_escape(font_family)}"/>',
            f'<w:sz w:val="{sz}"/><w:szCs w:val="{sz}"/>',
        ]
        if bold:
            parts.append("<w:b/><w:bCs/>")
        if italic:
            parts.append("<w:i/><w:iCs/>")
        if underline:
            parts.append('<w:u w:val="single"/>')
        if color:
            parts.append(f'<w:color w:val="{color}"/>')
        return "<w:rPr>" + "".join(parts) + "</w:rPr>"

    def run_xml(text: str, bold: bool = False, italic: bool = False, underline: bool = False, color: str | None = None, size_hp: str | None = None) -> str:
        lines = text.split("\n")
        inner = []
        for idx, seg in enumerate(lines):
            if idx > 0:
                inner.append("<w:br/>")
            inner.append(f'<w:t xml:space="preserve">{xml_escape(seg)}</w:t>')
        return f"<w:r>{rpr_xml(bold=bold, italic=italic, underline=underline, color=color, size_hp=size_hp)}{''.join(inner)}</w:r>"

    def p_xml(
        runs: list[str],
        align: str = "left",
        style_id: str | None = None,
        single_spaced: bool = False,
        indent_left_twips: int = 0,
        hanging_twips: int = 0,
        space_before: int = 0,
        space_after: int = 120,
        page_break_before: bool = False,
    ) -> str:
        ppr = []
        if style_id:
            ppr.append(f'<w:pStyle w:val="{xml_escape(style_id)}"/>')
        if page_break_before:
            ppr.append("<w:pageBreakBefore/>")
        line_val = "240" if single_spaced else line_twips
        ppr.append(f'<w:spacing w:before="{space_before}" w:after="{space_after}" w:line="{line_val}" w:lineRule="auto"/>')
        if indent_left_twips or hanging_twips:
            attrs = [f'w:left="{indent_left_twips}"']
            if hanging_twips:
                attrs.append(f'w:hanging="{hanging_twips}"')
            ppr.append(f"<w:ind {' '.join(attrs)}/>")
        if align != "left":
            ppr.append(f'<w:jc w:val="{align}"/>')
        return f"<w:p><w:pPr>{''.join(ppr)}</w:pPr>{''.join(runs)}</w:p>"

    body_parts: list[str] = []
    caption = spec["caption"]
    bold_caps = model["originatingBoldCaps"]

    # BC R. 22-2 corner endorsement at top right on page 1
    if model["cornerEndorsement"]:
        for line in model["cornerEndorsement"]:
            body_parts.append(p_xml([run_xml(line, italic=True, size_hp="22")], align="right", single_spaced=True, space_after=40))

    # Court file number (top right) & Form code
    file_no_label = f"Court File No.: {caption.get('courtFileNumber') or '[TO BE ASSIGNED]'}"
    body_parts.append(p_xml([run_xml(file_no_label, bold=True)], align="right", single_spaced=True, space_after=40))
    if model["formCode"]:
        body_parts.append(p_xml([run_xml(f"Form {model['formCode']}", italic=True)], align="right", single_spaced=True, space_after=120))

    # Court name (centered bold)
    court_name = caption.get("courtName") or rulepack["court_name"]
    body_parts.append(p_xml([run_xml(court_name.upper(), bold=True)], align="center", single_spaced=True, space_after=60))
    if caption.get("registryLocation"):
        body_parts.append(p_xml([run_xml(caption["registryLocation"], bold=True)], align="center", single_spaced=True, space_after=120))

    # Style of cause
    body_parts.append(p_xml([run_xml("BETWEEN:", bold=True)], align="left", single_spaced=True, space_before=120, space_after=80))
    applicants = caption.get("applicantsOrPlaintiffs") or ["[APPLICANT / PLAINTIFF]"]
    for p_name in applicants:
        body_parts.append(p_xml([run_xml(format_party_name(p_name, bold_caps), bold=bold_caps)], align="center", single_spaced=True, space_after=40))
    body_parts.append(
        p_xml([run_xml(caption.get("applicantRoleLabel") or "Plaintiff / Applicant", italic=True)], align="right", single_spaced=True, space_after=100)
    )
    body_parts.append(p_xml([run_xml("- and -")], align="center", single_spaced=True, space_after=100))
    respondents = caption.get("respondentsOrDefendants") or ["[RESPONDENT / DEFENDANT]"]
    for r_name in respondents:
        body_parts.append(p_xml([run_xml(format_party_name(r_name, bold_caps), bold=bold_caps)], align="center", single_spaced=True, space_after=40))
    body_parts.append(
        p_xml([run_xml(caption.get("respondentRoleLabel") or "Defendant / Respondent", italic=True)], align="right", single_spaced=True, space_after=180)
    )

    # Document Title (Heading1)
    body_parts.append(
        p_xml([run_xml(model["formTitle"].upper(), bold=True)], align="center", style_id="Heading1", single_spaced=True, space_before=160, space_after=160)
    )

    # Federal Court Paragraph 1 AI Declaration
    para_num = 1
    if model["aiDeclarationText"]:
        body_parts.append(
            p_xml([run_xml("DECLARATION REGARDING ARTIFICIAL INTELLIGENCE", bold=True)], align="left", style_id="Heading2", single_spaced=True, space_before=120, space_after=80)
        )
        body_parts.append(
            p_xml([run_xml(f"{para_num}.  {model['aiDeclarationText']}")], align="left", indent_left_twips=720, hanging_twips=360, space_after=160)
        )
        para_num += 1

    # Affidavit opening statement
    if model["isAffidavit"]:
        dep = spec.get("deponent") or {}
        dep_name = dep.get("fullName") or "[FULL LEGAL NAME]"
        muni = dep.get("municipality") or "[City/Town of ________]"
        prov = dep.get("province") or "Ontario"
        occ = dep.get("occupation") or "[Occupation]"
        verb = "SOLEMNLY AFFIRM AND SAY" if dep.get("isAffirmed") else "MAKE OATH AND SAY"
        opening = f"I, {dep_name}, of the {muni}, in the Province of {prov}, {occ}, {verb}:"
        body_parts.append(p_xml([run_xml(opening)], align="left", space_after=160))

    # Build citation URL lookup for inline hyperlinks
    citations = spec.get("citations") or []

    # Sections & numbered paragraphs
    sections = spec.get("sections") or []
    for sec in sections:
        heading = sec.get("heading")
        if heading:
            body_parts.append(
                p_xml([run_xml(heading.upper(), bold=True)], align="left", style_id="Heading1", single_spaced=True, space_before=200, space_after=100)
            )
        for p in sec.get("paragraphs") or []:
            text = str(p.get("text") or "").strip()
            is_quote = bool(p.get("isBlockQuote", False))
            if is_quote:
                body_parts.append(
                    p_xml([run_xml(text, italic=False)], align="left", single_spaced=True, indent_left_twips=1080, space_after=140)
                )
            else:
                runs = [run_xml(f"{para_num}.  {text}")]
                # Append inline hyperlinked citations referenced by this paragraph if any
                for cid in p.get("citationIds") or []:
                    matched = next((c for c in citations if c.get("id") == cid or c.get("citation") == cid), None)
                    if matched and matched.get("canliiUrl"):
                        rid = register_hyperlink(matched["canliiUrl"], matched["citation"])
                        pin = f", at {matched['pinpoint']}" if matched.get("pinpoint") else ""
                        runs.append(run_xml(" ["))
                        runs.append(
                            f'<w:hyperlink r:id="{rid}" w:history="1">'
                            f'{run_xml(matched["citation"] + pin, underline=True, color="0563C1")}'
                            f"</w:hyperlink>"
                        )
                        runs.append(run_xml("]"))
                body_parts.append(
                    p_xml(runs, align="left", indent_left_twips=720, hanging_twips=360, space_after=160)
                )
                para_num += 1

    # Schedule A (Authorities) & Schedule B (Legislation) for Factums / Memos
    if model["isFactumOrMemo"]:
        body_parts.append(
            p_xml([run_xml('SCHEDULE "A" — LIST OF AUTHORITIES', bold=True)], align="center", style_id="Heading1", single_spaced=True, page_break_before=True, space_after=160)
        )
        if citations:
            for idx, c in enumerate(citations, 1):
                cite_str = c.get("citation", "")
                pin = f" — paras. {c['pinpoint']}" if c.get("pinpoint") else ""
                url = c.get("canliiUrl")
                runs = [run_xml(f"{idx}.  ")]
                if url:
                    rid = register_hyperlink(url, cite_str)
                    runs.append(
                        f'<w:hyperlink r:id="{rid}" w:history="1">'
                        f'{run_xml(cite_str, underline=True, color="0563C1")}'
                        f"</w:hyperlink>"
                    )
                else:
                    runs.append(run_xml(cite_str))
                if pin:
                    runs.append(run_xml(pin))
                body_parts.append(p_xml(runs, align="left", single_spaced=True, indent_left_twips=720, hanging_twips=360, space_after=100))
        else:
            body_parts.append(p_xml([run_xml("No authorities cited.")], align="left", single_spaced=True))

        statutes = spec.get("statutes") or []
        body_parts.append(
            p_xml([run_xml('SCHEDULE "B" — TEXT OF STATUTES, REGULATIONS AND RULES', bold=True)], align="center", style_id="Heading1", single_spaced=True, page_break_before=True, space_after=160)
        )
        if statutes:
            for st in statutes:
                body_parts.append(p_xml([run_xml(st.get("title", ""), bold=True)], align="left", single_spaced=True, space_before=120, space_after=60))
                if st.get("section"):
                    body_parts.append(p_xml([run_xml(st["section"], bold=True)], align="left", single_spaced=True, space_after=40))
                body_parts.append(p_xml([run_xml(st.get("text", ""))], align="left", single_spaced=True, indent_left_twips=360, space_after=140))
        else:
            body_parts.append(p_xml([run_xml("No statutory provisions reproduced.")], align="left", single_spaced=True))

    # ON Rule 4.06.1(2.1)-(2.2) Authenticity & Verbatim Quotation Certificate
    if model["authenticityCertText"]:
        body_parts.append(
            p_xml([run_xml("CERTIFICATE OF AUTHENTICITY AND VERBATIM QUOTATION ACCURACY", bold=True)], align="left", style_id="Heading1", single_spaced=True, space_before=240, space_after=120)
        )
        for block_line in model["authenticityCertText"].strip().split("\n"):
            body_parts.append(p_xml([run_xml(block_line)], align="left", single_spaced=True, space_after=60))

    # Affidavit Jurat (ALWAYS blank lines)
    if model["juratText"]:
        body_parts.append(
            p_xml([run_xml("JURAT / COMMISSIONING BLOCK (LEAVE BLANK UNTIL SWORN/AFFIRMED)", bold=True)], align="left", style_id="Heading2", single_spaced=True, space_before=240, space_after=120)
        )
        for line in model["juratText"].strip().split("\n"):
            body_parts.append(p_xml([run_xml(line)], align="left", single_spaced=True, space_after=60))

    # Exhibit Endorsement Cover Pages
    exhibits = spec.get("exhibits") or []
    dep = spec.get("deponent") or {}
    ex_template = rulepack["commissioning"]["exhibit_endorsement_template"]
    for ex in exhibits:
        letter = ex["letter"]
        title = ex["title"]
        ex_vars = {
            "letter": letter,
            "deponent_name": dep.get("fullName") or "[DEPONENT NAME]",
            "municipality": dep.get("municipality") or "[City/Town of ________]",
            "province": dep.get("province") or "Ontario",
        }
        body_parts.append(
            p_xml([run_xml(f'EXHIBIT "{letter}" — {title}', bold=True)], align="center", style_id="Heading1", single_spaced=True, page_break_before=True, space_before=600, space_after=240)
        )
        for line in render_template_vars(ex_template, ex_vars).strip().split("\n"):
            body_parts.append(p_xml([run_xml(line)], align="center", single_spaced=True, space_after=80))
        if ex.get("sourceFilename") or ex.get("sha256"):
            meta_line = f"Original Exhibit File: {ex.get('sourceFilename') or 'N/A'} | SHA-256: {ex.get('sha256') or 'UNHASHED'}"
            body_parts.append(p_xml([run_xml(meta_line, italic=True, size_hp="20")], align="center", single_spaced=True, space_before=240, space_after=80))

    # Form 4C Backsheet (ON SCJ Civil)
    if model["includeBacksheet"]:
        body_parts.append(
            p_xml([run_xml("FORM 4C — BACKSHEET", bold=True)], align="center", style_id="Heading1", single_spaced=True, page_break_before=True, space_after=120)
        )
        body_parts.append(p_xml([run_xml(file_no_label, bold=True)], align="right", single_spaced=True, space_after=100))
        body_parts.append(p_xml([run_xml(court_name.upper(), bold=True)], align="center", single_spaced=True, space_after=80))
        body_parts.append(p_xml([run_xml(f"{', '.join(applicants)}  v.  {', '.join(respondents)}")], align="center", single_spaced=True, space_after=180))
        body_parts.append(p_xml([run_xml(model["formTitle"].upper(), bold=True)], align="center", single_spaced=True, space_after=200))
        filer = spec.get("filer") or {}
        filer_lines = [
            filer.get("name") or "[LAWYER / SELF-REPRESENTED LITIGANT NAME]",
            filer.get("firmOrRole") or "[Firm Name / Self-Represented Litigant]",
            f"LSO #: {filer['barNumber']}" if filer.get("barNumber") else "Self-Represented Litigant / Counsel Details",
            filer.get("address") or "[Street Address, City, Province, Postal Code]",
            f"Tel: {filer.get('phone') or '[Phone]'} | Email: {filer.get('email') or '[Email]'}",
        ]
        for fl in filer_lines:
            body_parts.append(p_xml([run_xml(fl)], align="left", single_spaced=True, space_after=60))

    # Section properties (Letter + exact rulepack margins)
    w_twips = mm_to_twips(model["pageWidthMm"])
    h_twips = mm_to_twips(model["pageHeightMm"])
    sect_pr = (
        "<w:sectPr>"
        '<w:headerReference w:type="default" r:id="rId2"/>'
        '<w:footerReference w:type="default" r:id="rId3"/>'
        f'<w:pgSz w:w="{w_twips}" w:h="{h_twips}"/>'
        f'<w:pgMar w:top="{mm_to_twips(margins["top"])}" w:right="{mm_to_twips(margins["right"])}" '
        f'w:bottom="{mm_to_twips(margins["bottom"])}" w:left="{mm_to_twips(margins["left"])}" '
        'w:header="720" w:footer="720" w:gutter="0"/>'
        "</w:sectPr>"
    )

    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        "<w:body>"
        + "".join(body_parts)
        + sect_pr
        + "</w:body></w:document>"
    )

    styles_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        "<w:docDefaults><w:rPrDefault>"
        f"{rpr_xml()}"
        "</w:rPrDefault><w:pPrDefault><w:pPr>"
        f'<w:spacing w:line="{line_twips}" w:lineRule="auto"/>'
        "</w:pPr></w:pPrDefault></w:docDefaults>"
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
        '<w:name w:val="Normal"/>'
        f"{rpr_xml()}"
        "</w:style>"
        '<w:style w:type="paragraph" w:styleId="Heading1">'
        '<w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>'
        '<w:pPr><w:outlineLvl w:val="0"/></w:pPr>'
        f"{rpr_xml(bold=True)}"
        "</w:style>"
        '<w:style w:type="paragraph" w:styleId="Heading2">'
        '<w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>'
        '<w:pPr><w:outlineLvl w:val="1"/></w:pPr>'
        f"{rpr_xml(bold=True)}"
        "</w:style>"
        "</w:styles>"
    )

    watermark_text = model["watermark"]
    header_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        + (
            p_xml([run_xml(watermark_text, bold=True, color="990000", size_hp="18")], align="center", single_spaced=True, space_after=40)
            if watermark_text
            else "<w:p/>"
        )
        + "</w:hdr>"
    )

    footer_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:p><w:pPr><w:jc w:val="center"/></w:pPr>'
        + run_xml(f"{caption.get('courtFileNumber') or ''}   —   Page ", size_hp="20", color="444444")
        + '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
        + '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>'
        + '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
        + "</w:p></w:ftr>"
    )

    rels_xml_items = []
    for rid, rtype, target, is_ext in rel_entries:
        ext_attr = ' TargetMode="External"' if is_ext else ""
        rels_xml_items.append(
            f'<Relationship Id="{rid}" Type="{rtype}" Target="{xml_escape(target)}"{ext_attr}/>'
        )
    doc_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(rels_xml_items)
        + "</Relationships>"
    )

    root_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
        "</Relationships>"
    )

    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
        '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
        '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
        '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
        "</Types>"
    )

    created_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    core_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/" '
        'xmlns:dcterms="http://purl.org/dc/terms/" '
        'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
        f"<dc:title>{xml_escape(model['formTitle'])}</dc:title>"
        f"<dc:subject>{xml_escape(rulepack['id'] + ' / Form ' + model['formCode'])}</dc:subject>"
        "<dc:creator>Agent Director Legal Workbench (Deterministic Assembler)</dc:creator>"
        f'<dcterms:created xsi:type="dcterms:W3CDTF">{created_iso}</dcterms:created>'
        "</cp:coreProperties>"
    )

    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml)
        zf.writestr("_rels/.rels", root_rels_xml)
        zf.writestr("docProps/core.xml", core_xml)
        zf.writestr("word/document.xml", document_xml)
        zf.writestr("word/styles.xml", styles_xml)
        zf.writestr("word/header1.xml", header_xml)
        zf.writestr("word/footer1.xml", footer_xml)
        zf.writestr("word/_rels/document.xml.rels", doc_rels_xml)

    return recorded_links


# ==============================================================================
# PURE-PYTHON ARCHIVAL PDF WRITER (+ OPTIONAL GHOSTSCRIPT PDF/A-2b PASS)
# ==============================================================================

class CourtPdfBuilder:
    """Deterministic multi-page PDF 1.7 layout builder with Outlines, /PageLabels, and URI Links."""

    def __init__(self, model: dict, rulepack: dict, spec: dict):
        self.model = model
        self.rulepack = rulepack
        self.spec = spec
        self.page_w = mm_to_pt(model["pageWidthMm"])
        self.page_h = mm_to_pt(model["pageHeightMm"])
        m = model["marginsMm"]
        self.left_m = mm_to_pt(m["left"])
        self.right_m = mm_to_pt(m["right"])
        self.top_m = mm_to_pt(m["top"])
        self.bottom_m = mm_to_pt(m["bottom"])
        self.content_w = max(120.0, self.page_w - self.left_m - self.right_m)
        self.font_size = float(model["fontSizePt"])
        self.line_spacing = float(model["lineSpacing"])
        self.max_lines_per_page = model.get("maxLinesPerPage")
        self.sans = model["fontFamily"].strip().lower() in ("arial", "tahoma", "helvetica", "calibri")

        # Per-page state
        self.pages: list[dict] = []
        self.bookmarks: list[dict] = []
        self.hyperlinks: list[dict] = []
        self.max_lines_observed = 0
        self.word_count = 0
        self.body_page_count = 0
        self.exhibit_page_count = 0
        self._in_body = True
        self._in_exhibits = False

        self.new_page()

    def current_page(self) -> dict:
        return self.pages[-1]

    def new_page(self) -> None:
        page_num = len(self.pages) + 1
        page = {
            "number": page_num,
            "ops": [],
            "annots": [],
            "lines": 0,
            "kind": "exhibit" if self._in_exhibits else ("body" if self._in_body else "other"),
        }
        self.pages.append(page)
        self.y = self.page_h - self.top_m

        # Subtle watermark & header/footer chrome
        wm = self.model["watermark"]
        if wm:
            # Header watermark banner (searchable by pdftotext)
            hdr_y = self.page_h - max(18.0, self.top_m * 0.52)
            wm_size = 8.0
            wm_w = measure_text_pt(wm, wm_size, bold=True, sans=True)
            wm_x = max(self.left_m * 0.5, (self.page_w - wm_w) / 2.0)
            page["ops"].append(
                b"q 0.55 0.05 0.05 rg BT /F2 8 Tf "
                + f"{wm_x:.2f} {hdr_y:.2f} Td ".encode("ascii")
                + pdf_str(wm)
                + b" Tj ET Q\n"
            )
            # Subtle rotated background watermark (light gray, opaque RGB — PDF/A-2b safe!)
            angle = math.radians(38.0)
            c, s = math.cos(angle), math.sin(angle)
            short_wm = "UNSWORN DRAFT" if self.model["isAffidavit"] else ("SERVICE COPY" if self.model["copyVariant"] == "service_copy" else "DRAFT")
            page["ops"].append(
                b"q 0.88 0.88 0.88 rg BT /F2 42 Tf "
                + f"{c:.4f} {s:.4f} {-s:.4f} {c:.4f} 135 250 Tm ".encode("ascii")
                + pdf_str(short_wm)
                + b" Tj ET Q\n"
            )

        # Page number (BC top-center per CSO / R. 22-2; others bottom-center)
        pg_label = f"- {page_num} -"
        pg_w = measure_text_pt(pg_label, 10.0, bold=False, sans=self.sans)
        pg_x = (self.page_w - pg_w) / 2.0
        if self.rulepack["id"] == "ca-bc-sc":
            pg_y = self.page_h - max(32.0, self.top_m * 0.78)
        else:
            pg_y = max(24.0, self.bottom_m * 0.52)
        page["ops"].append(
            b"q 0.25 0.25 0.25 rg BT /F1 10 Tf "
            + f"{pg_x:.2f} {pg_y:.2f} Td ".encode("ascii")
            + pdf_str(pg_label)
            + b" Tj ET Q\n"
        )

    def add_bookmark(self, title: str) -> None:
        self.bookmarks.append({"title": title, "page": len(self.pages)})

    def _font_key(self, bold: bool = False, italic: bool = False) -> bytes:
        if bold:
            return b"/F2"
        if italic:
            return b"/F3"
        return b"/F1"

    def ensure_space(self, needed_pt: float, count_body_line: bool = False) -> None:
        cur = self.current_page()
        hit_line_cap = (
            count_body_line
            and self.max_lines_per_page is not None
            and cur["lines"] >= int(self.max_lines_per_page)
        )
        if (self.y - needed_pt) < self.bottom_m or hit_line_cap:
            self.new_page()

    def draw_text_block(
        self,
        text: str,
        *,
        align: str = "left",
        bold: bool = False,
        italic: bool = False,
        font_size: float | None = None,
        single_spaced: bool = False,
        indent_left_pt: float = 0.0,
        hanging_pt: float = 0.0,
        space_before_pt: float = 0.0,
        space_after_pt: float = 6.0,
        color_rgb: tuple[float, float, float] = (0.0, 0.0, 0.0),
        link_url: str | None = None,
        link_label: str | None = None,
        inline_links: list[tuple[str, str]] | None = None,
        count_as_body: bool = False,
    ) -> None:
        fs = font_size or self.font_size
        leading = fs * (1.25 if single_spaced else self.line_spacing)
        if space_before_pt > 0 and self.y < (self.page_h - self.top_m - 1.0):
            self.y -= space_before_pt

        avail_w = max(80.0, self.content_w - indent_left_pt)
        lines = wrap_text_lines(text, avail_w, fs, bold=bold, sans=self.sans)

        if count_as_body:
            self.word_count += len([w for w in text.split() if w.strip()])

        r, g, b = color_rgb
        fkey = self._font_key(bold=bold, italic=italic)

        for idx, line in enumerate(lines):
            self.ensure_space(leading, count_body_line=count_as_body)
            page = self.current_page()
            line_x_base = self.left_m + indent_left_pt - (hanging_pt if idx == 0 else 0.0)
            line_w = measure_text_pt(line, fs, bold=bold, sans=self.sans)
            if align == "center":
                x = self.left_m + max(0.0, (self.content_w - line_w) / 2.0)
            elif align == "right":
                x = self.page_w - self.right_m - line_w
            else:
                x = line_x_base

            baseline_y = self.y - fs
            op = (
                f"q {r:.3f} {g:.3f} {b:.3f} rg BT ".encode("ascii")
                + fkey
                + f" {fs:.2f} Tf {x:.2f} {baseline_y:.2f} Td ".encode("ascii")
                + pdf_str(line)
                + b" Tj ET Q\n"
            )
            page["ops"].append(op)

            if link_url and line.strip():
                # Underline clickable link + emit URI annotation rectangle
                rect = (x, baseline_y - 2.0, min(self.page_w - self.right_m, x + line_w), baseline_y + fs)
                page["ops"].append(
                    f"q {r:.3f} {g:.3f} {b:.3f} RG 0.6 w {rect[0]:.2f} {baseline_y - 1.5:.2f} m {rect[2]:.2f} {baseline_y - 1.5:.2f} l S Q\n".encode("ascii")
                )
                page["annots"].append({"rect": rect, "url": link_url})
                if idx == 0:
                    self.hyperlinks.append({"url": link_url, "label": link_label or line, "page": page["number"]})
            elif inline_links and line.strip():
                # Inline clickable CanLII hyperlinks directly over neutral citations in body paragraphs
                for cite_text, cite_url in inline_links:
                    if not cite_text or not cite_url:
                        continue
                    pos = line.find(cite_text)
                    if pos == -1:
                        continue
                    prefix_w = measure_text_pt(line[:pos], fs, bold=bold, sans=self.sans)
                    tok_w = measure_text_pt(cite_text, fs, bold=bold, sans=self.sans)
                    rx1 = min(self.page_w - self.right_m - 10.0, x + prefix_w)
                    rx2 = min(self.page_w - self.right_m, rx1 + max(24.0, tok_w))
                    rect = (rx1, baseline_y - 2.0, rx2, baseline_y + fs)
                    page["ops"].append(
                        f"q 0.020 0.250 0.650 RG 0.55 w {rx1:.2f} {baseline_y - 1.5:.2f} m {rx2:.2f} {baseline_y - 1.5:.2f} l S Q\n".encode("ascii")
                    )
                    page["annots"].append({"rect": rect, "url": cite_url})
                    self.hyperlinks.append({"url": cite_url, "label": cite_text, "page": page["number"]})

            if count_as_body and line.strip():
                page["lines"] += 1
                if page["lines"] > self.max_lines_observed:
                    self.max_lines_observed = page["lines"]

            self.y -= leading

        self.y -= space_after_pt

    def build_content(self) -> None:
        spec = self.spec
        rulepack = self.rulepack
        model = self.model
        caption = spec["caption"]
        bold_caps = model["originatingBoldCaps"]

        # Bookmark 1: General Heading / Title
        self.add_bookmark(model["formTitle"])

        # BC R. 22-2 corner endorsement
        if model["cornerEndorsement"]:
            for line in model["cornerEndorsement"]:
                self.draw_text_block(line, align="right", italic=True, font_size=10.5, single_spaced=True, space_after_pt=2.0)

        # Court file number & form code
        file_no_label = f"Court File No.: {caption.get('courtFileNumber') or '[TO BE ASSIGNED]'}"
        self.draw_text_block(file_no_label, align="right", bold=True, single_spaced=True, space_after_pt=2.0)
        if model["formCode"]:
            self.draw_text_block(f"Form {model['formCode']}", align="right", italic=True, single_spaced=True, space_after_pt=8.0)

        # Court Name
        court_name = caption.get("courtName") or rulepack["court_name"]
        self.draw_text_block(court_name.upper(), align="center", bold=True, single_spaced=True, space_after_pt=4.0)
        if caption.get("registryLocation"):
            self.draw_text_block(caption["registryLocation"], align="center", bold=True, single_spaced=True, space_after_pt=8.0)

        # Caption parties
        self.draw_text_block("BETWEEN:", align="left", bold=True, single_spaced=True, space_before_pt=6.0, space_after_pt=4.0)
        is_fr_qc = str(spec.get("jurisdictionId") or "").lower().startswith("ca-qc")
        applicants = caption.get("applicantsOrPlaintiffs") or (["[DEMANDEUR]"] if is_fr_qc else ["[APPLICANT / PLAINTIFF]"])
        for p_name in applicants:
            self.draw_text_block(format_party_name(p_name, bold_caps), align="center", bold=bold_caps, single_spaced=True, space_after_pt=2.0)
        self.draw_text_block(
            caption.get("applicantRoleLabel") or ("Demandeur" if is_fr_qc else "Plaintiff / Applicant"),
            align="right",
            italic=True,
            single_spaced=True,
            space_after_pt=6.0,
        )
        self.draw_text_block("- c. -" if is_fr_qc else "- and -", align="center", single_spaced=True, space_after_pt=6.0)
        respondents = caption.get("respondentsOrDefendants") or (["[DÉFENDEUR]"] if is_fr_qc else ["[RESPONDENT / DEFENDANT]"])
        for r_name in respondents:
            self.draw_text_block(format_party_name(r_name, bold_caps), align="center", bold=bold_caps, single_spaced=True, space_after_pt=2.0)
        self.draw_text_block(
            caption.get("respondentRoleLabel") or ("Défendeur" if is_fr_qc else "Defendant / Respondent"),
            align="right",
            italic=True,
            single_spaced=True,
            space_after_pt=12.0,
        )

        # Document Title
        self.draw_text_block(model["formTitle"].upper(), align="center", bold=True, single_spaced=True, space_before_pt=8.0, space_after_pt=12.0)

        # Federal Court Paragraph 1 AI Declaration
        para_num = 1
        if model["aiDeclarationText"]:
            self.add_bookmark("AI Declaration (Federal Court Notice)")
            self.draw_text_block("DECLARATION REGARDING ARTIFICIAL INTELLIGENCE", align="left", bold=True, single_spaced=True, space_before_pt=6.0, space_after_pt=4.0)
            self.draw_text_block(
                f"{para_num}.  {model['aiDeclarationText']}",
                indent_left_pt=28.0,
                hanging_pt=20.0,
                space_after_pt=8.0,
                count_as_body=True,
            )
            para_num += 1

        # Affidavit Opening
        if model["isAffidavit"]:
            dep = spec.get("deponent") or {}
            dep_name = dep.get("fullName") or ("[NOM LÉGAL COMPLET]" if is_fr_qc else "[FULL LEGAL NAME]")
            muni = dep.get("municipality") or ("[Ville de ________]" if is_fr_qc else "[City/Town of ________]")
            prov = dep.get("province") or ("Québec" if is_fr_qc else "Ontario")
            occ = dep.get("occupation") or ("[Profession]" if is_fr_qc else "[Occupation]")
            if is_fr_qc:
                self.draw_text_block(
                    f"Je, soussigné(e), {dep_name}, domicilié(e) à {muni}, province de {prov}, {occ}, DÉCLARE SOLENNELLEMENT CE QUI SUIT :",
                    space_after_pt=8.0,
                    count_as_body=True,
                )
            else:
                verb = "SOLEMNLY AFFIRM AND SAY" if dep.get("isAffirmed") else "MAKE OATH AND SAY"
                self.draw_text_block(
                    f"I, {dep_name}, of the {muni}, in the Province of {prov}, {occ}, {verb}:",
                    space_after_pt=8.0,
                    count_as_body=True,
                )

        citations = spec.get("citations") or []
        inline_cite_pairs: list[tuple[str, str]] = [
            (str(c.get("citation") or "").strip(), str(c.get("canliiUrl") or "").strip())
            for c in citations
            if c.get("citation") and c.get("canliiUrl")
        ]

        # Sections & numbered paragraphs
        for sec in spec.get("sections") or []:
            heading = sec.get("heading")
            if heading:
                self.ensure_space(self.font_size * 4.0)
                self.add_bookmark(heading)
                self.draw_text_block(heading.upper(), align="left", bold=True, single_spaced=True, space_before_pt=10.0, space_after_pt=6.0)
            for p in sec.get("paragraphs") or []:
                text = str(p.get("text") or "").strip()
                is_quote = bool(p.get("isBlockQuote", False))
                if is_quote:
                    self.draw_text_block(
                        text,
                        single_spaced=True,
                        indent_left_pt=36.0,
                        space_after_pt=8.0,
                        inline_links=inline_cite_pairs,
                        count_as_body=True,
                    )
                else:
                    self.draw_text_block(
                        f"{para_num}.  {text}",
                        indent_left_pt=28.0,
                        hanging_pt=20.0,
                        space_after_pt=8.0,
                        inline_links=inline_cite_pairs,
                        count_as_body=True,
                    )
                    for cid in p.get("citationIds") or []:
                        matched = next((c for c in citations if c.get("id") == cid or c.get("citation") == cid), None)
                        if matched and matched.get("canliiUrl"):
                            pin = f", at {matched['pinpoint']}" if matched.get("pinpoint") else ""
                            self.draw_text_block(
                                f"Authority: {matched['citation']}{pin} ({matched['canliiUrl']})",
                                font_size=max(11.0, self.font_size - 1.0),
                                single_spaced=True,
                                indent_left_pt=36.0,
                                space_after_pt=4.0,
                                color_rgb=(0.02, 0.25, 0.65),
                                link_url=matched["canliiUrl"],
                                link_label=matched["citation"],
                            )
                    para_num += 1

        # Record narrative/body page count BEFORE schedules, exhibits & backsheet
        self.body_page_count = len(self.pages)
        self._in_body = False

        # Schedule A & Schedule B (Factums / Memos)
        if model["isFactumOrMemo"]:
            self.new_page()
            self.add_bookmark('Schedule "A" — List of Authorities')
            self.draw_text_block('SCHEDULE "A" — LIST OF AUTHORITIES', align="center", bold=True, single_spaced=True, space_after_pt=12.0)
            if citations:
                for idx, c in enumerate(citations, 1):
                    cite_str = c.get("citation", "")
                    pin = f" — paras. {c['pinpoint']}" if c.get("pinpoint") else ""
                    url = c.get("canliiUrl")
                    self.draw_text_block(
                        f"{idx}.  {cite_str}{pin}",
                        single_spaced=True,
                        indent_left_pt=24.0,
                        hanging_pt=18.0,
                        space_after_pt=6.0,
                        color_rgb=(0.02, 0.25, 0.65) if url else (0.0, 0.0, 0.0),
                        link_url=url,
                        link_label=cite_str,
                    )
            else:
                self.draw_text_block("No authorities cited.", single_spaced=True)

            statutes = spec.get("statutes") or []
            self.new_page()
            self.add_bookmark('Schedule "B" — Relevant Legislation')
            self.draw_text_block('SCHEDULE "B" — TEXT OF STATUTES, REGULATIONS AND RULES', align="center", bold=True, single_spaced=True, space_after_pt=12.0)
            if statutes:
                for st in statutes:
                    self.draw_text_block(st.get("title", ""), bold=True, single_spaced=True, space_before_pt=8.0, space_after_pt=4.0)
                    if st.get("section"):
                        self.draw_text_block(st["section"], bold=True, single_spaced=True, space_after_pt=4.0)
                    self.draw_text_block(st.get("text", ""), single_spaced=True, indent_left_pt=18.0, space_after_pt=8.0)
            else:
                self.draw_text_block("No statutory provisions reproduced.", single_spaced=True)

        # Authenticity & Verbatim Quotation Certificate (ON Rule 4.06.1(2.1)-(2.2))
        if model["authenticityCertText"]:
            self.ensure_space(160.0)
            self.add_bookmark("Certificate of Authenticity (Rule 4.06.1)")
            self.draw_text_block(model["authenticityCertText"].strip(), single_spaced=True, space_before_pt=14.0, space_after_pt=10.0)

        # Jurat (Affidavits — ALWAYS blank signature & date lines)
        if model["juratText"]:
            self.ensure_space(170.0)
            self.add_bookmark("Jurat / Commissioning Block")
            self.draw_text_block("JURAT / COMMISSIONING BLOCK (UNSWORN — LEAVE BLANK UNTIL COMMISSIONED)", bold=True, single_spaced=True, space_before_pt=14.0, space_after_pt=8.0)
            self.draw_text_block(model["juratText"].strip(), single_spaced=True, space_after_pt=10.0)

        # Exhibit Endorsement Cover Sheets
        exhibits = spec.get("exhibits") or []
        if exhibits:
            self._in_exhibits = True
            dep = spec.get("deponent") or {}
            ex_template = rulepack["commissioning"]["exhibit_endorsement_template"]
            for ex in exhibits:
                self.new_page()
                self.exhibit_page_count += 1
                letter = ex["letter"]
                title = ex["title"]
                self.add_bookmark(f'Exhibit "{letter}" — {title}')
                self.y = self.page_h * 0.68
                self.draw_text_block(f'EXHIBIT "{letter}"', align="center", bold=True, font_size=14.0, single_spaced=True, space_after_pt=8.0)
                self.draw_text_block(title, align="center", bold=True, single_spaced=True, space_after_pt=18.0)
                ex_vars = {
                    "letter": letter,
                    "deponent_name": dep.get("fullName") or "[DEPONENT NAME]",
                    "municipality": dep.get("municipality") or "[City/Town of ________]",
                    "province": dep.get("province") or "Ontario",
                }
                self.draw_text_block(render_template_vars(ex_template, ex_vars).strip(), align="center", single_spaced=True, space_after_pt=18.0)
                if ex.get("sourceFilename") or ex.get("sha256"):
                    self.draw_text_block(
                        f"Original Exhibit File: {ex.get('sourceFilename') or 'N/A'}\nSHA-256: {ex.get('sha256') or 'UNHASHED'}",
                        align="center",
                        italic=True,
                        font_size=10.0,
                        single_spaced=True,
                        space_after_pt=6.0,
                    )
            self._in_exhibits = False

        # Form 4C Backsheet (ON SCJ Civil)
        if model["includeBacksheet"]:
            self.new_page()
            self.add_bookmark("Form 4C — Backsheet")
            self.draw_text_block("FORM 4C — BACKSHEET", align="center", bold=True, single_spaced=True, space_after_pt=10.0)
            self.draw_text_block(file_no_label, align="right", bold=True, single_spaced=True, space_after_pt=12.0)
            self.draw_text_block(court_name.upper(), align="center", bold=True, single_spaced=True, space_after_pt=8.0)
            self.draw_text_block(f"{', '.join(applicants)}  v.  {', '.join(respondents)}", align="center", single_spaced=True, space_after_pt=16.0)
            self.draw_text_block(model["formTitle"].upper(), align="center", bold=True, single_spaced=True, space_after_pt=24.0)
            filer = spec.get("filer") or {}
            filer_block = "\n".join([
                filer.get("name") or "[LAWYER / SELF-REPRESENTED LITIGANT NAME]",
                filer.get("firmOrRole") or "[Firm Name / Self-Represented Litigant]",
                f"LSO #: {filer['barNumber']}" if filer.get("barNumber") else "Self-Represented Litigant / Counsel Details",
                filer.get("address") or "[Street Address, City, Province, Postal Code]",
                f"Tel: {filer.get('phone') or '[Phone]'} | Email: {filer.get('email') or '[Email]'}",
            ])
            self.draw_text_block(filer_block, align="left", single_spaced=True, space_after_pt=8.0)

    def write_pdf(self, output_path: str) -> None:
        objects: list[bytes] = []

        def add_obj(data: bytes) -> int:
            objects.append(data)
            return len(objects)

        # Font objects (Base14 with WinAnsiEncoding)
        if self.sans:
            f1_name, f2_name, f3_name = b"/Helvetica", b"/Helvetica-Bold", b"/Helvetica-Oblique"
        else:
            f1_name, f2_name, f3_name = b"/Times-Roman", b"/Times-Bold", b"/Times-Italic"

        f1_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont " + f1_name + b" /Encoding /WinAnsiEncoding >>")
        f2_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont " + f2_name + b" /Encoding /WinAnsiEncoding >>")
        f3_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont " + f3_name + b" /Encoding /WinAnsiEncoding >>")

        # Reserve Pages tree object id
        pages_id = add_obj(b"")

        page_obj_ids: list[int] = []
        for page in self.pages:
            raw_stream = b"".join(page["ops"])
            compressed = zlib.compress(raw_stream, level=6)
            content_id = add_obj(
                f"<< /Length {len(compressed)} /Filter /FlateDecode >>\nstream\n".encode("ascii")
                + compressed
                + b"\nendstream"
            )
            annot_ids: list[int] = []
            for an in page["annots"]:
                x1, y1, x2, y2 = an["rect"]
                a_id = add_obj(
                    f"<< /Type /Annot /Subtype /Link /F 4 /Rect [{x1:.2f} {y1:.2f} {x2:.2f} {y2:.2f}] /Border [0 0 0] /A << /S /URI /URI ".encode("ascii")
                    + pdf_ascii_str(an["url"])
                    + b" >> >>"
                )
                annot_ids.append(a_id)

            annots_entry = (
                b" /Annots [" + b" ".join(f"{aid} 0 R".encode("ascii") for aid in annot_ids) + b"]"
                if annot_ids
                else b""
            )
            page_dict = (
                f"<< /Type /Page /Parent {pages_id} 0 R "
                f"/MediaBox [0 0 {self.page_w:.2f} {self.page_h:.2f}] "
                f"/Resources << /Font << /F1 {f1_id} 0 R /F2 {f2_id} 0 R /F3 {f3_id} 0 R >> >> "
                f"/Contents {content_id} 0 R"
            ).encode("ascii") + annots_entry + b" >>"
            page_obj_ids.append(add_obj(page_dict))

        # Backfill Pages tree
        kids = b" ".join(f"{pid} 0 R".encode("ascii") for pid in page_obj_ids)
        objects[pages_id - 1] = f"<< /Type /Pages /Kids [".encode("ascii") + kids + f"] /Count {len(page_obj_ids)} >>".encode("ascii")

        # Build /Outlines (Level-1 Bookmarks)
        outlines_id = add_obj(b"")
        bm_ids: list[int] = []
        for _ in self.bookmarks:
            bm_ids.append(add_obj(b""))

        if bm_ids:
            for idx, bm in enumerate(self.bookmarks):
                target_page_id = page_obj_ids[max(0, min(len(page_obj_ids) - 1, bm["page"] - 1))]
                prev_part = f" /Prev {bm_ids[idx - 1]} 0 R".encode("ascii") if idx > 0 else b""
                next_part = f" /Next {bm_ids[idx + 1]} 0 R".encode("ascii") if idx + 1 < len(bm_ids) else b""
                objects[bm_ids[idx] - 1] = (
                    b"<< /Title "
                    + pdf_str(bm["title"])
                    + f" /Parent {outlines_id} 0 R".encode("ascii")
                    + prev_part
                    + next_part
                    + f" /Dest [{target_page_id} 0 R /FitH {self.page_h:.2f}] >>".encode("ascii")
                )
            objects[outlines_id - 1] = (
                f"<< /Type /Outlines /First {bm_ids[0]} 0 R /Last {bm_ids[-1]} 0 R /Count {len(bm_ids)} >>".encode("ascii")
            )
        else:
            objects[outlines_id - 1] = b"<< /Type /Outlines /Count 0 >>"

        # XMP Metadata stream
        now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        xmp_xml = (
            '<?xpacket begin="\xef\xbb\xbf" id="W5M0MpCehiHzreSzNTczkc9d"?>'
            '<x:xmpmeta xmlns:x="adobe:ns:meta/">'
            '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" '
            'xmlns:xmp="http://ns.adobe.com/xap/1.0/">'
            '<rdf:Description rdf:about="">'
            f"<dc:title><rdf:Alt><rdf:li xml:lang=\"x-default\">{xml_escape(self.model['formTitle'])}</rdf:li></rdf:Alt></dc:title>"
            "<dc:creator><rdf:Seq><rdf:li>Agent Director Legal Workbench</rdf:li></rdf:Seq></dc:creator>"
            f"<xmp:CreateDate>{now_iso}</xmp:CreateDate>"
            "</rdf:Description></rdf:RDF></x:xmpmeta>"
            '<?xpacket end="w"?>'
        ).encode("utf-8")
        metadata_id = add_obj(
            f"<< /Type /Metadata /Subtype /XML /Length {len(xmp_xml)} >>\nstream\n".encode("ascii")
            + xmp_xml
            + b"\nendstream"
        )

        # Catalog with /Outlines, /PageLabels, /Metadata, /PageMode /UseOutlines
        catalog_id = add_obj(
            f"<< /Type /Catalog /Pages {pages_id} 0 R "
            f"/Outlines {outlines_id} 0 R /PageMode /UseOutlines "
            f"/PageLabels << /Nums [0 << /S /D /St 1 >>] >> "
            f"/Metadata {metadata_id} 0 R >>".encode("ascii")
        )

        # Info dict (zero hidden PII; records rulepack font/form metadata for offline audit)
        info_id = add_obj(
            b"<< /Title " + pdf_str(self.model["formTitle"])
            + b" /Subject " + pdf_str(f"{self.rulepack['id']} | Form {self.model['formCode']}")
            + b" /Creator " + pdf_str("Agent Director Legal Workbench Deterministic Assembler")
            + b" /Keywords " + pdf_str(f"font={self.model['fontFamily']};size={self.model['fontSizePt']};left_mm={self.model['marginsMm']['left']};jurisdiction={self.rulepack['id']}")
            + b" >>"
        )

        # Assemble PDF binary with exact byte-offset xref table
        out = bytearray()
        out.extend(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
        offsets = [0]
        for idx, body in enumerate(objects, 1):
            offsets.append(len(out))
            out.extend(f"{idx} 0 obj\n".encode("ascii"))
            out.extend(body)
            out.extend(b"\nendobj\n")

        xref_pos = len(out)
        out.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
        out.extend(b"0000000000 65535 f \n")
        for off in offsets[1:]:
            out.extend(f"{off:010d} 00000 n \n".encode("ascii"))
        out.extend(
            f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R /Info {info_id} 0 R >>\n"
            f"startxref\n{xref_pos}\n%%EOF\n".encode("ascii")
        )
        with open(output_path, "wb") as f:
            f.write(out)


def try_upgrade_pdfa2b(raw_pdf_path: str, final_pdf_path: str, title: str) -> str:
    """
    Upgrade a generated PDF to embedded-font PDF/A-2b via Ghostscript (`gs -dSAFER -dPDFA=2`).
    Preserves bookmarks, /PageLabels, clickable URI annotations, and searchable text.
    Falls back cleanly to raw PDF-1.7 if `gs` or its ICC profile is unavailable.
    """
    gs_bin = shutil.which("gs")
    if not gs_bin:
        shutil.copyfile(raw_pdf_path, final_pdf_path)
        return "PDF-1.7"

    icc_candidates = sorted(glob.glob("/usr/share/ghostscript/*/iccprofiles/default_rgb.icc"))
    if not icc_candidates:
        shutil.copyfile(raw_pdf_path, final_pdf_path)
        return "PDF-1.7"
    icc_path = icc_candidates[-1]
    icc_dir = os.path.dirname(icc_path)

    with tempfile.TemporaryDirectory(prefix="court-pdfa-", dir=os.path.dirname(os.path.abspath(final_pdf_path))) as td:
        pdfa_def = os.path.join(td, "PDFA_def.ps")
        safe_title = pdf_escape_bytes(to_winansi_bytes(str(title or "")[:120])).decode("ascii")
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
[{{Catalog}} <</OutputIntents [{{OutputIntent_PDFA}}]>> /PUT pdfmark
[ /Title ({safe_title})
  /DOCINFO pdfmark
"""
        with open(pdfa_def, "w", encoding="ascii") as f:
            f.write(pdfa_ps)

        cmd = [
            gs_bin,
            "-dSAFER",
            "-dPDFA=2",
            "-dBATCH",
            "-dNOPAUSE",
            "-dNOOUTERSAVE",
            "-dPDFACompatibilityPolicy=1",
            "-sColorConversionStrategy=RGB",
            "-sDEVICE=pdfwrite",
            "-dEmbedAllFonts=true",
            "-dSubsetFonts=true",
            f"--permit-file-read={icc_dir}/",
            f"-sOutputFile={final_pdf_path}",
            pdfa_def,
            raw_pdf_path,
        ]
        try:
            proc = subprocess.run(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=25,
                check=False,
                env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "C.UTF-8"},
            )
            if proc.returncode == 0 and os.path.exists(final_pdf_path) and os.path.getsize(final_pdf_path) > 512:
                return "PDF/A-2b"
        except Exception:
            pass

    shutil.copyfile(raw_pdf_path, final_pdf_path)
    return "PDF-1.7"


def main() -> int:
    parser = argparse.ArgumentParser(description="Deterministic offline court document renderer")
    parser.add_argument("--input", help="Optional path to JSON payload file (default: stdin)")
    args = parser.parse_args()

    if args.input:
        with open(args.input, "r", encoding="utf-8") as f:
            payload = json.load(f)
    else:
        payload = json.load(sys.stdin)

    spec = payload["spec"]
    rulepack = payload["rulepack"]
    output_dir = payload["outputDir"]
    base_filename = payload["baseFilename"]
    copy_variant = payload.get("copyVariant", "standard")
    enable_pdfa = bool(payload.get("enablePdfA", True))

    os.makedirs(output_dir, exist_ok=True)
    model = build_document_model(spec, rulepack, copy_variant)

    docx_path = os.path.join(output_dir, f"{base_filename}.docx")
    pdf_path = os.path.join(output_dir, f"{base_filename}.pdf")

    docx_links = generate_docx(docx_path, spec, rulepack, model)

    builder = CourtPdfBuilder(model, rulepack, spec)
    builder.build_content()

    if enable_pdfa:
        raw_pdf_path = os.path.join(output_dir, f".{base_filename}.raw.pdf")
        try:
            builder.write_pdf(raw_pdf_path)
            pdfa_standard = try_upgrade_pdfa2b(raw_pdf_path, pdf_path, model["formTitle"])
        finally:
            if os.path.exists(raw_pdf_path):
                try:
                    os.remove(raw_pdf_path)
                except OSError:
                    pass
    else:
        builder.write_pdf(pdf_path)
        pdfa_standard = "PDF-1.7"

    result = {
        "copyVariant": copy_variant,
        "docxPath": docx_path,
        "pdfPath": pdf_path,
        "docxSha256": sha256_file(docx_path),
        "pdfSha256": sha256_file(pdf_path),
        "docxBytes": os.path.getsize(docx_path),
        "pdfBytes": os.path.getsize(pdf_path),
        "pdfAStandard": pdfa_standard,
        "pageCount": len(builder.pages),
        "bodyPageCount": builder.body_page_count,
        "exhibitPageCount": builder.exhibit_page_count,
        "wordCount": builder.word_count,
        "maxLinesOnAnyPage": builder.max_lines_observed,
        "fontFamily": model["fontFamily"],
        "fontSizePt": model["fontSizePt"],
        "lineSpacing": model["lineSpacing"],
        "marginsMm": model["marginsMm"],
        "watermark": model["watermark"],
        "bookmarks": builder.bookmarks,
        "hyperlinks": builder.hyperlinks,
        "docxHyperlinks": docx_links,
    }
    sys.stdout.write(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

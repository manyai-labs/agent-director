#!/usr/bin/env python3
"""
Deterministic Offline AcroForm PDF & DOCX Official Court Form Inspector, Filler & PDF/A-2b Flattener.

Zero third-party Python dependencies (stdlib + Ghostscript `gs` only).
- `inspect`: Extracts AcroForm field names/types from PDFs (handling FlateDecode streams) OR
  `{{placeholder}}` fields from `.docx` XML (merging split Word runs).
- `fill-docx`: Safely replaces `{{placeholder}}` fields inside `.docx` XML, writes filled `.docx`,
  and renders a clean Ghostscript PDF/A-2b companion from extracted document paragraphs.
- `fill-acroform`: Populates PDF AcroForm `/Tx` & `/Btn` values, ensures `/NeedAppearances true`,
  and flattens through Ghostscript (`-dPDFA=2 -dPreserveAnnots=false`) into an immutable PDF/A-2b.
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
import zipfile
import zlib


def _pdf_escape(text: str) -> bytes:
    """Encode string to WinAnsi/Latin-1 bytes escaped for PDF literal strings."""
    raw = str(text or "").replace("\r\n", "\n").replace("\r", "\n")
    out = bytearray()
    for ch in raw:
        code = ord(ch)
        if ch == "\\":
            out.extend(b"\\\\")
        elif ch == "(":
            out.extend(b"\\(")
        elif ch == ")":
            out.extend(b"\\)")
        elif 32 <= code <= 126:
            out.append(code)
        elif code == 10:
            out.extend(b"\\n")
        elif 160 <= code <= 255:
            out.extend(f"\\{code:03o}".encode("ascii"))
        else:
            repl = {
                0x2013: "-",
                0x2014: "--",
                0x2018: "'",
                0x2019: "'",
                0x201C: '"',
                0x201D: '"',
                0x2026: "...",
            }.get(code, " ")
            out.extend(repl.encode("ascii", errors="replace"))
    return bytes(out)


def _decode_pdf_string(raw_bytes: bytes) -> str:
    raw = raw_bytes.strip()
    if raw.startswith(b"(") and raw.endswith(b")"):
        inner = raw[1:-1]
        if inner.startswith(b"\xfe\xff"):
            return inner[2:].decode("utf-16-be", errors="replace")
        inner = inner.replace(b"\\(", b"(").replace(b"\\)", b")").replace(b"\\\\", b"\\")
        return inner.decode("latin-1", errors="replace")
    if raw.startswith(b"<") and raw.endswith(b">"):
        hex_str = re.sub(rb"\s+", b"", raw[1:-1]).decode("ascii", errors="ignore")
        if len(hex_str) % 2 == 1:
            hex_str += "0"
        try:
            decoded = bytes.fromhex(hex_str)
            if decoded.startswith(b"\xfe\xff"):
                return decoded[2:].decode("utf-16-be", errors="replace")
            return decoded.decode("latin-1", errors="replace")
        except Exception:
            return ""
    return raw.decode("latin-1", errors="replace")


def _extract_pdf_text_blobs(pdf_bytes: bytes) -> list[bytes]:
    """Return raw PDF bytes plus bounded decompressed FlateDecode streams for field inspection."""
    blobs = [pdf_bytes]
    total_decompressed = 0
    max_per_stream = 4_000_000
    max_total = 16_000_000
    for m in re.finditer(rb"stream\r?\n(.*?)\r?\nendstream", pdf_bytes, re.DOTALL):
        if total_decompressed >= max_total:
            break
        chunk = m.group(1)
        if len(chunk) > 4_000_000:
            continue
        try:
            dobj = zlib.decompressobj()
            decompressed = dobj.decompress(chunk, max_per_stream)
            if dobj.unconsumed_tail:
                continue  # reject potential zlib bomb
            total_decompressed += len(decompressed)
            if b"/T" in decompressed or b"/FT" in decompressed:
                blobs.append(decompressed)
        except Exception:
            pass
    return blobs


def _try_import_pypdf():
    try:
        import pypdf  # type: ignore
        return pypdf
    except Exception:
        return None


def inspect_acroform_pdf(pdf_path: str) -> dict:
    # Prefer pypdf when available so compressed /ObjStm PDF 1.5+ AcroForms (Ontario/BC court forms)
    # are parsed cleanly without regex limitations; fall back gracefully to zero-dep stdlib parser.
    pypdf = _try_import_pypdf()
    if pypdf is not None:
        try:
            reader = pypdf.PdfReader(pdf_path)
            raw_fields = reader.get_fields() or {}
            if raw_fields:
                out_fields = []
                for fname, fobj in raw_fields.items():
                    ft = str(fobj.get("/FT") or "/Tx")
                    ftype = "checkbox" if ft == "/Btn" else "select" if ft == "/Ch" else "text"
                    tooltip = str(fobj.get("/TU") or "").strip()
                    val = fobj.get("/V")
                    cur = "" if val is None else str(val).lstrip("/")
                    out_fields.append(
                        {
                            "id": str(fname),
                            "label": tooltip or str(fname).replace("_", " ").strip(),
                            "type": ftype,
                            "currentValue": cur,
                        }
                    )
                return {
                    "ok": True,
                    "format": "acroform_pdf",
                    "engine": "pypdf",
                    "fieldCount": len(out_fields),
                    "fields": out_fields,
                }
        except Exception:
            pass

    with open(pdf_path, "rb") as f:
        data = f.read()

    blobs = _extract_pdf_text_blobs(data)
    fields: dict[str, dict] = {}

    dict_re = re.compile(rb"<<(?:[^<>]|<<[^<>]*>>)*>>", re.DOTALL)
    name_re = re.compile(rb"/T\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>)")
    ft_re = re.compile(rb"/FT\s*/([A-Za-z]+)")
    tu_re = re.compile(rb"/TU\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>)")
    val_re = re.compile(rb"/V\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>|/[A-Za-z0-9_.-]+)")

    for blob in blobs:
        for m in dict_re.finditer(blob):
            chunk = m.group(0)
            nm = name_re.search(chunk)
            if not nm:
                continue
            field_name = _decode_pdf_string(nm.group(1)).strip()
            if not field_name or len(field_name) > 160:
                continue
            ft_m = ft_re.search(chunk)
            raw_ft = ft_m.group(1).decode("ascii", errors="ignore") if ft_m else "Tx"
            field_type = "checkbox" if raw_ft == "Btn" else "select" if raw_ft == "Ch" else "text"
            tu_m = tu_re.search(chunk)
            tooltip = _decode_pdf_string(tu_m.group(1)).strip() if tu_m else ""
            val_m = val_re.search(chunk)
            current = _decode_pdf_string(val_m.group(1)).strip() if val_m else ""
            if current.startswith("/"):
                current = current[1:]
            if field_name not in fields:
                fields[field_name] = {
                    "id": field_name,
                    "label": tooltip or field_name.replace("_", " ").strip(),
                    "type": field_type,
                    "currentValue": current,
                }
            elif not fields[field_name]["label"] and tooltip:
                fields[field_name]["label"] = tooltip

    return {
        "ok": True,
        "format": "acroform_pdf",
        "fieldCount": len(fields),
        "fields": list(fields.values()),
    }


W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
PLACEHOLDER_RE = re.compile(r"\{\{\s*([A-Za-z0-9_.-]{1,80})\s*\}\}")


def _docx_xml_parts(zf: zipfile.ZipFile) -> list[str]:
    out = []
    for name in zf.namelist():
        if name == "word/document.xml" or (name.startswith("word/header") and name.endswith(".xml")) or (
            name.startswith("word/footer") and name.endswith(".xml")
        ):
            out.append(name)
    return out


def _paragraph_text(p_elem: ET.Element) -> str:
    return "".join(t.text or "" for t in p_elem.iter(f"{{{W_NS}}}t"))


MAX_ZIP_ENTRY_BYTES = 10_000_000
MAX_ZIP_TOTAL_BYTES = 32_000_000


def _read_zip_member_bounded(zf: zipfile.ZipFile, name: str, remaining: int) -> bytes:
    limit = min(MAX_ZIP_ENTRY_BYTES, max(0, remaining))
    with zf.open(name, "r") as fp:
        data = fp.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"DOCX member {name} exceeds safe decompression size limit.")
    return data


def inspect_docx_template(docx_path: str) -> dict:
    fields: dict[str, dict] = {}
    total_read = 0
    with zipfile.ZipFile(docx_path, "r") as zf:
        for part in _docx_xml_parts(zf):
            xml_bytes = _read_zip_member_bounded(zf, part, MAX_ZIP_TOTAL_BYTES - total_read)
            total_read += len(xml_bytes)
            try:
                root = ET.fromstring(xml_bytes)
            except ET.ParseError:
                continue
            for p in root.iter(f"{{{W_NS}}}p"):
                txt = _paragraph_text(p)
                for m in PLACEHOLDER_RE.finditer(txt):
                    key = m.group(1)
                    if key not in fields:
                        fields[key] = {
                            "id": key,
                            "label": key.replace("_", " ").replace("-", " ").strip().title(),
                            "type": "text",
                            "currentValue": "",
                        }
    return {
        "ok": True,
        "format": "docx_template",
        "fieldCount": len(fields),
        "fields": list(fields.values()),
    }


def _gs_flatten_to_pdfa(input_pdf: str, output_pdf: str) -> dict:
    gs_bin = shutil.which("gs") or "/usr/bin/gs"
    if not os.path.exists(gs_bin):
        shutil.copyfile(input_pdf, output_pdf)
        return {"flattened": False, "isPdfA": False, "warning": "Ghostscript (gs) not installed; saved unflattened PDF."}

    cmd = [
        gs_bin,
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
        "-f",
        input_pdf,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=60, env={"PATH": "/usr/bin:/bin"})
    if res.returncode != 0 or not os.path.exists(output_pdf) or os.path.getsize(output_pdf) < 200:
        fallback_cmd = [
            gs_bin,
            "-dSAFER",
            "-P-",
            "-dBATCH",
            "-dNOPAUSE",
            "-sDEVICE=pdfwrite",
            "-dPreserveAnnots=false",
            "-dEmbedAllFonts=true",
            f"-sOutputFile={output_pdf}",
            "-f",
            input_pdf,
        ]
        res2 = subprocess.run(fallback_cmd, capture_output=True, text=True, timeout=60, env={"PATH": "/usr/bin:/bin"})
        if res2.returncode != 0 or not os.path.exists(output_pdf):
            shutil.copyfile(input_pdf, output_pdf)
            return {"flattened": False, "isPdfA": False, "warning": (res.stderr or res2.stderr)[:240]}
        return {"flattened": True, "isPdfA": False, "warning": "Flattened via Ghostscript (non-strict PDF/A fallback)."}
    return {"flattened": True, "isPdfA": True}


def _render_simple_pdfa_from_lines(title: str, lines: list[str], output_pdf: str) -> dict:
    """Pure-Python PDF builder + Ghostscript PDF/A-2b flattening for filled DOCX templates."""
    wrapped: list[str] = []
    for raw in lines:
        s = raw.strip()
        if not s:
            wrapped.append("")
            continue
        words = s.split()
        cur = ""
        for w in words:
            if not cur:
                cur = w
            elif len(cur) + 1 + len(w) <= 86:
                cur += " " + w
            else:
                wrapped.append(cur)
                cur = w
        if cur:
            wrapped.append(cur)
        wrapped.append("")

    if not wrapped:
        wrapped = [title or "Official Court Form"]

    pages = [wrapped[i : i + 42] for i in range(0, len(wrapped), 42)]
    objects: list[bytes] = []

    def add_obj(body: bytes) -> int:
        objects.append(body)
        return len(objects)

    catalog_id = add_obj(b"")
    pages_id = add_obj(b"")
    font_id = add_obj(b"<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman /Encoding /WinAnsiEncoding >>")

    page_ids: list[int] = []
    for p_idx, page_lines in enumerate(pages, start=1):
        stream_cmds = [b"BT", b"/F1 12 Tf", b"72 720 Td", b"16 TL"]
        for line in page_lines:
            stream_cmds.append(b"(" + _pdf_escape(line) + b") Tj T*")
        stream_cmds.append(b"ET")
        stream_cmds.append(b"BT /F1 9 Tf 285 36 Td (" + _pdf_escape(f"Page {p_idx} of {len(pages)}") + b") Tj ET")
        stream_bytes = b"\n".join(stream_cmds)
        content_id = add_obj(
            f"<< /Length {len(stream_bytes)} >>\nstream\n".encode("ascii") + stream_bytes + b"\nendstream"
        )
        page_id = add_obj(
            f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {content_id} 0 R >>".encode(
                "ascii"
            )
        )
        page_ids.append(page_id)

    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    objects[pages_id - 1] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode("ascii")
    objects[catalog_id - 1] = f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode("ascii")

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for idx, body in enumerate(objects, start=1):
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
        f"trailer\n<< /Size {len(objects) + 1} /Root {catalog_id} 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode(
            "ascii"
        )
    )

    out_dir = os.path.dirname(os.path.abspath(output_pdf)) or "."
    with tempfile.NamedTemporaryFile(suffix=".pdf", dir=out_dir, delete=False) as tf:
        tf.write(out)
        tmp_raw = tf.name
    try:
        return _gs_flatten_to_pdfa(tmp_raw, output_pdf)
    finally:
        try:
            os.unlink(tmp_raw)
        except OSError:
            pass


def _try_soffice_docx_to_pdfa(docx_path: str, output_pdf: str) -> dict | None:
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        return None
    out_dir = os.path.dirname(os.path.abspath(output_pdf)) or "."
    with tempfile.TemporaryDirectory(prefix=".lo-form-", dir=out_dir) as td:
        profile_dir = os.path.join(td, "lo-profile")
        os.makedirs(profile_dir, exist_ok=True)
        cmd = [
            soffice,
            "--headless",
            "--nologo",
            "--nofirststartwizard",
            f"-env:UserInstallation=file://{profile_dir}",
            "--convert-to",
            "pdf",
            "--outdir",
            td,
            docx_path,
        ]
        try:
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=60, env={"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": td})
            if res.returncode == 0:
                stem = os.path.splitext(os.path.basename(docx_path))[0]
                cand = os.path.join(td, f"{stem}.pdf")
                if os.path.isfile(cand) and os.path.getsize(cand) > 200:
                    meta = _gs_flatten_to_pdfa(cand, output_pdf)
                    meta["renderer"] = "libreoffice"
                    return meta
        except Exception:
            return None
    return None


def fill_docx_template(input_docx: str, output_docx: str, output_pdf: str, values: dict) -> dict:
    ET.register_namespace("w", W_NS)
    replaced_fields: set[str] = set()
    extracted_lines: list[str] = []

    total_read = 0
    with zipfile.ZipFile(input_docx, "r") as zin, zipfile.ZipFile(output_docx, "w", zipfile.ZIP_DEFLATED) as zout:
        parts = set(_docx_xml_parts(zin))
        for item in zin.infolist():
            raw = _read_zip_member_bounded(zin, item.filename, MAX_ZIP_TOTAL_BYTES - total_read)
            total_read += len(raw)
            if item.filename not in parts:
                zout.writestr(item, raw)
                continue
            try:
                root = ET.fromstring(raw)
            except ET.ParseError:
                zout.writestr(item, raw)
                continue

            for p in root.iter(f"{{{W_NS}}}p"):
                full_txt = _paragraph_text(p)
                if PLACEHOLDER_RE.search(full_txt):
                    def _sub(m: re.Match) -> str:
                        k = m.group(1)
                        if k in values:
                            replaced_fields.add(k)
                            val = values[k]
                            if isinstance(val, bool):
                                return "[X]" if val else "[ ]"
                            return str(val)
                        return m.group(0)

                    new_txt = PLACEHOLDER_RE.sub(_sub, full_txt)
                    t_elems = list(p.iter(f"{{{W_NS}}}t"))
                    if t_elems:
                        t_elems[0].text = new_txt
                        t_elems[0].set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
                        for extra in t_elems[1:]:
                            extra.text = ""
                    if item.filename == "word/document.xml":
                        extracted_lines.append(new_txt)
                elif item.filename == "word/document.xml" and full_txt.strip():
                    extracted_lines.append(full_txt)

            zout.writestr(item, ET.tostring(root, encoding="utf-8", xml_declaration=True))

    pdf_meta = _try_soffice_docx_to_pdfa(output_docx, output_pdf) or _render_simple_pdfa_from_lines(
        os.path.basename(output_docx), extracted_lines, output_pdf
    )
    return {
        "ok": True,
        "format": "docx_template",
        "filledFields": sorted(replaced_fields),
        "docxPath": output_docx,
        "pdfPath": output_pdf,
        **pdf_meta,
    }


def fill_acroform_pdf(input_pdf: str, output_pdf: str, values: dict) -> dict:
    pypdf = _try_import_pypdf()
    if pypdf is not None:
        try:
            reader = pypdf.PdfReader(input_pdf)
            raw_fields = reader.get_fields() or {}
            if raw_fields:
                writer = pypdf.PdfWriter()
                writer.append(reader)
                matched_vals = {k: str(v) for k, v in values.items() if k in raw_fields}
                for page in writer.pages:
                    if matched_vals:
                        writer.update_page_form_field_values(page, matched_vals, auto_regenerate=False)
                out_dir = os.path.dirname(os.path.abspath(output_pdf)) or "."
                with tempfile.NamedTemporaryFile(suffix=".pdf", dir=out_dir, delete=False) as tf:
                    writer.write(tf)
                    tmp_pypdf = tf.name
                try:
                    flat_meta = _gs_flatten_to_pdfa(tmp_pypdf, output_pdf)
                finally:
                    try:
                        os.unlink(tmp_pypdf)
                    except OSError:
                        pass
                return {
                    "ok": True,
                    "format": "acroform_pdf",
                    "engine": "pypdf",
                    "filledFields": sorted(matched_vals.keys()),
                    "pdfPath": output_pdf,
                    **flat_meta,
                }
        except Exception:
            pass

    with open(input_pdf, "rb") as f:
        data = f.read()

    filled: set[str] = set()
    dict_re = re.compile(rb"<<(?:[^<>]|<<[^<>]*>>)*>>", re.DOTALL)
    name_re = re.compile(rb"/T\s*(\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>)")
    ft_re = re.compile(rb"/FT\s*/([A-Za-z]+)")

    def _replace_dict(m: re.Match) -> bytes:
        chunk = m.group(0)
        nm = name_re.search(chunk)
        if not nm:
            return chunk
        field_name = _decode_pdf_string(nm.group(1)).strip()
        if field_name not in values:
            return chunk
        val = values[field_name]
        ft_m = ft_re.search(chunk)
        raw_ft = ft_m.group(1).decode("ascii", errors="ignore") if ft_m else "Tx"
        filled.add(field_name)

        if raw_ft == "Btn":
            truthy = bool(val) and str(val).lower() not in ("false", "0", "off", "no")
            token = b"/Yes" if truthy else b"/Off"
            updated = re.sub(rb"/V\s*(?:/[A-Za-z0-9_.-]+|\((?:\\.|[^\\)])*\))", lambda _m: b"/V " + token, chunk)
            if b"/V " not in updated:
                updated = updated[:-2] + b" /V " + token + b" >>"
            updated = re.sub(rb"/AS\s*/[A-Za-z0-9_.-]+", lambda _m: b"/AS " + token, updated)
            return updated

        escaped = b"(" + _pdf_escape(str(val)) + b")"
        updated = re.sub(rb"/AP\s*<<[^<>]*>>", b"", chunk)
        updated = re.sub(rb"/AP\s+\d+\s+\d+\s+R", b"", updated)
        if re.search(rb"/V\s*(?:\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>)", updated):
            updated = re.sub(rb"/V\s*(?:\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]+>)", lambda _m: b"/V " + escaped, updated, count=1)
        else:
            updated = updated[:-2] + b" /V " + escaped + b" >>"
        return updated

    patched = dict_re.sub(_replace_dict, data)

    if b"/AcroForm" in patched and b"/NeedAppearances" not in patched:
        patched = patched.replace(b"/AcroForm <<", b"/AcroForm << /NeedAppearances true ", 1)

    out_dir = os.path.dirname(os.path.abspath(output_pdf)) or "."
    with tempfile.NamedTemporaryFile(suffix=".pdf", dir=out_dir, delete=False) as tf:
        tf.write(patched)
        tmp_filled = tf.name

    try:
        flat_meta = _gs_flatten_to_pdfa(tmp_filled, output_pdf)
    finally:
        try:
            os.unlink(tmp_filled)
        except OSError:
            pass

    return {
        "ok": True,
        "format": "acroform_pdf",
        "filledFields": sorted(filled),
        "pdfPath": output_pdf,
        **flat_meta,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Inspect, fill, and flatten official court forms.")
    parser.add_argument("--mode", required=True, choices=["inspect", "fill-acroform", "fill-docx"])
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-pdf")
    parser.add_argument("--output-docx")
    parser.add_argument("--values-json")
    args = parser.parse_args()

    try:
        if args.mode == "inspect":
            if args.input.lower().endswith(".docx"):
                res = inspect_docx_template(args.input)
            else:
                res = inspect_acroform_pdf(args.input)
        elif args.mode == "fill-docx":
            if not args.output_docx or not args.output_pdf or not args.values_json:
                raise ValueError("fill-docx requires --output-docx, --output-pdf, and --values-json")
            with open(args.values_json, "r", encoding="utf-8") as f:
                vals = json.load(f)
            res = fill_docx_template(args.input, args.output_docx, args.output_pdf, vals)
        else:
            if not args.output_pdf or not args.values_json:
                raise ValueError("fill-acroform requires --output-pdf and --values-json")
            with open(args.values_json, "r", encoding="utf-8") as f:
                vals = json.load(f)
            res = fill_acroform_pdf(args.input, args.output_pdf, vals)

        print(json.dumps(res))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())

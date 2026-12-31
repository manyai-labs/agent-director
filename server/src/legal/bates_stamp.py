#!/usr/bin/env python3
"""
Offline Deterministic Bates Stamper & Production Indexer for Chief of Staff Legal Workbench.

Zero third-party Python dependencies — uses only Python 3 stdlib + Poppler (`pdfinfo`) +
Ghostscript (`gs -dSAFER -P-`). NEVER modifies original exhibits (`0444` originals stay untouched).

Stamps an opaque white-backed pill with bold Helvetica Bates labels (e.g. `BATES-0001` or custom
prefix) onto every page of each target PDF, verifies exact page-count preservation, writes
`00_Bates_Index.csv`, and optionally produces a merged PDF/A-2b Bates production + ZIP archive.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

CLEAN_ENV = {
    "PATH": "/usr/local/bin:/usr/bin:/bin",
    "LANG": "C.UTF-8",
    "LC_ALL": "C.UTF-8",
}


def _find_bin(name: str) -> str:
    p = shutil.which(name, path=CLEAN_ENV["PATH"])
    if not p:
        raise RuntimeError(f"Required binary not found on PATH: {name}")
    return p


def _pdf_page_count(pdf_path: str) -> int:
    pdfinfo = _find_bin("pdfinfo")
    res = subprocess.run(
        [pdfinfo, "--", pdf_path],
        capture_output=True,
        text=True,
        timeout=30,
        env=CLEAN_ENV,
    )
    if res.returncode != 0:
        raise RuntimeError(f"pdfinfo failed on {os.path.basename(pdf_path)}: {(res.stderr or '')[:200]}")
    m = re.search(r"^Pages:\s+(\d+)", res.stdout, re.MULTILINE)
    if not m:
        raise RuntimeError(f"Could not determine page count for {os.path.basename(pdf_path)}")
    return int(m.group(1))


def _ps_escape(text: str) -> str:
    safe = re.sub(r"[^\x20-\x7E]", " ", text)
    return safe.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _build_endpage_ps(prefix: str, start_num: int, pad_width: int, position: str) -> str:
    esc_prefix = _ps_escape(prefix)
    pos_x_expr = {
        "bottom-right": "pw 22 sub tw sub 4 sub",
        "top-right": "pw 22 sub tw sub 4 sub",
        "bottom-center": "pw tw sub 2 div 4 sub",
    }.get(position, "pw 22 sub tw sub 4 sub")

    pos_y_expr = {
        "bottom-right": "14",
        "bottom-center": "14",
        "top-right": "ph 28 sub",
    }.get(position, "14")

    return f"""%!PS
/BatesCounter {start_num - 1} def
/BatesPrefix ({esc_prefix}) def
/BatesPad {pad_width} def

/BatesFormat {{
  /n exch def
  /s n 20 string cvs def
  /slen s length def
  /zeros BatesPad slen sub def
  zeros 0 lt {{ /zeros 0 def }} if
  /plen BatesPrefix length def
  /out plen zeros add slen add string def
  out 0 BatesPrefix putinterval
  0 1 zeros 1 sub {{
    /i exch def
    out plen i add 48 put
  }} for
  out plen zeros add s putinterval
  out
}} def

<<
  /EndPage {{
    exch pop
    2 ne {{
      /BatesCounter BatesCounter 1 add def
      /label BatesCounter BatesFormat def
      gsave
        initgraphics
        currentpagedevice /PageSize get aload pop
        /ph exch def
        /pw exch def
        /Helvetica-Bold findfont 9 scalefont setfont
        label stringwidth pop /tw exch def
        /bx {pos_x_expr} def
        /by {pos_y_expr} def
        /bw tw 10 add def
        /bh 14 def
        bx 10 lt {{ /bx 10 def }} if
        1 setgray
        newpath bx by moveto bw 0 rlineto 0 bh rlineto bw neg 0 rlineto closepath fill
        0.65 setgray
        0.5 setlinewidth
        newpath bx by moveto bw 0 rlineto 0 bh rlineto bw neg 0 rlineto closepath stroke
        0 setgray
        bx 5 add by 3.5 add moveto
        label show
      grestore
      true
    }} {{
      false
    }} ifelse
  }}
>> setpagedevice
"""


def _stamp_single_pdf(
    gs_bin: str,
    work_dir: str,
    input_pdf: str,
    output_pdf: str,
    prefix: str,
    start_num: int,
    pad_width: int,
    position: str,
    expected_pages: int,
) -> None:
    ps_path = os.path.join(work_dir, f"stamp-{start_num}.ps")
    with open(ps_path, "w", encoding="ascii") as f:
        f.write(_build_endpage_ps(prefix, start_num, pad_width, position))

    cmd = [
        gs_bin,
        "-dSAFER",
        "-P-",
        "-dBATCH",
        "-dNOPAUSE",
        "-q",
        "-sDEVICE=pdfwrite",
        "-dCompatibilityLevel=1.4",
        "-dPDFSETTINGS=/prepress",
        f"-sOutputFile={output_pdf}",
        "-f",
        ps_path,
        "-f",
        input_pdf,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=180, env=CLEAN_ENV)
    if res.returncode != 0 or not os.path.isfile(output_pdf) or os.path.getsize(output_pdf) < 100:
        raise RuntimeError(f"Ghostscript Bates stamping failed: {(res.stderr or res.stdout or '')[:300]}")

    out_pages = _pdf_page_count(output_pdf)
    if out_pages != expected_pages:
        raise RuntimeError(
            f"Bates stamp page-count mismatch on {os.path.basename(input_pdf)}: expected {expected_pages}, got {out_pages}"
        )


def _format_label(prefix: str, num: int, pad_width: int) -> str:
    return f"{prefix}{str(num).zfill(pad_width)}"


def run_bates_stamp(config_path: str) -> dict:
    with open(config_path, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    items = cfg.get("items") or []
    if not items:
        raise RuntimeError("No PDF exhibits provided for Bates stamping.")

    prefix = str(cfg.get("prefix") or "BATES-")[:32]
    start_num = max(1, int(cfg.get("startNumber") or 1))
    pad_width = max(2, min(8, int(cfg.get("padWidth") or 4)))
    position = str(cfg.get("position") or "bottom-right").lower()
    out_dir = os.path.abspath(str(cfg["outputDir"]))
    merged_pdf = cfg.get("mergedPdf")
    index_csv = cfg.get("indexCsv")
    zip_path = cfg.get("zipPath")

    os.makedirs(out_dir, exist_ok=True)
    gs_bin = _find_bin("gs")
    work_dir = tempfile.mkdtemp(prefix=".bates-work-", dir=out_dir)
    os.chmod(work_dir, 0o700)

    cursor = start_num
    entries: list[dict] = []
    stamped_paths: list[str] = []

    try:
        for idx, item in enumerate(items, start=1):
            in_pdf = os.path.abspath(str(item["inputPdf"]))
            out_pdf = os.path.abspath(str(item["outputPdf"]))
            pages = _pdf_page_count(in_pdf)
            if pages <= 0:
                raise RuntimeError(f"Exhibit {item.get('filename') or idx} has 0 readable pages.")

            start_bates = _format_label(prefix, cursor, pad_width)
            end_bates = _format_label(prefix, cursor + pages - 1, pad_width)

            _stamp_single_pdf(
                gs_bin=gs_bin,
                work_dir=work_dir,
                input_pdf=in_pdf,
                output_pdf=out_pdf,
                prefix=prefix,
                start_num=cursor,
                pad_width=pad_width,
                position=position,
                expected_pages=pages,
            )

            stamped_paths.append(out_pdf)
            entries.append(
                {
                    "order": idx,
                    "evidenceId": str(item.get("evidenceId") or ""),
                    "exhibitLabel": str(item.get("exhibitLabel") or f"Exhibit {idx}"),
                    "filename": str(item.get("filename") or os.path.basename(in_pdf)),
                    "stampedFilename": os.path.basename(out_pdf),
                    "sourceOrigin": str(item.get("sourceOrigin") or "client_provided"),
                    "originalSha256": str(item.get("originalSha256") or ""),
                    "pageCount": pages,
                    "startBates": start_bates,
                    "endBates": end_bates,
                    "outputBytes": os.path.getsize(out_pdf),
                }
            )
            cursor += pages

        total_pages = cursor - start_num

        if index_csv:
            with open(index_csv, "w", encoding="utf-8", newline="") as f:
                w = csv.writer(f)
                w.writerow(
                    [
                        "Order",
                        "Exhibit Label",
                        "Original Filename",
                        "Stamped Filename",
                        "Start Bates",
                        "End Bates",
                        "Pages",
                        "Source Origin",
                        "Original SHA-256",
                    ]
                )
                for e in entries:
                    w.writerow(
                        [
                            e["order"],
                            e["exhibitLabel"],
                            e["filename"],
                            e["stampedFilename"],
                            e["startBates"],
                            e["endBates"],
                            e["pageCount"],
                            e["sourceOrigin"],
                            e["originalSha256"],
                        ]
                    )

        merged_bytes = 0
        if merged_pdf and stamped_paths:
            merge_cmd = [
                gs_bin,
                "-dSAFER",
                "-P-",
                "-dBATCH",
                "-dNOPAUSE",
                "-q",
                "-sDEVICE=pdfwrite",
                "-dPDFA=2",
                "-dPDFACompatibilityPolicy=1",
                f"-sOutputFile={merged_pdf}",
            ]
            for sp in stamped_paths:
                merge_cmd.extend(["-f", sp])
            m_res = subprocess.run(merge_cmd, capture_output=True, text=True, timeout=240, env=CLEAN_ENV)
            if m_res.returncode != 0 or not os.path.isfile(merged_pdf):
                fb_cmd = [
                    gs_bin,
                    "-dSAFER",
                    "-P-",
                    "-dBATCH",
                    "-dNOPAUSE",
                    "-q",
                    "-sDEVICE=pdfwrite",
                    "-dCompatibilityLevel=1.4",
                    f"-sOutputFile={merged_pdf}",
                ]
                for sp in stamped_paths:
                    fb_cmd.extend(["-f", sp])
                fb_res = subprocess.run(fb_cmd, capture_output=True, text=True, timeout=240, env=CLEAN_ENV)
                if fb_res.returncode != 0 or not os.path.isfile(merged_pdf):
                    raise RuntimeError(f"Failed to merge Bates production PDF: {(fb_res.stderr or '')[:240]}")
            merged_pages = _pdf_page_count(merged_pdf)
            if merged_pages != total_pages:
                raise RuntimeError(f"Merged Bates PDF page mismatch: expected {total_pages}, got {merged_pages}")
            merged_bytes = os.path.getsize(merged_pdf)

        zip_bytes = 0
        if zip_path:
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                if index_csv and os.path.isfile(index_csv):
                    zf.write(index_csv, arcname="00_Bates_Index.csv")
                if merged_pdf and os.path.isfile(merged_pdf):
                    zf.write(merged_pdf, arcname=os.path.basename(merged_pdf))
                for sp in stamped_paths:
                    zf.write(sp, arcname=f"exhibits/{os.path.basename(sp)}")
            zip_bytes = os.path.getsize(zip_path)

        return {
            "ok": True,
            "prefix": prefix,
            "startBates": _format_label(prefix, start_num, pad_width),
            "endBates": _format_label(prefix, cursor - 1, pad_width),
            "totalPages": total_pages,
            "exhibitCount": len(entries),
            "mergedBytes": merged_bytes,
            "zipBytes": zip_bytes,
            "entries": entries,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Offline Bates stamper for Legal Workbench PDFs.")
    parser.add_argument("--config", required=True, help="Path to private JSON config file.")
    args = parser.parse_args()
    try:
        result = run_bates_stamp(args.config)
        sys.stdout.write(json.dumps(result) + "\n")
        return 0
    except Exception as exc:
        sys.stderr.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

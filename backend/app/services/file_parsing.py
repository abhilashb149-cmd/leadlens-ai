"""Safe CSV/XLSX parsing. Formulas are never evaluated; zip bombs and oversize files are rejected."""
from __future__ import annotations

import csv
import io
import zipfile
from datetime import date, datetime

MAX_ROWS = 200_000
MAX_COLS = 200
MAX_XLSX_UNCOMPRESSED = 300 * 1024 * 1024


class FileRejected(ValueError):
    pass


def sniff_kind(filename: str, head: bytes) -> str:
    name = filename.lower()
    if name.endswith(".xlsx"):
        if not head.startswith(b"PK\x03\x04"):
            raise FileRejected("File has .xlsx extension but is not a valid XLSX workbook")
        return "xlsx"
    if name.endswith(".csv"):
        if head.startswith(b"PK\x03\x04") or b"\x00" in head[:4096]:
            raise FileRejected("File has .csv extension but contains binary data")
        return "csv"
    raise FileRejected("Only .csv and .xlsx files are accepted")


def _cell(v):
    if isinstance(v, datetime):
        return v.isoformat()
    if isinstance(v, date):
        return v.isoformat()
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


def parse_table(data: bytes, kind: str) -> tuple[list[str], list[dict]]:
    if kind == "csv":
        for enc in ("utf-8-sig", "cp1252"):
            try:
                text = data.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        else:
            raise FileRejected("CSV encoding not recognised (use UTF-8)")
        reader = csv.reader(io.StringIO(text, newline=""))
        rows = list(_limited(reader))
    else:
        try:
            zf = zipfile.ZipFile(io.BytesIO(data))
        except zipfile.BadZipFile as exc:
            raise FileRejected("Corrupt XLSX file") from exc
        if sum(i.file_size for i in zf.infolist()) > MAX_XLSX_UNCOMPRESSED:
            raise FileRejected("XLSX expands beyond the allowed size")
        if any(i.filename.lower().endswith("vbaproject.bin") for i in zf.infolist()):
            raise FileRejected("Macro-enabled workbooks are not accepted")
        import openpyxl
        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        ws = wb.worksheets[0]
        rows = [[_cell(c) for c in r] for r in _limited(ws.iter_rows(values_only=True))]
        wb.close()
    rows = [r for r in rows if any(str(c).strip() for c in r)]
    if not rows:
        raise FileRejected("File is empty")
    headers = [str(h).strip() for h in rows[0]][:MAX_COLS]
    if len(set(h.lower() for h in headers if h)) != len([h for h in headers if h]):
        raise FileRejected("Duplicate column headers found")
    out = []
    for r in rows[1:]:
        out.append({headers[i]: (str(r[i]).strip() if i < len(r) and r[i] is not None else "")
                    for i in range(len(headers)) if headers[i]})
    return headers, out


def _limited(it):
    for i, row in enumerate(it):
        if i > MAX_ROWS:
            raise FileRejected(f"Too many rows (max {MAX_ROWS})")
        yield row


def csv_safe(v) -> str:
    """Neutralise spreadsheet formula injection in exported reports."""
    s = "" if v is None else str(v)
    return "'" + s if s[:1] in ("=", "+", "-", "@", "\t", "\r") else s

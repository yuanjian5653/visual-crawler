"""导出：CSV / Excel（主表 + 每个子表一个 sheet）/ JSON。"""
from __future__ import annotations

import csv
import io
import json
import re

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from . import db


def _cell(v) -> str:
    if v is None:
        return ""
    if isinstance(v, (dict, list)):
        return json.dumps(v, ensure_ascii=False)
    return str(v)


def export_csv(run: dict, schema: dict) -> bytes:
    cols = schema.get("main") or []
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([c["name"] for c in cols])
    for r in db.all_items(run["id"]):
        w.writerow([_cell(r["data"].get(c["key"], "")) for c in cols])
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def export_json(run: dict, schema: dict) -> bytes:
    items = db.all_items(run["id"])
    subs = db.all_subtable_rows(run["id"])
    main_rows = []
    for r in items:
        row = {"seq": r["seq"]}
        for c in schema.get("main") or []:
            row[c["key"]] = r["data"].get(c["key"], "")
        main_rows.append(row)
    sub_out: dict[str, list] = {}
    for name, st in (schema.get("subtables") or {}).items():
        rows = []
        for s in subs.get(name, []):
            row = {"parent_seq": s["parent_seq"]}
            for c in st.get("columns") or []:
                row[c["key"]] = s["data"].get(c["key"], "")
            rows.append(row)
        sub_out[name] = rows
    obj = {
        "run": {
            "id": run["id"], "task_id": run["task_id"], "task_name": run.get("task_name") or "",
            "status": run["status"], "finished_at": run.get("finished_at") or "",
        },
        "schema": schema,
        "main": main_rows,
        "subtables": sub_out,
    }
    return json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")


_INVALID_SHEET_CHARS = re.compile(r"[\[\]:*?/\\]")


def _safe_sheet_title(name: str, used: set[str]) -> str:
    """Excel 工作表名：去掉非法字符 \\ / * ? : [ ]、最长 31 字，并保证不重名（否则 openpyxl 抛错导致导出 500）。"""
    base = _INVALID_SHEET_CHARS.sub("_", str(name or "")).strip().strip("'") or "Sheet"
    base = base[:31]
    title, i = base, 2
    while title.lower() in used:
        suffix = f"_{i}"
        title = base[:31 - len(suffix)] + suffix
        i += 1
    used.add(title.lower())
    return title


def export_xlsx(run: dict, schema: dict) -> bytes:
    wb = Workbook()
    header_font = Font(bold=True, color="1F2937")
    header_fill = PatternFill("solid", fgColor="EEF2FF")
    used_titles: set[str] = set()

    def write_sheet(ws, title: str, columns: list[dict], rows: list[dict], first: tuple[str, str] | None = None):
        ws.title = _safe_sheet_title(title, used_titles)
        col0 = 0
        if first:
            cell = ws.cell(row=1, column=1, value=first[0])
            cell.font = header_font
            cell.fill = header_fill
            col0 = 1
        for j, c in enumerate(columns):
            cell = ws.cell(row=1, column=col0 + j + 1, value=c.get("name") or c.get("key"))
            cell.font = header_font
            cell.fill = header_fill
            cell.alignment = Alignment(vertical="center")
        for i, r in enumerate(rows, 2):
            if first:
                ws.cell(row=i, column=1, value=r.get("parent_seq", ""))
            data = r.get("data") or r
            for j, c in enumerate(columns):
                ws.cell(row=i, column=col0 + j + 1, value=_cell(data.get(c.get("key"), "")))
        ws.freeze_panes = "A2"
        total_cols = col0 + len(columns)
        for j in range(total_cols):
            ws.column_dimensions[get_column_letter(j + 1)].width = 20

    ws = wb.active
    main_rows = [{"data": r["data"]} for r in db.all_items(run["id"])]
    write_sheet(ws, "主表", schema.get("main") or [], main_rows)

    subs = db.all_subtable_rows(run["id"])
    for name, st in (schema.get("subtables") or {}).items():
        ws2 = wb.create_sheet()
        rows = subs.get(name, [])
        write_sheet(ws2, (st.get("title") or name), st.get("columns") or [], rows, first=("主表行号", "parent_seq"))

    bio = io.BytesIO()
    wb.save(bio)
    return bio.getvalue()

"""导出：CSV / Excel（主表 + 每个子表一个 sheet + 可选宽表 sheets）/ JSON，以及宽表序列化。"""
from __future__ import annotations

import csv
import io
import json
import re

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from .layout import resolve_main_rows, resolve_sub_rows


def _cell(v) -> str:
    if v is None:
        return ""
    if isinstance(v, (dict, list)):
        return json.dumps(v, ensure_ascii=False)
    return str(v)


def _resolvers(run: dict, main_resolver=None, sub_resolver=None):
    if main_resolver is None:
        main_resolver = lambda schema: resolve_main_rows(run["id"], schema)  # noqa: E731
    if sub_resolver is None:
        sub_resolver = lambda key, schema: resolve_sub_rows(run["id"], key, schema)  # noqa: E731
    return main_resolver, sub_resolver


def export_csv(run: dict, schema: dict, main_resolver=None) -> bytes:
    main_resolver, _ = _resolvers(run, main_resolver, None)
    cols = schema.get("main") or []
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([c["name"] for c in cols])
    for r in main_resolver(schema):
        w.writerow([_cell(r["data"].get(c["key"], "")) for c in cols])
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def export_json(run: dict, schema: dict, main_resolver=None, sub_resolver=None) -> bytes:
    main_resolver, sub_resolver = _resolvers(run, main_resolver, sub_resolver)
    main_rows = []
    for r in main_resolver(schema):
        row = {"seq": r["seq"]}
        for c in schema.get("main") or []:
            row[c["key"]] = r["data"].get(c["key"], "")
        main_rows.append(row)
    sub_out: dict[str, list] = {}
    for key, st in (schema.get("subtables") or {}).items():
        rows = []
        for s in sub_resolver(key, schema):
            row = {"parent_seq": s.get("parent_seq", "")}
            for c in st.get("columns") or []:
                row[c["key"]] = s["data"].get(c["key"], "")
            rows.append(row)
        # 模型运行 schema 的子表 key 为表 id（sub:reviews / t_xxx）；JSON 里原流程子表仍用原表名，兼容旧格式
        out_key = key[4:] if isinstance(key, str) and key.startswith("sub:") else key
        sub_out[out_key] = rows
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


def _write_sheet(ws, title: str, columns: list[dict], rows: list[dict], used_titles: set[str],
                 first: tuple[str, str] | None = None):
    header_font = Font(bold=True, color="1F2937")
    header_fill = PatternFill("solid", fgColor="EEF2FF")
    ws.title = _safe_sheet_title(title, used_titles)
    col0 = 0
    if first:
        cell = ws.cell(row=1, column=1, value=first[0])
        cell.font = header_font
        cell.fill = header_fill
        col0 = 1
    for j, c in enumerate(columns):
        cell = ws.cell(row=1, column=col0 + j + 1, value=c.get("name") or c.get("label") or c.get("key"))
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


def export_xlsx(run: dict, schema: dict, main_resolver=None, sub_resolver=None,
                extra_sheets: list[dict] | None = None, main_title: str = "主表") -> bytes:
    main_resolver, sub_resolver = _resolvers(run, main_resolver, sub_resolver)
    wb = Workbook()
    used_titles: set[str] = set()
    ws = wb.active
    main_rows = [{"data": r["data"]} for r in main_resolver(schema)]
    _write_sheet(ws, main_title, schema.get("main") or [], main_rows, used_titles)

    for key, st in (schema.get("subtables") or {}).items():
        ws2 = wb.create_sheet()
        rows = sub_resolver(key, schema)
        _write_sheet(ws2, (st.get("title") or key), st.get("columns") or [], rows, used_titles, first=("主表行号", "parent_seq"))

    for ex in extra_sheets or []:
        ws3 = wb.create_sheet()
        _write_sheet(ws3, ex.get("title") or "宽表", ex.get("columns") or [], ex.get("rows") or [], used_titles)

    bio = io.BytesIO()
    wb.save(bio)
    return bio.getvalue()


# ---------------- 宽表导出序列化 ----------------
def export_wide_csv(wide: dict) -> bytes:
    cols = wide.get("columns") or []
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow([c.get("label") or c.get("key") for c in cols])
    for r in wide.get("rows") or []:
        w.writerow([_cell(r.get(c.get("key"), "")) for c in cols])
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def export_wide_json(wide: dict) -> bytes:
    obj = {
        "mode": wide.get("mode"),
        "columns": [
            {"key": c.get("key"), "label": c.get("label"), "table": c.get("table"), "field": c.get("field"), "agg": c.get("agg")}
            for c in (wide.get("columns") or [])
        ],
        "rows": wide.get("rows") or [],
    }
    return json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")


def export_wide_xlsx(wide: dict, title: str = "宽表") -> bytes:
    wb = Workbook()
    _write_sheet(wb.active, title, wide.get("columns") or [], wide.get("rows") or [], set())
    bio = io.BytesIO()
    wb.save(bio)
    return bio.getvalue()

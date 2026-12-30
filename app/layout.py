"""运行结果字段布局：可视化自定义每个字段放到哪个表、列顺序与显示名。

布局 JSON 结构：
{
  "version": 1,
  "tables": {
    "main":   {"columns": [{"key": "title", "name": "标题", "from": "main"}, ...]},
    "sub:reviews": {"title": "热门评价", "columns": [{"key": "content", "name": "内容", "from": "sub:reviews"}, ...]}
  }
}
- key：原始提取字段 key（任务内唯一，字段身份不变）
- name：显示列名（可自定义）
- from：该字段原始所属表 id（main / sub:xxx），用于跨表移动时取值
未自定义布局（runs.layout 为空）时完全沿用流程快照收集出的 schema，行为与旧版一致。
"""
from __future__ import annotations

import json

from . import db
from .flow import collect_schema

MAIN = "main"


def sub_table_id(name: str) -> str:
    return f"sub:{name}"


def sub_name(table_id: str) -> str:
    s = str(table_id or "")
    return s.split(":", 1)[1] if s.startswith("sub:") else s


def _source_index(base_schema: dict) -> dict[str, dict]:
    """原始字段表：key → {from, name, mode}（按 main 在前、子表按 schema 顺序）。"""
    idx: dict[str, dict] = {}
    for c in base_schema.get("main") or []:
        key = str(c.get("key") or "").strip()
        if key and key not in idx:
            idx[key] = {"from": MAIN, "name": c.get("name") or key, "mode": c.get("mode") or "text"}
    for name, st in (base_schema.get("subtables") or {}).items():
        tid = sub_table_id(name)
        for c in (st or {}).get("columns") or []:
            key = str(c.get("key") or "").strip()
            if key and key not in idx:
                idx[key] = {"from": tid, "name": c.get("name") or key, "mode": c.get("mode") or "text"}
    return idx


def base_schema_to_layout(base_schema: dict) -> dict:
    """把默认 schema 转成默认布局（每个字段留在原表，保持原顺序与显示名）。"""
    tables: dict[str, dict] = {
        MAIN: {"title": "主表", "columns": []},
    }
    for name, st in (base_schema.get("subtables") or {}).items():
        tid = sub_table_id(name)
        tables[tid] = {"title": (st or {}).get("title") or name, "columns": []}
    src = _source_index(base_schema)
    for key, info in src.items():
        tid = info["from"]
        tables.setdefault(tid, {"title": sub_name(tid), "columns": []})
        tables[tid]["columns"].append({"key": key, "name": info["name"], "from": tid})
    return {"version": 1, "tables": tables}


def normalize_layout(layout, base_schema: dict) -> dict:
    """校验并规范化布局：未知表/未知字段/重复字段丢弃；未出现的字段自动补回原表；表和字段顺序按布局保留。"""
    default = base_schema_to_layout(base_schema)
    src = _source_index(base_schema)
    if not isinstance(layout, dict) or not isinstance(layout.get("tables"), dict):
        return default
    out_tables: dict[str, dict] = {}
    seen: set[str] = set()
    for tid, dft in default["tables"].items():
        entry: dict = {"columns": []}
        if tid != MAIN:
            entry["title"] = dft.get("title") or sub_name(tid)
        lt = layout["tables"].get(tid)
        raw_cols = lt.get("columns") if isinstance(lt, dict) and isinstance(lt.get("columns"), list) else dft["columns"]
        for c in raw_cols:
            if not isinstance(c, dict):
                continue
            key = str(c.get("key") or "").strip()
            if not key or key not in src or key in seen:
                continue
            name = " ".join(str(c.get("name") or "").split()) or src[key]["name"]
            entry["columns"].append({"key": key, "name": name[:80], "from": src[key]["from"]})
            seen.add(key)
        out_tables[tid] = entry
    # 布局里漏掉的字段：补回其原始表末尾，避免静默丢字段/丢数据
    for key, info in src.items():
        if key in seen:
            continue
        tid = info["from"]
        out_tables.setdefault(tid, {"title": sub_name(tid) if tid != MAIN else "主表", "columns": []})
        out_tables[tid]["columns"].append({"key": key, "name": info["name"], "from": tid})
        seen.add(key)
    # 按 base schema 的表顺序输出（main 在前，子表按 schema 顺序），main 放最前
    ordered: dict[str, dict] = {}
    for tid in [MAIN, *[t for t in default["tables"] if t != MAIN]]:
        ordered[tid] = out_tables.get(tid, {"columns": []})
        if tid != MAIN:
            ordered[tid].setdefault("title", default["tables"][tid].get("title") or sub_name(tid))
    return {"version": 1, "tables": ordered}


def layout_to_schema(layout: dict, base_schema: dict) -> dict:
    """把布局转成展示/导出用 schema（与 collect_schema 同结构，列上额外带 from 原始表 id）。

    注意：列 key 即原始字段 key，跨表移动后通过 from 决定取值来源。
    所有字段都被移走的子表不进入生效 schema（避免空表/空 sheet）。
    """
    src = _source_index(base_schema)
    out: dict = {"main": [], "subtables": {}}
    for tid, t in (layout.get("tables") or {}).items():
        cols = []
        for c in (t or {}).get("columns") or []:
            key = str(c.get("key") or "").strip()
            if key not in src:
                continue
            cols.append({
                "key": key,
                "name": c.get("name") or src[key]["name"],
                "mode": src[key]["mode"],
                "from": src[key]["from"],
            })
        if tid == MAIN:
            out["main"] = cols
        else:
            name = sub_name(tid)
            if cols:
                base_st = (base_schema.get("subtables") or {}).get(name) or {}
                out["subtables"][name] = {
                    "title": base_st.get("title") or (t or {}).get("title") or name,
                    "columns": cols,
                }
    return out


def parse_layout(raw) -> dict | None:
    if isinstance(raw, dict):
        return raw if raw else None
    if isinstance(raw, str) and raw.strip():
        try:
            v = json.loads(raw)
        except Exception:
            return None
        return v if isinstance(v, dict) and v else None
    return None


def run_base_schema(run: dict) -> dict:
    return collect_schema(run.get("flow_snapshot") or {}, run.get("settings_snapshot") or {})


def run_effective_layout(run: dict, base_schema: dict | None = None) -> tuple[dict, bool]:
    """返回 (布局, 是否自定义)。未自定义时返回默认布局。"""
    base = base_schema if base_schema is not None else run_base_schema(run)
    raw = parse_layout(run.get("layout"))
    if not raw:
        return base_schema_to_layout(base), False
    return normalize_layout(raw, base), True


def effective_schema(run: dict, base_schema: dict | None = None) -> dict:
    base = base_schema if base_schema is not None else run_base_schema(run)
    raw = parse_layout(run.get("layout"))
    if not raw:
        return base
    return layout_to_schema(normalize_layout(raw, base), base)


# ---------------- 按布局解析行数据（处理跨表移动的字段） ----------------
def _first_non_empty(rows: list[dict], key: str):
    for d in rows or []:
        v = d.get(key)
        if v is not None and str(v).strip() != "":
            return v
    return ""


def _is_cross(col: dict, table_id: str) -> bool:
    return str(col.get("from") or table_id) != table_id


def _sub_rows_grouped(run_id: int, name: str) -> dict:
    grouped: dict = {}
    for s in db.subtable_rows_by_table(run_id, name):
        grouped.setdefault(s["parent_seq"], []).append(s["data"])
    return grouped


def resolve_main_rows(run_id: int, schema: dict, offset: int = 0, limit: int | None = None) -> list[dict]:
    cols = schema.get("main") or []
    custom = any("from" in c for c in cols)
    items = db.all_items(run_id)
    cross = [c for c in cols if _is_cross(c, MAIN)]
    if not cross:
        if not custom:
            rows = [{"id": it["id"], "seq": it["seq"], "data": it["data"]} for it in items]
        else:
            rows = [{"id": it["id"], "seq": it["seq"], "data": {c["key"]: it["data"].get(c["key"], "") for c in cols}} for it in items]
    else:
        sub_cache: dict[str, dict] = {}
        for c in cross:
            src = str(c.get("from") or MAIN)
            if src.startswith("sub:"):
                sname = sub_name(src)
                if sname not in sub_cache:
                    sub_cache[sname] = _sub_rows_grouped(run_id, sname)
        rows = []
        for it in items:
            data: dict = {}
            for c in cols:
                key = c["key"]
                src = str(c.get("from") or MAIN)
                if src == MAIN:
                    data[key] = it["data"].get(key, "")
                elif src.startswith("sub:"):
                    data[key] = _first_non_empty(sub_cache.get(sub_name(src), {}).get(it["seq"], []), key)
                else:
                    data[key] = ""
            rows.append({"id": it["id"], "seq": it["seq"], "data": data})
    if offset:
        rows = rows[offset:]
    if limit is not None and limit >= 0:
        rows = rows[:limit]
    return rows


def resolve_sub_rows(run_id: int, name: str, schema: dict, offset: int = 0, limit: int | None = None) -> list[dict]:
    tid = sub_table_id(name)
    st = (schema.get("subtables") or {}).get(name) or {}
    cols = st.get("columns") or []
    custom = any("from" in c for c in cols)
    cross = [c for c in cols if _is_cross(c, tid)]
    lim = -1 if limit is None else limit
    rows = db.get_items_page(run_id, table=tid, offset=offset, limit=lim)
    if not cross:
        if not custom:
            return rows
        return [{**r, "data": {c["key"]: r["data"].get(c["key"], "") for c in cols}} for r in rows]
    main_cache: dict | None = None
    sub_cache: dict[str, dict] = {}
    for c in cross:
        src = str(c.get("from") or tid)
        if src == MAIN:
            if main_cache is None:
                main_cache = {it["seq"]: it["data"] for it in db.all_items(run_id)}
        elif src.startswith("sub:"):
            sname = sub_name(src)
            if sname not in sub_cache:
                sub_cache[sname] = _sub_rows_grouped(run_id, sname)
    out = []
    for r in rows:
        data: dict = {}
        for c in cols:
            key = c["key"]
            src = str(c.get("from") or tid)
            if src == tid:
                data[key] = r["data"].get(key, "")
            elif src == MAIN:
                data[key] = (main_cache or {}).get(r["parent_seq"], {}).get(key, "")
            elif src.startswith("sub:"):
                data[key] = _first_non_empty(sub_cache.get(sub_name(src), {}).get(r["parent_seq"], []), key)
            else:
                data[key] = ""
        out.append({**r, "data": data})
    return out


def resolve_table_page(run_id: int, table: str, schema: dict, offset: int = 0, limit: int = 200) -> list[dict]:
    if table == MAIN:
        return resolve_main_rows(run_id, schema, offset=offset, limit=limit)
    return resolve_sub_rows(run_id, sub_name(table), schema, offset=offset, limit=limit)


def table_has_cross(schema: dict, table: str) -> bool:
    if table == MAIN:
        return any(_is_cross(c, MAIN) for c in schema.get("main") or [])
    name = sub_name(table)
    st = (schema.get("subtables") or {}).get(name) or {}
    return any(_is_cross(c, sub_table_id(name)) for c in st.get("columns") or [])

"""任务级数据模型（Power BI 风格数据建模）。

模型 JSON：
{
  "version": 1,
  "view": {"zoom": 1},
  "tables": [
    {"id": "main", "name": "主表", "kind": "main", "origin": "main", "row_source": null,
     "x": 40, "y": 40, "columns": [{"key": "name", "name": "商品名称", "source": "main"}]},
    {"id": "sub:reviews", "name": "热门评价", "kind": "sub", "origin": "sub:reviews", "row_source": "main",
     "x": 420, "y": 40, "columns": [...]},
    {"id": "t_ab12cd34", "name": "评价汇总", "kind": "custom", "origin": null, "row_source": "sub:reviews",
     "x": 800, "y": 40, "columns": [...]}
  ],
  "pool": [{"key": "...", "name": "...", "source": "main"}],
  "relations": [
    {"id": "rel_x", "from_table": "main", "from_field": "sku", "to_table": "sub:reviews", "to_field": "sku",
     "cardinality": "1:N", "direction": "single"}
  ]
}
- 字段 key 为流程提取字段 key（全局唯一），source 为该字段在流程里的原始提取表（main / sub:名称）。
- 字段唯一归属：只出现在某张表的 columns 或 pool 中；pool 字段不参与输出。
- 表 id：main=主表；sub:<name>=流程原有子表；t_xxxx=建模新建表（可删）。
- row_source：新建表的行来源表 id（main 或任意表，可链式）；原流程子表固定 main。
- relations：任意两张表字段之间的连接，cardinality 相对 from→to 为 1:N / N:1 / 1:1，direction 为 single/both。
"""
from __future__ import annotations

import json
import uuid
from collections import deque

from . import db
from .flow import collect_schema

MAIN = "main"
CARDINALITIES = ("1:N", "N:1", "1:1")
DIRECTIONS = ("single", "both")
MAX_NAME = 80

AGG_OPS = ("first", "distinct_join", "count", "sum", "avg", "max", "min")
AGG_LABELS = {
    "first": "第一个非空值",
    "distinct_join": "去重拼接（、）",
    "count": "计数",
    "sum": "求和",
    "avg": "平均",
    "max": "最大",
    "min": "最小",
}


# ---------------- 基础工具 ----------------
def new_table_id() -> str:
    return "t_" + uuid.uuid4().hex[:8]


def new_relation_id() -> str:
    return "rel_" + uuid.uuid4().hex[:8]


def _clean_name(v, fallback: str = "") -> str:
    s = " ".join(str(v or "").split())
    return (s or fallback)[:MAX_NAME]


def _num(v, default):
    try:
        return float(v) if not isinstance(v, bool) else default
    except Exception:
        return default


def _source_index(base_schema: dict) -> dict[str, dict]:
    """字段 key → {source, name, mode}；source 为原始提取表 id（main / sub:名称）。"""
    idx: dict[str, dict] = {}
    for c in base_schema.get("main") or []:
        key = str(c.get("key") or "").strip()
        if key and key not in idx:
            idx[key] = {"source": MAIN, "name": c.get("name") or key, "mode": c.get("mode") or "text"}
    for name, st in (base_schema.get("subtables") or {}).items():
        src = f"sub:{name}"
        for c in (st or {}).get("columns") or []:
            key = str(c.get("key") or "").strip()
            if key and key not in idx:
                idx[key] = {"source": src, "name": c.get("name") or key, "mode": c.get("mode") or "text"}
    return idx


def default_model(base_schema: dict) -> dict:
    """按流程提取字段生成默认模型：主表 + 原有子表，字段按原表归位，无连接、无字段池。"""
    tables: list[dict] = [{
        "id": MAIN, "name": "主表", "kind": "main", "origin": MAIN, "row_source": None,
        "x": 40.0, "y": 40.0, "columns": [],
    }]
    for i, (name, st) in enumerate((base_schema.get("subtables") or {}).items()):
        tables.append({
            "id": f"sub:{name}", "name": _clean_name((st or {}).get("title") or name, name),
            "kind": "sub", "origin": f"sub:{name}", "row_source": MAIN,
            "x": 420.0, "y": 40.0 + i * 280.0, "columns": [],
        })
    by_id = {t["id"]: t for t in tables}
    src = _source_index(base_schema)
    for key, info in src.items():
        tid = info["source"] if info["source"] in by_id else MAIN
        tables[[t["id"] for t in tables].index(tid)]["columns"].append({"key": key, "name": info["name"], "source": info["source"]})
    return {"version": 1, "view": {"zoom": 1}, "tables": tables, "pool": [], "relations": []}


def default_table_name(model: dict) -> str:
    names = {str(t.get("name") or "") for t in model.get("tables") or []}
    i = 1
    while f"新表{i}" in names:
        i += 1
    return f"新表{i}"


def _detect_row_source_cycle(tables: list[dict]) -> list[str]:
    """返回形成行来源循环的表 id 列表。"""
    by_id = {t["id"]: t for t in tables}
    bad: set[str] = set()
    for t in tables:
        if t.get("kind") != "custom":
            continue
        seen: list[str] = []
        cur = t
        while cur is not None and cur.get("kind") == "custom":
            cid = cur["id"]
            if cid in seen:
                bad.add(cid)
                break
            seen.append(cid)
            rs = cur.get("row_source") or MAIN
            nxt = by_id.get(rs)
            if nxt is None or nxt is cur:
                break
            cur = nxt
    return sorted(bad)


def normalize_model(raw, base_schema: dict, strict: bool = False) -> tuple[dict, list[str]]:
    """规范化模型并与当前流程字段同步。

    - 字段只保留流程里仍存在的 key；新字段自动回到原提取表；重复/未知字段丢弃。
    - 原有主表与原流程子表始终保留（可改名）；自定义表保留（可改名）。
    - 字段唯一归属：表 columns + pool 不重复。
    - 关系指向不存在/已在字段池的字段时丢弃（strict 时记错误）。
    - 行来源循环在 strict 时记错误，否则回退为主表。
    返回 (规范化后的模型, errors)。
    """
    errors: list[str] = []
    src = _source_index(base_schema)
    dft = default_model(base_schema)
    dft_by_id = {t["id"]: t for t in dft["tables"]}
    custom_counter = 0

    raw_tables = raw.get("tables") if isinstance(raw, dict) and isinstance(raw.get("tables"), list) else []
    saved_by_id: dict[str, dict] = {}
    extra_tables: list[dict] = []
    for rt in raw_tables:
        if not isinstance(rt, dict):
            continue
        tid = str(rt.get("id") or "").strip()
        if not tid:
            # 没有 id 的自定义表：生成新 id
            custom_counter += 1
            tid = new_table_id()
            rt = {**rt, "id": tid}
        if tid in saved_by_id:
            continue
        if tid in dft_by_id:
            saved_by_id[tid] = rt
        elif tid == MAIN or tid.startswith("sub:"):
            # 未知的 main/sub 预留 id：忽略
            continue
        else:
            saved_by_id[tid] = rt
            extra_tables.append(rt)

    # 一、表骨架：主表、原有子表、自定义表
    tables: list[dict] = []

    def _xy(rt, default=None):
        base_x = 40.0 if default is None else default["x"]
        base_y = (40.0 if default is None else default["y"])
        return round(_num(rt.get("x"), base_x), 1), round(_num(rt.get("y"), base_y), 1)

    # 主表
    rt = saved_by_id.get(MAIN)
    main_default = dft_by_id[MAIN]
    x, y = _xy(rt or {}, main_default)
    tables.append({
        "id": MAIN, "name": _clean_name((rt or {}).get("name"), "主表") or "主表",
        "kind": "main", "origin": MAIN, "row_source": None, "x": x, "y": y, "columns": [],
    })
    # 原有子表（按当前流程顺序）
    for t in dft["tables"]:
        if t["id"] == MAIN:
            continue
        rt = saved_by_id.get(t["id"])
        x, y = _xy(rt or {}, t)
        tables.append({
            "id": t["id"], "name": _clean_name((rt or {}).get("name"), t["name"]) or t["name"],
            "kind": "sub", "origin": t["id"], "row_source": MAIN, "x": x, "y": y, "columns": [],
        })
    # 自定义表（保持保存顺序）
    for idx, rt in enumerate(extra_tables):
        tid = rt["id"]
        if tid in {t["id"] for t in tables}:
            continue
        x = round(_num(rt.get("x"), 420.0 + 320.0 * ((idx % 3) + 1)), 1)
        y = round(_num(rt.get("y"), 40.0 + 280.0 * ((idx // 3) % 4)), 1)
        rs = str(rt.get("row_source") or MAIN).strip() or MAIN
        tables.append({
            "id": tid, "name": _clean_name(rt.get("name"), default_table_name(dft)) or default_table_name(dft),
            "kind": "custom", "origin": None, "row_source": rs, "x": x, "y": y, "columns": [],
        })
    by_id = {t["id"]: t for t in tables}

    # 二、字段归属：表 columns → pool → 缺失字段回原表
    seen: set[str] = set()

    def take_cols(raw_cols, table: dict | None):
        out = []
        for c in raw_cols or []:
            if not isinstance(c, dict):
                continue
            key = str(c.get("key") or "").strip()
            if not key or key not in src or key in seen:
                continue
            seen.add(key)
            name = _clean_name(c.get("name"), src[key]["name"]) or src[key]["name"]
            out.append({"key": key, "name": name, "source": src[key]["source"]})
        return out

    raw_by_id = {}
    for rt in raw_tables:
        if isinstance(rt, dict) and rt.get("id"):
            rid = str(rt.get("id"))
            if rid in by_id and rid not in raw_by_id:
                raw_by_id[rid] = rt
    for t in tables:
        rt = raw_by_id.get(t["id"], {})
        t["columns"] = take_cols(rt.get("columns"), t)

    pool: list[dict] = []
    raw_pool = raw.get("pool") if isinstance(raw, dict) and isinstance(raw.get("pool"), list) else []
    for c in raw_pool:
        if not isinstance(c, dict):
            continue
        key = str(c.get("key") or "").strip()
        if not key or key not in src or key in seen:
            continue
        seen.add(key)
        pool.append({"key": key, "name": _clean_name(c.get("name"), src[key]["name"]) or src[key]["name"], "source": src[key]["source"]})
    for key, info in src.items():
        if key in seen:
            continue
        seen.add(key)
        tid = info["source"] if info["source"] in by_id else MAIN
        by_id[tid]["columns"].append({"key": key, "name": info["name"], "source": info["source"]})

    # 三、行来源校验（自定义表）
    valid_source = set(by_id)
    for t in tables:
        if t["kind"] == "custom":
            rs = t.get("row_source") or MAIN
            if rs not in valid_source or rs == t["id"]:
                if strict:
                    errors.append(f"表「{t['name']}」的行来源无效")
                t["row_source"] = MAIN
    bad_cycle = _detect_row_source_cycle(tables)
    if bad_cycle:
        names = [by_id[b]["name"] for b in bad_cycle]
        if strict:
            errors.append("表行来源形成循环依赖：" + "、".join(names))
        for b in bad_cycle:
            by_id[b]["row_source"] = MAIN
    # 再次确认无循环（修复后再检测）
    if _detect_row_source_cycle(tables):
        for t in tables:
            if t["kind"] == "custom":
                t["row_source"] = MAIN

    # 四、关系校验
    field_table = {c["key"]: t["id"] for t in tables for c in t["columns"]}
    relations: list[dict] = []
    seen_rel: set[tuple] = set()
    raw_rels = raw.get("relations") if isinstance(raw, dict) and isinstance(raw.get("relations"), list) else []
    for r in raw_rels:
        if not isinstance(r, dict):
            continue
        ft = str(r.get("from_table") or "").strip()
        ff = str(r.get("from_field") or "").strip()
        tt = str(r.get("to_table") or "").strip()
        tf = str(r.get("to_field") or "").strip()
        card = str(r.get("cardinality") or "1:N").strip().upper().replace("：", ":")
        direction = str(r.get("direction") or "single").strip().lower()
        ok = (
            ft in by_id and tt in by_id and ft != tt
            and field_table.get(ff) == ft and field_table.get(tf) == tt
            and card in CARDINALITIES
        )
        if not ok:
            if strict:
                errors.append(f"连接无效：{ft}.{ff} → {tt}.{tf}")
            continue
        if direction not in DIRECTIONS:
            direction = "single"
        pair = (ft, ff, tt, tf)
        if pair in seen_rel or (tt, tf, ft, ff) in seen_rel:
            continue
        seen_rel.add(pair)
        rid = str(r.get("id") or "").strip() or new_relation_id()
        if any(x["id"] == rid for x in relations):
            rid = new_relation_id()
        relations.append({
            "id": rid, "from_table": ft, "from_field": ff, "to_table": tt, "to_field": tf,
            "cardinality": card, "direction": direction,
        })

    view_raw = raw.get("view") if isinstance(raw, dict) and isinstance(raw.get("view"), dict) else {}
    zoom = min(2.0, max(0.35, _num(view_raw.get("zoom"), 1.0)))
    model = {"version": 1, "view": {"zoom": round(zoom, 2)}, "tables": tables, "pool": pool, "relations": relations}
    return model, errors


def task_effective_model(task: dict, base_schema: dict | None = None) -> tuple[dict, list[str]]:
    """任务当前生效模型：有保存的 model 用保存的（并同步当前流程字段），否则用默认模型。"""
    base = base_schema if base_schema is not None else collect_schema(task.get("flow") or {}, task.get("settings") or {})
    raw = task.get("model")
    if isinstance(raw, str) and raw.strip():
        try:
            raw = json.loads(raw)
        except Exception:
            raw = None
    if not isinstance(raw, dict) or not raw.get("tables"):
        return default_model(base), []
    return normalize_model(raw, base, strict=False)


def model_to_schema(model: dict, base_schema: dict) -> dict:
    """把模型转成运行结果/前端展示用 schema。

    - schema.main：主表列（兼容旧字段）。
    - schema.subtables：非主表，key 为表 id（sub:reviews / t_xxx），附 title/kind/row_source。
    - schema.tables：所有表（含主表），带 id/name/kind/columns/row_source。
    - schema.relations / pool / view。
    """
    src = _source_index(base_schema)
    tables_out = []
    main_cols = []
    subtables = {}
    for t in model.get("tables") or []:
        cols = []
        for c in t.get("columns") or []:
            info = src.get(c["key"]) or {}
            cols.append({
                "key": c["key"], "name": c.get("name") or c["key"],
                "mode": info.get("mode") or "text", "source": c.get("source") or info.get("source") or MAIN,
            })
        tinfo = {
            "id": t["id"], "name": t["name"], "kind": t.get("kind") or ("main" if t["id"] == MAIN else "sub"),
            "origin": t.get("origin"), "row_source": t.get("row_source"), "columns": cols,
        }
        if t["id"] == MAIN:
            tables_out.append(tinfo)
            main_cols = cols
        elif cols:
            # 所有字段都被移走/移入字段池的子表不进入生效 schema（不展示、不导出空 sheet）
            tables_out.append(tinfo)
            subtables[t["id"]] = {
                "title": t["name"], "columns": cols, "kind": tinfo["kind"],
                "row_source": tinfo["row_source"], "origin": tinfo["origin"],
            }
    return {
        "main": main_cols, "subtables": subtables, "tables": tables_out,
        "relations": model.get("relations") or [], "pool": model.get("pool") or [],
        "view": model.get("view") or {"zoom": 1},
    }


def relation_endpoints(rel: dict) -> dict:
    """统一关系两端信息：base(1 端) / many(N 端)，1:1 时 many 为 None。"""
    ft, ff, tt, tf = rel["from_table"], rel["from_field"], rel["to_table"], rel["to_field"]
    card = rel.get("cardinality") or "1:N"
    if card == "1:N":
        return {"one": (ft, ff), "many": (tt, tf), "one_one": False}
    if card == "N:1":
        return {"one": (tt, tf), "many": (ft, ff), "one_one": False}
    return {"one": (ft, ff), "many": (tt, tf), "one_one": True, "other": (tt, tf)}


# ---------------- 运行数据解析 ----------------
def _first_non_empty(rows: list[dict], key: str):
    for d in rows or []:
        v = d.get(key)
        if v is not None and str(v).strip() != "":
            return v
    return ""


class ModelRunner:
    """按任务数据模型解析一个运行的输出表（含行来源链、跨表字段、关系校验）。"""

    def __init__(self, run_id: int, model: dict, base_schema: dict):
        self.run_id = int(run_id)
        self.model = model
        self.base = base_schema
        self.src = _source_index(base_schema)
        self.tables = {t["id"]: t for t in model.get("tables") or []}
        self._raw_main: list[dict] | None = None
        self._raw_subs: dict[str, list[dict]] = {}
        self._sub_grouped: dict[str, dict] = {}
        self._resolved: dict[str, list[dict]] = {}
        self._resolving: set[str] = set()

    # ---- 原始数据 ----
    @property
    def raw_main(self) -> list[dict]:
        if self._raw_main is None:
            self._raw_main = db.all_items(self.run_id)
        return self._raw_main

    def _raw_sub_rows(self, name: str) -> list[dict]:
        if name not in self._raw_subs:
            self._raw_subs[name] = db.subtable_rows_by_table(self.run_id, name)
            grouped: dict = {}
            for r in self._raw_subs[name]:
                grouped.setdefault(r["parent_seq"], []).append(r["data"])
            self._sub_grouped[name] = grouped
        return self._raw_subs[name]

    def _sub_for_parent(self, name: str, parent_seq) -> list[dict]:
        self._raw_sub_rows(name)
        return self._sub_grouped.get(name, {}).get(parent_seq, [])

    # ---- 表行解析 ----
    def table(self, tid: str) -> dict | None:
        return self.tables.get(tid)

    def _field_value(self, lineage: dict, parent_seq, col: dict):
        key = col["key"]
        source = str(col.get("source") or (self.src.get(key) or {}).get("source") or MAIN)
        if source in lineage:
            v = (lineage.get(source) or {}).get(key, "")
        elif source == MAIN:
            v = (lineage.get(MAIN) or {}).get(key, "")
        elif source.startswith("sub:"):
            v = _first_non_empty(self._sub_for_parent(source[4:], parent_seq), key)
        else:
            v = ""
        return "" if v is None else v

    def _resolved_rows_internal(self, tid: str) -> list[dict]:
        if tid in self._resolved:
            return self._resolved[tid]
        t = self.tables.get(tid)
        if t is None:
            return []
        if tid in self._resolving:
            return []  # 理论上不会发生（模型已校验无环）
        self._resolving.add(tid)
        try:
            base_rows: list[dict] = []
            if t.get("kind") == "main" or tid == MAIN:
                for it in self.raw_main:
                    base_rows.append({
                        "lineage": {MAIN: it["data"]}, "parent_seq": it["seq"], "main_seq": it["seq"],
                    })
            elif t.get("kind") == "sub" or tid.startswith("sub:"):
                name = tid[4:] if tid.startswith("sub:") else (t.get("origin") or "")[4:]
                main_by_seq = {it["seq"]: it["data"] for it in self.raw_main}
                for r in self._raw_sub_rows(name):
                    base_rows.append({
                        "lineage": {MAIN: main_by_seq.get(r["parent_seq"], {}), f"sub:{name}": r["data"]},
                        "parent_seq": r["parent_seq"], "main_seq": r["parent_seq"],
                    })
            else:
                rs = t.get("row_source") or MAIN
                for pr in self._resolved_rows_internal(rs):
                    base_rows.append({
                        "lineage": dict(pr["lineage"]), "parent_seq": pr["parent_seq"], "main_seq": pr["main_seq"],
                    })
            cols = t.get("columns") or []
            rows: list[dict] = []
            for i, br in enumerate(base_rows, 1):
                data = {c["key"]: self._field_value(br["lineage"], br["parent_seq"], c) for c in cols}
                rows.append({
                    "seq": i if tid != MAIN else br["main_seq"],
                    "parent_seq": br["parent_seq"],
                    "data": data,
                    "lineage": br["lineage"],
                    "main_seq": br["main_seq"],
                })
            self._resolved[tid] = rows
            return rows
        finally:
            self._resolving.discard(tid)

    def count_rows(self, tid: str) -> int:
        return len(self._resolved_rows_internal(tid))

    def rows_public(self, tid: str) -> list[dict]:
        return [
            {"seq": r["seq"], "parent_seq": r["parent_seq"], "data": dict(r["data"])}
            for r in self._resolved_rows_internal(tid)
        ]

    def rows_page(self, tid: str, offset: int = 0, limit: int = 200) -> tuple[int, list[dict]]:
        rows = self._resolved_rows_internal(tid)
        total = len(rows)
        if offset:
            rows = rows[offset:]
        if limit is not None and limit >= 0:
            rows = rows[:limit]
        return total, [{"seq": r["seq"], "parent_seq": r["parent_seq"], "data": dict(r["data"])} for r in rows]

    # ---- 关系校验 ----
    def relation_checks(self) -> list[dict]:
        out: list[dict] = []
        for rel in self.model.get("relations") or []:
            ep = relation_endpoints(rel)
            issues = []

            def check_unique(table_id: str, field_key: str, bucket: list):
                rows = self._resolved_rows_internal(table_id)
                counts: dict[str, int] = {}
                for r in rows:
                    v = r["data"].get(field_key, "")
                    s = "" if v is None else str(v).strip()
                    if not s:
                        continue
                    counts[s] = counts.get(s, 0) + 1
                dups = sorted(((v, n) for v, n in counts.items() if n > 1), key=lambda x: (-x[1], x[0]))
                if dups:
                    bucket.append({
                        "table": table_id, "table_name": self.tables.get(table_id, {}).get("name", table_id),
                        "field": field_key, "field_name": self._field_label(table_id, field_key),
                        "duplicate_count": len(dups),
                        "duplicates": [{"value": v, "count": n} for v, n in dups[:8]],
                    })

            if ep["one_one"]:
                check_unique(*ep["one"], issues)
                check_unique(*ep["other"], issues)
            else:
                check_unique(*ep["one"], issues)
            ok = not issues
            msg = ""
            if not ok:
                parts = []
                for it in issues:
                    sample = "、".join(f"「{d['value']}」×{d['count']}" for d in it["duplicates"][:3])
                    parts.append(f"{it['table_name']}.{it['field_name']} 有 {it['duplicate_count']} 个重复值（{sample}）")
                msg = "1 端字段不唯一：" + "；".join(parts)
            out.append({**rel, "ok": ok, "issues": issues, "message": msg})
        return out

    def _field_label(self, tid: str, key: str) -> str:
        t = self.tables.get(tid) or {}
        for c in t.get("columns") or []:
            if c["key"] == key:
                return c.get("name") or key
        return key

    def relations_ok(self) -> bool:
        return all(c["ok"] for c in self.relation_checks())

    # ---- 导出附带关联外键 ----
    def relation_fk_columns(self, table_id: str) -> list[dict]:
        """该表作为 N 端（外键侧）时，为每条连到它的关系生成一个关联外键导出列。"""
        out: list[dict] = []
        for rel in self.model.get("relations") or []:
            ep = relation_endpoints(rel)
            many_tid, many_field = ep["many"]
            if many_tid != table_id:
                continue
            one_tid, one_field = ep["one"]
            one_name = (self.tables.get(one_tid) or {}).get("name") or one_tid
            one_fname = self._field_label(one_tid, one_field)
            out.append({
                "key": f"__relfk_{rel['id']}", "name": f"关联外键 · {one_name}·{one_fname}",
                "rel_id": rel["id"], "one_table": one_tid, "one_field": one_field, "many_field": many_field,
            })
        return out

    def fk_values_for_rows(self, table_id: str) -> dict:
        """返回 {row_seq: {fk_key: value}}：1 端为主表时取同主表行的 1 端字段值；1 端为其他表时按关系字段匹配。"""
        cols = self.relation_fk_columns(table_id)
        if not cols:
            return {}
        rows = self._resolved_rows_internal(table_id)
        one_cache: dict[tuple, dict] = {}
        main_by_seq = None
        for c in cols:
            ot = c["one_table"]
            if ot == MAIN:
                if main_by_seq is None:
                    main_by_seq = {r["seq"]: r["data"] for r in self._resolved_rows_internal(MAIN)}
            else:
                mk = (ot, c["one_field"])
                if mk not in one_cache:
                    m: dict = {}
                    for r in self._resolved_rows_internal(ot):
                        v = r["data"].get(c["one_field"], "")
                        sv = "" if v is None else str(v).strip()
                        if sv and sv not in m:
                            m[sv] = r["data"]
                    one_cache[mk] = m
        out: dict = {}
        for r in rows:
            vals: dict = {}
            for c in cols:
                if c["one_table"] == MAIN:
                    v = (main_by_seq or {}).get(r["parent_seq"], {}).get(c["one_field"], "")
                else:
                    keyv = r["data"].get(c["many_field"], "")
                    sv = "" if keyv is None else str(keyv).strip()
                    matched = one_cache.get((c["one_table"], c["one_field"]), {}).get(sv) if sv else None
                    v = (matched or {}).get(c["one_field"], "")
                vals[c["key"]] = "" if v is None else v
            out[r["seq"]] = vals
        return out

    # ---- 连接路径与宽表 ----
    def paths_from_main(self) -> dict[str, list[dict]]:
        """无向 BFS：主表到每张表的连接路径（步骤列表：from_table/from_field/to_table/to_field/rel）。"""
        adj: dict[str, list[dict]] = {}
        for rel in self.model.get("relations") or []:
            a, b = rel["from_table"], rel["to_table"]
            adj.setdefault(a, []).append({"to": b, "from_table": a, "from_field": rel["from_field"], "to_table": b, "to_field": rel["to_field"], "rel": rel})
            adj.setdefault(b, []).append({"to": a, "from_table": b, "from_field": rel["to_field"], "to_table": a, "to_field": rel["from_field"], "rel": rel})
        parent: dict[str, tuple[str, dict] | None] = {MAIN: None}
        order = [MAIN]
        q = deque([MAIN])
        while q:
            cur = q.popleft()
            for e in adj.get(cur, []):
                nxt = e["to"]
                if nxt in parent or nxt not in self.tables:
                    continue
                parent[nxt] = (cur, e)
                order.append(nxt)
                q.append(nxt)
        paths: dict[str, list[dict]] = {}
        for tid in order:
            if tid == MAIN:
                continue
            steps: list[dict] = []
            node = tid
            while parent.get(node) is not None:
                prev, edge = parent[node]
                steps.append(edge)
                node = prev
            paths[tid] = list(reversed(steps))
        return paths

    def connected_targets(self) -> list[dict]:
        """通过连接与主表可达的非主表，按模型表顺序返回。"""
        paths = self.paths_from_main()
        out = []
        for t in self.model.get("tables") or []:
            tid = t["id"]
            if tid == MAIN or tid not in paths or not (t.get("columns") or []):
                continue
            out.append({
                "id": tid, "name": t["name"], "kind": t.get("kind") or "sub",
                "row_source": t.get("row_source"),
                "columns": [{"key": c["key"], "name": c["name"], "source": c.get("source")} for c in t.get("columns") or []],
                "path": [{"from_table": s["from_table"], "from_field": s["from_field"], "to_table": s["to_table"], "to_field": s["to_field"]} for s in paths[tid]],
            })
        return out


# ---------------- 宽表构建 ----------------
def _fmt_num(x: float):
    if abs(x - round(x)) < 1e-9:
        return int(round(x))
    return float(f"{x:.6f}".rstrip("0").rstrip("."))


def aggregate_values(values: list, op: str):
    vals = [v for v in values if v is not None and str(v).strip() != ""]
    op = op if op in AGG_OPS else "first"
    if op == "count":
        return len(vals)
    if not vals:
        return ""
    if op == "first":
        return vals[0]
    if op == "distinct_join":
        return "、".join(dict.fromkeys(str(v) for v in vals))
    nums = []
    for v in vals:
        s = str(v).replace(",", "").replace("¥", "").replace("￥", "").strip()
        try:
            nums.append(float(s))
        except Exception:
            continue
    if not nums:
        return ""
    if op == "sum":
        return _fmt_num(sum(nums))
    if op == "avg":
        return _fmt_num(sum(nums) / len(nums))
    if op == "max":
        return _fmt_num(max(nums))
    if op == "min":
        return _fmt_num(min(nums))
    return vals[0]


def _resolve_wide_spec(model: dict, runner: ModelRunner, main_fields, targets):
    """规范化宽表导出规格：主表字段默认全部；目标表默认全部可达表、全部字段。"""
    tables = runner.tables
    main_t = tables.get(MAIN) or {}
    main_cols = main_t.get("columns") or []
    if main_fields is None:
        main_keys = [c["key"] for c in main_cols]
    else:
        wanted = set(str(k) for k in main_fields)
        main_keys = [c["key"] for c in main_cols if c["key"] in wanted]
    connected = {t["id"]: t for t in runner.connected_targets()}
    if targets is None:
        spec_targets = []
        for t in runner.connected_targets():
            spec_targets.append({
                "table": t["id"],
                "fields": [{"key": c["key"], "agg": "first"} for c in t["columns"]],
            })
    else:
        spec_targets = []
        used = set()
        for tg in targets or []:
            if not isinstance(tg, dict):
                continue
            tid = str(tg.get("table") or "").strip()
            if tid not in connected or tid in used:
                continue
            used.add(tid)
            tcols = {c["key"]: c for c in connected[tid]["columns"]}
            flds = []
            raw_flds = tg.get("fields")
            if raw_flds is None:
                raw_flds = [{"key": k} for k in tcols]
            for f in raw_flds:
                if isinstance(f, str):
                    f = {"key": f}
                if not isinstance(f, dict):
                    continue
                key = str(f.get("key") or "").strip()
                if key not in tcols:
                    continue
                agg = str(f.get("agg") or "first").lower()
                if agg not in AGG_OPS:
                    agg = "first"
                flds.append({"key": key, "agg": agg})
            spec_targets.append({"table": tid, "fields": flds})
    return main_keys, spec_targets


def _table_label(model: dict, tid: str, fallback: str = "") -> str:
    for t in model.get("tables") or []:
        if t["id"] == tid:
            return t.get("name") or tid
    return fallback or tid


def _column_meta(runner: ModelRunner, tid: str, key: str):
    t = runner.tables.get(tid) or {}
    for c in t.get("columns") or []:
        if c["key"] == key:
            return c
    return {"key": key, "name": key}


def build_detail_wide(runner: ModelRunner, model: dict, main_fields=None, targets=None) -> dict:
    main_keys, spec_targets = _resolve_wide_spec(model, runner, main_fields, targets)
    paths = runner.paths_from_main()
    main_rows = runner._resolved_rows_internal(MAIN)
    wide_rows = [{"main": r["data"], "tables": {}} for r in main_rows]
    joined: set[str] = {MAIN}

    # 预建各表按可能连接键取值索引（延迟构建）
    key_index_cache: dict[tuple[str, str], dict] = {}

    def join_step(A: str, a_field: str, B: str, b_field: str):
        nonlocal wide_rows
        rows_b = runner._resolved_rows_internal(B)
        idx = key_index_cache.get((B, b_field))
        if idx is None:
            idx = {}
            for rb in rows_b:
                v = rb["data"].get(b_field, "")
                s = "" if v is None else str(v).strip()
                if s == "":
                    continue
                idx.setdefault(s, []).append(rb["data"])
            key_index_cache[(B, b_field)] = idx
        new_rows = []
        for wr in wide_rows:
            if A == MAIN:
                lv = wr["main"].get(a_field, "")
            else:
                lv = (wr["tables"].get(A) or {}).get(a_field, "")
            s = "" if lv is None else str(lv).strip()
            matches = idx.get(s, []) if s != "" else []
            if matches:
                for md in matches:
                    new_rows.append({"main": wr["main"], "tables": {**wr["tables"], B: md}})
            else:
                new_rows.append({"main": wr["main"], "tables": {**wr["tables"], B: {}}})
        wide_rows = new_rows
        joined.add(B)

    for tg in spec_targets:
        tid = tg["table"]
        if tid in joined:
            continue
        for step in paths.get(tid, []):
            A, B = step["from_table"], step["to_table"]
            if B in joined:
                continue
            join_step(A, step["from_field"], B, step["to_field"])
            if B == tid:
                break
        joined.add(tid)
        # 确保目标表已在 joined 中（路径完整时会加入）

    columns = []
    for key in main_keys:
        c = _column_meta(runner, MAIN, key)
        columns.append({
            "key": key, "label": f"{_table_label(model, MAIN)}·{c['name']}", "table": MAIN, "field": key, "agg": None,
        })
    for tg in spec_targets:
        tid = tg["table"]
        for f in tg["fields"]:
            c = _column_meta(runner, tid, f["key"])
            columns.append({
                "key": f["key"], "label": f"{_table_label(model, tid)}·{c['name']}",
                "table": tid, "field": f["key"], "agg": None,
            })
    out_rows = []
    for wr in wide_rows:
        row = {k: wr["main"].get(k, "") for k in main_keys}
        for tg in spec_targets:
            tdata = wr["tables"].get(tg["table"]) or {}
            for f in tg["fields"]:
                row[f["key"]] = tdata.get(f["key"], "")
        out_rows.append(row)
    return {"mode": "detail", "columns": columns, "rows": out_rows}


def build_aggregate_wide(runner: ModelRunner, model: dict, main_fields=None, targets=None) -> dict:
    main_keys, spec_targets = _resolve_wide_spec(model, runner, main_fields, targets)
    main_rows = runner._resolved_rows_internal(MAIN)
    sub_rows_by_table = {}
    for tg in spec_targets:
        tid = tg["table"]
        if tid not in sub_rows_by_table:
            rows = runner._resolved_rows_internal(tid)
            grouped: dict = {}
            for r in rows:
                grouped.setdefault(r["parent_seq"], []).append(r["data"])
            sub_rows_by_table[tid] = grouped
    columns = []
    for key in main_keys:
        c = _column_meta(runner, MAIN, key)
        columns.append({"key": key, "label": f"{_table_label(model, MAIN)}·{c['name']}", "table": MAIN, "field": key, "agg": None})
    for tg in spec_targets:
        tid = tg["table"]
        for f in tg["fields"]:
            c = _column_meta(runner, tid, f["key"])
            columns.append({
                "key": f["key"], "label": f"{_table_label(model, tid)}·{c['name']}（{AGG_LABELS.get(f['agg'], f['agg'])}）",
                "table": tid, "field": f["key"], "agg": f["agg"],
            })
    out_rows = []
    for mr in main_rows:
        pseq = mr["main_seq"]
        row = {k: mr["data"].get(k, "") for k in main_keys}
        for tg in spec_targets:
            tid = tg["table"]
            grp = sub_rows_by_table.get(tid, {}).get(pseq, [])
            for f in tg["fields"]:
                vals = [d.get(f["key"], "") for d in grp]
                row[f["key"]] = aggregate_values(vals, f["agg"])
        out_rows.append(row)
    return {"mode": "aggregate", "columns": columns, "rows": out_rows}


def default_wide_specs(model: dict, runner: ModelRunner):
    """Excel 自动附带宽表 sheets 时使用的默认规格：所有可达表、全部字段，聚合默认首非空。"""
    targets = runner.connected_targets()
    if not targets:
        return None
    main_keys = [c["key"] for c in (runner.tables.get(MAIN) or {}).get("columns") or []]
    main_fields = main_keys
    tbl_specs = []
    for t in targets:
        tbl_specs.append({"table": t["id"], "fields": [{"key": c["key"], "agg": "first"} for c in t["columns"]]})
    return main_fields, tbl_specs

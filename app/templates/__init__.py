"""内置模板加载器。"""
from __future__ import annotations

import json
from pathlib import Path

DIR = Path(__file__).resolve().parent
FILES = ["books.json", "xiaomi.json", "jd.json", "taobao.json", "pdd.json"]


def list_templates() -> list[dict]:
    out = []
    for f in FILES:
        p = DIR / f
        if not p.exists():
            continue
        try:
            t = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        flow = (t.get("flow") or {}).get("flow") or []
        out.append({
            "key": t.get("key") or p.stem,
            "name": t.get("name") or p.stem,
            "platform": t.get("platform") or "",
            "description": t.get("description") or "",
            "available": bool(t.get("available", True)),
            "skeleton": bool(t.get("skeleton", False)),
            "node_count": _count(flow),
            "flow": t.get("flow") or {"version": 1, "flow": []},
            "settings": t.get("settings") or {},
        })
    return out


def _count(nodes: list) -> int:
    n = 0
    for node in nodes or []:
        if isinstance(node, dict):
            n += 1 + _count(node.get("children") or [])
    return n


def get_template(key: str) -> dict | None:
    for t in list_templates():
        if t["key"] == key:
            return t
    return None

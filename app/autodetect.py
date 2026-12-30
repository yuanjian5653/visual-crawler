"""启发式自动识别：列表候选 / 翻页按钮 / 字段建议 / 流程骨架。"""
from __future__ import annotations

import json
import re

from .browser.session import SCAN_JS
from .flow import new_node_id
from .runtime_paths import data_dir, resource_root

ROOT = resource_root()
DICT_PATH = ROOT / "data" / "pagination_dict.json"
if not DICT_PATH.exists():
    DICT_PATH = data_dir() / "pagination_dict.json"
_DICT: dict | None = None


def load_dict() -> dict:
    global _DICT
    if _DICT is None:
        try:
            _DICT = json.loads(DICT_PATH.read_text(encoding="utf-8"))
        except Exception:
            _DICT = {}
    return _DICT


def _tokens(s: str) -> list[str]:
    return [t for t in re.split(r"[^a-z0-9\u4e00-\u9fff]+", (s or "").lower()) if t]


def score_next_candidates(links: list[dict]) -> dict | None:
    d = load_dict()
    next_text = {str(t).strip().lower() for t in d.get("next_text", [])}
    more_text = {str(t).strip().lower() for t in d.get("more_text", [])}
    next_cls = [str(t).strip().lower() for t in d.get("next_class", []) if t]
    page_cls = [str(t).strip().lower() for t in d.get("page_container_class", []) if t]
    excluded = {str(t).strip().lower() for t in d.get("excluded_text", [])}

    best = None
    for c in links or []:
        if c.get("disabled"):
            continue
        text = (c.get("text") or "").strip().lower()
        if not text and not (c.get("rel") or c.get("cls") or c.get("id") or c.get("aria")):
            continue
        if text in excluded:
            continue
        score = 0.0
        kind = "click_next"
        if text in next_text:
            score += 60
        elif text in more_text:
            score += 55
            kind = "load_more"
        if text and len(text) <= 16:
            if "下一页" in text or "下一頁" in text or "next page" in text or text in ("next", "next>", "next»", "›", "»", ">"):
                score += 35
            elif "加载更多" in text or "查看更多" in text or "load more" in text or "more" in text:
                score += 30
                if kind == "click_next":
                    kind = "load_more"
        rel = (c.get("rel") or "").lower()
        if "next" in rel:
            score += 50
        aria = (c.get("aria") or "").lower()
        if "next" in aria or "下一页" in aria or "下一頁" in aria:
            score += 35
        cls_str = ((c.get("cls") or "") + " " + (c.get("id") or "") + " " + (c.get("parent_cls") or "")).lower()
        if any(w in cls_str for w in ("prev", "上一页", "上一頁", "前一页", "disabled")):
            score -= 60
        for nc in next_cls:
            if len(nc) >= 3 and nc in cls_str:
                score += 30
                break
        for pc in page_cls:
            if pc in cls_str:
                score += 12
                break
        if score < 40:
            continue
        cand = {
            "selector": c.get("selector") or "",
            "text": c.get("text") or "",
            "kind": kind,
            "score": round(score, 1),
            "confidence": min(1.0, round(score / 90.0, 2)),
        }
        if not cand["selector"]:
            continue
        if best is None or score > best["score"]:
            best = cand
    return best


def build_suggested_flow(url: str, list_cand: dict, next_page: dict | None) -> list[dict]:
    row_sel = list_cand.get("row_selector") or ""
    fields = [f for f in (list_cand.get("fields") or []) if isinstance(f, dict)]
    open_node = {
        "id": new_node_id("n"), "type": "open", "title": "打开网页", "url": url or "",
        "wait_until": "domcontentloaded", "timeout_ms": 15000, "wait_after_ms": 500,
    }
    children: list[dict] = []
    if fields:
        ext_fields = []
        for f in fields:
            fd = {
                "key": f.get("key") or "field",
                "name": f.get("name") or f.get("key") or "字段",
                "mode": f.get("mode") or "text",
                "target": {"selector_type": "css", "selector": f.get("selector") or "", "nth": 0, "within": "loop_item"},
            }
            if fd["mode"] == "attr":
                fd["attr"] = f.get("attr") or "src"
            if fd["mode"] == "media":
                fd["media"] = {"kind": "auto", "download": True}
            ext_fields.append(fd)
        children.append({"id": new_node_id("n"), "type": "extract", "title": "提取列表字段", "table": "main", "fields": ext_fields})
    loop_list = {
        "id": new_node_id("n"), "type": "loop_list", "title": "循环列表",
        "items": {"selector_type": "css", "selector": row_sel, "nth": 0, "within": "page"},
        "max_loops": 0, "children": children,
    }
    if next_page and next_page.get("selector"):
        loop_page = {
            "id": new_node_id("n"), "type": "loop_page", "title": "翻页循环",
            "mode": "click_next",
            "next": {"selector_type": "css", "selector": next_page["selector"], "nth": 0, "within": "page"},
            "max_pages": 20, "stop_if_repeat": True, "wait_after_click_ms": 800,
            "children": [loop_list],
        }
        return [open_node, loop_page]
    return [open_node, loop_list]


async def autodetect(page) -> dict:
    raw = await page.evaluate(SCAN_JS)
    raw = raw or {}
    links = raw.get("links") or []
    next_page = score_next_candidates(links)
    lists = (raw.get("lists") or [])[:3]
    out_lists = []
    url = raw.get("url") or ""
    for i, item in enumerate(lists):
        cand = {
            "index": i,
            "score": item.get("score", 0),
            "row_selector": item.get("row_selector") or "",
            "count": item.get("count", 0),
            "samples": item.get("samples") or [],
            "fields": item.get("fields") or [],
        }
        cand["suggested_flow"] = build_suggested_flow(url, cand, next_page)
        out_lists.append(cand)
    return {
        "url": url,
        "title": raw.get("title") or "",
        "lists": out_lists,
        "next_page": next_page,
        "load_more": None,
    }

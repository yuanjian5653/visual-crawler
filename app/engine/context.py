"""运行上下文：行/子表累积与落库、日志、事件广播、预览模式。"""
from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from typing import Any

from .. import db
from ..flow import collect_schema


class RunContext:
    def __init__(
        self,
        session=None,
        flow: dict | None = None,
        settings: dict | None = None,
        run_id: int | None = None,
        task_id: int | None = None,
        preview_only: bool = False,
        emitter: Callable[[dict], None] | None = None,
        stop_event: asyncio.Event | None = None,
        login_hook=None,
    ):
        self.session = session
        self.flow = flow or {"version": 1, "flow": []}
        self.settings = settings or {}
        self.run_id = run_id
        self.task_id = task_id
        self.preview_only = preview_only
        self._emitter = emitter
        self.stop_event = stop_event or asyncio.Event()
        self.login_hook = login_hook  # async fn(node) 仅编辑器调试时提供

        self.loop_stack: list[dict] = []
        self._global_vars: dict = {}
        self.repeat_root = None
        self.page_no = 1
        self.current_row: dict | None = None
        self.adhoc_row: dict | None = None
        self.seq = 0
        self.seen: set[tuple] = set()
        self.stats: dict[str, Any] = {"rows": 0, "subtables": {}, "pages": 0, "nodes": {}}
        self.preview_rows: list[dict] = []
        self.last_error_node: str = ""
        # 断点续跑：checkpoint = {"loops": {"<循环路径>": 已完成迭代数}, "pages": ...}
        self.checkpoint: dict = {}
        self.resumed: bool = False

    # ---------- page ----------
    @property
    def page(self):
        return self.session.page

    def _track_node_stat(self, msg: dict) -> None:
        """累计每个节点的执行次数/失败次数/耗时，随 run.stats 落库供编辑器属性面板显示最近一次运行情况。"""
        nid = str(msg.get("node_id") or "")
        if not nid:
            return
        nodes = self.stats.setdefault("nodes", {})
        st = nodes.setdefault(nid, {"runs": 0, "fails": 0, "total_ms": 0, "last_ms": 0, "last_ok": True})
        phase = msg.get("phase")
        if phase == "retry":
            st["fails"] = int(st.get("fails") or 0) + 1
        elif phase == "end":
            st["runs"] = int(st.get("runs") or 0) + 1
            ms = max(0, int(msg.get("elapsed_ms") or 0))
            st["total_ms"] = int(st.get("total_ms") or 0) + ms
            st["last_ms"] = ms
            st["last_ok"] = bool(msg.get("ok"))
            if not msg.get("ok"):
                st["fails"] = int(st.get("fails") or 0) + 1

    def emit(self, msg: dict) -> None:
        if isinstance(msg, dict) and msg.get("t") == "node":
            try:
                self._track_node_stat(msg)
            except Exception:
                pass
        if self._emitter:
            try:
                self._emitter(msg)
            except Exception:
                pass

    def log(self, message: str, level: str = "info", node_id: str = "") -> None:
        if not self.preview_only and self.run_id is not None:
            try:
                db.add_log(self.run_id, level, message or "", node_id or "")
            except Exception:
                pass
        self.emit({"t": "log", "level": level, "message": message, "node_id": node_id or ""})

    # ---------- loops ----------
    def push_loop(self, frame: dict) -> None:
        self.loop_stack.append(frame)
        self._sync_progress()

    def pop_loop(self) -> None:
        if self.loop_stack:
            self.loop_stack.pop()
        self._sync_progress()

    def _sync_progress(self) -> None:
        """把当前循环栈整理成进度（如「第 2 页 / 第 18/60 项 · 循环本页商品」）并写回运行统计，
        供运行页实时显示当前执行位置。"""
        parts: list[dict] = []
        for fr in self.loop_stack:
            kind = fr.get("kind")
            if kind not in ("list", "page"):
                continue
            try:
                idx = int(fr.get("index") or 0)
            except Exception:
                idx = 0
            title = str(fr.get("title") or "").strip()
            if len(title) > 20:
                title = title[:20] + "…"
            if kind == "page":
                parts.append({"kind": "page", "current": idx, "total": 0, "title": title, "text": f"第 {idx} 页"})
            else:
                try:
                    total = int(fr.get("total") or 0)
                except Exception:
                    total = 0
                label = f"第 {idx}" + (f"/{total}" if total > 0 else "") + " 项"
                if title:
                    label += f" · {title}"
                parts.append({"kind": "list", "current": idx, "total": total, "title": title,
                              "text": f"第 {idx}" + (f"/{total}" if total > 0 else "") + " 项"})
        if parts:
            # 列表项文字里带标题，便于直接阅读；parts 保留结构化信息
            text = " / ".join(p["text"] + ((" · " + p["title"]) if p["kind"] == "list" and p["title"] else "") for p in parts)
            self.stats["progress"] = {"parts": parts, "text": text}
        else:
            self.stats.pop("progress", None)
        self.save_stats()

    def current_loop_root(self, kind: str = "list", skip: int = 0):
        """最近第 skip+1 层列表循环的元素根（Locator）；没有则 None。
        skip=0 → 最内层 loop_item；skip=1 → 外一层 loop_outer；skip=2 → 更外层 loop_outer2。
        """
        k = 0
        for fr in reversed(self.loop_stack):
            if fr.get("kind") == kind and fr.get("root") is not None:
                if k == skip:
                    return fr["root"]
                k += 1
        return None

    # ---------- loop vars（层层继承的循环变量，不输出到数据表） ----------
    def set_loop_vars(self, values: dict) -> None:
        """把变量写到当前所在循环帧，内层循环迭代时可通过 get_var 读到。"""
        for fr in reversed(self.loop_stack):
            if fr.get("root") is not None:
                fr.setdefault("vars", {}).update(values)
                return
        self._global_vars.update(values)

    def get_var(self, key: str, default=""):
        for fr in reversed(self.loop_stack):
            v = (fr.get("vars") or {}).get(key)
            if v is not None:
                return v
        return self._global_vars.get(key, default)

    # ---------- 断点续跑 ----------
    def loop_checkpoint_key(self, node_id: str) -> str:
        """当前循环节点在本次执行中的唯一路径键：外层循环带上各自的当前迭代号（node@index），
        避免内层循环把上一次外层迭代的进度误用到新的外层迭代上。"""
        segs = []
        for fr in self.loop_stack:
            if fr.get("kind") in ("list", "page"):
                segs.append(f"{fr.get('node_id', '')}@{fr.get('index', 0)}")
        segs.append(str(node_id))
        return "/".join(segs)

    def ckpt_get(self, key: str) -> int:
        if self.preview_only or not key:
            return 0
        try:
            return int((self.checkpoint.get("loops") or {}).get(key, 0) or 0)
        except Exception:
            return 0

    def ckpt_mark(self, key: str, done: int) -> None:
        if self.preview_only or self.run_id is None or not key:
            return
        loops = self.checkpoint.setdefault("loops", {})
        if loops.get(key) == done:
            return
        loops[key] = int(done)
        self.checkpoint["pages"] = int(self.stats.get("pages", 0) or 0)
        self.save_checkpoint()

    def save_checkpoint(self) -> None:
        if self.preview_only or self.run_id is None:
            return
        try:
            db.update_run(self.run_id, checkpoint=json.dumps(self.checkpoint, ensure_ascii=False))
        except Exception:
            pass

    def save_stats(self) -> None:
        """运行过程中把当前统计写回运行记录，供运行页顶部总览卡片实时刷新。"""
        if self.preview_only or self.run_id is None:
            return
        try:
            db.update_run(self.run_id, stats=self.stats)
        except Exception:
            pass

    def set_pages(self, page_no: int) -> None:
        """记录已翻到的最大页数并实时落库。"""
        try:
            page_no = int(page_no)
        except Exception:
            return
        if page_no > int(self.stats.get("pages", 0) or 0):
            self.stats["pages"] = page_no
            self.save_stats()

    def clear_checkpoint(self) -> None:
        self.checkpoint = {}
        if self.preview_only or self.run_id is None:
            return
        try:
            db.update_run(self.run_id, checkpoint="")
        except Exception:
            pass

    # ---------- rows ----------
    def begin_row(self) -> None:
        self.current_row = {"data": {}, "subs": {}}

    def discard_row(self) -> None:
        """中断（用户停止）时丢弃尚未完成的当前行：该次循环迭代会在续跑时重做，避免写入半行数据。"""
        self.current_row = None

    def end_row(self) -> None:
        row = self.current_row
        self.current_row = None
        self._commit_row(row)

    def ensure_row(self) -> dict:
        if self.current_row is not None:
            return self.current_row
        if self.adhoc_row is None:
            self.adhoc_row = {"data": {}, "subs": {}}
        return self.adhoc_row

    def add_main_values(self, table: str, values: dict) -> None:
        if table == "main":
            self.ensure_row()["data"].update(values)
        else:
            self.ensure_row()["subs"].setdefault(table, []).append(values)

    def add_sub_row(self, table: str, values: dict) -> None:
        self.ensure_row()["subs"].setdefault(table, []).append(values)

    def _commit_row(self, row: dict | None) -> None:
        if not row:
            return
        data = row.get("data") or {}
        subs = {k: v for k, v in (row.get("subs") or {}).items() if v}
        has_data = any(str(v).strip() for v in data.values())
        if not has_data and not subs:
            return
        dedup = [k for k in ((self.settings.get("dedup") or {}).get("main") or []) if k]
        if dedup:
            key = tuple(str(data.get(k, "")).strip() for k in dedup)
            if any(key):
                if key in self.seen:
                    self.log(f"去重跳过：{'/'.join(key)}", "warn")
                    return
                self.seen.add(key)
                # 跨运行去重：同一任务历史运行已采集过的键直接跳过（task_dedupe 表持久化）
                if (self.settings.get("dedup") or {}).get("across_runs") and self.task_id and self.run_id is not None:
                    dedup_key = "|".join(key)
                    claimed = True
                    try:
                        claimed = db.claim_dedupe_key(int(self.task_id), dedup_key, int(self.run_id))
                    except Exception:
                        claimed = True
                    if not claimed:
                        self.log(f"跨运行去重跳过（历史已采集）：{'/'.join(key)}", "warn")
                        return
        self.seq += 1
        seq = self.seq
        if self.preview_only:
            self.stats["rows"] += 1
            for t, rows in subs.items():
                self.stats["subtables"][t] = self.stats["subtables"].get(t, 0) + len(rows)
            rec = {"seq": seq, "data": dict(data), "subtables": {k: list(v) for k, v in subs.items()}}
            self.preview_rows.append(rec)
            self.emit({"t": "data", "seq": seq, "data": rec["data"], "subtables": rec["subtables"], "stats": self.stats})
            return
        if self.run_id is None:
            return
        item_id = db.add_item(self.run_id, seq, data)
        for t, rows in subs.items():
            for i, r in enumerate(rows, 1):
                db.add_subtable_row(self.run_id, item_id, t, i, r)
            self.stats["subtables"][t] = self.stats["subtables"].get(t, 0) + len(rows)
        self.stats["rows"] += 1
        self.save_stats()
        self.emit({"t": "data", "seq": seq, "stats": self.stats})

    def finalize(self) -> None:
        if self.current_row is not None:
            self.end_row()
        if self.adhoc_row is not None:
            row, self.adhoc_row = self.adhoc_row, None
            self._commit_row(row)

    def schema(self) -> dict:
        return collect_schema(self.flow, self.settings)

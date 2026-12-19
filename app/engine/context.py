"""运行上下文：行/子表累积与落库、日志、事件广播、预览模式。"""
from __future__ import annotations

import asyncio
from typing import Any, Callable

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
        self.stats: dict[str, Any] = {"rows": 0, "subtables": {}, "pages": 0}
        self.preview_rows: list[dict] = []
        self.last_error_node: str = ""

    # ---------- page ----------
    @property
    def page(self):
        return self.session.page

    def emit(self, msg: dict) -> None:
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

    def pop_loop(self) -> None:
        if self.loop_stack:
            self.loop_stack.pop()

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

    # ---------- rows ----------
    def begin_row(self) -> None:
        self.current_row = {"data": {}, "subs": {}}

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
        self.emit({"t": "data", "seq": seq, "stats": self.stats})

    def finalize(self) -> None:
        if self.current_row is not None:
            self.end_row()
        if self.adhoc_row is not None:
            row, self.adhoc_row = self.adhoc_row, None
            self._commit_row(row)

    def schema(self) -> dict:
        return collect_schema(self.flow, self.settings)

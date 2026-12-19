"""采集器基类与运行上下文。"""

from __future__ import annotations

import threading
from typing import Callable


class RunContext:
    """传给采集器的运行上下文：日志、存数据、进度、停止信号都在这里。"""

    def __init__(
        self,
        task_id: int,
        run_id: int,
        config: dict,
        log: Callable[[str, str], None],
        save_product: Callable[[dict], None],
        save_comment: Callable[[dict], None],
        update_stats: Callable[[dict], None],
        stop_event: threading.Event,
    ):
        self.task_id = task_id
        self.run_id = run_id
        self.config = config
        self._log = log
        self._save_product = save_product
        self._save_comment = save_comment
        self._update_stats = update_stats
        self.stop_event = stop_event
        self.counters = {"products": 0, "comments": 0, "failed": 0, "total": 0}

    def log(self, message: str, level: str = "info") -> None:
        self._log(message, level)

    def save_product(self, item: dict) -> None:
        self._save_product(item)
        self.counters["products"] += 1
        self._update_stats(dict(self.counters))

    def save_comment(self, item: dict) -> None:
        self._save_comment(item)
        self.counters["comments"] += 1
        self._update_stats(dict(self.counters))

    def set_total(self, total: int) -> None:
        self.counters["total"] = total
        self._update_stats(dict(self.counters))

    def fail(self) -> None:
        self.counters["failed"] += 1
        self._update_stats(dict(self.counters))

    @property
    def stopped(self) -> bool:
        return self.stop_event.is_set()


class CollectorBase:
    platform = ""

    def run(self, ctx: RunContext) -> None:  # pragma: no cover
        raise NotImplementedError

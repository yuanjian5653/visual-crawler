"""运行管理器：单线程队列执行任务，支持停止；以及导出 CSV / Excel。"""

from __future__ import annotations

import csv
import io
import json
import queue
import threading
import traceback

from . import db
from .collectors import PLATFORM_LABELS, get_collector
from .collectors.base import RunContext


class RunManager:
    def __init__(self) -> None:
        self.queue: queue.Queue[int] = queue.Queue()
        self.stop_flags: dict[int, threading.Event] = {}
        self.lock = threading.Lock()
        self.thread = threading.Thread(target=self._loop, name="run-worker", daemon=True)
        self.thread.start()

    # ---------------- API ----------------
    def submit(self, run_id: int) -> None:
        with self.lock:
            self.stop_flags.setdefault(run_id, threading.Event())
        self.queue.put(run_id)

    def stop(self, run_id: int) -> None:
        with self.lock:
            flag = self.stop_flags.get(run_id)
        if flag:
            flag.set()

    # ---------------- worker ----------------
    def _loop(self) -> None:
        while True:
            run_id = self.queue.get()
            try:
                self._execute(run_id)
            except Exception:  # 兜底，别让线程死掉
                db.add_log(run_id, "运行器异常：" + traceback.format_exc(), "error")
                db.update_run(run_id, status="failed", finished_at=db.now())
            finally:
                with self.lock:
                    self.stop_flags.pop(run_id, None)
                self.queue.task_done()

    def _execute(self, run_id: int) -> None:
        run = db.get_run(run_id)
        if not run:
            return
        task = db.get_task(run["task_id"])
        if not task:
            db.update_run(run_id, status="failed", error="任务不存在")
            return

        with self.lock:
            stop_event = self.stop_flags.setdefault(run_id, threading.Event())

        db.update_run(run_id, status="running", started_at=db.now(), finished_at=None, error=None)

        def log(message: str, level: str = "info"):
            db.add_log(run_id, message, level)

        def save_product(item: dict):
            db.upsert_product(task["id"], run_id, item)

        def save_comment(item: dict):
            db.upsert_comment(task["id"], run_id, item)

        def update_stats(stats: dict):
            db.update_run(run_id, stats=stats)

        ctx = RunContext(
            task_id=task["id"],
            run_id=run_id,
            config=task["config"],
            log=log,
            save_product=save_product,
            save_comment=save_comment,
            update_stats=update_stats,
            stop_event=stop_event,
        )

        log(f"开始运行：{task['name']}（平台：{PLATFORM_LABELS.get(task['platform'], task['platform'])}）")

        try:
            collector = get_collector(task["platform"], task["config"])
            collector.run(ctx)
            status = "stopped" if stop_event.is_set() else "success"
            db.update_run(run_id, status=status, finished_at=db.now())
            log(f"运行结束，状态：{status}")
        except NotImplementedError as e:
            db.add_log(run_id, str(e), "error")
            db.update_run(run_id, status="failed", finished_at=db.now(), error=str(e))
        except Exception as e:
            db.add_log(run_id, f"运行出错：{type(e).__name__}: {e}\n{traceback.format_exc()}", "error")
            db.update_run(run_id, status="failed", finished_at=db.now(), error=f"{type(e).__name__}: {e}")


# ---------------- 导出 ----------------
def export_csv(run_id: int) -> bytes:
    rows = db.get_products(run_id=run_id)
    buf = io.StringIO()
    fields = ["product_id", "name", "price", "market_price", "url", "image", "desc", "skus", "params", "collected_at"]
    writer = csv.DictWriter(buf, fieldnames=fields, extrasaction="ignore")
    writer.writeheader()
    for r in rows:
        r = dict(r)
        r["skus"] = json.dumps(r.get("skus") or [], ensure_ascii=False)
        r["params"] = json.dumps(r.get("params") or {}, ensure_ascii=False)
        writer.writerow(r)
    return buf.getvalue().encode("utf-8-sig")


def export_xlsx(run_id: int) -> bytes:
    from openpyxl import Workbook

    rows = db.get_products(run_id=run_id)
    comments = db.get_comments(run_id=run_id)

    wb = Workbook()
    ws = wb.active
    ws.title = "商品"
    ws.append(["product_id", "name", "price", "market_price", "url", "image", "desc", "skus", "params", "collected_at"])
    for r in rows:
        ws.append(
            [
                r.get("product_id"),
                r.get("name"),
                r.get("price"),
                r.get("market_price"),
                r.get("url"),
                r.get("image"),
                r.get("desc"),
                json.dumps(r.get("skus") or [], ensure_ascii=False),
                json.dumps(r.get("params") or {}, ensure_ascii=False),
                r.get("collected_at"),
            ]
        )
    ws2 = wb.create_sheet("评论")
    ws2.append(["product_id", "comment_id", "user", "content", "rating", "time", "collected_at"])
    for c in comments:
        ws2.append([c.get(k) for k in ("product_id", "comment_id", "user", "content", "rating", "time", "collected_at")])

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


# 全局单例（延迟创建）
_manager: RunManager | None = None
_manager_lock = threading.Lock()


def get_manager() -> RunManager:
    global _manager
    with _manager_lock:
        if _manager is None:
            _manager = RunManager()
        return _manager

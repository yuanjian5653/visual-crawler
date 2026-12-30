"""流程解释器：顺序执行节点、嵌套循环容器、单步/运行到选中节点。"""
from __future__ import annotations

import asyncio
import random
import time

from .errors import NodeError, SkipIteration, StopAfter, StopRun
from .nodes import HANDLERS, _sleep_ms


class FlowInterpreter:
    def __init__(self, ctx, session=None, stop_after: str | None = None):
        self.ctx = ctx
        self.session = session or ctx.session
        self.stop_after = stop_after
        self._run_depth = 0

    async def run(self, nodes: list | None) -> None:
        self._run_depth += 1
        try:
            for node in nodes or []:
                if not isinstance(node, dict):
                    continue
                if self.ctx.stop_event.is_set():
                    raise StopRun()
                if node.get("disabled"):
                    # 已禁用步骤：跳过执行但保留配置；「运行到选中」停在它前面
                    if self.stop_after and node.get("id") == self.stop_after:
                        raise StopAfter()
                    continue
                await self.execute(node)
        except StopAfter:
            # 只有最外层 run 吞掉 StopAfter；嵌套循环里的 run（children）必须继续上抛，
            # 否则「运行到选中节点」在循环内部命中后会误把循环继续跑完并执行后续节点
            if self._run_depth > 1:
                raise
        finally:
            self._run_depth -= 1

    async def run_to(self, nodes: list | None, node_id: str) -> None:
        """从流程开头执行，执行完指定节点（含其子树）后停止。"""
        self.stop_after = node_id
        await self.run(nodes)
        self.stop_after = None

    async def run_single(self, node: dict) -> None:
        """只执行一个节点（循环节点会执行其完整子树）。"""
        await self.execute(node)

    async def execute(self, node: dict) -> None:
        ctx = self.ctx
        nid = node.get("id", "")
        ntype = node.get("type", "")
        handler = HANDLERS.get(ntype)
        if handler is None:
            raise NodeError(f"未知节点类型：{ntype}")
        delay = int(ctx.settings.get("action_delay_ms") or 0)
        jitter = int(ctx.settings.get("action_delay_jitter_ms") or 0)
        if delay > 0 or jitter > 0:
            # 随机抖动：固定节拍容易被风控识别，每次额外加 0..jitter 毫秒
            extra = random.randint(0, jitter) if jitter > 0 else 0
            await _sleep_ms(min(delay + extra, 30000), ctx)
        ctx.emit({
            "t": "node", "phase": "start", "node_id": nid, "node_type": ntype,
            "title": node.get("title") or ntype,
        })
        t0 = time.time()

        def _end(ok: bool, error: str = ""):
            if not ok:
                ctx.last_error_node = nid
            ctx.emit({
                "t": "node", "phase": "end", "node_id": nid, "node_type": ntype,
                "title": node.get("title") or ntype, "ok": ok, "error": error,
                "elapsed_ms": int((time.time() - t0) * 1000),
            })

        try:
            # 节点级自动重试：对执行失败的节点（超时/选择器未找到/点击失败等）按设置重试若干次
            max_retry = max(0, min(5, int(ctx.settings.get("retry_times") or 0)))
            retry_delay = max(0, min(30000, int(ctx.settings.get("retry_delay_ms") or 0)))
            attempt = 0
            while True:
                try:
                    await handler(self, node)
                    break
                except (StopRun, StopAfter, SkipIteration, asyncio.CancelledError):
                    raise
                except Exception as exc:  # noqa: BLE001
                    if attempt >= max_retry:
                        raise
                    attempt += 1
                    line = str(exc).splitlines()[0][:180] if str(exc) else type(exc).__name__
                    ctx.log(f"节点执行失败，{retry_delay}ms 后重试（第 {attempt}/{max_retry} 次）：{line}", "warn", nid)
                    ctx.emit({
                        "t": "node", "phase": "retry", "node_id": nid, "node_type": ntype,
                        "title": node.get("title") or ntype, "attempt": attempt, "max": max_retry, "error": line,
                    })
                    if retry_delay > 0:
                        await _sleep_ms(retry_delay, ctx)
        except StopRun:
            _end(False, "已停止")
            raise
        except StopAfter:
            _end(True)
            raise
        except SkipIteration:
            # 筛选未通过：节点本身视为执行成功，由外层列表循环捕获并跳过本项
            _end(True)
            raise
        except NodeError as exc:
            _end(False, str(exc))
            raise
        except asyncio.CancelledError:
            _end(False, "已取消")
            raise
        except Exception as exc:  # noqa: BLE001
            msg = str(exc).splitlines()[0][:300] if str(exc) else type(exc).__name__
            _end(False, msg)
            raise NodeError(msg) from exc
        else:
            _end(True)
            if self.stop_after and nid == self.stop_after:
                raise StopAfter()

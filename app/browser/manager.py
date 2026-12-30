"""编辑器会话（投屏/选点/调试/登录）与运行队列管理。"""
from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import time
import uuid
from pathlib import Path

from .. import db
from ..autodetect import autodetect as run_autodetect
from ..engine.context import RunContext
from ..engine.errors import NodeError, SkipIteration, StopAfter, StopRun
from ..engine.interpreter import FlowInterpreter
from ..flow import find_node, iter_nodes, normalize_settings
from ..runtime_paths import data_dir as _data_dir
from .session import VIEWPORT_H, VIEWPORT_W, BrowserSession

ROOT = Path(__file__).resolve().parent.parent.parent
SHOTS_DIR = _data_dir() / "shots"


class Broadcaster:
    """把事件 / 投屏帧分发给多个 WebSocket 客户端。"""

    def __init__(self):
        self.clients: list[dict] = []

    def add(self) -> dict:
        c = {"lock": asyncio.Lock(), "fq": asyncio.Queue(maxsize=1), "eq": asyncio.Queue()}
        self.clients.append(c)
        return c

    def remove(self, c: dict) -> None:
        with contextlib.suppress(ValueError):
            self.clients.remove(c)

    def has_clients(self) -> bool:
        return bool(self.clients)

    def event(self, msg: dict) -> None:
        for c in list(self.clients):
            with contextlib.suppress(Exception):
                c["eq"].put_nowait(msg)

    def frame(self, msg: dict) -> None:
        if not self.clients:
            return
        for c in list(self.clients):
            q = c["fq"]
            if q.full():
                with contextlib.suppress(Exception):
                    q.get_nowait()
            with contextlib.suppress(Exception):
                q.put_nowait(msg)


# =====================================================================
# 编辑器会话
# =====================================================================
class EditorSession:
    def __init__(self, sid: str, task_id: int | None, browser: BrowserSession, headed: bool):
        self.sid = sid
        self.task_id = task_id
        self.session = browser
        self.headed = headed
        self.mode = "browse"
        self.hub = Broadcaster()
        self.debug_task: asyncio.Task | None = None
        self.debug_ctx: RunContext | None = None
        self.debug_mode = "node"
        self.login_future: asyncio.Future | None = None
        self.closed = False
        self.last_nav: dict | None = None
        self._nav_task: asyncio.Task | None = None
        self._attach_lock = asyncio.Lock()
        self.inpage_root = ""
        self.created_at = time.monotonic()
        browser.frame_cb = self._on_frame
        browser._inpage_cb = self._on_inpage_pick

    # ---------- frames / nav ----------
    def _on_frame(self, data: str) -> None:
        if self.hub.has_clients():
            self.hub.frame({"t": "frame", "w": VIEWPORT_W, "h": VIEWPORT_H, "data": data})

    def start(self) -> None:
        if self._nav_task is None:
            self._nav_task = asyncio.create_task(self._nav_loop())

    async def _nav_loop(self) -> None:
        while not self.closed:
            try:
                if self.session and self.session.page is not None:
                    await self.session.adopt_pending_popups()
                    url = self.session.page.url
                    title = await self.session.title()
                    nav = {"url": url, "title": title, "mode": self.mode, "headed": self.headed}
                    if self.last_nav is None or nav != self.last_nav:
                        self.last_nav = nav
                        self.hub.event({"t": "nav", **nav})
            except asyncio.CancelledError:
                break
            except Exception:
                pass
            await asyncio.sleep(0.5)

    def _nav_msg(self) -> dict:
        url = ""
        try:
            url = self.session.page.url if self.session.page else ""
        except Exception:
            pass
        return {"t": "nav", "url": url, "title": "", "mode": self.mode, "headed": self.headed}

    # ---------- navigation ----------
    async def goto(self, url: str) -> dict:
        url = (url or "").strip()
        if not url.startswith(("http://", "https://")):
            raise ValueError("网址必须以 http(s):// 开头")
        try:
            await self.session.goto(url, wait_until="domcontentloaded", timeout=20000)
        except Exception as exc:  # noqa: BLE001
            if "Timeout" not in str(exc):
                raise
        self.last_nav = None
        return self._nav_msg()

    async def reload(self) -> dict:
        with contextlib.suppress(Exception):
            await self.session.reload()
        self.last_nav = None
        return self._nav_msg()

    async def back(self) -> dict:
        with contextlib.suppress(Exception):
            await self.session.back()
        self.last_nav = None
        return self._nav_msg()

    async def probe(self, x: float, y: float, root_selector: str | None = None, frames=None) -> dict | None:
        return await self.session.probe(x, y, root_selector, frames)

    async def probe_nav(self, selector: str, direction: str, root_selector: str | None = None, frames=None) -> dict | None:
        info = await self.session.probe_nav(selector, direction, root_selector, frames)
        # 有头/内嵌模式：键盘导航（↑父级 ↓子级 ←→兄弟）后让真实页面里的选点框跟随到新元素（可能在 iframe 内）
        if info and self.headed:
            with contextlib.suppress(Exception):
                await self.session.inpage_picker({"focus": info.get("selector") or "", "frames": info.get("frames") or []})
        return info

    async def preview_selector(self, opts: dict) -> dict:
        return await self.session.preview_selector(opts)

    async def check_selectors(self, checks: list[dict]) -> list[dict]:
        return await self.session.check_selectors(checks)

    async def similar_selector(self, opts: dict) -> dict:
        return await self.session.similar_selector(opts)

    async def set_mode(self, mode: str) -> dict:
        self.mode = mode if mode in ("pick", "browse") else "browse"
        self.last_nav = None  # 下次 nav 轮询必须带上新模式，避免旧 nav 把前端模式改回去
        if self.mode != "pick" and self.headed:
            self.inpage_root = ""
            with contextlib.suppress(Exception):
                await self.session.inpage_picker({"clear": True})
        self.hub.event({"t": "mode", "mode": self.mode})
        return {"ok": True, "mode": self.mode}

    async def set_inpage_pick(self, active: bool, root: str = "") -> dict:
        """有头模式页面内选点：真实浏览器窗口里悬停高亮/点击选取；无头模式直接返回未启用。"""
        self.inpage_root = (root or "") if active else ""
        if not self.headed:
            return {"ok": True, "active": False, "headed": False}
        if active:
            with contextlib.suppress(Exception):
                await self.session.page.bring_to_front()
            await self.session.inpage_picker({"root": self.inpage_root})
        else:
            await self.session.inpage_picker({"clear": True})
        return {"ok": True, "active": bool(active), "headed": True}

    async def attach_tab(self, cdp_url: str, exclude_url: str = "", tab_key: str = "") -> dict:
        """桌面多标签：切到另一个内嵌标签页。保持编辑器会话（sid/日志/调试连接）不变，只重新接入目标页面。"""
        if not cdp_url:
            raise ValueError("缺少 CDP 地址")
        async with self._attach_lock:
            old = self.session
            new_browser = BrowserSession(headless=False)
            await new_browser.start_attached(cdp_url, exclude_url or "", tab_key or "")
            new_browser.frame_cb = self._on_frame
            new_browser._inpage_cb = self._on_inpage_pick
            self.session = new_browser
            self.headed = True
            self.last_nav = None
            was_pick = self.mode == "pick"
            if was_pick:
                self.mode = "browse"
                self.inpage_root = ""
            with contextlib.suppress(Exception):
                await old.close()
            if was_pick:
                self.hub.event({"t": "mode", "mode": "browse"})
            url = ""
            with contextlib.suppress(Exception):
                url = new_browser.page.url
            return {"ok": True, "tab_key": tab_key, "url": url}

    async def _on_inpage_pick(self, msg) -> None:
        """真实页面内选点脚本回传：pick 坐标用 pick_probe 计算元素信息后推给前端；cancel 退出选点。"""
        if not isinstance(msg, dict):
            return
        if msg.get("type") == "cancel":
            self.hub.event({"t": "inpage_cancel"})
            return
        if msg.get("type") == "key":
            # 选点键盘导航：页面持有焦点时方向键 / Enter 由页内脚本截获后回传
            key = str(msg.get("key") or "")
            if key in ("ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Escape"):
                self.hub.event({"t": "inpage_key", "key": key})
            return
        if msg.get("type") == "hover":
            # 桌面内嵌/有头模式：页面里悬停元素变化时同步给前端（键盘导航需要知道当前悬停元素）
            try:
                x = float(msg.get("x", 0))
                y = float(msg.get("y", 0))
            except Exception:
                return
            try:
                info = await self.session.probe(x, y, self.inpage_root or None, msg.get("frames") or None)
            except Exception:
                info = None
            if info:
                self.hub.event({"t": "inpage_hover", "info": info})
            return
        if msg.get("type") != "pick":
            return
        try:
            x = float(msg.get("x", 0))
            y = float(msg.get("y", 0))
        except Exception:
            return
        try:
            info = await self.session.probe(x, y, self.inpage_root or None, msg.get("frames") or None)
        except Exception:
            info = None
        self.hub.event({"t": "inpage_pick", "info": info})

    async def autodetect(self) -> dict:
        return await run_autodetect(self.session.page)

    async def dom_snapshot(self) -> dict:
        html = await self.session.html()
        title = await self.session.title()
        url = self.session.page.url if self.session.page else ""
        return {"url": url, "title": title, "length": len(html), "html": html[:200000]}

    async def handle_input(self, msg: dict) -> None:
        kind = msg.get("kind")
        # 浏览模式接受全部输入；选点模式只允许滚轮滚动页面（方便滚动后再选点）
        if self.mode != "browse" and not (self.mode == "pick" and kind == "wheel"):
            return
        s = self.session
        try:
            if kind == "mouse":
                act = msg.get("action")
                x, y = float(msg.get("x", 0)), float(msg.get("y", 0))
                if act == "move":
                    await s.mouse_move(x, y)
                elif act == "down":
                    await s.mouse_down(x, y, msg.get("button") or "left")
                elif act == "up":
                    await s.mouse_up(x, y, msg.get("button") or "left")
            elif kind == "wheel":
                await s.wheel(float(msg.get("x", 0)), float(msg.get("y", 0)), float(msg.get("dx", 0)), float(msg.get("dy", 0)))
            elif kind == "click":
                x, y = float(msg.get("x", 0)), float(msg.get("y", 0))
                await s.mouse_move(x, y)
                await s.mouse_down(x, y)
                await s.mouse_up(x, y)
            elif kind == "key":
                await s.key_event(str(msg.get("key") or ""))
            elif kind == "text":
                await s.insert_text(str(msg.get("text") or ""))
        except Exception:
            pass

    # ---------- login ----------
    async def _login_hook(self, node: dict) -> None:
        """调试运行到登录节点：等用户手动登录后点【已完成登录】。
        运行到选中（to_node）自动经过登录节点且任务已保存会话时，直接复用会话不打断。"""
        if self.debug_mode != "node" and self.task_id and db.get_session(self.task_id):
            self.hub.event({"t": "log", "level": "info", "message": "使用已保存的登录会话", "node_id": node.get("id", "")})
            return
        self.mode = "browse"
        self.hub.event({"t": "mode", "mode": "browse"})
        self.hub.event({"t": "login_prompt", "active": True, "node_id": node.get("id", "")})
        fut: asyncio.Future = asyncio.get_event_loop().create_future()
        self.login_future = fut
        try:
            await asyncio.wait_for(fut, timeout=600)
        except TimeoutError:
            raise NodeError("登录等待超时（10 分钟）") from None
        finally:
            self.login_future = None
            self.hub.event({"t": "login_prompt", "active": False, "node_id": node.get("id", "")})

    async def _read_storage_state(self) -> dict:
        """读取登录态：优先 Playwright storage_state；CDP 接入（桌面内嵌）等场景读取不完整时回退直接查 CDP cookies。"""
        state = None
        with contextlib.suppress(Exception):
            state = await self.session.context.storage_state()
        if isinstance(state, dict) and (state.get("cookies") or state.get("origins")):
            return state
        try:
            cdp = await self.session.context.new_cdp_session(self.session.page)
            try:
                res = await cdp.send("Storage.getCookies")
            finally:
                with contextlib.suppress(Exception):
                    await cdp.detach()
            cookies = []
            for c in (res or {}).get("cookies") or []:
                exp = c.get("expires")
                same = str(c.get("sameSite") or "").lower()
                cookies.append({
                    "name": c.get("name") or "",
                    "value": c.get("value") or "",
                    "domain": c.get("domain") or "",
                    "path": c.get("path") or "/",
                    "expires": -1.0 if c.get("session") or exp in (None, -1, 0) else float(exp),
                    "httpOnly": bool(c.get("httpOnly")),
                    "secure": bool(c.get("secure")),
                    "sameSite": {"strict": "Strict", "lax": "Lax", "none": "None"}.get(same, "Lax"),
                })
            base = dict(state) if isinstance(state, dict) else {}
            base["cookies"] = cookies
            base.setdefault("origins", [])
            return base
        except Exception:
            return state if isinstance(state, dict) else {"cookies": [], "origins": []}

    async def save_login(self, task_id: int, node_id: str | None = None) -> dict:
        state = await self._read_storage_state()
        cookies = state.get("cookies") or []
        # 当前页面的域名排在前面（内嵌/共享 context 时其它站点 cookie 也会被一并保存）
        host = ""
        with contextlib.suppress(Exception):
            from urllib.parse import urlparse
            host = (urlparse(self.session.page.url).hostname or "").lower()
        domains = []
        for c in cookies:
            d = str(c.get("domain") or "").lstrip(".").lower()
            if d and d not in domains:
                domains.append(d)

        def _related(d: str) -> bool:
            return bool(host) and (host == d or host.endswith("." + d) or d.endswith("." + host))

        if host:
            domains.sort(key=lambda d: 0 if _related(d) else 1)
        summary = f"{len(cookies)} cookies · {', '.join(domains[:3])}"
        db.save_session(task_id, state, summary)
        self.hub.event({"t": "login_saved", "task_id": task_id, "summary": summary})
        if self.login_future is not None and not self.login_future.done():
            self.login_future.set_result(True)
        return {"ok": True, "summary": summary}

    # ---------- debug ----------
    def _emit_debug(self, msg: dict) -> None:
        self.hub.event(msg)

    async def debug_start(self, task_id: int, node_id: str, mode: str = "node") -> dict:
        if self.debug_task is not None and not self.debug_task.done():
            raise RuntimeError("正在调试执行中，请稍候")
        self.debug_mode = mode
        task = db.get_task(task_id)
        if not task:
            raise ValueError("任务不存在")
        flow = task["flow"]
        settings = normalize_settings(task["settings"])
        nodes = flow.get("flow") or []
        node, _, _ = find_node(nodes, node_id)
        if node is None:
            raise ValueError("节点不存在（可能尚未保存）")
        ctx = RunContext(
            session=self.session, flow=flow, settings=settings, task_id=task_id,
            preview_only=True, emitter=self._emit_debug, login_hook=self._login_hook,
        )
        interp = FlowInterpreter(ctx, self.session)
        self.debug_ctx = ctx

        async def runner():
            status, error = "success", ""
            t0 = time.time()
            try:
                if mode == "node":
                    await interp.run_single(node)
                else:
                    await interp.run_to(nodes, node_id)
            except StopAfter:
                pass
            except SkipIteration:
                # 单独测试筛选节点且未命中：属于正常结果，不算失败
                pass
            except NodeError as exc:
                status, error = "failed", str(exc)
                await self._debug_failure_shot(ctx)
            except StopRun:
                status = "stopped"
            except asyncio.CancelledError:
                status = "stopped"
                raise
            except Exception as exc:  # noqa: BLE001
                status, error = "failed", f"{type(exc).__name__}: {str(exc).splitlines()[0][:300]}"
                await self._debug_failure_shot(ctx)
            finally:
                with contextlib.suppress(Exception):
                    ctx.finalize()
                self.hub.event({
                    "t": "done", "status": status, "error": error, "stats": ctx.stats,
                    "elapsed_ms": int((time.time() - t0) * 1000),
                })
                self.debug_task = None
                self.debug_ctx = None

        self.debug_task = asyncio.create_task(runner())
        return {"ok": True, "node_id": node_id, "mode": mode}

    async def _debug_failure_shot(self, ctx: RunContext) -> None:
        with contextlib.suppress(Exception):
            data = await self.session.screenshot_bytes()
            if data:
                b64 = base64.b64encode(data).decode("ascii")
                self.hub.event({
                    "t": "shot", "node_id": ctx.last_error_node,
                    "data": "data:image/png;base64," + b64,
                })

    async def stop_debug(self) -> None:
        if self.debug_task is not None and not self.debug_task.done():
            self.debug_task.cancel()
        if self.login_future is not None and not self.login_future.done():
            self.login_future.cancel()

    # ---------- headed ----------
    async def set_headed(self, value: bool) -> dict:
        if getattr(self.session, "attached", False):
            # 桌面内嵌模式由 Electron 视图决定，始终为可见浏览器，不做重启切换
            self.headed = True
            return {"ok": True, "headed": True}
        value = bool(value)
        if value == self.headed:
            return {"ok": True, "headed": self.headed}
        url = ""
        state = None
        with contextlib.suppress(Exception):
            url = self.session.page.url
        with contextlib.suppress(Exception):
            state = await self.session.context.storage_state()
        new_browser = BrowserSession(headless=not value, storage_state=state)
        await new_browser.start()
        new_browser.frame_cb = self._on_frame
        new_browser._inpage_cb = self._on_inpage_pick
        if url and url not in ("about:blank",):
            with contextlib.suppress(Exception):
                await new_browser.goto(url, wait_until="domcontentloaded", timeout=15000)
        old = self.session
        self.session = new_browser
        self.headed = value
        await old.close()
        self.last_nav = None
        return {"ok": True, "headed": value}

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        if self._nav_task:
            self._nav_task.cancel()
            try:
                await self._nav_task
            except BaseException:  # noqa: BLE001  (CancelledError / 关闭中的异常都忽略)
                pass
        await self.stop_debug()
        # 通知并关闭已连接的前端 WebSocket，让页面触发自动重连/重建会话
        for c in list(self.hub.clients):
            ws = c.get("ws")
            if ws is not None:
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(ws.close(code=1011), 1.5)
        with contextlib.suppress(Exception):
            await self.session.close()


class EditorManager:
    MAX_SESSIONS = 4

    def __init__(self):
        self.sessions: dict[str, EditorSession] = {}
        self._lock = asyncio.Lock()

    async def open(self, task_id: int | None = None, url: str | None = None, headed: bool | None = None,
                   attach_cdp: str | None = None, attach_exclude: str | None = None,
                   attach_tab: str | None = None) -> EditorSession:
        async with self._lock:
            if attach_cdp:
                # 桌面内嵌模式：同一个内嵌视图只能由一个编辑器会话接管，先释放旧的接入会话
                for sid, old in list(self.sessions.items()):
                    if getattr(old.session, "attached", False):
                        self.sessions.pop(sid, None)
                        with contextlib.suppress(Exception):
                            await old.close()
                return await self._open_new(task_id, url, True, attach_cdp, attach_exclude, attach_tab)
            # 允许同时存在多个编辑器会话（多标签页互不影响）。
            # 只清理已经断开 WS 超过 8 秒的孤儿会话；再超出上限时关闭最旧的会话。
            now = time.monotonic()
            for sid, old in list(self.sessions.items()):
                if not old.hub.has_clients() and (now - old.created_at) > 8:
                    self.sessions.pop(sid, None)
                    with contextlib.suppress(Exception):
                        await old.close()
            while len(self.sessions) >= self.MAX_SESSIONS:
                sid, old = next(iter(self.sessions.items()))
                self.sessions.pop(sid, None)
                with contextlib.suppress(Exception):
                    await old.close()
            return await self._open_new(task_id, url, headed)

    async def _open_new(self, task_id: int | None = None, url: str | None = None, headed: bool | None = None,
                        attach_cdp: str | None = None, attach_exclude: str | None = None,
                        attach_tab: str | None = None) -> EditorSession:
        task = db.get_task(task_id) if task_id else None
        settings = normalize_settings((task or {}).get("settings") or {})
        if headed is None:
            headed = not bool(settings.get("headless", True))
        storage = None
        if task:
            saved = db.get_session(task["id"])
            if saved:
                storage = saved.get("storage_state") or None
        start_url = url
        if not start_url and task:
            for n, _, _ in iter_nodes(task["flow"].get("flow") or []):
                if n.get("type") == "open":
                    u = str(n.get("url") or "")
                    if u.startswith(("http://", "https://")) and "{page}" not in u:
                        start_url = u
                        break
        if attach_cdp:
            browser = BrowserSession(headless=False)
            await browser.start_attached(attach_cdp, attach_exclude or "", attach_tab or "")
            headed = True
        else:
            browser = BrowserSession(headless=not headed, storage_state=storage)
            await browser.start()
        sid = uuid.uuid4().hex[:12]
        es = EditorSession(sid, task_id if task else None, browser, headed)
        es.start()
        self.sessions[sid] = es
        if start_url:
            with contextlib.suppress(Exception):
                await es.goto(start_url)
        return es

    def get(self, sid: str) -> EditorSession | None:
        return self.sessions.get(sid)

    async def close_all(self) -> None:
        for s in list(self.sessions.values()):
            with contextlib.suppress(Exception):
                await s.close()
        self.sessions.clear()


# =====================================================================
# 运行队列（单任务串行）
# =====================================================================
class RunManager:
    def __init__(self):
        self.queue: asyncio.Queue = asyncio.Queue()
        self.hubs: dict[int, Broadcaster] = {}
        self.stop_events: dict[int, asyncio.Event] = {}
        self.pending_attach: dict[int, dict] = {}
        self.pending_resume: set[int] = set()
        self.worker_task: asyncio.Task | None = None
        self.running_run_id: int | None = None

    def ensure_worker(self) -> None:
        if self.worker_task is None or self.worker_task.done():
            self.worker_task = asyncio.create_task(self._worker())

    def hub(self, run_id: int) -> Broadcaster:
        return self.hubs.setdefault(run_id, Broadcaster())

    async def submit(self, run_id: int, attach: dict | None = None, resume: bool = False) -> None:
        self.ensure_worker()
        if resume:
            # 续跑：上一轮的停止信号已置位，需要换成全新的 Event
            self.pending_resume.add(run_id)
            self.stop_events[run_id] = asyncio.Event()
        else:
            self.stop_events.setdefault(run_id, asyncio.Event())
        self.hubs.setdefault(run_id, Broadcaster())
        if attach:
            self.pending_attach[run_id] = dict(attach)
        await self.queue.put(run_id)

    def stop(self, run_id: int) -> None:
        ev = self.stop_events.get(run_id)
        if ev is not None:
            ev.set()

    async def _worker(self) -> None:
        while True:
            run_id = await self.queue.get()
            try:
                await self._execute(run_id)
            except Exception as exc:  # noqa: BLE001
                with contextlib.suppress(Exception):
                    db.update_run(run_id, status="failed", error=f"{type(exc).__name__}: {str(exc)[:300]}", finished_at=db.now())
            finally:
                self.queue.task_done()

    async def _shots(self, run_id: int, node_id: str, session: BrowserSession, hub: Broadcaster) -> None:
        with contextlib.suppress(Exception):
            name = f"run{run_id}_{node_id or 'node'}_{int(time.time())}.png"
            SHOTS_DIR.mkdir(parents=True, exist_ok=True)
            path = await session.screenshot(str(SHOTS_DIR / name))
            shot_id = db.add_shot(run_id, node_id, "fail", str(path))
            hub.event({"t": "shot", "node_id": node_id, "shot_id": shot_id, "url": f"/api/runs/{run_id}/shots/{shot_id}"})

    async def _execute(self, run_id: int) -> None:
        run = db.get_run(run_id)
        if not run:
            return
        flow = run["flow_snapshot"]
        settings = normalize_settings(run["settings_snapshot"])
        hub = self.hub(run_id)
        stop_ev = self.stop_events.setdefault(run_id, asyncio.Event())
        resume = run_id in self.pending_resume
        self.pending_resume.discard(run_id)
        self.running_run_id = run_id
        if resume:
            db.update_run(run_id, status="running", started_at=run.get("started_at") or db.now(), finished_at=None, error="")
        else:
            db.update_run(run_id, status="running", started_at=db.now())
        hub.event({"t": "status", "status": "running"})

        storage = None
        with contextlib.suppress(Exception):
            saved = db.get_session(run["task_id"])
            if saved:
                storage = saved.get("storage_state") or None

        attach = self.pending_attach.pop(run_id, None) or {}
        if not attach:
            # 断点续跑：沿用该运行上次记录的内嵌标签页（若之前确实在内嵌页面执行且标签仍开着）
            stored = run.get("attach") or {}
            if isinstance(stored, dict) and stored.get("cdp_url") and stored.get("used"):
                attach = {"cdp_url": stored.get("cdp_url") or "", "tab": stored.get("tab") or "",
                          "exclude": stored.get("exclude") or ""}
        use_embedded = bool(attach.get("cdp_url"))

        session = BrowserSession(
            headless=False if use_embedded else bool(settings.get("headless", True)),
            storage_state=None if use_embedded else storage,
            frame_cb=lambda data: hub.frame({"t": "frame", "w": VIEWPORT_W, "h": VIEWPORT_H, "data": data}),
        )
        ctx = RunContext(
            session=None, flow=flow, settings=settings, run_id=run_id, task_id=run["task_id"],
            preview_only=False, emitter=hub.event, stop_event=stop_ev,
        )
        if resume:
            # 从断点继续：保留原运行记录与已采数据，续接编号/统计/去重集合/循环进度
            try:
                raw_ck = run.get("checkpoint") or "{}"
                ck = json.loads(raw_ck) if isinstance(raw_ck, str) else (raw_ck or {})
            except Exception:
                ck = {}
            ctx.checkpoint = ck if isinstance(ck, dict) else {}
            ctx.checkpoint.setdefault("loops", {})
            ctx.resumed = True
            ctx.seq = db.max_item_seq(run_id)
            prev_stats = run.get("stats") or {}
            ctx.stats["rows"] = int(prev_stats.get("rows") or 0)
            ctx.stats["subtables"] = dict(prev_stats.get("subtables") or {})
            ctx.stats["pages"] = int(prev_stats.get("pages") or ctx.checkpoint.get("pages") or 0)
            dedup_keys = [k for k in ((settings.get("dedup") or {}).get("main") or []) if k]
            if dedup_keys:
                for it in db.all_items(run_id):
                    row_data = it.get("data") or {}
                    k_tuple = tuple(str(row_data.get(k, "")).strip() for k in dedup_keys)
                    if any(k_tuple):
                        ctx.seen.add(k_tuple)
            resume_msg = "从断点继续运行（已完成的循环迭代会自动跳过）"
            with contextlib.suppress(Exception):
                db.add_log(run_id, "info", resume_msg)
            hub.event({"t": "log", "level": "info", "message": resume_msg, "node_id": ""})
        status, error = "success", ""
        t0 = time.time()
        try:
            if use_embedded:
                # 正式运行复用桌面外壳的内嵌 Chromium 标签页（用户可实时看到页面操作过程）
                try:
                    await session.start_attached(attach["cdp_url"], attach.get("exclude") or "", attach.get("tab") or "")
                    msg = "复用桌面内嵌页面运行任务"
                    with contextlib.suppress(Exception):
                        db.update_run(run_id, attach={**attach, "used": True})
                    with contextlib.suppress(Exception):
                        db.add_log(run_id, "info", msg)
                    hub.event({"t": "log", "level": "info", "message": msg, "node_id": ""})
                except Exception as exc:  # noqa: BLE001
                    with contextlib.suppress(Exception):
                        db.update_run(run_id, attach={**attach, "used": False})
                    msg = "内嵌页面接入失败，改用独立浏览器运行：" + str(exc).splitlines()[0][:160]
                    with contextlib.suppress(Exception):
                        db.add_log(run_id, "warn", msg)
                    hub.event({"t": "log", "level": "warn", "message": msg, "node_id": ""})
                    session = BrowserSession(
                        headless=bool(settings.get("headless", True)),
                        storage_state=storage,
                        frame_cb=lambda data: hub.frame({"t": "frame", "w": VIEWPORT_W, "h": VIEWPORT_H, "data": data}),
                    )
                    await session.start()
            else:
                await session.start()
            ctx.session = session
            interp = FlowInterpreter(ctx, session)
            await interp.run(flow.get("flow") or [])
        except StopRun:
            status = "stopped"
        except NodeError as exc:
            status, error = "failed", str(exc)
            await self._shots(run_id, ctx.last_error_node, session, hub)
        except asyncio.CancelledError:
            status = "stopped"
            raise
        except Exception as exc:  # noqa: BLE001
            status, error = "failed", f"{type(exc).__name__}: {str(exc).splitlines()[0][:300]}"
            await self._shots(run_id, ctx.last_error_node, session, hub)
        finally:
            with contextlib.suppress(Exception):
                ctx.finalize()
            stats = dict(ctx.stats)
            stats["duration_ms"] = int((time.time() - t0) * 1000)
            with contextlib.suppress(Exception):
                db.update_run(run_id, status=status, error=error, finished_at=db.now(), stats=stats)
            if status == "success":
                # 正常结束：清除断点标记（运行记录不再显示「继续运行」）
                with contextlib.suppress(Exception):
                    db.update_run(run_id, checkpoint="")
            hub.event({"t": "done", "status": status, "error": error, "stats": stats})
            if status == "failed" and error:
                with contextlib.suppress(Exception):
                    db.add_log(run_id, "error", f"运行失败：{error}", ctx.last_error_node or "")
                hub.event({"t": "log", "level": "error", "message": f"运行失败：{error}", "node_id": ctx.last_error_node or ""})
            with contextlib.suppress(Exception):
                await session.close()
            self.running_run_id = None


editor_manager = EditorManager()
run_manager = RunManager()

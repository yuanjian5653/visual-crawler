"""BrowserSession：Playwright 浏览器会话（CDP 投屏、输入转发、选点探测、storage_state）。"""
from __future__ import annotations

import asyncio
import contextlib
import json
import time
from pathlib import Path

VIEWPORT_W = 1280
VIEWPORT_H = 800

_HERE = Path(__file__).resolve().parent
PROBE_JS = (_HERE / "pick_probe.js").read_text(encoding="utf-8")
PREVIEW_JS = (_HERE / "preview_probe.js").read_text(encoding="utf-8")
PICK_INPAGE_JS = (_HERE / "pick_inpage.js").read_text(encoding="utf-8")
SCAN_JS = (_HERE / "scan_page.js").read_text(encoding="utf-8")

# CDP key 映射：key -> (windowsVirtualKeyCode, code, text)
_KEY_MAP = {
    "Enter": (13, "Enter", "\r"),
    "Backspace": (8, "Backspace", None),
    "Tab": (9, "Tab", None),
    "Escape": (27, "Escape", None),
    "Delete": (46, "Delete", None),
    "ArrowLeft": (37, "ArrowLeft", None),
    "ArrowUp": (38, "ArrowUp", None),
    "ArrowRight": (39, "ArrowRight", None),
    "ArrowDown": (40, "ArrowDown", None),
    "Home": (36, "Home", None),
    "End": (35, "End", None),
    "PageUp": (33, "PageUp", None),
    "PageDown": (34, "PageDown", None),
}


class BrowserSession:
    def __init__(self, headless: bool = False, storage_state: dict | None = None, frame_cb=None):
        self.headless = headless
        self.storage_state = storage_state or None
        self.frame_cb = frame_cb
        self._pw = None
        self.browser = None
        self.context = None
        self.page = None
        self.cdp = None
        self.pages_stack: list = []
        self._popup_queue: asyncio.Queue = asyncio.Queue()
        self._inpage_cb = None
        self._tasks: set[asyncio.Task] = set()
        self._last_frame = 0.0
        self.closed = False
        self.channel_used = ""
        # 桌面外壳（Electron）内嵌页面接入模式
        self.attached = False
        self.attach_cdp_url = ""
        self.attach_tab_key = ""
        self.attach_ignored: list = []

    # ---------------- lifecycle ----------------
    async def start(self) -> None:
        from playwright.async_api import async_playwright

        self._pw = await async_playwright().start()
        self.browser = await self._launch_chromium(self.headless)
        ctx_kwargs = {"viewport": {"width": VIEWPORT_W, "height": VIEWPORT_H}, "locale": "zh-CN"}
        if self.storage_state:
            ctx_kwargs["storage_state"] = self.storage_state
        self.context = await self.browser.new_context(**ctx_kwargs)
        self.context.set_default_timeout(15000)
        # 有头模式页面内选点回传通道（context 级绑定，对所有标签页生效）
        with contextlib.suppress(Exception):
            await self.context.expose_function("__wbPickEvent", self._on_inpage_event)
        self.context.on("page", self._on_new_page)
        self.page = await self.context.new_page()
        self.pages_stack = [self.page]
        await self._attach_cdp(self.page)

    async def start_attached(self, cdp_url: str, exclude_url: str = "", tab_key: str = "") -> None:
        """接入桌面外壳（Electron）的内嵌 Chromium 页面，不新建浏览器、不启动投屏截帧。
        页面由 Electron WebContentsView 原生渲染，用户可直接在视图上操作；
        本会话通过 CDP 复用该页面执行选点、预览、调试运行与数据提取。
        tab_key：外壳为每个内嵌标签写入 window.name / window.__wbTabKey 的标记，多标签时按它选中目标标签页；
        留空则退回旧逻辑（优先占位页 data:/about:blank，否则第一个非编辑器页面）。"""
        from playwright.async_api import async_playwright

        self.attached = True
        self.headless = False
        self.attach_cdp_url = cdp_url
        self.attach_tab_key = tab_key or ""
        self._pw = await async_playwright().start()
        try:
            self.browser = await self._pw.chromium.connect_over_cdp(cdp_url)
        except Exception as exc:  # noqa: BLE001
            with contextlib.suppress(Exception):
                await self._pw.stop()
            self._pw = None
            raise RuntimeError("无法接入内嵌浏览器（CDP " + cdp_url + "）：" + str(exc).splitlines()[0][:160]) from exc

        candidates = []
        all_pages = []
        ex = (exclude_url or "").rstrip("/")
        for ctx in self.browser.contexts:
            for p in list(ctx.pages):
                try:
                    url = p.url or ""
                except Exception:
                    continue
                all_pages.append((ctx, p, url))
                if url.startswith("devtools://"):
                    continue
                # 外壳 UI 页面的 URL 特征（另有 window.__wbShell 标记做精确判断）
                if ex and (url == ex or url.startswith(ex + "/#") or url.startswith(ex + "/static")):
                    continue
                candidates.append((ctx, p, url))
        if not candidates:
            with contextlib.suppress(Exception):
                await self._pw.stop()
            self._pw = None
            raise RuntimeError("未找到可接入的内嵌浏览器页面（请确认 Electron 内嵌视图已创建）")
        # 逐页读标记：排除外壳 UI 页面（window.__wbShell），并按外壳写入的 tab_key 精确选中目标标签页
        chosen = None
        marked = []
        for ctx, p, url in candidates:
            try:
                got = await asyncio.wait_for(
                    p.evaluate("() => [String(window.name || ''), String(window.__wbTabKey || ''), !!window.__wbShell]"),
                    1.5,
                )
            except Exception:
                got = None
            if isinstance(got, (list, tuple)) and len(got) >= 3 and got[2] is True:
                continue  # 外壳 UI 页面（即使地址与后端同源也不当作采集目标页）
            marked.append((ctx, p, url))
            if tab_key and chosen is None and isinstance(got, (list, tuple)) and tab_key in got[:2]:
                chosen = (ctx, p, url)
        if marked:
            candidates = marked
        # 未指定标签标记（或旧外壳未写入）时：优先选择初始占位页（data:/about:blank），否则第一个非编辑器页面
        if chosen is None:
            for ctx, p, url in candidates:
                if url.startswith("data:text/html") or url in ("about:blank", ""):
                    chosen = (ctx, p, url)
                    break
        if chosen is None:
            chosen = candidates[0]
        ctx, page, _url = chosen
        self.context = ctx
        self.page = page
        self.pages_stack = [page]
        self.attach_ignored = [p for _c, p, _u in all_pages if p is not page]
        # 接入模式用 console 前缀回传页内选点事件，避免绑定函数在重连/重开时重复注册
        with contextlib.suppress(Exception):
            page.on("console", self._on_attached_console)

    def _is_ignored_page(self, page) -> bool:
        return any(page is x for x in self.attach_ignored)

    async def _on_attached_console(self, msg) -> None:
        with contextlib.suppress(Exception):
            text = msg.text or ""
            prefix = "__WB_PICK_EVENT__"
            if text.startswith(prefix):
                await self._on_inpage_event(text[len(prefix):])

    async def _launch_chromium(self, headless: bool):
        errors = []
        args = ["--disable-blink-features=AutomationControlled", "--no-first-run", "--no-default-browser-check"]
        for ch in ("chrome", "msedge", None):
            try:
                kw = {"headless": headless, "args": args}
                if ch:
                    kw["channel"] = ch
                b = await self._pw.chromium.launch(**kw)
                self.channel_used = ch or "chromium"
                return b
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{ch or 'chromium'}: {str(exc).splitlines()[0][:120]}")
        raise RuntimeError("无法启动浏览器：" + " | ".join(errors))

    def _on_new_page(self, page):
        try:
            self._popup_queue.put_nowait(page)
        except Exception:
            pass

    async def adopt_pending_popups(self) -> bool:
        """接管新标签页：同时检查 page 事件队列与 context.pages（避免事件晚到漏接管）。"""
        adopted = False
        candidates: list = []
        while not self._popup_queue.empty():
            try:
                candidates.append(self._popup_queue.get_nowait())
            except Exception:
                break
        if self.context is not None:
            for p in list(self.context.pages):
                if self._is_ignored_page(p):
                    continue
                if p not in candidates and p not in self.pages_stack:
                    candidates.append(p)
        for page in candidates:
            if page in self.pages_stack or self._is_ignored_page(page):
                continue
            try:
                if page.is_closed():
                    continue
            except Exception:
                continue
            with contextlib.suppress(Exception):
                await page.wait_for_load_state("domcontentloaded", timeout=8000)
            try:
                if page.is_closed():
                    continue
            except Exception:
                continue
            self.pages_stack.append(page)
            await self.switch_to(page)
            adopted = True
        return adopted

    async def switch_to(self, page) -> None:
        if page is self.page:
            await self._attach_cdp(page)
            return
        with contextlib.suppress(Exception):
            if self.cdp is not None:
                await self.cdp.send("Page.stopScreencast")
        with contextlib.suppress(Exception):
            if self.cdp is not None:
                await self.cdp.detach()
        self.page = page
        await self._attach_cdp(page)

    async def _attach_cdp(self, page) -> None:
        if self.attached:
            return
        with contextlib.suppress(Exception):
            self.cdp = await self.context.new_cdp_session(page)
            self.cdp.on("Page.screencastFrame", self._on_frame)
            await self.cdp.send("Page.enable")
            await self.cdp.send(
                "Page.startScreencast",
                {"format": "jpeg", "quality": 60, "maxWidth": VIEWPORT_W, "maxHeight": VIEWPORT_H, "everyNthFrame": 1},
            )

    def _on_frame(self, params):
        if self.closed:
            return
        task = asyncio.create_task(self._handle_frame(params))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _handle_frame(self, params):
        with contextlib.suppress(Exception):
            await self.cdp.send("Page.screencastFrameAck", {"sessionId": params.get("sessionId")})
        now = time.time()
        if now - self._last_frame < 0.08:  # ~12fps 上限
            return
        self._last_frame = now
        if self.frame_cb:
            with contextlib.suppress(Exception):
                self.frame_cb(params.get("data") or "")

    # ---------------- navigation ----------------
    async def goto(self, url: str, wait_until: str = "domcontentloaded", timeout: int = 15000):
        await self.page.goto(url, wait_until=wait_until, timeout=timeout)

    async def reload(self):
        await self.page.reload(wait_until="domcontentloaded", timeout=15000)

    async def back(self):
        if len(self.pages_stack) > 1:
            cur = self.pages_stack.pop()
            with contextlib.suppress(Exception):
                await cur.close()
            await self.switch_to(self.pages_stack[-1])
            return
        await self.page.go_back(wait_until="domcontentloaded", timeout=15000)

    async def restore_to(self, page) -> None:
        """关闭在 page 之上新开的标签页并切回 page（用于循环项失败后的兜底恢复）。"""
        if page is None:
            return
        if page not in self.pages_stack:
            if not self.pages_stack:
                return
            page = self.pages_stack[0]
        while len(self.pages_stack) > 1 and self.pages_stack[-1] is not page:
            top = self.pages_stack.pop()
            with contextlib.suppress(Exception):
                await top.close()
            if self.page is top:
                self.page = None
        # 关闭未纳入栈的游离标签页（例如尚未接管的弹窗）
        if self.context is not None:
            for p in list(self.context.pages):
                if p is page or p in self.pages_stack or self._is_ignored_page(p):
                    continue
                with contextlib.suppress(Exception):
                    await p.close()
        if page is not self.page or self.page is None:
            await self.switch_to(page)

    async def adopt_popups(self):
        return await self.adopt_pending_popups()

    async def title(self) -> str:
        with contextlib.suppress(Exception):
            return await self.page.title()
        return ""

    async def screenshot(self, path: str) -> str:
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        with contextlib.suppress(Exception):
            await self.page.screenshot(path=path, full_page=False, timeout=5000)
        return path

    async def screenshot_bytes(self) -> bytes:
        try:
            return await self.page.screenshot(full_page=False, timeout=5000)
        except Exception:
            return b""

    async def html(self) -> str:
        with contextlib.suppress(Exception):
            return await self.page.content()
        return ""

    # ---------------- probe / input ----------------
    async def probe(self, x: float, y: float, root_selector: str | None = None):
        """在 (x, y) 视口坐标处探测元素，返回选择器/相似元素组等信息。"""
        try:
            return await self.page.evaluate(PROBE_JS, [float(x), float(y), root_selector or ""])
        except Exception:
            return None

    async def probe_nav(self, selector: str, direction: str, root_selector: str | None = None):
        """选点键盘导航：按现有元素选择器移动到父/子/兄弟元素并返回同样的探测信息。"""
        try:
            return await self.page.evaluate(
                PROBE_JS, [0, 0, root_selector or "", {"selector": selector, "dir": direction}]
            )
        except Exception:
            return None

    async def preview_selector(self, opts: dict):
        """选择器预览：在当前页面（可限定范围根）匹配选择器，返回视口坐标供投屏高亮。
        有头模式额外把高亮框直接画进真实页面（in_page=true），并把 inPage 告知前端避免重复绘制。"""
        cfg = dict(opts or {})
        if not cfg.get("clear"):
            cfg["in_page"] = not self.headless
        try:
            return await self.page.evaluate(PREVIEW_JS, cfg)
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": "预览失败：" + str(exc).splitlines()[0][:120]}

    async def inpage_picker(self, cfg: dict):
        """有头模式在真实页面内启停选点高亮脚本。"""
        with contextlib.suppress(Exception):
            await self.page.evaluate(PICK_INPAGE_JS, cfg or {})

    async def _on_inpage_event(self, payload):
        """真实页面内选点脚本回传事件（JSON 字符串）。"""
        try:
            msg = json.loads(payload) if isinstance(payload, str) else payload
        except Exception:
            return
        cb = self._inpage_cb
        if cb is None:
            return
        with contextlib.suppress(Exception):
            res = cb(msg)
            if asyncio.iscoroutine(res):
                asyncio.create_task(res)

    async def _cdp(self, method: str, params: dict):
        if not self.cdp:
            return
        with contextlib.suppress(Exception):
            await self.cdp.send(method, params)

    async def mouse_move(self, x, y):
        await self._cdp("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": float(x), "y": float(y), "button": "none"})

    async def mouse_down(self, x, y, button: str = "left"):
        await self._cdp("Input.dispatchMouseEvent", {"type": "mousePressed", "x": float(x), "y": float(y), "button": button, "clickCount": 1})

    async def mouse_up(self, x, y, button: str = "left"):
        await self._cdp("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": float(x), "y": float(y), "button": button, "clickCount": 1})

    async def wheel(self, x, y, dx: float = 0, dy: float = 0):
        await self._cdp("Input.dispatchMouseEvent", {"type": "mouseWheel", "x": float(x), "y": float(y), "deltaX": float(dx), "deltaY": float(dy)})

    async def insert_text(self, text: str):
        if not text:
            return
        await self._cdp("Input.insertText", {"text": text})

    async def key_event(self, key: str):
        if not key:
            return
        if len(key) == 1:
            await self.insert_text(key)
            return
        vk, code, text = _KEY_MAP.get(key, (0, key, None))
        base = {"key": key, "code": code, "windowsVirtualKeyCode": vk, "nativeVirtualKeyCode": vk}
        down = dict(base, type="keyDown")
        if text:
            down["text"] = text
        await self._cdp("Input.dispatchKeyEvent", down)
        await self._cdp("Input.dispatchKeyEvent", dict(base, type="keyUp"))

    # ---------------- close ----------------
    async def close(self):
        if self.closed:
            return
        self.closed = True
        for t in list(self._tasks):
            t.cancel()
        self._tasks.clear()
        if self.attached:
            # 只断开 Playwright 连接，不关闭内嵌浏览器页面/Electron 窗口
            with contextlib.suppress(Exception):
                await asyncio.wait_for(self._pw.stop(), 1.5)
            self.page = None
            self.context = None
            self.browser = None
            self._pw = None
            self.cdp = None
            self.attach_ignored = []
            return
        with contextlib.suppress(Exception):
            if self.cdp is not None:
                await asyncio.wait_for(self.cdp.send("Page.stopScreencast"), 1.0)
        with contextlib.suppress(Exception):
            if self.cdp is not None:
                await asyncio.wait_for(self.cdp.detach(), 1.0)
        self.cdp = None
        with contextlib.suppress(Exception):
            if self.context is not None:
                await asyncio.wait_for(self.context.close(), 2.5)
        with contextlib.suppress(Exception):
            if self.browser is not None:
                # 注：Windows + 系统 Chrome 下 browser.close() 的 await 会挂住（实际浏览器已关闭），
                # 用短超时等待后直接停 driver 即可。
                await asyncio.wait_for(self.browser.close(), 1.2)
        with contextlib.suppress(Exception):
            if self._pw is not None:
                await asyncio.wait_for(self._pw.stop(), 1.5)
        self.page = None
        self.context = None
        self.browser = None
        self._pw = None

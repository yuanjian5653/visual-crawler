"""BrowserSession：Playwright 浏览器会话（CDP 投屏、输入转发、选点探测、storage_state）。"""
from __future__ import annotations

import asyncio
import contextlib
import json
import time
from pathlib import Path

from ..media import MEDIA_ELEMENT_JS

VIEWPORT_W = 1280
VIEWPORT_H = 800

_HERE = Path(__file__).resolve().parent
PROBE_JS = (_HERE / "pick_probe.js").read_text(encoding="utf-8")
PREVIEW_JS = (_HERE / "preview_probe.js").read_text(encoding="utf-8")
PICK_INPAGE_JS = (_HERE / "pick_inpage.js").read_text(encoding="utf-8")
SCAN_JS = (_HERE / "scan_page.js").read_text(encoding="utf-8")

# 计算元素在所属文档内的稳定 CSS 路径（iframe 路径登记用）
CSS_PATH_JS = r"""(el) => {
  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  const cleanCls = (e, n) => Array.from(e.classList || []).filter(c => /^[A-Za-z_-][\w-]*$/.test(c)).slice(0, n);
  if (!el || el.nodeType !== 1) return '';
  if (el.id) {
    try { if (document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id); } catch (e) {}
  }
  const parts = [];
  let cur = el;
  while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
    let part = cur.tagName.toLowerCase();
    if (cur.id) { parts.unshift('#' + esc(cur.id)); break; }
    const cls = cleanCls(cur, 2);
    if (cls.length) part += '.' + cls.map(esc).join('.');
    const parent = cur.parentElement;
    if (parent) {
      const sameTag = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
      if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
    }
    parts.unshift(part);
    try { if (document.querySelectorAll(parts.join(' > ')).length === 1) break; } catch (e) {}
    cur = parent;
  }
  return parts.join(' > ');
}"""
SELECTOR_CHECK_JS = r"""(opts) => {
  const o = opts || {};
  const sel = String(o.selector || '').trim();
  if (!sel) return { ok: false, error: '选择器为空', total: 0 };
  const type = o.selector_type === 'xpath' ? 'xpath' : 'css';
  const nth = Math.max(0, parseInt(o.nth || 0, 10) || 0);
  const rootSel = String(o.root || '').trim();
  const mode = String(o.mode || 'text');
  const attr = String(o.attr || '').trim();
  if (mode === 'attr' && !attr) return { ok: false, error: '取值方式为 attr，但未填写属性名', total: 0 };
  let scope = document;
  let rootCount = 0;
  if (rootSel) {
    try {
      const roots = document.querySelectorAll(rootSel);
      rootCount = roots.length;
      if (!rootCount) {
        return { ok: false, rootMissing: true, total: 0, selector: sel, selector_type: type,
          error: '当前页面未找到列表项/重复块根元素：' + rootSel.slice(0, 90) };
      }
      scope = roots[0];
    } catch (e) {
      return { ok: false, error: '范围选择器语法错误：' + String((e && e.message) || e).slice(0, 90), total: 0 };
    }
  }
  let els = [];
  try {
    if (type === 'xpath') {
      let expr = sel;
      if (scope !== document) {
        if (expr.startsWith('/')) expr = '.' + expr;
        else if (!expr.startsWith('.')) expr = './' + expr;
      }
      const res = document.evaluate(expr, scope, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let i = 0; i < res.snapshotLength; i++) {
        const n = res.snapshotItem(i);
        if (n && n.nodeType === 1) els.push(n);
      }
    } else if (sel === ':scope' && scope !== document) {
      els = [scope];
    } else {
      els = Array.from(scope.querySelectorAll(sel));
    }
  } catch (e) {
    return { ok: false, error: '选择器语法错误：' + String((e && e.message) || e).slice(0, 100), total: 0 };
  }
  const total = els.length;
  if (!total) {
    return { ok: true, total: 0, sample: '', scoped: !!rootSel, rootCount, selector: sel, selector_type: type };
  }
  const idx = Math.min(nth, total - 1);
  const el = els[idx];
  let sample = '';
  try {
    if (mode === 'href') sample = el.getAttribute('href') || el.href || '';
    else if (mode === 'attr') sample = el.getAttribute(attr) || '';
    else if (mode === 'html') sample = el.innerHTML || '';
    else if (mode === 'media') {
      try {
        const mi = (""" + MEDIA_ELEMENT_JS + r""")(el, 'auto');
        sample = (mi && mi.url) ? mi.url : '';
      } catch (e2) { sample = ''; }
      if (!sample) sample = '';
    }
    else sample = el.innerText || el.textContent || '';
  } catch (e) { sample = ''; }
  sample = String(sample).replace(/\s+/g, ' ').trim().slice(0, 140);
  let tag = '';
  try { tag = el.tagName ? String(el.tagName).toLowerCase() : ''; } catch (e) { tag = ''; }
  return { ok: true, total, sample, sampleIndex: idx, tag, scoped: !!rootSel, rootCount,
    selector: sel, selector_type: type };
}"""
SIMILAR_JS = r"""(opts) => {
  const o = opts || {};
  const sel = String(o.selector || '').trim();
  const type = o.selector_type === 'xpath' ? 'xpath' : 'css';
  const rootSel = String(o.root || '').trim();
  if (!sel) return { ok: false, error: '选择器为空' };
  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  const cleanCls = (el, n) => Array.from(el.classList || []).filter(c => /^[A-Za-z_-][\w-]*$/.test(c)).slice(0, n);
  const vis = (e) => {
    try {
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    } catch (err) { return false; }
  };
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      try { if (document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id); } catch (e) {}
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift('#' + esc(cur.id)); break; }
      const cls = cleanCls(cur, 2);
      if (cls.length) part += '.' + cls.map(esc).join('.');
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      try { if (document.querySelectorAll(parts.join(' > ')).length === 1) break; } catch (e) {}
      cur = parent;
    }
    return parts.join(' > ');
  };
  const relPath = (el, root) => {
    const parts = [];
    let cur = el;
    while (cur && cur !== root && cur.nodeType === 1) {
      let part = cur.tagName.toLowerCase();
      const cls = cleanCls(cur, 1);
      if (cls.length) part += '.' + esc(cls[0]);
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = parent;
    }
    return cur === root ? parts.join(' > ') : '';
  };
  const qsa = (scope, s, t) => {
    if (t === 'xpath') {
      const expr = scope === document ? s : (s.startsWith('.') ? s : (s.startsWith('/') ? '.' + s : './' + s));
      const res = document.evaluate(expr, scope, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      const arr = [];
      for (let i = 0; i < res.snapshotLength; i++) {
        const n = res.snapshotItem(i);
        if (n && n.nodeType === 1) arr.push(n);
      }
      return arr;
    }
    return Array.from(scope.querySelectorAll(s));
  };
  let scope = document;
  let rootEl = null;
  if (rootSel) {
    try {
      const roots = document.querySelectorAll(rootSel);
      if (!roots.length) return { ok: false, error: '当前页面未找到范围根元素：' + rootSel.slice(0, 80) };
      rootEl = roots[0];
      scope = rootEl;
    } catch (e) {
      return { ok: false, error: '范围选择器语法错误：' + String((e && e.message) || e).slice(0, 100) };
    }
  }
  let els = [];
  try { els = qsa(scope, sel, type); } catch (e) {
    return { ok: false, error: '选择器语法错误：' + String((e && e.message) || e).slice(0, 100) };
  }
  if (!els.length) return { ok: false, error: '当前页面未找到该选择器的元素' };
  const el = els[0];
  const inScope = (node) => !rootEl || rootEl === node || rootEl.contains(node);

  function findSimilar(start) {
    let cur = start;
    for (let level = 0; level < 8; level++) {
      const parent = cur.parentElement;
      if (!parent || parent === document.body || parent === document.documentElement) break;
      if (rootEl && !inScope(parent)) break;
      const tag = cur.tagName;
      const sibs = Array.from(parent.children).filter(c => c.tagName === tag && vis(c));
      if (sibs.length >= 2) {
        let group = sibs;
        const cls = cleanCls(cur, 1)[0];
        if (cls) {
          const g = sibs.filter(c => c.classList.contains(cls));
          // 有 class 时只认同 class 的同类；同 class 没有多个说明这一层不是同类组，继续向上找（不要混入不同 class 的兄弟）
          if (g.length >= 2) group = g;
          else group = [];
        }
        if (group.length >= 2) {
          const parentSel = rootEl ? relPath(parent, rootEl) : cssPath(parent);
          const base = parentSel ? parentSel + ' > ' : '';
          const cands = [];
          if (cls) cands.push(base + tag.toLowerCase() + '.' + esc(cls));
          cands.push(base + tag.toLowerCase());
          for (const cs of cands) {
            try {
              const m = qsa(scope, cs, 'css');
              if (m.length >= 2 && m.includes(cur)) return { row_selector: cs, count: m.length };
            } catch (e) {}
          }
        }
      }
      cur = parent;
      if (rootEl && cur === rootEl) break;
    }
    return { row_selector: null, count: 0 };
  }

  const sim = findSimilar(el);
  return {
    ok: true, selector: sel,
    row_selector: sim.row_selector || '', count: sim.count || 0,
    scoped: !!rootSel, total: els.length,
  };
}"""
PREVIEW_CLEAR_JS = r"""() => {
  try { if (typeof window.__wbPvCleanup === 'function') window.__wbPvCleanup(); } catch (e) {}
  const s = document.getElementById('__wb_pv_layer');
  if (s) s.remove();
  window.__wbPvCleanup = null;
}"""
IFRAME_HIT_JS = (
    "([x, y]) => {\n"
    "  const pathOf = " + CSS_PATH_JS + ";\n"
    "  const el = document.elementFromPoint(x, y);\n"
    "  if (!el || el.tagName !== 'IFRAME') return null;\n"
    "  const r = el.getBoundingClientRect();\n"
    "  return { iframe: true, sel: pathOf(el), lx: r.left + (el.clientLeft || 0), ly: r.top + (el.clientTop || 0) };\n"
    "}"
)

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

    # ---------------- probe / preview / inpage pick（支持 iframe 链） ----------------
    @staticmethod
    def _norm_frames(frames) -> list[str]:
        if not frames:
            return []
        if isinstance(frames, str):
            frames = [frames]
        out = []
        for x in frames:
            v = str(x or "").strip()
            if v:
                out.append(v)
        return out

    async def _resolve_frame(self, frames):
        """按 iframe 选择器链（外层→内层）解析目标 Frame，返回 (frame, offset_x, offset_y)。
        offset 为最内层 iframe 内容框在顶层页面视口里的左上角坐标。"""
        if not self.page:
            return None
        frame = self.page.main_frame
        ox = oy = 0.0
        for sel in self._norm_frames(frames):
            if frame is None:
                return None
            try:
                handle = await frame.locator(str(sel)).first.element_handle(timeout=1800)
                if handle is None:
                    return None
                info = await frame.evaluate(
                    "(el) => { const r = el.getBoundingClientRect(); return { x: r.left + (el.clientLeft || 0), y: r.top + (el.clientTop || 0) }; }",
                    handle,
                )
                ox += float((info or {}).get("x") or 0)
                oy += float((info or {}).get("y") or 0)
                child = await handle.content_frame()
                if child is None:
                    return None
                frame = child
            except Exception:
                return None
        return (frame, ox, oy) if frame is not None else None

    async def _frame_chain(self) -> list:
        """列出页面内全部可访问 frame 及其 iframe 选择器路径（用于注入/清理页内脚本）。"""
        out: list = []
        if not self.page:
            return out
        try:
            main = self.page.main_frame
        except Exception:
            return out

        async def walk(frame, path: list, depth: int) -> None:
            out.append((frame, path))
            if depth >= 5:
                return
            try:
                children = list(frame.child_frames)
            except Exception:
                children = []
            for ch in children:
                try:
                    if ch.is_detached():
                        continue
                except Exception:
                    continue
                sel = ""
                try:
                    handle = await ch.frame_element()
                    sel = await frame.evaluate(CSS_PATH_JS, handle)
                except Exception:
                    sel = ""
                if not sel:
                    continue
                await walk(ch, path + [str(sel)], depth + 1)

        await walk(main, [], 0)
        return out

    @staticmethod
    def _finish_probe(info, frames, ox, oy):
        if not isinstance(info, dict):
            return None
        info["frames"] = list(frames or [])
        rect = info.get("rect")
        if isinstance(rect, dict) and (ox or oy):
            info["rect"] = {
                "x": int(round(float(rect.get("x") or 0) + ox)),
                "y": int(round(float(rect.get("y") or 0) + oy)),
                "w": int(rect.get("w") or 0),
                "h": int(rect.get("h") or 0),
            }
        return info

    async def probe(self, x: float, y: float, root_selector: str | None = None, frames=None):
        """在视口坐标 (x, y) 处探测元素（返回选择器/相似组/iframe 路径）。
        frames 为空：坐标为顶层页面坐标，自动进入坐标下的 iframe（最多 5 层）；
        frames 非空：坐标为最内层 frame 内坐标，直接在该 frame 评估。"""
        frames = self._norm_frames(frames)
        try:
            if frames:
                resolved = await self._resolve_frame(frames)
                if not resolved:
                    return None
                frame, ox, oy = resolved
                info = await frame.evaluate(PROBE_JS, [float(x), float(y), root_selector or "", None])
                return self._finish_probe(info, frames, ox, oy)
            frame = self.page.main_frame
            cx, cy = float(x), float(y)
            ox = oy = 0.0
            path: list[str] = []
            for _ in range(5):
                if frame is None:
                    break
                try:
                    hit = await frame.evaluate(IFRAME_HIT_JS, [cx, cy])
                except Exception:
                    hit = None
                if not hit or not hit.get("sel"):
                    break
                sel = str(hit.get("sel") or "")
                child = None
                try:
                    handle = await frame.locator(sel).first.element_handle(timeout=1200)
                    if handle is not None:
                        child = await handle.content_frame()
                except Exception:
                    child = None
                if child is None:
                    break
                lx = float(hit.get("lx") or 0)
                ly = float(hit.get("ly") or 0)
                cx -= lx
                cy -= ly
                ox += lx
                oy += ly
                path.append(sel)
                frame = child
            info = await frame.evaluate(PROBE_JS, [cx, cy, root_selector or "", None])
            return self._finish_probe(info, path, ox, oy)
        except Exception:
            return None

    async def probe_nav(self, selector: str, direction: str, root_selector: str | None = None, frames=None):
        """选点键盘导航：按现有元素选择器移动到父/子/兄弟元素并返回同样的探测信息（支持 iframe 内元素）。"""
        frames = self._norm_frames(frames)
        try:
            if frames:
                resolved = await self._resolve_frame(frames)
                if not resolved:
                    return None
                frame, ox, oy = resolved
            else:
                frame, ox, oy = self.page.main_frame, 0.0, 0.0
            info = await frame.evaluate(
                PROBE_JS, [0, 0, root_selector or "", {"selector": selector, "dir": direction}]
            )
            return self._finish_probe(info, frames, ox, oy)
        except Exception:
            return None

    @staticmethod
    def _shift_preview(res: dict, ox: float, oy: float, vw: int, vh: int) -> None:
        """把 frame 内坐标平移到顶层视口，并按顶层视口重新计算可见性。"""
        def shift(r):
            if not isinstance(r, dict):
                return r
            return {
                "x": int(round(float(r.get("x") or 0) + ox)),
                "y": int(round(float(r.get("y") or 0) + oy)),
                "w": int(r.get("w") or 0),
                "h": int(r.get("h") or 0),
            }

        def inview(r) -> bool:
            return bool(r) and r["w"] > 0 and r["h"] > 0 and r["x"] + r["w"] > 0 and r["y"] + r["h"] > 0 and r["x"] < vw and r["y"] < vh

        primary = res.get("primary")
        pidx = primary.get("index") if isinstance(primary, dict) else None
        if isinstance(primary, dict) and primary.get("rect"):
            primary["rect"] = shift(primary["rect"])
        if res.get("rootRect"):
            res["rootRect"] = shift(res["rootRect"])
        kept = []
        dropped = 0
        for m in res.get("matches") or []:
            if not isinstance(m, dict):
                continue
            if m.get("rect"):
                m["rect"] = shift(m["rect"])
            if m.get("index") == pidx or (m.get("rect") and inview(m["rect"])):
                kept.append(m)
            else:
                dropped += 1
        res["matches"] = kept
        if dropped:
            res["offscreen"] = int(res.get("offscreen") or 0) + dropped
        pin = bool(isinstance(primary, dict) and inview(primary.get("rect")))
        res["primaryInView"] = pin
        res["outside"] = (not pin) and bool(res.get("total"))

    async def check_selectors(self, checks: list[dict]) -> list[dict]:
        """批量检测选择器在当前页面（或指定 iframe / 循环项范围）的匹配数量与样例值。"""
        out: list[dict] = []
        page = self.page
        if not page:
            return [{"id": (c or {}).get("id"), "ok": False, "error": "当前没有打开的页面", "total": 0}
                    for c in (checks or [])]
        for raw in checks or []:
            c = raw if isinstance(raw, dict) else {}
            cid = c.get("id")
            frames = self._norm_frames(c.get("frames"))
            payload = {
                "selector": c.get("selector") or "",
                "selector_type": c.get("selector_type") or "css",
                "nth": c.get("nth") or 0,
                "root": c.get("root") or "",
                "mode": c.get("mode") or "text",
                "attr": c.get("attr") or "",
            }
            try:
                if frames:
                    resolved = await self._resolve_frame(frames)
                    if not resolved:
                        out.append({
                            "id": cid, "ok": False, "total": 0, "frames": frames,
                            "error": "未找到 iframe：" + " > ".join(frames)[:130],
                        })
                        continue
                    frame, _ox, _oy = resolved
                else:
                    frame = page.main_frame
                res = await frame.evaluate(SELECTOR_CHECK_JS, payload)
                if not isinstance(res, dict):
                    res = {"ok": False, "total": 0, "error": "检测失败：页面返回异常"}
                res["id"] = cid
                res["frames"] = frames
                out.append(res)
            except Exception as exc:  # noqa: BLE001
                out.append({
                    "id": cid, "ok": False, "total": 0, "frames": frames,
                    "error": "检测失败：" + str(exc).splitlines()[0][:140],
                })
        return out

    async def similar_selector(self, opts: dict) -> dict:
        """循环 / 重复块专用：把选点得到的单元素选择器换成「匹配全部同类行/项」的选择器。
        返回 {ok, selector, row_selector, count, scoped, total}；找不到同类或语法错误返回 ok:false + error。"""
        cfg = opts if isinstance(opts, dict) else {}
        frames = self._norm_frames(cfg.get("frames"))
        payload = {
            "selector": str(cfg.get("selector") or ""),
            "selector_type": "xpath" if cfg.get("selector_type") == "xpath" else "css",
            "root": str(cfg.get("root") or ""),
        }
        page = self.page
        if not page:
            return {"ok": False, "error": "当前没有打开的页面"}
        try:
            if frames:
                resolved = await self._resolve_frame(frames)
                if not resolved:
                    return {"ok": False, "error": "未找到 iframe：" + " > ".join(frames)[:130], "frames": frames}
                frame, _ox, _oy = resolved
            else:
                frame = page.main_frame
            res = await frame.evaluate(SIMILAR_JS, payload)
            if not isinstance(res, dict):
                res = {"ok": False, "error": "匹配同类失败：页面返回异常"}
            res["frames"] = frames
            return res
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": "匹配同类失败：" + str(exc).splitlines()[0][:140], "frames": frames}

    async def preview_selector(self, opts: dict):
        """选择器预览：在当前页面或指定 iframe 内匹配选择器，返回顶层视口坐标供投屏高亮。
        有头/桌面模式额外把高亮框直接画进对应文档（iframe 内画的框会随 iframe 自己滚动跟随）。"""
        cfg = dict(opts or {})
        frames = self._norm_frames(cfg.get("frames"))
        cfg.pop("frames", None)
        # 清除所有 frame 内上一次的预览层（包括上次在 iframe 内画的）
        try:
            chain = await self._frame_chain()
        except Exception:
            chain = []
        for fr, _path in chain:
            with contextlib.suppress(Exception):
                await fr.evaluate(PREVIEW_CLEAR_JS)
        if cfg.get("clear"):
            return {"ok": True, "cleared": True}
        cfg["in_page"] = not self.headless
        if frames:
            resolved = await self._resolve_frame(frames)
            if not resolved:
                return {
                    "ok": False, "error": "未找到 iframe：" + " > ".join(frames)[:140],
                    "total": 0, "matches": [], "primary": None, "rootCount": 0, "frames": frames, "inFrame": True,
                }
            frame, ox, oy = resolved
            try:
                res = await frame.evaluate(PREVIEW_JS, cfg)
            except Exception as exc:  # noqa: BLE001
                return {"ok": False, "error": "预览失败：" + str(exc).splitlines()[0][:120], "frames": frames, "inFrame": True}
            if not isinstance(res, dict):
                return {"ok": False, "error": "预览失败", "frames": frames, "inFrame": True}
            if res.get("ok") and res.get("total") is not None:
                try:
                    vp = await self.page.evaluate("() => ({ w: window.innerWidth || 1280, h: window.innerHeight || 800 })")
                except Exception:
                    vp = {"w": VIEWPORT_W, "h": VIEWPORT_H}
                self._shift_preview(res, ox, oy, int(vp.get("w") or VIEWPORT_W), int(vp.get("h") or VIEWPORT_H))
            res["inFrame"] = True
            res["frames"] = frames
            res["frameOffset"] = {"x": int(round(ox)), "y": int(round(oy))}
            return res
        try:
            res = await self.page.evaluate(PREVIEW_JS, cfg)
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": "预览失败：" + str(exc).splitlines()[0][:120]}
        if isinstance(res, dict):
            res["inFrame"] = False
            res["frames"] = []
        return res

    async def inpage_picker(self, cfg: dict):
        """有头/桌面模式在真实页面（含所有 iframe）启停选点高亮脚本；
        cfg.focus 时把键盘导航高亮框移到指定 frame 内的新元素。"""
        cfg = cfg or {}
        if cfg.get("clear"):
            try:
                chain = await self._frame_chain()
            except Exception:
                chain = []
            for frame, _path in chain:
                with contextlib.suppress(Exception):
                    await frame.evaluate(PICK_INPAGE_JS, {"clear": True})
            return
        if cfg.get("focus"):
            frames = self._norm_frames(cfg.get("frames"))
            resolved = await self._resolve_frame(frames)
            if resolved:
                with contextlib.suppress(Exception):
                    await resolved[0].evaluate(PICK_INPAGE_JS, {"focus": cfg.get("focus")})
            return
        root = cfg.get("root") or ""
        try:
            chain = await self._frame_chain()
        except Exception:
            chain = []
        for frame, path in chain:
            with contextlib.suppress(Exception):
                await frame.evaluate(PICK_INPAGE_JS, {"root": root, "frames": path})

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

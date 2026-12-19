"""可视化选点：弹出真实浏览器窗口 → 高亮元素 → 点击取回 CSS/XPath 选择器。

前端轮询状态接口即可，结果是一次性的 {css, xpath, text, tag, id, cls}。
"""

from __future__ import annotations

import threading
import time
from pathlib import Path

from .env_setup import browser_kwargs, use_project_temp

ROOT = Path(__file__).resolve().parent.parent

PICKER_JS = r"""
(() => {
  if (window.__pk_installed) return;
  window.__pk_installed = true;
  const style = document.createElement('style');
  style.textContent = '.__pk_hover{outline:2px solid #ff6a00 !important;background:rgba(255,106,0,.08) !important}';
  document.documentElement.appendChild(style);
  let last = null;
  document.addEventListener('mouseover', (e) => {
    const t = e.target;
    if (last && last.classList) last.classList.remove('__pk_hover');
    last = t;
    if (t && t.classList) t.classList.add('__pk_hover');
  }, true);
  document.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    const t = e.target;
    if (!t || t.nodeType !== 1) return;
    window.__picker_result = {
      css: cssPath(t),
      xpath: xpathOf(t),
      tag: t.tagName.toLowerCase(),
      text: (t.innerText || t.textContent || '').trim().slice(0, 200),
      cls: (t.className || '').toString().slice(0, 120),
      id: t.id || ''
    };
  }, true);
  function cssPath(el) {
    const path = [];
    while (el && el.nodeType === 1 && el !== document.documentElement) {
      let sel = el.tagName.toLowerCase();
      if (el.id) { sel = '#' + CSS.escape(el.id); path.unshift(sel); break; }
      let nth = 1, sib = el;
      while ((sib = sib.previousElementSibling)) if (sib.tagName === el.tagName) nth++;
      sel += ':nth-of-type(' + nth + ')';
      path.unshift(sel);
      el = el.parentElement;
    }
    return path.join(' > ');
  }
  function xpathOf(el) {
    const seg = [];
    while (el && el.nodeType === 1) {
      let i = 1, sib = el.previousElementSibling;
      while (sib) { if (sib.nodeType === 1 && sib.tagName === el.tagName) i++; sib = sib.previousElementSibling; }
      seg.unshift(el.tagName.toLowerCase() + '[' + i + ']');
      el = el.parentElement;
    }
    return '/' + seg.join('/');
  }
})();
"""

_state: dict = {"status": "idle", "result": None, "error": None, "url": None}
_lock = threading.Lock()
_stop = threading.Event()


def get_status() -> dict:
    with _lock:
        return dict(_state)


def start(url: str, wait_ms: int = 0, timeout_s: int = 300, browser: str = "auto") -> dict:
    """在后台线程里打开浏览器等用户点选。"""
    with _lock:
        if _state["status"] in ("starting", "running"):
            return {"ok": False, "error": "已有一次选点在等待中"}
        _state.update({"status": "starting", "result": None, "error": None, "url": url})
    _stop.clear()
    threading.Thread(
        target=_worker, args=(url, wait_ms, timeout_s, browser), name="picker", daemon=True
    ).start()
    return {"ok": True}


def stop() -> None:
    _stop.set()


def _worker(url: str, wait_ms: int, timeout_s: int, browser: str) -> None:
    try:
        use_project_temp(ROOT)
        from scrapling.fetchers import StealthySession

        def page_action(page):
            page.wait_for_timeout(wait_ms)
            page.evaluate(PICKER_JS)
            with _lock:
                _state["status"] = "running"
            deadline = time.time() + timeout_s
            while time.time() < deadline and not _stop.is_set():
                try:
                    res = page.evaluate("window.__picker_result || null")
                except Exception:
                    break
                if res:
                    with _lock:
                        _state["result"] = res
                        _state["status"] = "done"
                    return
                page.wait_for_timeout(250)
            with _lock:
                _state["status"] = "cancelled" if _stop.is_set() else "timeout"

        with StealthySession(
            headless=False,
            timeout=60_000,
            retries=1,
            block_ads=False,
            **browser_kwargs(browser),
        ) as session:
            session.fetch(url, page_action=page_action, network_idle=False)
    except Exception as e:  # 浏览器起不来等
        with _lock:
            _state["status"] = "error"
            _state["error"] = f"{type(e).__name__}: {e}"

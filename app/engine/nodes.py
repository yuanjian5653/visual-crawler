"""11 个核心节点的执行器。"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import re
import time
from urllib.parse import urljoin

from .. import db
from ..media import (
    MAX_MEDIA_BYTES,
    MEDIA_ELEMENT_JS,
    decode_data_url,
    guess_kind,
    make_filename,
    media_rel_path,
    media_root,
    run_rel_dir,
)
from .errors import NodeError, SkipIteration, StopAfter, StopRun
from .formatters import apply_format


# ---------------- 通用工具 ----------------
def _settings_timeout(ctx, node=None, default=None):
    if isinstance(node, dict) and node.get("timeout_ms"):
        try:
            return int(node["timeout_ms"])
        except Exception:
            pass
    if default is not None:
        return int(default)
    return int(ctx.settings.get("default_timeout_ms") or 15000)


async def _sleep_ms(ms, ctx=None):
    """等待指定毫秒；传入 ctx 时监听停止信号，长等待/重试间隔期间点「停止」可立即中断。"""
    try:
        ms = int(ms or 0)
    except Exception:
        ms = 0
    if ms <= 0:
        return
    seconds = min(ms, 600000) / 1000
    if ctx is not None and getattr(ctx, "stop_event", None) is not None:
        if ctx.stop_event.is_set():
            raise StopRun()
        try:
            await asyncio.wait_for(ctx.stop_event.wait(), timeout=seconds)
            raise StopRun()
        except TimeoutError:
            return
    await asyncio.sleep(seconds)


_WITHIN_SKIP = {"loop_item": 0, "loop_outer": 1, "loop_outer2": 2}


def _root(ctx, target: dict):
    within = (target or {}).get("within", "page")
    if within in _WITHIN_SKIP:
        r = ctx.current_loop_root("list", _WITHIN_SKIP[within])
        return r if r is not None else ctx.page
    if within == "repeat_item":
        return ctx.repeat_root if ctx.repeat_root is not None else ctx.page
    return ctx.page


def _locator(ctx, target: dict, use_nth: bool = True):
    if not isinstance(target, dict):
        raise NodeError("缺少选择器配置")
    sel = str(target.get("selector") or "").strip()
    if not sel:
        raise NodeError("选择器为空")
    st = target.get("selector_type", "css")
    root = _root(ctx, target)
    frames = target.get("frames")
    scope = root
    if isinstance(frames, list) and frames:
        # 进入 iframe / 多层 iframe（外层→内层选择器链）；所有节点都通过 _locator 复用此逻辑
        for fsel in frames:
            fs = str(fsel or "").strip()
            if not fs:
                continue
            try:
                scope = scope.frame_locator(fs)
            except Exception as exc:  # noqa: BLE001
                raise NodeError(f"iframe 选择器无效：{fs}（{_short(exc)}）") from exc
    if sel == ":scope":
        # 取当前循环项/重复项根元素自身（例如读取商品卡片的 data-sku 属性）
        if not hasattr(scope, "nth"):
            raise NodeError(":scope 只能用于循环项内（loop_item / loop_outer / loop_outer2 / repeat_item）")
        loc = scope
    elif st == "xpath":
        scoped_locator = False
        try:
            from playwright.async_api import Locator as _PWLocator
            scoped_locator = isinstance(scope, _PWLocator)
        except Exception:
            scoped_locator = False
        if scoped_locator:
            # 循环项/重复项根（Locator）内：相对路径；Page / FrameLocator：文档内路径（不补 .）
            if sel.startswith("/"):
                sel = "." + sel
            elif not sel.startswith("."):
                sel = "./" + sel
        loc = scope.locator("xpath=" + sel)
    else:
        loc = scope.locator(sel)
    if use_nth:
        try:
            n = int(target.get("nth", 0) or 0)
        except Exception:
            n = 0
        # 始终收敛到单个元素（nth(0) = 第一个），避免多个匹配时 Playwright strict mode 报错
        loc = loc.nth(max(0, n))
    return loc


def _fmt(ctx, text: str) -> str:
    s = "" if text is None else str(text)
    s = s.replace("{page}", str(ctx.page_no))
    idx = ctx.loop_stack[-1].get("index", 1) if ctx.loop_stack else 1
    s = s.replace("{loop_index}", str(idx))
    return s


def _short(exc) -> str:
    msg = str(exc) or type(exc).__name__
    return msg.splitlines()[0][:300]


def _is_timeout(exc) -> bool:
    return "Timeout" in str(exc) or "timeout" in str(exc)


# ---------------- 节点处理器 ----------------
async def h_open(interp, node):
    ctx = ctx_of(interp)
    url = _fmt(ctx, node.get("url") or "").strip()
    if not url:
        raise NodeError("网址为空")
    if not url.startswith(("http://", "https://")):
        raise NodeError(f"网址必须以 http(s):// 开头：{url}")
    wait_until = node.get("wait_until") or "load"
    timeout = _settings_timeout(ctx, node)
    try:
        await ctx.page.goto(url, wait_until=wait_until, timeout=timeout)
    except Exception as exc:
        if _is_timeout(exc):
            ctx.log(f"打开网页等待超时（{wait_until}），继续后续步骤：{url}", "warn", node.get("id", ""))
        else:
            raise NodeError(f"打开网页失败：{_short(exc)}") from exc
    await _sleep_ms(node.get("wait_after_ms", 0), ctx)
    ctx.log(f"已打开：{ctx.page.url}", "info", node.get("id", ""))


async def h_wait(interp, node):
    ctx = ctx_of(interp)
    mode = node.get("mode", "delay")
    if mode == "element":
        loc = _locator(ctx, node.get("target") or {})
        timeout = _settings_timeout(ctx, node)
        try:
            await loc.wait_for(state="visible", timeout=timeout)
        except Exception as exc:
            if node.get("optional"):
                sel = (node.get("target") or {}).get("selector", "")
                ctx.log(f"等待元素未出现（{timeout}ms，optional 继续）：{sel}", "warn", node.get("id", ""))
                return
            raise NodeError(f"等待元素出现超时（{timeout}ms）：{_short(exc)}") from exc
    else:
        await _sleep_ms(node.get("ms", 1000), ctx)


async def h_click(interp, node):
    ctx = ctx_of(interp)
    loc = _locator(ctx, node.get("target") or {})
    timeout = _settings_timeout(ctx, node)
    session = ctx.session
    before = list(session.context.pages) if session.context is not None else []
    opens_new_tab = False
    try:
        await loc.wait_for(state="visible", timeout=timeout)
        with contextlib.suppress(Exception):
            opens_new_tab = bool(await loc.evaluate(
                "el => { const a = el.closest ? el.closest('a') : null;"
                " return !!(a && String(a.getAttribute('target') || '').toLowerCase() === '_blank'); }"
            ))
    except Exception as exc:
        raise NodeError(f"点击失败：{_short(exc)}") from exc
    # 点击可能打开新标签页（target=_blank 或 JS window.open）：
    # 先在点击前挂上 popup 事件监听（事件式等待，比轮询更可靠，冷启动慢的弹窗也不会漏接），
    # 点击后再统一接管（adopt_pending_popups 同时扫事件队列与 context.pages）。
    wait_ms = node.get("popup_wait_ms")
    if wait_ms is None:
        wait_ms = 6000 if opens_new_tab else 700
    wait_ms = max(0.0, min(float(wait_ms), 20000.0))
    wait_s = wait_ms / 1000.0
    opener = session.page
    popup_task = None
    if opens_new_tab and opener is not None:
        with contextlib.suppress(Exception):
            # 注意：Playwright 的 timeout 参数单位是毫秒
            popup_task = asyncio.ensure_future(opener.wait_for_event("popup", timeout=wait_ms))
    try:
        await loc.click(timeout=timeout)
    except Exception as exc:
        if popup_task is not None:
            popup_task.cancel()
        raise NodeError(f"点击失败：{_short(exc)}") from exc
    if popup_task is not None:
        with contextlib.suppress(Exception):
            await popup_task
        if not popup_task.done():
            popup_task.cancel()
        with contextlib.suppress(Exception):
            await popup_task
    else:
        deadline = time.time() + wait_s
        while True:
            try:
                new_pages = [p for p in session.context.pages if p not in before and not p.is_closed()]
            except Exception:
                new_pages = []
            if new_pages or time.time() >= deadline:
                break
            await asyncio.sleep(0.1)
    if await session.adopt_pending_popups():
        ctx.log("检测到新标签页，已切换过去", "info", node.get("id", ""))


async def h_input(interp, node):
    ctx = ctx_of(interp)
    loc = _locator(ctx, node.get("target") or {})
    timeout = _settings_timeout(ctx, node)
    text = _fmt(ctx, node.get("text") or "")
    try:
        await loc.wait_for(state="visible", timeout=timeout)
        await loc.click(timeout=timeout)
        if node.get("clear_first", True):
            try:
                await loc.fill("", timeout=3000)
            except Exception:
                pass
        if text:
            await loc.type(text, delay=15)
        if node.get("press_enter"):
            await loc.press("Enter")
    except Exception as exc:
        raise NodeError(f"输入文本失败：{_short(exc)}") from exc


async def h_scroll(interp, node):
    ctx = ctx_of(interp)
    scope = node.get("scope", "page")
    mode = node.get("mode", "screen")
    interval = int(node.get("interval_ms", 500) or 0)
    times = int(node.get("times", 1) or 1) if mode == "times" else 1
    times = max(1, times)
    if scope == "container":
        loc = _locator(ctx, node.get("container") or {})
        try:
            await loc.wait_for(state="visible", timeout=_settings_timeout(ctx, node))
        except Exception as exc:
            raise NodeError(f"滚动容器不可见：{_short(exc)}") from exc
        js = """(el, mode) => {
            if (mode === 'bottom') { el.scrollTop = el.scrollHeight; }
            else { el.scrollTop += Math.max(100, Math.round(el.clientHeight * 0.88)); }
            return el.scrollTop;
        }"""
        for i in range(times):
            try:
                await loc.evaluate(js, "bottom" if mode == "bottom" else "screen")
            except Exception as exc:
                raise NodeError(f"滚动容器失败：{_short(exc)}") from exc
            if i < times - 1:
                await _sleep_ms(interval, ctx)
        return
    js = """(mode) => {
        if (mode === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight);
        else window.scrollBy(0, Math.max(100, Math.round(window.innerHeight * 0.88)));
    }"""
    for i in range(times):
        try:
            await ctx.page.evaluate(js, "bottom" if mode == "bottom" else "screen")
        except Exception as exc:
            raise NodeError(f"滚动页面失败：{_short(exc)}") from exc
        if i < times - 1:
            await _sleep_ms(interval, ctx)


async def h_back(interp, node):
    ctx = ctx_of(interp)
    try:
        await ctx.session.back()
    except Exception as exc:
        raise NodeError(f"返回上一页失败：{_short(exc)}") from exc
    await asyncio.sleep(0.25)


async def h_login(interp, node):
    ctx = ctx_of(interp)
    if ctx.login_hook is not None:
        await ctx.login_hook(node)
        return
    if ctx.task_id and db.get_session(ctx.task_id):
        ctx.log("使用已保存的登录会话", "info", node.get("id", ""))
        return
    raise NodeError("任务尚未保存登录会话：请在编辑器中打开本任务，执行「登录」节点并点击【已完成登录】")


async def h_loop_list(interp, node):
    ctx = ctx_of(interp)
    loc_all = _locator(ctx, node.get("items") or {}, use_nth=False)
    # wait_ms：先等列表项渲染出来（最长 wait_ms 毫秒）；等不到不报错，按 0 项跳过
    # （适配异步渲染的列表页 / 无结果页 / 直达详情页的链接）
    wait_ms = int(node.get("wait_ms", 0) or 0)
    if wait_ms > 0:
        try:
            await loc_all.first.wait_for(state="attached", timeout=min(wait_ms, 60000))
        except Exception:
            pass
    try:
        count = await loc_all.count()
    except Exception as exc:
        raise NodeError(f"列表循环：查找列表项失败：{_short(exc)}") from exc
    if count <= 0:
        ctx.log(f"列表循环：未找到列表项（{node.get('items', {}).get('selector', '')}），跳过", "warn", node.get("id", ""))
        return
    max_loops = int(node.get("max_loops", 0) or 0)
    if max_loops <= 0:
        max_loops = 500
    n = min(count, max_loops)
    nid = node.get("id", "")
    ck_key = ctx.loop_checkpoint_key(nid)
    done = min(ctx.ckpt_get(ck_key), n)
    if done >= n:
        ctx.log(f"续跑：列表循环共 {n} 项均已完成，跳过", "info", nid)
        return
    if done > 0:
        ctx.log(f"列表循环：共 {count} 项，本轮处理 {n} 项（续跑跳过前 {done} 项）", "info", nid)
    else:
        ctx.log(f"列表循环：共 {count} 项，本轮处理 {n} 项", "info", nid)
    for i in range(done, n):
        if ctx.stop_event.is_set():
            raise StopRun()
        base_page = ctx.session.page
        root = loc_all.nth(i)
        ctx.push_loop({"kind": "list", "index": i + 1, "root": root, "node_id": nid,
                       "title": node.get("title") or "", "total": n})
        ctx.begin_row()
        stopped = False
        skipped = False
        stop_after = False
        try:
            await interp.run(node.get("children") or [])
        except SkipIteration:
            # 筛选节点未匹配：丢弃本项已提取的数据，继续下一项（该项记入断点，续跑不重做）
            skipped = True
        except StopRun:
            stopped = True
            raise
        except StopAfter:
            # 调试「运行到选中」：保留当前页面（例如新标签打开的详情页）供用户检查，不切回列表页
            stop_after = True
            raise
        except NodeError as exc:
            ctx.log(f"列表第 {i + 1} 项执行失败，已跳过：{exc}", "warn", nid)
        finally:
            # 若本轮在子步骤里打开了新标签页却没来得及返回，先切回本轮的基准页面，避免影响下一项
            try:
                if not stop_after and base_page is not None and ctx.session.page is not base_page:
                    await ctx.session.restore_to(base_page)
            except Exception:
                pass
            # 用户停止时丢弃未完成的行（续跑时这一项会重做）；其余情况正常提交并记录断点
            if stopped or skipped:
                ctx.discard_row()
            else:
                ctx.end_row()
            ctx.pop_loop()
            if not stopped:
                ctx.ckpt_mark(ck_key, i + 1)


async def _page_sig(page) -> str:
    try:
        txt = await page.evaluate(
            "() => location.href + '|' + (document.body ? (document.body.innerText || '').slice(0, 3000) : '')"
        )
    except Exception:
        txt = page.url
    return hashlib.md5(str(txt).encode("utf-8", "replace")).hexdigest()


async def _scroll_height(page) -> int:
    try:
        return int(await page.evaluate("() => Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)"))
    except Exception:
        return 0


async def _click_next_page(ctx, node: dict, nid: str, timeout: int) -> bool:
    """点击翻页按钮；返回是否点击成功（失败时记录原因日志，由调用方结束翻页）。"""
    try:
        nxt = _locator(ctx, node.get("next") or {})
        if await nxt.count() == 0:
            ctx.log("未找到翻页按钮，结束翻页", "info", nid)
            return False
        first = nxt.first
        if not await first.is_visible():
            ctx.log("翻页按钮不可见，结束翻页", "info", nid)
            return False
        try:
            if await first.is_disabled():
                ctx.log("翻页按钮已禁用，结束翻页", "info", nid)
                return False
        except Exception:
            pass
        await first.click(timeout=timeout)
        return True
    except NodeError:
        return False
    except Exception as exc:
        ctx.log(f"点击翻页按钮失败，结束翻页：{_short(exc)}", "warn", nid)
        return False


async def _run_page_body(ctx, interp, children: list, ck_key: str, done_value: int) -> None:
    """执行一轮翻页循环的子步骤并管理数据行（与列表循环一致：每页独立成行）：
    - 正常结束 / 运行到选中（StopAfter）：提交本页行并记录断点；
    - 用户停止（StopRun）或节点失败：丢弃本页未完成的行且不记断点，续跑时重做该页，避免半行/重复行。"""
    ctx.begin_row()
    ok = False
    try:
        await interp.run(children)
        ok = True
    except StopAfter:
        ok = True
        raise
    finally:
        if ok:
            ctx.end_row()
            if ck_key:
                ctx.ckpt_mark(ck_key, done_value)
        else:
            ctx.discard_row()


async def h_loop_page(interp, node):
    ctx = ctx_of(interp)
    mode = node.get("mode", "click_next")
    max_pages = int(node.get("max_pages", 20) or 20)
    nid = node.get("id", "")
    children = node.get("children") or []
    ck_key = ctx.loop_checkpoint_key(nid)
    done = max(0, min(ctx.ckpt_get(ck_key), max_pages))
    if done >= max_pages:
        ctx.log(f"续跑：翻页循环共 {max_pages} 页均已完成，跳过", "info", nid)
        return
    resume_note = f"（续跑跳过前 {done} 页）" if done > 0 else ""

    if mode == "scroll":
        interval = int(node.get("scroll_interval_ms", node.get("wait_after_click_ms", 800)) or 800)

        async def _scroll_once() -> bool:
            before = await _scroll_height(ctx.page)
            try:
                await ctx.page.evaluate("() => window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight)")
            except Exception:
                pass
            await _sleep_ms(interval, ctx)
            after = await _scroll_height(ctx.page)
            return after > before

        if done > 0:
            # 快进：无限滚动页面先滚动 done 次加载到上次所在位置，再从下一页继续处理
            moved = 0
            for _ in range(done):
                if ctx.stop_event.is_set():
                    raise StopRun()
                if await _scroll_once():
                    moved += 1
                else:
                    break
            done = moved
            ctx.log(f"续跑：滚动加载快进 {moved} 页", "info", nid)
        no_new = 0
        for page_no in range(done + 1, max_pages + 1):
            if ctx.stop_event.is_set():
                raise StopRun()
            ctx.page_no = page_no
            ctx.set_pages(page_no)
            ctx.push_loop({"kind": "page", "index": page_no, "root": None, "node_id": nid, "title": node.get("title") or ""})
            try:
                await _run_page_body(ctx, interp, children, ck_key, page_no)
            finally:
                ctx.pop_loop()
            if page_no >= max_pages:
                break
            grew = await _scroll_once()
            if not grew:
                no_new += 1
                if no_new >= 2:
                    ctx.log("滚动后页面高度未增加，结束滚动加载", "info", nid)
                    break
            else:
                no_new = 0
        return

    if mode == "url_template":
        tpl = str(node.get("url_template") or "")
        if "{page}" not in tpl:
            raise NodeError("URL 模板必须包含 {page}")
        start = int(node.get("start_page", 1) or 1)
        wait_ms = int(node.get("wait_after_click_ms", 600))
        timeout = _settings_timeout(ctx, node)
        first_page = start + done
        if done > 0:
            ctx.log(f"续跑：URL 翻页从第 {first_page} 页继续{resume_note}", "info", nid)
        for page_no in range(first_page, start + max_pages):
            if ctx.stop_event.is_set():
                raise StopRun()
            ctx.page_no = page_no
            ctx.set_pages(page_no)
            url = tpl.replace("{page}", str(page_no))
            try:
                await ctx.page.goto(url, wait_until="domcontentloaded", timeout=timeout)
            except Exception as exc:
                if _is_timeout(exc):
                    ctx.log(f"第 {page_no} 页加载超时，继续后续步骤", "warn", nid)
                else:
                    ctx.log(f"第 {page_no} 页打开失败，结束 URL 翻页：{_short(exc)}", "warn", nid)
                    break
            await _sleep_ms(wait_ms, ctx)
            ctx.push_loop({"kind": "page", "index": page_no, "root": None, "node_id": nid, "title": node.get("title") or ""})
            try:
                await _run_page_body(ctx, interp, children, ck_key, page_no - start + 1)
            finally:
                ctx.pop_loop()
        return

    # click_next
    wait_ms = int(node.get("wait_after_click_ms", 600))
    wait_load = int(node.get("wait_load_ms", 10000))
    stop_if_repeat = node.get("stop_if_repeat", True)
    timeout = _settings_timeout(ctx, node)
    start_page = 1
    if done > 0:
        # 快进：上一轮已完成前 done 页，从第 1 页连续点 next 追到第 done+1 页（只翻页，不处理数据）
        moved = 0
        for _ in range(done):
            if ctx.stop_event.is_set():
                raise StopRun()
            await _sleep_ms(wait_ms, ctx)
            try:
                await ctx.page.wait_for_load_state("domcontentloaded", timeout=wait_load)
            except Exception:
                pass
            if not await _click_next_page(ctx, node, nid, timeout):
                break
            moved += 1
        start_page = moved + 1
        ctx.log(f"续跑：翻页快进到第 {start_page} 页（已完成 {moved} 页）", "info", nid)
    prev_sig = None
    for page_no in range(start_page, max_pages + 1):
        if ctx.stop_event.is_set():
            raise StopRun()
        if page_no > 1:
            await _sleep_ms(wait_ms, ctx)
            try:
                await ctx.page.wait_for_load_state("domcontentloaded", timeout=wait_load)
            except Exception:
                pass
            if stop_if_repeat and prev_sig is not None:
                sig = await _page_sig(ctx.page)
                if sig == prev_sig:
                    ctx.log("翻页后页面内容与上一页相同，结束翻页", "info", nid)
                    break
        ctx.page_no = page_no
        ctx.set_pages(page_no)
        ctx.push_loop({"kind": "page", "index": page_no, "root": None, "node_id": nid, "title": node.get("title") or ""})
        try:
            await _run_page_body(ctx, interp, children, ck_key, page_no)
        finally:
            ctx.pop_loop()
        prev_sig = await _page_sig(ctx.page)
        if page_no >= max_pages:
            break
        if not await _click_next_page(ctx, node, nid, timeout):
            break


def _request_ctx(ctx):
    """媒体下载用的 Playwright APIRequestContext（继承浏览器 cookies / 代理 / 忽略证书设置）。"""
    page = ctx.page
    req = getattr(page, "request", None)
    if req is not None:
        return req
    ctxn = getattr(page, "context", None)
    return getattr(ctxn, "request", None) if ctxn is not None else None


async def _extract_media(ctx, loc, field: dict, node_id: str) -> str:
    """媒体字段（mode=media）：解析元素真实图片/视频/音频地址；默认下载到 <数据目录>/media 并返回媒体相对路径。

    - media.kind: auto（自动识别）/ image / video / audio
    - media.download: 默认 True；False 时只记录媒体 URL，不下载
    - 下载失败、超限或地址不可下载（blob:）时保留原始 URL 并写 warn 日志，不中断采集
    """
    cfg = field.get("media") if isinstance(field.get("media"), dict) else {}
    want = str(cfg.get("kind") or "auto").strip() or "auto"
    try:
        info = await loc.evaluate(MEDIA_ELEMENT_JS, want)
    except Exception:
        info = None
    if not isinstance(info, dict) or not info.get("url"):
        ctx.log(f"媒体字段「{field.get('name') or field.get('key')}」未解析到图片/视频地址", "warn", node_id)
        return ""
    url = str(info.get("url") or "").strip()
    kind = str(info.get("kind") or "")
    if cfg.get("download") is False:
        return url
    rel_dir = run_rel_dir(ctx.run_id, ctx.task_id, ctx.preview_only)
    ctype = ""
    data = b""
    if url.startswith("data:"):
        data, ctype = decode_data_url(url)
        if not data:
            return url
        if kind not in ("image", "video", "audio"):
            kind = guess_kind(url, ctype)
        filename = make_filename(url, ctype, kind)
    elif url.startswith(("http://", "https://")):
        req = _request_ctx(ctx)
        if req is None:
            ctx.log("媒体下载不可用（缺少请求上下文），已保留原始地址", "warn", node_id)
            return url
        try:
            headers = {}
            try:
                if ctx.page and ctx.page.url:
                    headers["Referer"] = ctx.page.url
            except Exception:
                pass
            resp = await req.get(url, timeout=30000, headers=headers)
            ok = getattr(resp, "ok", None)
            if callable(ok):
                ok = ok()
            if ok is False:
                ctx.log(
                    f"媒体下载失败（HTTP {getattr(resp, 'status', '?')}），保留原始地址：{url[:120]}",
                    "warn", node_id,
                )
                return url
            ctype = str(resp.headers.get("content-type") or "")
            data = await resp.body()
        except Exception as exc:  # noqa: BLE001
            ctx.log(f"媒体下载失败（{str(exc).splitlines()[0][:100]}），保留原始地址：{url[:120]}", "warn", node_id)
            return url
        if not data:
            return url
        if len(data) > MAX_MEDIA_BYTES:
            ctx.log(f"媒体文件超过上限 {MAX_MEDIA_BYTES // (1024 * 1024)}MB，保留原始地址：{url[:120]}", "warn", node_id)
            return url
        if kind not in ("image", "video", "audio"):
            kind = guess_kind(url, ctype)
        filename = make_filename(url, ctype, kind)
    else:
        ctx.log(f"媒体地址不是可下载的 http(s)/data 链接，保留原值：{url[:80]}", "warn", node_id)
        return url
    try:
        folder = media_root() / rel_dir
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / filename
        if not target.exists() or target.stat().st_size != len(data):
            target.write_bytes(data)
        rel = media_rel_path(rel_dir, filename)
    except Exception as exc:  # noqa: BLE001
        ctx.log(f"媒体文件保存失败（{str(exc).splitlines()[0][:100]}），保留原始地址", "warn", node_id)
        return url
    mstats = ctx.stats.setdefault("media", {"files": 0, "bytes": 0})
    mstats["files"] = int(mstats.get("files") or 0) + 1
    mstats["bytes"] = int(mstats.get("bytes") or 0) + len(data)
    ctx.log(f"已保存媒体（{kind or 'file'} · {len(data) // 1024} KB）：{rel}", "info", node_id)
    return rel


async def _extract_field(ctx, field: dict, node_id: str) -> str:
    target = field.get("target") or {}
    mode = field.get("mode", "text")
    if mode == "var":
        # 从循环变量（loop_vars）取值：用于把外层循环（大类/系列名等）带进内层循环的数据行
        var = str(field.get("var") or "").strip()
        val = str(ctx.get_var(var) or "") if var else ""
        return apply_format(val.strip(), field.get("format") or [])
    selector = str(target.get("selector") or "").strip()
    val = ""
    if selector:
        try:
            loc = _locator(ctx, target)
            cnt = await loc.count()
        except Exception:
            cnt = 0
        if cnt > 0:
            try:
                if mode == "text":
                    val = await loc.first.inner_text(timeout=3000)
                elif mode == "href":
                    val = await loc.first.get_attribute("href", timeout=3000) or ""
                    if val and not val.startswith(("http://", "https://", "data:", "javascript:", "#", "mailto:", "tel:")):
                        val = urljoin(ctx.page.url, val)
                elif mode == "attr":
                    attr = str(field.get("attr") or "").strip()
                    if attr:
                        val = await loc.first.get_attribute(attr, timeout=3000) or ""
                elif mode == "html":
                    val = await loc.first.inner_html(timeout=3000)
                elif mode == "media":
                    val = await _extract_media(ctx, loc.first, field, node_id)
            except Exception:
                val = ""
    val = ("" if val is None else str(val)).strip()
    val = apply_format(val, field.get("format") or [])
    if not val and field.get("required"):
        ctx.log(f"字段「{field.get('name') or field.get('key')}」必填但未取到值", "warn", node_id)
    return val


async def h_extract(interp, node):
    ctx = ctx_of(interp)
    table = node.get("table") or "main"
    fields = [f for f in (node.get("fields") or []) if isinstance(f, dict)]
    repeat = node.get("repeat")
    nid = node.get("id", "")
    if table == "loop_vars":
        # 循环变量：只写入当前循环层的变量表，不产生数据行、不进入导出 schema
        values = {}
        for f in fields:
            key = str(f.get("key") or "").strip()
            if key:
                values[key] = await _extract_field(ctx, f, nid)
        ctx.set_loop_vars(values)
        ctx.log(f"记录循环变量：{values}", "info", nid)
        return
    if repeat:
        loc_all = _locator(ctx, repeat, use_nth=False)
        try:
            count = await loc_all.count()
        except Exception:
            count = 0
        if count <= 0:
            ctx.log(f"子表「{table}」：重复块未找到元素（{(repeat or {}).get('selector', '')}），跳过", "warn", nid)
            return
        max_items = int(repeat.get("max_items", 50) or 50)
        n = min(count, max(1, max_items))
        for i in range(n):
            if ctx.stop_event.is_set():
                raise StopRun()
            ctx.repeat_root = loc_all.nth(i)
            try:
                row = {}
                for f in fields:
                    key = str(f.get("key") or "").strip()
                    if key:
                        row[key] = await _extract_field(ctx, f, nid)
                ctx.add_sub_row(table, row)
            finally:
                ctx.repeat_root = None
        return
    values = {}
    for f in fields:
        key = str(f.get("key") or "").strip()
        if key:
            values[key] = await _extract_field(ctx, f, nid)
    ctx.add_main_values(table, values)


def match_filter(text: str, match: dict) -> bool:
    """判断筛选值是否命中 match 条件（op + value / values）。"""
    text = "" if text is None else str(text)
    match = match if isinstance(match, dict) else {}
    op = str(match.get("op") or "contains")
    value = str(match.get("value") or "")
    values = [str(v) for v in (match.get("values") or []) if str(v).strip()]
    if op == "contains":
        return bool(value) and value in text
    if op == "not_contains":
        return bool(value) and value not in text
    if op == "equals":
        return text.strip() == value.strip()
    if op == "contains_any":
        return any(v in text for v in values)
    if op == "contains_all":
        return bool(values) and all(v in text for v in values)
    if op in ("regex", "not_regex"):
        if not value:
            return False
        try:
            hit = re.search(value, text) is not None
        except re.error:
            hit = False
        return hit if op == "regex" else not hit
    return False


async def h_filter(interp, node):
    ctx = ctx_of(interp)
    nid = node.get("id", "")
    in_list = any(fr.get("kind") == "list" for fr in ctx.loop_stack)
    text = await _extract_field(ctx, node.get("source") or {}, nid)
    label = node.get("title") or "筛选"
    clip = text if len(text) <= 80 else text[:80] + "…"
    if match_filter(text, node.get("match") or {}):
        ctx.log(f"{label}：通过（{clip or '空值'}）", "info", nid)
        return
    if in_list:
        ctx.log(f"{label}：未通过，跳过本项（{clip or '空值'}）", "info", nid)
        raise SkipIteration()
    # 不在列表循环内（例如单独「测试选中」筛选节点）：只提示不跳过，避免中断
    ctx.log(f"{label}：未通过（当前不在列表循环内，不跳过）（{clip or '空值'}）", "warn", nid)


def ctx_of(interp):
    return interp.ctx


HANDLERS = {
    "open": h_open,
    "wait": h_wait,
    "click": h_click,
    "input": h_input,
    "scroll": h_scroll,
    "login": h_login,
    "loop_list": h_loop_list,
    "loop_page": h_loop_page,
    "extract": h_extract,
    "filter": h_filter,
    "back": h_back,
}

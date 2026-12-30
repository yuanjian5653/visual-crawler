"""编辑器会话 API 与 WebSocket（投屏帧 / 输入转发 / 探测 / 调试事件）。"""
from __future__ import annotations

import asyncio
import contextlib

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from .browser.manager import editor_manager, run_manager
from .browser.session import VIEWPORT_H, VIEWPORT_W

router = APIRouter(prefix="/api/editor", tags=["editor"])
ws_router = APIRouter(tags=["ws"])


class OpenIn(BaseModel):
    task_id: int | None = None
    url: str | None = None
    headed: bool | None = None
    attach_cdp: str | None = None
    attach_exclude: str | None = None
    attach_tab: str | None = None


class AttachTabIn(BaseModel):
    cdp_url: str
    exclude: str = ""
    tab_key: str = ""


class GotoIn(BaseModel):
    url: str


class ModeIn(BaseModel):
    mode: str


class PointIn(BaseModel):
    x: float
    y: float
    root: str | None = None
    frames: list[str] | None = None


class PreviewIn(BaseModel):
    selector: str = ""
    selector_type: str = "css"
    nth: int = 0
    root: str | None = ""
    scroll: bool = False
    clear: bool = False
    frames: list[str] | None = None


class SelectorCheckIn(BaseModel):
    checks: list[dict] = []


class SimilarIn(BaseModel):
    selector: str = ""
    selector_type: str = "css"
    root: str | None = ""
    frames: list[str] | None = None


class InpagePickIn(BaseModel):
    active: bool = False
    root: str | None = ""


class NavIn(BaseModel):
    selector: str
    dir: str
    root: str | None = ""
    frames: list[str] | None = None


class DebugIn(BaseModel):
    task_id: int
    node_id: str
    mode: str = "node"


class LoginSaveIn(BaseModel):
    task_id: int
    node_id: str | None = None


class HeadedIn(BaseModel):
    value: bool


def _get(sid: str):
    es = editor_manager.get(sid)
    if not es:
        raise HTTPException(404, "编辑器会话不存在或已关闭，请重新打开编辑器")
    return es


@router.post("/open")
async def api_editor_open(payload: OpenIn):
    try:
        es = await editor_manager.open(
            payload.task_id, payload.url, payload.headed,
            attach_cdp=payload.attach_cdp, attach_exclude=payload.attach_exclude,
            attach_tab=payload.attach_tab,
        )
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"打开编辑器会话失败：{str(exc).splitlines()[0][:300]}") from exc
    return {
        "session_id": es.sid, "task_id": es.task_id, "headed": es.headed,
        "url": es.session.page.url if es.session and es.session.page else "",
        "viewport": {"w": VIEWPORT_W, "h": VIEWPORT_H},
    }


@router.get("/{sid}/alive")
async def api_editor_alive(sid: str):
    """探测编辑器会话是否仍存活（自动重连用，避免 404 控制台报错）。"""
    es = editor_manager.get(sid)
    return {"exists": bool(es and not es.closed)}


@router.get("/{sid}")
async def api_editor_info(sid: str):
    es = _get(sid)
    return {
        "session_id": es.sid, "task_id": es.task_id, "mode": es.mode, "headed": es.headed,
        "url": es.session.page.url if es.session and es.session.page else "",
        "viewport": {"w": VIEWPORT_W, "h": VIEWPORT_H},
    }


@router.post("/{sid}/goto")
async def api_editor_goto(sid: str, payload: GotoIn):
    es = _get(sid)
    try:
        return await es.goto(payload.url)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"打开网页失败：{str(exc).splitlines()[0][:200]}") from exc


@router.post("/{sid}/reload")
async def api_editor_reload(sid: str):
    return await _get(sid).reload()


@router.post("/{sid}/back")
async def api_editor_back(sid: str):
    return await _get(sid).back()


@router.post("/{sid}/mode")
async def api_editor_mode(sid: str, payload: ModeIn):
    return await _get(sid).set_mode(payload.mode)


@router.post("/{sid}/probe")
async def api_editor_probe(sid: str, payload: PointIn):
    info = await _get(sid).probe(payload.x, payload.y, payload.root, payload.frames)
    return {"ok": info is not None, "info": info}


@router.post("/{sid}/pick")
async def api_editor_pick(sid: str, payload: PointIn):
    info = await _get(sid).probe(payload.x, payload.y, payload.root, payload.frames)
    return {"ok": info is not None, "info": info}


@router.post("/{sid}/preview")
async def api_editor_preview(sid: str, payload: PreviewIn):
    return await _get(sid).preview_selector(payload.model_dump())


@router.post("/{sid}/selector-check")
async def api_editor_selector_check(sid: str, payload: SelectorCheckIn):
    """批量检测选择器在当前页面/循环项/iframe 中的匹配数与样例值（编辑器选择器健康检查）。"""
    es = _get(sid)
    checks = payload.checks if isinstance(payload.checks, list) else []
    if len(checks) > 400:
        raise HTTPException(400, "一次最多检测 400 个选择器")
    results = await es.check_selectors(checks)
    url = ""
    try:
        url = es.session.page.url if es.session and es.session.page else ""
    except Exception:
        url = ""
    return {"ok": True, "results": results, "url": url}


@router.post("/{sid}/similar")
async def api_editor_similar(sid: str, payload: SimilarIn):
    """循环 / 重复块专用：把当前单元素选择器换成「匹配全部同类行/项」的选择器（无需手写通用选择器）。"""
    return await _get(sid).similar_selector(payload.model_dump())


@router.post("/{sid}/nav")
async def api_editor_nav(sid: str, payload: NavIn):
    d = payload.dir if payload.dir in ("parent", "child", "prev", "next") else "parent"
    info = await _get(sid).probe_nav(payload.selector, d, payload.root, payload.frames)
    return {"ok": info is not None, "info": info}


@router.post("/{sid}/inpage_pick")
async def api_editor_inpage_pick(sid: str, payload: InpagePickIn):
    return await _get(sid).set_inpage_pick(payload.active, payload.root or "")


@router.post("/{sid}/attach_tab")
async def api_editor_attach_tab(sid: str, payload: AttachTabIn):
    """桌面多标签：切到另一个内嵌标签页并让会话（预览/选点/调试）跟随。"""
    es = _get(sid)
    try:
        return await es.attach_tab(payload.cdp_url, payload.exclude, payload.tab_key)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"切换内嵌标签页失败：{str(exc).splitlines()[0][:200]}") from exc


@router.post("/{sid}/autodetect")
async def api_editor_autodetect(sid: str):
    es = _get(sid)
    try:
        return await es.autodetect()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"自动识别失败：{str(exc).splitlines()[0][:200]}") from exc


@router.post("/{sid}/debug")
async def api_editor_debug(sid: str, payload: DebugIn):
    es = _get(sid)
    try:
        return await es.debug_start(payload.task_id, payload.node_id, payload.mode)
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/{sid}/debug/stop")
async def api_editor_debug_stop(sid: str):
    await _get(sid).stop_debug()
    return {"ok": True}


@router.post("/{sid}/login/save")
async def api_editor_login_save(sid: str, payload: LoginSaveIn):
    es = _get(sid)
    try:
        return await es.save_login(payload.task_id, payload.node_id)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"保存登录会话失败：{str(exc).splitlines()[0][:200]}") from exc


@router.get("/{sid}/dom")
async def api_editor_dom(sid: str):
    return await _get(sid).dom_snapshot()


@router.post("/{sid}/headed")
async def api_editor_headed(sid: str, payload: HeadedIn):
    es = _get(sid)
    try:
        return await es.set_headed(payload.value)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(500, f"切换有头/无头失败：{str(exc).splitlines()[0][:200]}") from exc


@router.post("/{sid}/close")
async def api_editor_close(sid: str):
    es = editor_manager.get(sid)
    if es:
        # 先从注册表移除，再关闭（关闭浏览器可能耗时，期间前端重连应看到 404 并重建会话）
        editor_manager.sessions.pop(sid, None)
        await es.close()
    return {"ok": True}


# ---------------- WebSocket ----------------
async def _pump(ws: WebSocket, client: dict, send_events: bool = True):
    async def frames():
        while True:
            msg = await client["fq"].get()
            async with client["lock"]:
                await ws.send_json(msg)

    async def events():
        while True:
            msg = await client["eq"].get()
            async with client["lock"]:
                await ws.send_json(msg)

    tasks = [asyncio.create_task(frames())]
    if send_events:
        tasks.append(asyncio.create_task(events()))
    return tasks


@ws_router.websocket("/ws/editor/{sid}")
async def ws_editor(ws: WebSocket, sid: str):
    await ws.accept()
    es = editor_manager.get(sid)
    if not es:
        with contextlib.suppress(Exception):
            await ws.send_json({"t": "error", "message": "编辑器会话不存在"})
            await ws.close()
        return
    client = es.hub.add()
    client["ws"] = ws
    senders = await _pump(ws, client, send_events=True)
    try:
        with contextlib.suppress(Exception):
            await ws.send_json({
                "t": "hello", "mode": es.mode, "headed": es.headed,
                "w": VIEWPORT_W, "h": VIEWPORT_H,
                "url": es.session.page.url if es.session and es.session.page else "",
            })
        while True:
            msg = await ws.receive_json()
            if not isinstance(msg, dict):
                continue
            t = msg.get("t")
            if t == "in":
                await es.handle_input(msg)
            elif t in ("probe", "pick"):
                try:
                    x, y = float(msg.get("x", 0)), float(msg.get("y", 0))
                except Exception:
                    continue
                try:
                    info = await es.probe(x, y, msg.get("root") or None)
                except Exception:
                    info = None
                client["eq"].put_nowait({"t": t, "id": msg.get("id"), "info": info})
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        for tk in senders:
            tk.cancel()
        es.hub.remove(client)


@ws_router.websocket("/ws/runs/{run_id}")
async def ws_run(ws: WebSocket, run_id: int):
    await ws.accept()
    hub = run_manager.hub(run_id)
    client = hub.add()
    senders = await _pump(ws, client, send_events=True)
    try:
        while True:
            await ws.receive_text()
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        for tk in senders:
            tk.cancel()
        hub.remove(client)

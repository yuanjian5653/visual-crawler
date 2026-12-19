"""运行 / 日志 / 数据 / 导出 API。"""
from __future__ import annotations

import json
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from . import db
from .browser.manager import run_manager
from .export import export_csv, export_json, export_xlsx
from .flow import collect_schema, validate_flow

router = APIRouter(prefix="/api", tags=["runs"])


class RunIn(BaseModel):
    # 桌面外壳：正式运行复用内嵌 Chromium 标签页（不传则使用独立启动的浏览器）
    attach_cdp: str | None = None
    attach_tab: str | None = None
    attach_exclude: str | None = None


def _run_detail(run: dict) -> dict:
    run["schema"] = collect_schema(run.get("flow_snapshot") or {}, run.get("settings_snapshot") or {})
    ck_raw = run.get("checkpoint") or ""
    ck: dict = {}
    if isinstance(ck_raw, dict):
        ck = ck_raw
    elif isinstance(ck_raw, str) and ck_raw.strip():
        try:
            ck = json.loads(ck_raw)
        except Exception:
            ck = {}
    loops = ck.get("loops") if isinstance(ck, dict) else None
    resume_info = {"loops": loops or {}, "pages": int(ck.get("pages") or 0) if isinstance(ck, dict) else 0} if loops else {}
    run["resume_info"] = resume_info
    run["resumable"] = bool(resume_info) and run.get("status") in ("failed", "stopped")
    # 桌面外壳「观看运行画面」：记录本次运行是否复用内嵌 Chromium 标签页（及标签 key），
    # used=True 表示确实在内嵌页面里执行（前端可把该标签页画面显示到运行结果页旁）
    att = run.get("attach") or {}
    if isinstance(att, dict) and att.get("cdp_url"):
        run["live"] = {"tab": str(att.get("tab") or ""), "used": bool(att.get("used"))}
    else:
        run["live"] = None
    run.pop("attach", None)
    return run


@router.post("/tasks/{task_id}/runs")
async def api_create_run(task_id: int, payload: RunIn | None = None):
    task = db.get_task(task_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    flow, settings, errors = validate_flow(task["flow"], task["settings"])
    if errors:
        raise HTTPException(400, "流程校验失败：" + "；".join(errors[:6]))
    if not (flow.get("flow") or []):
        raise HTTPException(400, "流程为空，请先在编辑器中添加步骤")
    run = db.create_run(task_id, flow, settings)
    attach = None
    if payload is not None and (payload.attach_cdp or "").strip():
        attach = {
            "cdp_url": payload.attach_cdp.strip(),
            "tab": (payload.attach_tab or "").strip(),
            "exclude": (payload.attach_exclude or "").strip(),
        }
    if attach:
        # 持久化接入信息：运行执行时确认 used；断点续跑也会尝试复用同一内嵌标签页
        db.update_run(run["id"], attach=attach)
        run["attach"] = attach
    await run_manager.submit(run["id"], attach=attach)
    return run


@router.get("/runs")
def api_list_runs(task_id: int | None = None, limit: int = Query(100, ge=1, le=1000)):
    return db.list_runs(task_id=task_id, limit=limit)


@router.get("/runs/{run_id}")
def api_get_run(run_id: int):
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "运行记录不存在")
    return _run_detail(run)


@router.post("/runs/{run_id}/stop")
def api_stop_run(run_id: int):
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "运行记录不存在")
    run_manager.stop(run_id)
    return {"ok": True}


@router.post("/runs/{run_id}/resume")
async def api_resume_run(run_id: int):
    """断点续跑：复用原运行记录（已采数据保留），跳过已完成的循环迭代继续执行。"""
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "运行记录不存在")
    if run["status"] in ("queued", "running"):
        raise HTTPException(400, "任务正在运行中，无需继续")
    if run["status"] not in ("failed", "stopped"):
        raise HTTPException(400, "只有失败或已停止的运行才能继续运行")
    ck_raw = run.get("checkpoint") or ""
    ck: dict = {}
    if isinstance(ck_raw, str) and ck_raw.strip():
        try:
            ck = json.loads(ck_raw)
        except Exception:
            ck = {}
    if not (isinstance(ck, dict) and ck.get("loops")):
        raise HTTPException(400, "该运行没有可续跑的断点（只有包含列表/翻页循环且中途失败或停止的运行才支持继续）")
    db.update_run(run_id, status="queued", error="", finished_at=None)
    await run_manager.submit(run_id, resume=True)
    return {"ok": True, "run_id": run_id, "status": "queued"}


@router.get("/runs/{run_id}/logs")
def api_run_logs(run_id: int, after_id: int = 0, limit: int = Query(2000, ge=1, le=10000)):
    if not db.get_run(run_id):
        raise HTTPException(404, "运行记录不存在")
    return db.get_logs(run_id, after_id=after_id, limit=limit)


@router.get("/runs/{run_id}/items")
def api_run_items(run_id: int, table: str = "main", offset: int = 0, limit: int = Query(200, ge=1, le=2000)):
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "运行记录不存在")
    schema = collect_schema(run.get("flow_snapshot") or {}, run.get("settings_snapshot") or {})
    if table != "main":
        name = table.split(":", 1)[1] if table.startswith("sub:") else table
        if name not in (schema.get("subtables") or {}):
            raise HTTPException(400, f"未知子表：{name}")
        table = "sub:" + name
    rows = db.get_items_page(run_id, table=table, offset=offset, limit=limit)
    return {"table": table, "offset": offset, "limit": limit, "total": db.count_items(run_id, table=table), "schema": schema, "rows": rows}


@router.get("/runs/{run_id}/export")
def api_export(run_id: int, fmt: str = "csv"):
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "运行记录不存在")
    schema = collect_schema(run.get("flow_snapshot") or {}, run.get("settings_snapshot") or {})
    if fmt == "csv":
        data = export_csv(run, schema)
        media, ext = "text/csv; charset=utf-8", "csv"
    elif fmt == "xlsx":
        data = export_xlsx(run, schema)
        media, ext = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"
    elif fmt == "json":
        data = export_json(run, schema)
        media, ext = "application/json; charset=utf-8", "json"
    else:
        raise HTTPException(400, "不支持的导出格式，支持 csv / xlsx / json")
    return Response(
        content=data,
        media_type=media,
        headers={"Content-Disposition": f'attachment; filename="run_{run_id}.{ext}"'},
    )


@router.get("/runs/{run_id}/shots/{shot_id}")
def api_run_shot(run_id: int, shot_id: int):
    shot = db.get_shot(shot_id)
    if not shot or shot["run_id"] != run_id:
        raise HTTPException(404, "截图不存在")
    p = Path(shot["path"])
    if not p.exists():
        raise HTTPException(404, "截图文件不存在")
    return FileResponse(str(p), media_type="image/png")

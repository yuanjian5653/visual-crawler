"""任务与模板相关 REST API。"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import db
from .flow import new_node_id, normalize_settings, validate_task_payload

router = APIRouter(prefix="/api", tags=["tasks"])


class TaskCreate(BaseModel):
    name: str
    description: str = ""
    flow: dict | None = None
    settings: dict | None = None
    start_url: str | None = None


class TaskUpdate(BaseModel):
    name: str
    description: str = ""
    flow: dict
    settings: dict | None = None


def _summary(t: dict) -> dict:
    return {
        "id": t["id"], "name": t["name"], "description": t.get("description", ""),
        "node_count": t.get("node_count", 0), "created_at": t.get("created_at"),
        "updated_at": t.get("updated_at"), "last_run_id": t.get("last_run_id"),
        "last_run_status": t.get("last_run_status"), "last_run_finished_at": t.get("last_run_finished_at"),
        "last_run_started_at": t.get("last_run_started_at"), "total_rows": t.get("total_rows", 0),
    }


@router.get("/tasks")
def api_list_tasks():
    return [_summary(t) for t in db.list_tasks()]


@router.post("/tasks")
def api_create_task(payload: TaskCreate):
    name = (payload.name or "").strip()
    if not name:
        raise HTTPException(400, "任务名称不能为空")
    flow = payload.flow
    if flow is None:
        nodes = []
        if payload.start_url and payload.start_url.strip():
            nodes.append({
                "id": new_node_id("n"), "type": "open", "title": "打开网页",
                "url": payload.start_url.strip(), "wait_until": "domcontentloaded",
                "timeout_ms": 15000, "wait_after_ms": 500,
            })
        flow = {"version": 1, "flow": nodes}
    flow, settings, errors = validate_task_payload(flow, payload.settings or {})
    if errors:
        raise HTTPException(400, "；".join(errors))
    t = db.create_task(name, payload.description or "", flow, settings)
    return t


@router.get("/tasks/{task_id}")
def api_get_task(task_id: int):
    t = db.get_task(task_id)
    if not t:
        raise HTTPException(404, "任务不存在")
    t["session"] = db.get_session_meta(task_id)
    t["subtable_meta"] = {k: v for k, v in (t["settings"].get("subtables") or {}).items()}
    return t


@router.put("/tasks/{task_id}")
def api_update_task(task_id: int, payload: TaskUpdate):
    if not db.get_task(task_id):
        raise HTTPException(404, "任务不存在")
    name = (payload.name or "").strip()
    if not name:
        raise HTTPException(400, "任务名称不能为空")
    flow, settings, errors = validate_task_payload(payload.flow, payload.settings or {})
    if errors:
        raise HTTPException(400, "；".join(errors[:8]))
    t = db.update_task(task_id, name, payload.description or "", flow, settings)
    return t


@router.delete("/tasks/{task_id}")
def api_delete_task(task_id: int):
    if not db.get_task(task_id):
        raise HTTPException(404, "任务不存在")
    db.delete_task(task_id)
    return {"ok": True}


@router.post("/tasks/{task_id}/duplicate")
def api_duplicate_task(task_id: int):
    if not db.get_task(task_id):
        raise HTTPException(404, "任务不存在")
    t = db.duplicate_task(task_id)
    return t


@router.get("/tasks/{task_id}/session")
def api_get_task_session(task_id: int):
    if not db.get_task(task_id):
        raise HTTPException(404, "任务不存在")
    return db.get_session_meta(task_id) or {}


@router.delete("/tasks/{task_id}/session")
def api_delete_task_session(task_id: int):
    db.delete_session(task_id)
    return {"ok": True}

"""任务与模板相关 REST API。"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import db
from .data_model import default_model, normalize_model, task_effective_model
from .flow import collect_schema, new_node_id, validate_task_payload

router = APIRouter(prefix="/api", tags=["tasks"])


class TaskCreate(BaseModel):
    name: str
    description: str = ""
    flow: dict | None = None
    settings: dict | None = None
    model: dict | None = None
    start_url: str | None = None
    folder: str = ""
    tags: list[str] = []


class TaskUpdate(BaseModel):
    name: str
    description: str = ""
    flow: dict
    settings: dict | None = None
    model: dict | None = None
    folder: str | None = None
    tags: list[str] | None = None


def _clean_tags(tags: list | None) -> list[str]:
    out: list[str] = []
    for x in tags or []:
        v = str(x).strip()
        if v and v not in out:
            out.append(v)
    return out[:20]


class ModelNormalizeIn(BaseModel):
    flow: dict | None = None
    settings: dict | None = None
    model: dict | None = None


def _summary(t: dict) -> dict:
    return {
        "id": t["id"], "name": t["name"], "description": t.get("description", ""),
        "folder": t.get("folder") or "", "tags": t.get("tags") or [],
        "node_count": t.get("node_count", 0), "created_at": t.get("created_at"),
        "updated_at": t.get("updated_at"), "last_run_id": t.get("last_run_id"),
        "last_run_status": t.get("last_run_status"), "last_run_finished_at": t.get("last_run_finished_at"),
        "last_run_started_at": t.get("last_run_started_at"), "total_rows": t.get("total_rows", 0),
    }


def _task_detail(t: dict) -> dict:
    base = collect_schema(t.get("flow") or {}, t.get("settings") or {})
    model, errors = task_effective_model(t, base)
    t["base_schema"] = base
    t["model"] = model
    t["model_errors"] = errors
    t["session"] = db.get_session_meta(t["id"])
    t["subtable_meta"] = {k: v for k, v in ((t.get("settings") or {}).get("subtables") or {}).items()}
    # 最近一次运行的节点耗时/失败统计（编辑器属性面板显示）
    runs = db.list_runs(t["id"], limit=1)
    last = runs[0] if runs else None
    if last:
        t["last_run"] = {
            "id": last.get("id"), "status": last.get("status"),
            "started_at": last.get("started_at"), "finished_at": last.get("finished_at"),
        }
        nodes = (last.get("stats") or {}).get("nodes") or {}
        t["node_stats"] = nodes if isinstance(nodes, dict) else {}
    else:
        t["last_run"] = None
        t["node_stats"] = {}
    return t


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
    model = None
    if payload.model is not None:
        base = collect_schema(flow, settings)
        model, merrors = normalize_model(payload.model, base, strict=True)
        if merrors:
            raise HTTPException(400, "；".join(merrors[:8]))
    t = db.create_task(name, payload.description or "", flow, settings, model,
                       folder=str(payload.folder or "").strip(), tags=_clean_tags(payload.tags))
    return _task_detail(t)


@router.get("/tasks/{task_id}")
def api_get_task(task_id: int):
    t = db.get_task(task_id)
    if not t:
        raise HTTPException(404, "任务不存在")
    return _task_detail(t)


@router.put("/tasks/{task_id}")
def api_update_task(task_id: int, payload: TaskUpdate):
    existing = db.get_task(task_id)
    if not existing:
        raise HTTPException(404, "任务不存在")
    name = (payload.name or "").strip()
    if not name:
        raise HTTPException(400, "任务名称不能为空")
    flow, settings, errors = validate_task_payload(payload.flow, payload.settings or {})
    if errors:
        raise HTTPException(400, "；".join(errors[:8]))
    base = collect_schema(flow, settings)
    model_to_save = None
    if payload.model is not None:
        model, merrors = normalize_model(payload.model, base, strict=True)
        if merrors:
            raise HTTPException(400, "；".join(merrors[:6]))
        model_to_save = model
    elif existing.get("model"):
        # 只改了流程/设置：自动同步已有数据模型（新增字段回原表、移除失效字段/关系）
        model, merrors = normalize_model(existing["model"], base, strict=False)
        if merrors:
            raise HTTPException(400, "；".join(merrors[:6]))
        model_to_save = model
    t = db.update_task(task_id, name, payload.description or "", flow, settings, model_to_save,
                       folder=payload.folder, tags=None if payload.tags is None else _clean_tags(payload.tags))
    return _task_detail(t)


@router.post("/model/normalize")
def api_model_normalize(payload: ModelNormalizeIn):
    """编辑器实时同步：用当前流程字段规范化模型（新增字段回原表、移除已删除字段/失效连接）。"""
    flow = payload.flow if isinstance(payload.flow, dict) else {"version": 1, "flow": []}
    settings = payload.settings if isinstance(payload.settings, dict) else {}
    base = collect_schema(flow, settings)
    raw = payload.model
    if not isinstance(raw, dict) or not raw.get("tables"):
        return {"model": default_model(base), "base_schema": base, "errors": []}
    model, errors = normalize_model(raw, base, strict=False)
    return {"model": model, "base_schema": base, "errors": errors}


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

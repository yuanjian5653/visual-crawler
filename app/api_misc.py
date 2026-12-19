"""模板 / 健康检查 / 总览。"""
from __future__ import annotations

import importlib.util
from pathlib import Path

from fastapi import APIRouter, HTTPException

from . import db, templates
from .flow import normalize_settings

router = APIRouter(prefix="/api", tags=["misc"])


@router.get("/templates")
def api_templates():
    out = []
    for t in templates.list_templates():
        out.append({k: t[k] for k in ("key", "name", "platform", "description", "available", "skeleton", "node_count")})
    return out


@router.post("/templates/{key}/use")
def api_use_template(key: str):
    t = templates.get_template(key)
    if not t:
        raise HTTPException(404, "模板不存在")
    if not t.get("available", True):
        raise HTTPException(400, "该模板暂不可用")
    task = db.create_task(t["name"], t.get("description", ""), t["flow"], normalize_settings(t.get("settings")))
    return task


@router.get("/health")
def api_health():
    return {
        "ok": True,
        "db": str(db.DB_PATH),
        "playwright": importlib.util.find_spec("playwright") is not None,
    }


@router.get("/overview")
def api_overview():
    return db.overview()

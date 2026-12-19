"""FastAPI 入口：REST API + 静态前端。"""

from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import db, picker, runner, templates
from .collectors import PLATFORM_LABELS

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"

app = FastAPI(title="网店数据采集器", version="1.0.0")


@app.on_event("startup")
def _startup() -> None:
    db.init_db()


# ---------------- 基础 ----------------
@app.get("/api/stats")
def api_stats():
    return db.stats()


@app.get("/api/platforms")
def api_platforms():
    return PLATFORM_LABELS


@app.get("/api/templates")
def api_templates():
    return templates.list_templates()


# ---------------- 任务 ----------------
class TaskIn(BaseModel):
    name: str
    platform: str = "xiaomi"
    type: str = "custom"
    config: dict = {}


@app.get("/api/tasks")
def api_tasks():
    return db.list_tasks()


@app.get("/api/tasks/{task_id}")
def api_task(task_id: int):
    task = db.get_task(task_id)
    if not task:
        raise HTTPException(404, "任务不存在")
    return task


@app.post("/api/tasks")
def api_create_task(payload: TaskIn):
    if not payload.name.strip():
        raise HTTPException(400, "名称不能为空")
    tid = db.create_task(payload.name.strip(), payload.platform, payload.type, payload.config)
    return db.get_task(tid)


@app.put("/api/tasks/{task_id}")
def api_update_task(task_id: int, payload: TaskIn):
    if not db.get_task(task_id):
        raise HTTPException(404, "任务不存在")
    db.update_task(task_id, payload.name.strip(), payload.platform, payload.type, payload.config)
    return db.get_task(task_id)


@app.delete("/api/tasks/{task_id}")
def api_delete_task(task_id: int):
    if not db.get_task(task_id):
        raise HTTPException(404, "任务不存在")
    db.delete_task(task_id)
    return {"ok": True}


@app.post("/api/tasks/from-template/{key}")
def api_task_from_template(key: str):
    tpl = templates.get_template(key)
    if not tpl:
        raise HTTPException(404, "模板不存在")
    if not tpl.get("available"):
        raise HTTPException(400, f"模板「{tpl['name']}」暂未适配，仅作占位")
    tid = db.create_task(tpl["name"], tpl["platform"], "template", tpl["config"])
    return db.get_task(tid)


@app.post("/api/tasks/{task_id}/run")
def api_run_task(task_id: int):
    if not db.get_task(task_id):
        raise HTTPException(404, "任务不存在")
    run_id = db.create_run(task_id)
    runner.get_manager().submit(run_id)
    return db.get_run(run_id)


# ---------------- 运行 ----------------
@app.get("/api/runs")
def api_runs(limit: int = Query(100, ge=1, le=1000)):
    return db.list_runs(limit)


@app.get("/api/runs/{run_id}")
def api_run(run_id: int):
    r = db.get_run(run_id)
    if not r:
        raise HTTPException(404, "运行记录不存在")
    return r


@app.post("/api/runs/{run_id}/stop")
def api_stop_run(run_id: int):
    if not db.get_run(run_id):
        raise HTTPException(404, "运行记录不存在")
    runner.get_manager().stop(run_id)
    return {"ok": True}


@app.get("/api/runs/{run_id}/logs")
def api_run_logs(run_id: int, after_id: int = 0):
    if not db.get_run(run_id):
        raise HTTPException(404, "运行记录不存在")
    return db.get_logs(run_id, after_id=after_id)


@app.get("/api/runs/{run_id}/items")
def api_run_items(run_id: int):
    return {"products": db.get_products(run_id=run_id), "comments": db.get_comments(run_id=run_id)}


@app.get("/api/items")
def api_items(run_id: int | None = None, task_id: int | None = None):
    return {"products": db.get_products(run_id=run_id, task_id=task_id), "comments": db.get_comments(run_id=run_id, task_id=task_id)}


@app.get("/api/runs/{run_id}/export")
def api_export(run_id: int, fmt: str = "csv"):
    if not db.get_run(run_id):
        raise HTTPException(404, "运行记录不存在")
    if fmt == "csv":
        data = runner.export_csv(run_id)
        media = "text/csv; charset=utf-8"
        ext = "csv"
    elif fmt == "xlsx":
        data = runner.export_xlsx(run_id)
        media = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        ext = "xlsx"
    elif fmt == "json":
        import json as _json

        data = _json.dumps(db.get_products(run_id=run_id), ensure_ascii=False, indent=2).encode("utf-8")
        media = "application/json; charset=utf-8"
        ext = "json"
    else:
        raise HTTPException(400, "不支持的格式，支持 csv / xlsx / json")
    filename = f"run_{run_id}.{ext}"
    return Response(
        content=data,
        media_type=media,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------- 选点 ----------------
class PickerIn(BaseModel):
    url: str
    wait_ms: int = 0
    timeout_s: int = 300
    browser: str = "auto"


@app.post("/api/picker/start")
def api_picker_start(payload: PickerIn):
    if not payload.url.startswith(("http://", "https://")):
        raise HTTPException(400, "URL 必须以 http(s):// 开头")
    res = picker.start(payload.url, payload.wait_ms, payload.timeout_s, payload.browser)
    if not res.get("ok"):
        raise HTTPException(409, res.get("error", "启动失败"))
    return res


@app.get("/api/picker/status")
def api_picker_status():
    return picker.get_status()


@app.post("/api/picker/stop")
def api_picker_stop():
    picker.stop()
    return {"ok": True}


# ---------------- 静态前端 ----------------
web_dir = WEB_DIR
if web_dir.exists():
    app.mount("/static", StaticFiles(directory=str(web_dir)), name="static")


@app.get("/")
def index():
    return FileResponse(str(WEB_DIR / "index.html"))


@app.get("/favicon.ico")
def favicon():
    return Response(status_code=204)

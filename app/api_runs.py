"""运行 / 日志 / 数据 / 导出 / 宽表导出 API。"""
from __future__ import annotations

import copy
import json
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from . import data_model as dm
from . import db
from .browser.manager import run_manager
from .export import (
    export_csv,
    export_json,
    export_wide_csv,
    export_wide_json,
    export_wide_xlsx,
    export_xlsx,
)
from .flow import collect_schema, validate_flow
from .layout import (
    base_schema_to_layout,
    effective_schema,
    layout_to_schema,
    normalize_layout,
    resolve_main_rows,
    resolve_sub_rows,
    run_base_schema,
    run_effective_layout,
)

router = APIRouter(prefix="/api", tags=["runs"])


class RunIn(BaseModel):
    # 桌面外壳：正式运行复用内嵌 Chromium 标签页（不传则使用独立启动的浏览器）
    attach_cdp: str | None = None
    attach_tab: str | None = None
    attach_exclude: str | None = None


class LayoutIn(BaseModel):
    layout: dict | None = None


class BoardIn(BaseModel):
    # 运行页「数据结构」画布的卡片位置：{positions: {table_id: {x, y}}}
    positions: dict | None = None


class WideExportIn(BaseModel):
    mode: str = "detail"          # detail | aggregate
    fmt: str = "xlsx"             # csv | xlsx | json
    main_fields: list[str] | None = None
    targets: list[dict] | None = None


def _model_bundle(run: dict):
    """返回 (base_schema, model, runner)；旧运行（无 model_snapshot）返回 None。"""
    snap = run.get("model_snapshot")
    if isinstance(snap, str) and snap.strip():
        try:
            snap = json.loads(snap)
        except Exception:
            snap = None
    if not isinstance(snap, dict) or not snap.get("tables"):
        return None
    base = collect_schema(run.get("flow_snapshot") or {}, run.get("settings_snapshot") or {})
    model, _errs = dm.normalize_model(snap, base, strict=False)
    runner = dm.ModelRunner(run["id"], model, base)
    return base, model, runner


def _run_detail(run: dict) -> dict:
    base = collect_schema(run.get("flow_snapshot") or {}, run.get("settings_snapshot") or {})
    bundle = _model_bundle(run)
    if bundle is not None:
        _b, model, runner = bundle
        schema = dm.model_to_schema(model, base)
        checks = runner.relation_checks()
        run["schema"] = schema
        run["base_schema"] = base
        run["model"] = model
        run["model_active"] = True
        run["table_counts"] = {t["id"]: runner.count_rows(t["id"]) for t in model.get("tables") or []}
        run["relation_checks"] = checks
        run["wide_possible"] = bool(checks and all(c["ok"] for c in checks) and runner.connected_targets()) or (not checks and bool(runner.connected_targets()))
        run["layout"] = None
        run["layout_custom"] = False
    else:
        # 历史运行（无模型快照）：保持旧的按运行字段布局/schema 逻辑
        layout, custom = run_effective_layout(run, base)
        run["schema"] = layout_to_schema(layout, base) if custom else base
        run["base_schema"] = base
        run["model"] = None
        run["model_active"] = False
        run["relation_checks"] = []
        run["wide_possible"] = False
        run["layout"] = layout
        run["layout_custom"] = custom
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
    # 桌面外壳「观看运行画面」
    att = run.get("attach") or {}
    if isinstance(att, dict) and att.get("cdp_url"):
        run["live"] = {"tab": str(att.get("tab") or ""), "used": bool(att.get("used"))}
    else:
        run["live"] = None
    run.pop("attach", None)
    if not isinstance(run.get("board"), dict):
        run["board"] = {}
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
    base = collect_schema(flow, settings)
    model, _merrs = dm.task_effective_model(task, base)
    run = db.create_run(task_id, flow, settings, model=model)
    attach = None
    if payload is not None and (payload.attach_cdp or "").strip():
        attach = {
            "cdp_url": payload.attach_cdp.strip(),
            "tab": (payload.attach_tab or "").strip(),
            "exclude": (payload.attach_exclude or "").strip(),
        }
    if attach:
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


@router.put("/runs/{run_id}/layout")
def api_save_run_layout(run_id: int, payload: LayoutIn):
    """历史运行（无数据模型快照）的按运行字段布局：保存/重置。新运行已统一使用任务数据模型。"""
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "运行记录不存在")
    if _model_bundle(run) is not None:
        raise HTTPException(400, "该运行已使用任务数据模型快照，请到任务编辑器的「数据模型」中修改字段布局")
    base = run_base_schema(run)
    if payload.layout is None:
        db.update_run(run_id, layout="")
        layout = base_schema_to_layout(base)
        schema = base
        custom = False
    else:
        layout = normalize_layout(payload.layout, base)
        db.update_run(run_id, layout=json.dumps(layout, ensure_ascii=False))
        schema = layout_to_schema(layout, base)
        custom = True
    return {"ok": True, "layout": layout, "layout_custom": custom, "schema": schema}


@router.put("/runs/{run_id}/board")
def api_save_run_board(run_id: int, payload: BoardIn):
    """保存运行页数据结构的画布布局（各表卡片位置）。仅影响展示，不改变数据与模型关系。"""
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "运行记录不存在")
    raw = payload.positions if isinstance(payload.positions, dict) else {}
    positions: dict[str, dict] = {}
    for tid, pos in raw.items():
        if not isinstance(tid, str) or not tid or len(tid) > 120 or not isinstance(pos, dict):
            continue
        try:
            x = int(round(float(pos.get("x", 0))))
            y = int(round(float(pos.get("y", 0))))
        except (TypeError, ValueError):
            continue
        positions[tid] = {"x": max(0, min(8000, x)), "y": max(0, min(8000, y))}
    board = {"positions": positions}
    db.update_run(run_id, board=board)
    return {"ok": True, "board": board}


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
    bundle = _model_bundle(run)
    if bundle is not None:
        base, model, runner = bundle
        schema = dm.model_to_schema(model, base)
        if table != "main":
            if table not in (runner.tables or {}):
                raise HTTPException(400, f"未知表：{table}")
            total, rows = runner.rows_page(table, offset=offset, limit=limit)
        else:
            total, rows = runner.rows_page("main", offset=offset, limit=limit)
        return {"table": table, "offset": offset, "limit": limit, "total": total, "schema": schema, "rows": rows}
    schema = effective_schema(run)
    if table != "main":
        name = table.split(":", 1)[1] if table.startswith("sub:") else table
        if name not in (schema.get("subtables") or {}):
            raise HTTPException(400, f"未知子表：{name}")
        table = "sub:" + name
        rows = resolve_sub_rows(run_id, name, schema, offset=offset, limit=limit)
    else:
        rows = resolve_main_rows(run_id, schema, offset=offset, limit=limit)
    return {"table": table, "offset": offset, "limit": limit, "total": db.count_items(run_id, table=table), "schema": schema, "rows": rows}


def _model_wide_context(run_id: int):
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "运行记录不存在")
    bundle = _model_bundle(run)
    if bundle is None:
        raise HTTPException(400, "该运行没有数据模型快照（仅使用任务数据模型的新运行支持宽表导出）")
    base, model, runner = bundle
    return run, base, model, runner


@router.get("/runs/{run_id}/wide/options")
def api_wide_options(run_id: int):
    run, base, model, runner = _model_wide_context(run_id)
    checks = runner.relation_checks()
    schema = dm.model_to_schema(model, base)
    main_t = next((t for t in schema["tables"] if t["id"] == "main"), {"id": "main", "name": "主表", "columns": []})
    targets = runner.connected_targets()
    valid = all(c["ok"] for c in checks)
    return {
        "model_active": True,
        "valid": valid,
        "checks": checks,
        "main": {"id": "main", "name": main_t["name"], "columns": main_t["columns"]},
        "tables": targets,
        "agg_ops": [{"value": k, "label": v} for k, v in dm.AGG_LABELS.items()],
        "formats": ["xlsx", "csv", "json"],
        "excel_auto_wide": bool(valid and targets),
    }


def _spreadsheet_response(data: bytes, fmt: str, name: str) -> Response:
    if fmt == "csv":
        media, ext = "text/csv; charset=utf-8", "csv"
    elif fmt == "json":
        media, ext = "application/json; charset=utf-8", "json"
    else:
        media, ext = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"
    return Response(content=data, media_type=media, headers={"Content-Disposition": f'attachment; filename="{name}.{ext}"'})


@router.post("/runs/{run_id}/wide/export")
def api_wide_export(run_id: int, payload: WideExportIn):
    run, base, model, runner = _model_wide_context(run_id)
    mode = (payload.mode or "detail").strip().lower()
    fmt = (payload.fmt or "xlsx").strip().lower()
    if mode not in ("detail", "aggregate"):
        raise HTTPException(400, "mode 只能是 detail / aggregate")
    if fmt not in ("csv", "xlsx", "json"):
        raise HTTPException(400, "不支持的导出格式，支持 csv / xlsx / json")
    checks = runner.relation_checks()
    bad = [c for c in checks if not c["ok"]]
    if bad:
        raise HTTPException(400, "1 端字段不唯一，宽表导出已禁用：" + "；".join(c["message"] for c in bad[:3]))
    connected = {t["id"] for t in runner.connected_targets()}
    if payload.targets is not None:
        for tg in payload.targets:
            if isinstance(tg, dict) and tg.get("table") and tg["table"] not in connected:
                raise HTTPException(400, f"目标表未与主表建立连接：{tg['table']}")
    if mode == "detail":
        wide = dm.build_detail_wide(runner, model, payload.main_fields, payload.targets)
        title = "明细宽表"
    else:
        wide = dm.build_aggregate_wide(runner, model, payload.main_fields, payload.targets)
        title = "聚合宽表"
    if fmt == "csv":
        data = export_wide_csv(wide)
    elif fmt == "json":
        data = export_wide_json(wide)
    else:
        data = export_wide_xlsx(wide, title)
    resp = _spreadsheet_response(data, fmt, f"wide_{run_id}_{mode}")
    return resp


@router.get("/runs/{run_id}/export")
def api_export(run_id: int, fmt: str = "csv"):
    run = db.get_run(run_id)
    if not run:
        raise HTTPException(404, "运行记录不存在")
    if fmt not in ("csv", "xlsx", "json"):
        raise HTTPException(400, "不支持的导出格式，支持 csv / xlsx / json")
    bundle = _model_bundle(run)
    if bundle is not None:
        base, model, runner = bundle
        schema = dm.model_to_schema(model, base)
        main_res = lambda sch: runner.rows_public("main")  # noqa: E731
        # 子表导出附带关联外键列（关系 N 端 / 外键侧）：主表导出（CSV）不涉及
        schema_exp = copy.deepcopy(schema)
        for tid, st in (schema_exp.get("subtables") or {}).items():
            for c in runner.relation_fk_columns(tid):
                st["columns"].append({"key": c["key"], "name": c["name"], "mode": "text"})

        def sub_res(key, sch):
            rows = runner.rows_public(key)
            vals = runner.fk_values_for_rows(key)
            for r in rows:
                r["data"].update(vals.get(r["seq"], {}))
            return rows

        main_title = next((t["name"] for t in model["tables"] if t["id"] == "main"), "主表")
        if fmt == "csv":
            data = export_csv(run, schema, main_resolver=main_res)
        elif fmt == "json":
            data = export_json(run, schema_exp, main_resolver=main_res, sub_resolver=sub_res)
        else:
            extra = []
            checks = runner.relation_checks()
            if all(c["ok"] for c in checks):
                specs = dm.default_wide_specs(model, runner)
                if specs:
                    mf, tg = specs
                    dw = dm.build_detail_wide(runner, model, mf, tg)
                    aw = dm.build_aggregate_wide(runner, model, mf, tg)
                    extra = [
                        {"title": "明细宽表", "columns": dw["columns"], "rows": dw["rows"]},
                        {"title": "聚合宽表", "columns": aw["columns"], "rows": aw["rows"]},
                    ]
            data = export_xlsx(run, schema_exp, main_resolver=main_res, sub_resolver=sub_res, extra_sheets=extra, main_title=main_title)
        return _spreadsheet_response(data, fmt, f"run_{run_id}")
    schema = effective_schema(run)
    if fmt == "csv":
        data = export_csv(run, schema)
    elif fmt == "xlsx":
        data = export_xlsx(run, schema)
    else:
        data = export_json(run, schema)
    return _spreadsheet_response(data, fmt, f"run_{run_id}")


@router.get("/runs/{run_id}/shots/{shot_id}")
def api_run_shot(run_id: int, shot_id: int):
    shot = db.get_shot(shot_id)
    if not shot or shot["run_id"] != run_id:
        raise HTTPException(404, "截图不存在")
    p = Path(shot["path"])
    if not p.exists():
        raise HTTPException(404, "截图文件不存在")
    return FileResponse(str(p), media_type="image/png")

"""FastAPI 入口：装配路由 / 静态前端 / 生命周期。"""
from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from . import db
from .api_editor import router as editor_router
from .api_editor import ws_router
from .api_misc import router as misc_router
from .api_runs import router as runs_router
from .api_tasks import router as tasks_router
from .env_setup import use_project_temp
from .runtime_paths import resource_root

ROOT = resource_root()
WEB_DIR = ROOT / "web"


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    # 上次进程异常退出/被杀时遗留的「排队中/运行中」运行会永远卡住：启动时统一标记失败（断点保留，可续跑）
    try:
        db.reconcile_orphan_runs()
    except Exception:
        pass
    use_project_temp(ROOT)
    from .browser.manager import run_manager

    run_manager.ensure_worker()
    yield
    from .browser.manager import editor_manager

    try:
        await editor_manager.close_all()
    except Exception:
        pass


app = FastAPI(title="织数 DataLoom", version="2.0.0", lifespan=lifespan)


@app.middleware("http")
async def _no_store_frontend(request, call_next):
    """前端静态资源禁止强缓存：代码更新后普通刷新即可生效，避免新旧模块混用。"""
    response = await call_next(request)
    path = request.url.path
    if path == "/" or path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, max-age=0"
    return response


app.include_router(tasks_router)
app.include_router(runs_router)
app.include_router(editor_router)
app.include_router(misc_router)
app.include_router(ws_router)

if WEB_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(WEB_DIR)), name="static")

# 媒体采集文件（图片/视频/音频）：<数据目录>/media，供数据预览缩略图与浏览器访问
try:
    from .media import media_root

    app.mount("/media", StaticFiles(directory=str(media_root()), check_dir=False), name="media")
except Exception:  # 媒体目录不可创建时不影响主服务
    pass


@app.get("/")
def index():
    return FileResponse(str(WEB_DIR / "index.html"))


@app.get("/favicon.ico")
def favicon():
    return Response(status_code=204)

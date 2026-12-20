# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller 打包配置：把 FastAPI 后端 + Playwright 驱动 + 前端静态资源打成独立目录。

用法：python -m PyInstaller --noconfirm --clean scripts/wb_backend.spec
输出：build_backend/wb-backend/wb-backend.exe（onedir，启动快、可被 Electron 作为 extraResources 打包）
"""
from pathlib import Path
from PyInstaller.utils.hooks import collect_all, collect_submodules

ROOT = Path(SPECPATH).resolve().parent  # SPECPATH = scripts/，上一级为项目根目录


def collect_assets(src_dir: Path, dest: str, suffixes: tuple[str, ...]):
    out = []
    for p in sorted(src_dir.rglob("*")):
        if p.is_file() and p.suffix.lower() in suffixes and "__pycache__" not in p.parts:
            rel_parent = p.relative_to(src_dir).parent
            target = str(Path(dest) / rel_parent) if str(rel_parent) != "." else dest
            out.append((str(p), target))
    return out


datas = []
binaries = []
hiddenimports = []

# 关键第三方包完整收集（Playwright 的 Node 驱动 / CLI、FastAPI/Uvicorn 动态导入的子模块等）
for pkg in ("playwright", "fastapi", "uvicorn", "starlette", "pydantic", "openpyxl"):
    try:
        d, b, h = collect_all(pkg)
        datas += d
        binaries += b
        hiddenimports += h
    except Exception as exc:  # pragma: no cover - 缺包时让构建后运行期暴露
        print(f"[spec] collect_all({pkg}) skipped: {exc}")

hiddenimports += collect_submodules("app")
hiddenimports += collect_submodules("uvicorn")
hiddenimports += [
    "greenlet", "pyee", "websockets", "httpx", "httpcore", "anyio", "sniffio",
    "multipart", "python_multipart", "sqlite3", "json", "asyncio", "ssl",
]

# 前端静态资源、内置模板、自动识别词典、页面内探测脚本（运行时 read_text 读取）
datas += collect_assets(ROOT / "web", "web", (".html", ".css", ".js", ".svg", ".png", ".ico", ".json", ".woff2"))
datas += collect_assets(ROOT / "app" / "templates", "app/templates", (".json",))
datas += collect_assets(ROOT / "app" / "browser", "app/browser", (".js",))
dict_file = ROOT / "data" / "pagination_dict.json"
if dict_file.exists():
    datas.append((str(dict_file), "data"))

a = Analysis(
    [str(ROOT / "run.py")],
    pathex=[str(ROOT)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter", "matplotlib", "numpy", "pandas", "PIL", "pytest", "IPython", "notebook"],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="wb-backend",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="wb-backend",
)

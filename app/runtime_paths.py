"""运行期路径：统一区分只读资源目录（打包后为 PyInstaller _MEIPASS）与可写数据目录。

打包版由 Electron 传入 APP_DATA_DIR / APP_DB_PATH / APP_TMP_DIR（指向 %APPDATA%\\VisualCrawlerDesktop\\data），
单独运行 PyInstaller 后端时自动回退到 %LOCALAPPDATA%\\VisualCrawlerDesktop\\data。
开发环境保持原有项目目录结构（data/app.db、.tmp/）。
"""
from __future__ import annotations

import os
import sys
from pathlib import Path


def is_frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def resource_root() -> Path:
    """只读资源根目录：requirements 打包后的 _MEIPASS，开发环境为项目根目录。"""
    if is_frozen():
        return Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
    return Path(__file__).resolve().parent.parent


def data_dir() -> Path:
    """可写数据目录：APP_DATA_DIR >（打包）%LOCALAPPDATA%\\VisualCrawlerDesktop\\data > 项目 data/。"""
    env = os.environ.get("APP_DATA_DIR")
    if env:
        return Path(env)
    if is_frozen():
        local = os.environ.get("LOCALAPPDATA")
        base = Path(local) / "VisualCrawlerDesktop" if local else Path.home() / ".visual-crawler"
        return base / "data"
    return resource_root() / "data"


def temp_dir() -> Path:
    """临时目录：APP_TMP_DIR > APP_DATA_DIR/tmp >（打包）data/tmp > 项目 .tmp/。"""
    env = os.environ.get("APP_TMP_DIR")
    if env:
        return Path(env)
    d = os.environ.get("APP_DATA_DIR")
    if d:
        return Path(d) / "tmp"
    if is_frozen():
        return data_dir() / "tmp"
    return resource_root() / ".tmp"

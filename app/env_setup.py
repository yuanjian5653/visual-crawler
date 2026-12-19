"""环境准备：临时目录重定向（规避 %TEMP% 不可写导致 Playwright EPERM）。"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

from .runtime_paths import is_frozen, resource_root, temp_dir


def _resolve_temp(root: Path | None) -> Path:
    if is_frozen() or os.environ.get("APP_DATA_DIR") or os.environ.get("APP_TMP_DIR"):
        return temp_dir()
    base = Path(root) if root else resource_root()
    return base / ".tmp"


def use_project_temp(root: Path | None = None) -> Path:
    """把 TMP/TEMP/TMPDIR 指向可写临时目录（打包版跟随 APP_DATA_DIR，开发环境为 <root>/.tmp）。"""
    tmp_dir = _resolve_temp(root)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    for var in ("TMP", "TEMP", "TMPDIR"):
        os.environ[var] = str(tmp_dir)
    tempfile.tempdir = None
    return tmp_dir


def project_temp(base: Path | None = None) -> Path:
    p = _resolve_temp(base)
    p.mkdir(parents=True, exist_ok=True)
    return p

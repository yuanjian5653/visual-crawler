"""环境准备：临时目录重定向（规避 %TEMP% 不可写导致 Playwright EPERM）。"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def use_project_temp(root: Path | None = None) -> Path:
    """把 TMP/TEMP/TMPDIR 指向 <root>/.tmp，让 Playwright 的临时文件可写。"""
    base = Path(root) if root else ROOT
    tmp_dir = base / ".tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    for var in ("TMP", "TEMP", "TMPDIR"):
        os.environ[var] = str(tmp_dir)
    tempfile.tempdir = None
    return tmp_dir


def project_temp(base: Path | None = None) -> Path:
    p = (Path(base) if base else ROOT) / ".tmp"
    p.mkdir(parents=True, exist_ok=True)
    return p

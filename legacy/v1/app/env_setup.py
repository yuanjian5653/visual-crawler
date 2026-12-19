"""环境准备：临时目录重定向 + 浏览器自动选择（从旧项目迁移并精简）

两个真实踩过的坑：
1. %TEMP% 不可写 → `EPERM: operation not permitted, mkdtemp ...playwright-artifacts-XXXXXX`
   → 把 TMP/TEMP/TMPDIR 指到项目内 .tmp
2. Scrapling 自带 Chromium 下载不了（官方 CDN 国内不通）→ `Executable doesn't exist ...chromium-1248`
   → 优先使用本机已装的 Chrome / Edge（real_chrome 或 SCRAPLING_EXECUTABLE_PATH）
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

CHROME_CANDIDATES = (
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
)
EDGE_CANDIDATES = (
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
)
BROWSER_CHOICES = ("auto", "chrome", "edge", "chromium")


def use_project_temp(root: Path) -> Path:
    """把本进程及子进程（含浏览器驱动）的临时目录指向 <root>/.tmp。"""
    tmp_dir = Path(root) / ".tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    for var in ("TMP", "TEMP", "TMPDIR"):
        os.environ[var] = str(tmp_dir)
    tempfile.tempdir = None  # 清掉缓存，让 tempfile 重新读环境变量
    return tmp_dir


def system_chrome_path() -> Path | None:
    for path in CHROME_CANDIDATES:
        if Path(path).is_file():
            return Path(path)
    local = os.environ.get("LOCALAPPDATA")
    if local:
        p = Path(local) / "Google" / "Chrome" / "Application" / "chrome.exe"
        if p.is_file():
            return p
    return None


def system_edge_path() -> Path | None:
    for path in EDGE_CANDIDATES:
        if Path(path).is_file():
            return Path(path)
    return None


def expected_chromium_revision() -> str | None:
    """读 patchright 的 browsers.json，拿它真正需要的 chromium 版本号。"""
    try:
        import json

        import patchright

        manifest = Path(patchright.__file__).parent / "driver" / "package" / "browsers.json"
        data = json.loads(manifest.read_text(encoding="utf-8"))
        for browser in data.get("browsers", []):
            if browser.get("name") == "chromium":
                return str(browser.get("revision"))
    except Exception:
        return None
    return None


def bundled_chromium_available() -> bool:
    base = os.environ.get("LOCALAPPDATA")
    if not base:
        return False
    root = Path(base) / "ms-playwright"
    revision = expected_chromium_revision()
    pattern = f"chromium-{revision}/chrome-win*/chrome.exe" if revision else "chromium-*/chrome-win*/chrome.exe"
    return any(root.glob(pattern))


def browser_kwargs(choice: str = "auto") -> dict:
    """返回启动浏览器要用的关键字参数。

    auto     Chrome → Edge → 自带内核
    chrome   system Chrome (channel="chrome")
    edge     system Edge (SCRAPLING_EXECUTABLE_PATH；驱动里 executablePath 优先于 channel)
    chromium 自带内核
    """
    if choice not in BROWSER_CHOICES:
        raise ValueError(f"未知浏览器选项 {choice!r}，可选：{BROWSER_CHOICES}")

    os.environ.pop("SCRAPLING_EXECUTABLE_PATH", None)

    def chrome(path: Path) -> dict:
        return {"real_chrome": True}

    def edge(path: Path) -> dict:
        os.environ["SCRAPLING_EXECUTABLE_PATH"] = str(path)
        return {"real_chrome": False}

    c, e = system_chrome_path(), system_edge_path()

    if choice == "chrome":
        if not c:
            raise RuntimeError("没找到 Google Chrome，可改用 --browser edge")
        return chrome(c)
    if choice == "edge":
        if not e:
            raise RuntimeError("没找到 Microsoft Edge，可改用 --browser chrome")
        return edge(e)
    if choice == "chromium":
        if not bundled_chromium_available():
            raise RuntimeError("自带 Chromium 未安装或版本不匹配")
        return {"real_chrome": False}

    if c:
        return chrome(c)
    if e:
        return edge(e)
    return {"real_chrome": False}  # 兜底：让 Scrapling 自己报错


# ---- 淘宝/天猫登录凭证判断（给后续平台用）----
LOGIN_URL_HINTS = ("login.taobao.com", "login.tmall.com", "havanaone", "login.m.taobao.com")
AUTH_COOKIES = ("tracknick", "_l_g_", "lgc", "uc1")


def auth_cookie_values(cookies) -> dict:
    """只认登录后才有、且值非空的 Cookie。cookie2/_tb_token_ 访客也有，不能用。"""
    return {
        c.get("name", ""): c.get("value", "")
        for c in (cookies or [])
        if c.get("name") in AUTH_COOKIES and c.get("value")
    }

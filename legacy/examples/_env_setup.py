"""浏览器环境准备：临时目录重定向 + 浏览器自动选择

解决两类本机问题：

1. `%TEMP%` 不可写 → `EPERM: operation not permitted, mkdtemp ...playwright-artifacts-XXXXXX`
   办法：把 TMP/TEMP/TMPDIR 和 tempfile 缓存指向项目内 `.tmp`

2. 内置 Chromium 下载不了（国内连不上 cdn.playwright.dev，npmmirror 也没有该构建）
   → `Executable doesn't exist at ...\\ms-playwright\\chromium-1248\\chrome-win64\\chrome.exe`
   办法：如果本机装了 Google Chrome，就用 `real_chrome=True` 直接驱动它，不需要下载任何东西。

必须在启动浏览器（with StealthySession(...)）之前调用。
"""

import os
import tempfile
from pathlib import Path

# 常见浏览器安装位置（按优先级）
CHROME_CANDIDATES = (
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
)
EDGE_CANDIDATES = (
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
)
BROWSER_CHOICES = ("auto", "chrome", "edge", "chromium")

# ---- 淘宝登录态判断（登录脚本和采集脚本共用同一套逻辑）----
# 登录页/验证页的 URL 特征
LOGIN_URL_HINTS = ("login.taobao.com", "login.tmall.com", "havanaone", "login.m.taobao.com")

# ⚠️ 只有【登录成功后才会出现】的 Cookie 才算数。踩过两个坑：
#   · cookie2 是跟踪 Cookie、_tb_token_ 是 CSRF 令牌 —— 访客也有，
#     用它们判断会"还没扫码就报登录成功"
#   · 用页面文字（"亲，请登录"/"扫码登录"）判断也不行 ——
#     正常店铺页里就带这些字样，会把 747KB 的正常页面误判成"被拦截"
# 下面这几个是真正的登录凭证，并且要求值非空（防止访客拿到空值 Cookie）：
AUTH_COOKIES = ("tracknick", "_l_g_", "lgc", "uc1")


def page_urls(session) -> list[str]:
    """当前浏览器里所有标签页的 URL。"""
    try:
        return [p.url for p in session.context.pages if p.url]
    except Exception:
        return []


def cookie_names(session) -> set[str]:
    """当前浏览器里所有 Cookie 名（含访客 Cookie，仅用于诊断打印）。"""
    try:
        return {c.get("name", "") for c in session.context.cookies()}
    except Exception:
        return set()


def auth_cookie_values(session) -> dict[str, str]:
    """登录凭证 Cookie 的 名字→值（值必须非空）。"""
    try:
        cookies = session.context.cookies()
    except Exception:
        return {}
    return {
        c.get("name", ""): c.get("value", "")
        for c in cookies
        if c.get("name") in AUTH_COOKIES and c.get("value")
    }


def is_authenticated(session) -> bool:
    """是否已登录：只看登录凭证 Cookie，不看页面文字。"""
    return bool(auth_cookie_values(session))


def urls_off_login(session) -> bool:
    """当前所有标签页是否都已经离开登录域名。"""
    urls = page_urls(session)
    return bool(urls) and not any(hint in " ".join(urls) for hint in LOGIN_URL_HINTS)


def use_project_temp(root: Path) -> Path:
    """把本进程及子进程（含浏览器驱动）的临时目录指向 <root>/.tmp。"""
    tmp_dir = Path(root) / ".tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)

    for var in ("TMP", "TEMP", "TMPDIR"):
        os.environ[var] = str(tmp_dir)
    # tempfile 会缓存第一次算出的目录，清掉缓存让它重新读环境变量
    tempfile.tempdir = None

    probe = tmp_dir / ".write_probe"
    try:
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
    except OSError as e:
        print(f"⚠️  警告：临时目录不可写 {tmp_dir} -> {e}")
    else:
        print(f"临时目录: {tmp_dir}（已确认可写）")

    return tmp_dir


def system_chrome_path() -> Path | None:
    """找本机安装的 Google Chrome，找不到返回 None。"""
    candidates = list(CHROME_CANDIDATES)

    local = os.environ.get("LOCALAPPDATA")
    if local:
        candidates.append(str(Path(local) / "Google" / "Chrome" / "Application" / "chrome.exe"))

    for path in candidates:
        if Path(path).is_file():
            return Path(path)
    return None


def system_edge_path() -> Path | None:
    """找本机安装的 Microsoft Edge，找不到返回 None。"""
    for path in EDGE_CANDIDATES:
        if Path(path).is_file():
            return Path(path)
    return None


def expected_chromium_revision() -> str | None:
    """读 patchright 自己的 browsers.json，拿到它真正需要的 chromium 版本号。

    注意：ms-playwright 目录里可能有【旧版本】的 chromium-1217，
    但 patchright 要的是 chromium-1248。只看目录存在会误判"可用"。
    """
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
    """检查 Scrapling 自带内核是否【版本匹配】地装好了。"""
    base = os.environ.get("LOCALAPPDATA")
    if not base:
        return False

    root = Path(base) / "ms-playwright"
    revision = expected_chromium_revision()
    if revision:
        pattern = f"chromium-{revision}/chrome-win*/chrome.exe"
    else:
        pattern = "chromium-*/chrome-win*/chrome.exe"  # 读不到清单时退化为任意版本
    return any(root.glob(pattern))


def browser_kwargs(choice: str = "auto") -> dict:
    """返回启动浏览器该用的关键字参数，并说明用了哪个浏览器。

    choice:
        auto     —— Chrome 优先，其次 Edge，最后自带内核（默认）
        chrome   —— 强制系统 Google Chrome（走 channel="chrome"）
        edge     —— 强制系统 Microsoft Edge（走 SCRAPLING_EXECUTABLE_PATH）
        chromium —— 强制 Scrapling 自带内核

    Edge 说明：
        Scrapling 只内置了 chrome / chromium 两个 channel，没有 msedge。
        但驱动源码里 `if (!executablePath) { ...findExecutable(channel)... }`
        —— 只要提供了 executablePath，channel 就被忽略。
        所以用 SCRAPLING_EXECUTABLE_PATH 指向 msedge.exe 即可用 Edge。
    """
    if choice not in BROWSER_CHOICES:
        raise ValueError(f"未知的浏览器选项 {choice!r}，可选：{BROWSER_CHOICES}")

    # 每次都要先清掉上一次可能留下的可执行文件路径，避免串味
    os.environ.pop("SCRAPLING_EXECUTABLE_PATH", None)

    def use_chrome(path: Path) -> dict:
        print(f"浏览器: 使用系统 Chrome（{path}）")
        return {"real_chrome": True}

    def use_edge(path: Path) -> dict:
        os.environ["SCRAPLING_EXECUTABLE_PATH"] = str(path)
        print(f"浏览器: 使用系统 Edge（{path}）")
        return {"real_chrome": False}  # 由 executable_path 决定，channel 会被忽略

    def use_bundled() -> dict:
        print("浏览器: 使用 Scrapling 自带 Chromium")
        return {"real_chrome": False}

    chrome = system_chrome_path()
    edge = system_edge_path()

    if choice == "chrome":
        if not chrome:
            raise SystemExit("❌ 没找到 Google Chrome。换成 --browser edge 或 --browser auto")
        return use_chrome(chrome)

    if choice == "edge":
        if not edge:
            raise SystemExit("❌ 没找到 Microsoft Edge。换成 --browser chrome 或 --browser auto")
        return use_edge(edge)

    if choice == "chromium":
        if not bundled_chromium_available():
            raise SystemExit(
                "❌ 自带 Chromium 未安装或版本不匹配。\n"
                "   用 --browser chrome 或 --browser edge 即可，无需下载。"
            )
        return use_bundled()

    # auto
    if chrome:
        return use_chrome(chrome)
    if edge:
        return use_edge(edge)
    if bundled_chromium_available():
        return use_bundled()

    print("⚠️  没找到可用的浏览器：系统未装 Chrome/Edge，自带 Chromium 也不完整。")
    print("    二选一：")
    print("    ① 装一个 Google Chrome 或 Microsoft Edge（最省事）")
    print("    ② 有代理的话重新下载内核：")
    print('       $env:PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST="https://你的代理/CDN"; .\\.venv\\Scripts\\python.exe -m patchright install chromium')
    return {"real_chrome": False}


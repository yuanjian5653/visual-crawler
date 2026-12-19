"""示例 04：浏览器抓取（JavaScript 渲染 / 反爬对抗）

⚠️ 前置条件：必须先下载浏览器内核（约 300-500MB，只需一次）
    .\\.venv\\Scripts\\python.exe -m scrapling install

运行：
    .\\.venv\\Scripts\\python.exe examples\\04_browser.py

什么时候才需要它：
  - Fetcher 拿到的 HTML 里没有你要的数据（数据是 JS 异步渲染的）；
  - 页面有 Cloudflare 五秒盾 / Turnstile、需要真实浏览器指纹；
  - 需要执行点击、滚动、登录等交互。
否则一律优先用 Fetcher（快 10 倍以上，资源占用低）。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _env_setup import browser_kwargs, use_project_temp  # noqa: E402

from scrapling.fetchers import StealthyFetcher  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
TARGET = "https://movie.douban.com/top250"


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    use_project_temp(ROOT)  # %TEMP% 不可写时绕开 EPERM: mkdtemp

    print("启动 stealth 浏览器（首次会稍慢）...")
    page = StealthyFetcher.fetch(
        TARGET,
        headless=True,        # 不弹窗
        network_idle=True,    # 等网络空闲，确保 JS 数据加载完
        timeout=60_000,       # ⚠️ 浏览器抓取器单位是【毫秒】= 60 秒（HTTP 的 Fetcher 才是秒）
        **browser_kwargs(),   # 有系统 Chrome 就用 Chrome，避免内核下载问题
        # solve_cloudflare=True,   # 遇到 Cloudflare 拦截时加上
        # wait_selector=".item",   # 等某个元素出现再返回，比固定 wait 更可靠
        # block_ads=True,          # 屏蔽 ~3500 个广告/追踪域名，更快
    )

    print(f"状态码: {page.status}")
    print(f"最终 URL: {page.url}")

    titles = page.css(".hd .title::text").getall()
    print(f"渲染后抓到 {len(titles)} 个标题，前 5 个：")
    for t in titles[:5]:
        print("  -", t.strip())

    # 浏览器抓到的页面同样能用全部选择器 / 正则 / 相似元素功能
    return 0 if titles else 1


if __name__ == "__main__":
    raise SystemExit(main())

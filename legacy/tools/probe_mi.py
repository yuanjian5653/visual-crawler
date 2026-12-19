"""探测小米商城「手机」数据的入口：页面 + JS 包 + 接口定位（一次性调查脚本）。"""

import re
import sys
from pathlib import Path

from scrapling.fetchers import Fetcher

OUT = Path(__file__).resolve().parent.parent / "docs" / "octoparse-analysis"
OUT.mkdir(parents=True, exist_ok=True)

SEARCH = "https://www.mi.com/shop/search?keyword=%E6%89%8B%E6%9C%BA"
JS = "https://cdn.cnbj1.fds.api.mi-img.com/mi.com-assets/shop/pro/js/search.f958df9c.js"


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")

    page = Fetcher.get(SEARCH, timeout=25)
    html = page.html_content
    print("search page:", page.status, len(html))
    print("scripts:", page.css("script::attr(src)").getall()[:6])

    bundle = Fetcher.get(JS, timeout=25)
    text = bundle.html_content
    print("bundle:", bundle.status, len(text))

    # 找所有含 api / shop / search / product 的字符串字面量
    strings = re.findall(r"""["'`]([^"'`]{3,140})["'`]""", text)
    hits = sorted({s for s in strings if any(k in s.lower() for k in ("api", "/shop/", "search", "product", "goods"))})
    print(f"--- 字符串命中 {len(hits)} 条 ---")
    for s in hits[:60]:
        print("  ", s[:130])

    # 直接搜接口风格路径
    paths = sorted(set(re.findall(r"[/\w.-]*(?:api|shop|search|product)[/\w.?=&%-]*", text)))
    print(f"--- 路径命中 {len(paths)} 条 ---")
    for p in paths[:60]:
        print("  ", p[:120])

    (OUT / "mi-search-bundle.js").write_text(text, encoding="utf-8")
    print("已保存 bundle 到", OUT / "mi-search-bundle.js")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

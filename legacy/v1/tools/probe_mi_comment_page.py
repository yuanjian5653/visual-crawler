"""用真实浏览器打开小米评论页，录下评论接口的真实 URL 与返回结构。"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.env_setup import browser_kwargs, use_project_temp  # noqa: E402

use_project_temp(ROOT)

from scrapling.fetchers import StealthySession  # noqa: E402

URL = "https://www.mi.com/shop/comment/25971.html"


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8", errors="ignore")

    def action(page):
        # 评论区懒加载 + 滚动触发
        for i in range(6):
            page.evaluate("window.scrollBy(0, 900)")
            page.wait_for_timeout(700)

    with StealthySession(
        headless=True, timeout=90_000, retries=1, block_ads=False,
        record_requests=True, max_recorded_requests=1500,
        **browser_kwargs("auto"),
    ) as session:
        page = session.fetch(URL, page_action=action, network_idle=False)
        print("comment page:", page.status, len(page.html_content))
        recs = session.network.search(limit=None, include_static=False)
        print("xhr 数:", len(recs))
        for r in recs:
            body = r.body.decode("utf-8", "ignore") if r.body else ""
            if "comment" in r.url.lower() or "comment" in body.lower()[:2000] or "评价" in body[:2000]:
                print("HIT", r.status, r.url[:170])
                print("   body:", body[:300].replace("\n", " "))
                (ROOT / "data" / "_comment_sample.json").write_text(body, encoding="utf-8")
        print("--- all xhr urls ---")
        seen = sorted({r.url.split("?")[0] for r in recs})
        for u in seen[:40]:
            print("  ", u[:170])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

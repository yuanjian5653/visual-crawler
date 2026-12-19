"""用真实浏览器打开小米商品页，录下全部 XHR，找出评论区接口。"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.env_setup import browser_kwargs, use_project_temp  # noqa: E402

use_project_temp(ROOT)

from scrapling.fetchers import StealthySession  # noqa: E402

URL = "https://www.mi.com/shop/buy/detail?product_id=25971"


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8", errors="ignore")

    def scroll(page):
        for i in range(14):
            page.evaluate("window.scrollBy(0, Math.max(600, window.innerHeight * 0.8))")
            page.wait_for_timeout(600)

    with StealthySession(
        headless=True, timeout=90_000, retries=1, block_ads=False, record_requests=True, max_recorded_requests=2000,
        **browser_kwargs("auto"),
    ) as session:
        page = session.fetch(URL, page_action=scroll, network_idle=False)
        print("page:", page.status, len(page.html_content))
        recs = session.network.search(limit=None, include_static=False)
        print("xhr 记录数:", len(recs))
        seen = {}
        for r in recs:
            base = r.url.split("?")[0]
            seen[base] = seen.get(base, 0) + 1
        for url, n in sorted(seen.items(), key=lambda x: -x[1])[:60]:
            print(f"{n:>3}  {url[:150]}")
        # 在响应里搜 comment
        for r in recs:
            body = r.body.decode("utf-8", "ignore") if r.body else ""
            if "comment" in body.lower() or "评价" in body:
                print("HIT", r.url[:160], len(body), body[:120].replace("\n", " "))
        (ROOT / "data" / "_net_comment_probe.json").write_text(
            json.dumps([r.url for r in recs], ensure_ascii=False, indent=1), encoding="utf-8"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

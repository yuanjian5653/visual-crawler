"""探测小米商城评论接口候选路径（一次性调查脚本）。"""

import json
import re
import sys

from scrapling.fetchers import Fetcher

HEADERS = {
    "X-User-Agent": "channel/mishop platform/mishop.pc",
    "Referer": "https://www.mi.com/shop/buy?product_id=10050236",
    "Origin": "https://www.mi.com",
}

CANDIDATES = [
    "/comment/list",
    "/comment/index",
    "/comment/get",
    "/comment/product",
    "/comment/product_list",
    "/product/comment",
    "/product/comments",
    "/product/comment_list",
    "/goods/comment",
    "/goods/comment_list",
    "/evaluate/list",
    "/product/evaluate",
]

BASE = "https://api2.order.mi.com"


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    for path in CANDIDATES:
        params = {"goods_id": 10050236, "product_id": 10050236, "page": 1, "page_size": 5, "callback": "cb"}
        try:
            r = Fetcher.get(BASE + path, params=params, headers=HEADERS, timeout=15)
            raw = r.body.decode("utf-8", "ignore")
            # 取前 120 字符判断是否 JSON/JSONP 成功
            snippet = re.sub(r"\s+", " ", raw)[:160]
            print(f"{r.status}  {path}  {snippet}")
        except Exception as e:
            print(f"ERR  {path}  {type(e).__name__}: {str(e)[:70]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""示例 03：用 Scrapling 的 Spider 框架并发爬取（Scrapy 风格）

运行：
    .\\.venv\\Scripts\\python.exe examples\\03_spider.py

和示例 02 的区别：
  02 = 手写 for 循环，一页一页串行，适合小任务；
  03 = 用 Spider 引擎，自动调度队列、限并发、限速、去重、可断点续爬，适合整站任务。

产出：
    output/douban_spider.csv
"""

import re
import sys
from pathlib import Path
from urllib.parse import urljoin

from scrapling.spiders import Request, Response, Spider

OUTPUT_DIR = Path(__file__).resolve().parent.parent / "output"


def clean(text: str | None) -> str:
    return re.sub(r"\s+", " ", (text or "").replace("\xa0", " ")).strip()


class DoubanTop250Spider(Spider):
    name = "douban_top250"
    start_urls = ["https://movie.douban.com/top250"]
    allowed_domains = {"movie.douban.com"}  # 只爬这个域，防止跑飞

    # ---- 引擎参数（都是类属性，改这里就等于调爬虫行为）----
    concurrent_requests = 2  # 全局并发
    download_delay = 1.5  # 每次请求间隔（秒）
    robots_txt_obey = False  # 想严格遵守 robots.txt 就改成 True
    max_blocked_retries = 2  # 被识别成爬虫时自动重试次数

    async def parse(self, response: Response):
        """每拿到一个页面就调用一次；yield 字典=一条数据，yield Request=新任务。"""
        for item in response.css(".item"):
            titles = [clean(t) for t in item.css(".hd .title::text").getall()]
            votes = re.search(r"([\d,]+)\s*人评价", clean(item.get_all_text()))

            yield {
                "rank": clean(item.css(".pic em::text").get()),
                "title": titles[0] if titles else "",
                "title_en": titles[1].lstrip("/").strip() if len(titles) > 1 else "",
                "rating": clean(item.css(".rating_num::text").get()),
                "votes": votes.group(1).replace(",", "") if votes else "",
                "quote": clean(item.css(".bd .quote span::text").get()),
                "link": item.css(".hd a::attr(href)").get() or "",
            }

        # 翻页：yield 一个 Request，引擎会自动排队、去重、限速
        next_href = response.css(".next a::attr(href)").get()
        if next_href:
            yield Request(url=urljoin(response.url, next_href), callback=self.parse)


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    OUTPUT_DIR.mkdir(exist_ok=True)

    result = DoubanTop250Spider().start()

    items = list(result.items)
    print(f"\n共抓到 {len(items)} 条")

    # stats 是 CrawlStats 对象，转成 dict 后按需取字段
    stats = result.stats.to_dict()
    for key in ("items_scraped", "requests_count", "failed_requests_count", "blocked_requests_count", "elapsed_seconds", "requests_per_second"):
        print(f"  {key}: {stats[key]}")

    if items:
        out = OUTPUT_DIR / "douban_spider.csv"
        result.items.to_csv(out)
        print(f"已保存：{out}")
    return 0 if items else 1


if __name__ == "__main__":
    raise SystemExit(main())

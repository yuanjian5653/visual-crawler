"""示例 02：抓取豆瓣电影 Top250 全量数据并保存为 CSV / JSON

运行：
    .\\.venv\\Scripts\\python.exe examples\\02_douban_top250.py          # 默认抓 10 页（250 部）
    .\\.venv\\Scripts\\python.exe examples\\02_douban_top250.py --pages 2 # 只抓前 2 页（50 部）

产出：
    output/douban_top250.csv
    output/douban_top250.json

重点看三件事：
  1) 同一个 Fetcher 反复请求（FetcherSession 复用连接 + Cookie）
  2) 从「列表页」提取「结构化字段」
  3) 翻页：找到“后页”链接并拼成绝对地址
"""

import argparse
import csv
import json
import re
import sys
import time
from pathlib import Path
from urllib.parse import urljoin

from scrapling.fetchers import FetcherSession

BASE_URL = "https://movie.douban.com/top250"
OUTPUT_DIR = Path(__file__).resolve().parent.parent / "output"

# 干净的字段名：CSV 表头 / JSON key 都用它
FIELDS = ["rank", "title", "title_en", "rating", "votes", "quote", "info", "link", "cover"]


def clean(text: str | None) -> str:
    """去掉不换行空格(\xa0)与多余空白。"""
    if not text:
        return ""
    return re.sub(r"\s+", " ", text.replace("\xa0", " ")).strip()


def parse_items(page) -> list[dict]:
    """从一页 HTML 里提取所有电影条目。"""
    rows = []
    for item in page.css(".item"):  # 每个 .item 就是一部电影
        # .hd .title 通常有 2 个：中文名、"/ 英文名"
        titles = [clean(t) for t in item.css(".hd .title::text").getall()]
        zh = titles[0] if titles else ""
        en = ""
        if len(titles) > 1:
            en = titles[1].lstrip("/").strip()

        # 评分人数在 <span>3372275人评价</span> 里，用正则从整段文本提取
        votes_match = re.search(r"([\d,]+)\s*人评价", clean(item.get_all_text()))
        votes = votes_match.group(1).replace(",", "") if votes_match else ""

        rows.append(
            {
                "rank": clean(item.css(".pic em::text").get()),
                "title": zh,
                "title_en": en,
                "rating": clean(item.css(".rating_num::text").get()),
                "votes": votes,
                "quote": clean(item.css(".bd .quote span::text").get()),
                "info": clean(item.css(".bd p::text").get()),
                "link": item.css(".hd a::attr(href)").get() or "",
                "cover": item.css(".pic img::attr(src)").get() or "",
            }
        )
    return rows


def crawl(max_pages: int) -> list[dict]:
    all_rows: list[dict] = []
    # FetcherSession：复用连接、自动保存 Cookie，比每次新建请求快很多
    with FetcherSession(impersonate="chrome", timeout=20, retries=2) as session:
        url = BASE_URL
        for page_no in range(1, max_pages + 1):
            if not url:
                break

            page = session.get(url)
            if page.status != 200:
                print(f"[第 {page_no} 页] 状态码 {page.status}，停止")
                break

            rows = parse_items(page)
            all_rows.extend(rows)
            print(f"[第 {page_no} 页] {page.status} 抓到 {len(rows)} 条，累计 {len(all_rows)} 条")

            # 翻页：.next a 的 href 是 "?start=25&filter="，必须 urljoin 转成绝对地址
            next_href = page.css(".next a::attr(href)").get()
            url = urljoin(page.url, next_href) if next_href else None

            time.sleep(1.0)  # 礼貌间隔，别把对方服务器打疼

    return all_rows


def save(rows: list[dict]) -> tuple[Path, Path]:
    OUTPUT_DIR.mkdir(exist_ok=True)
    csv_path = OUTPUT_DIR / "douban_top250.csv"
    json_path = OUTPUT_DIR / "douban_top250.json"

    # utf-8-sig：Excel 直接双击打开不乱码
    with csv_path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=FIELDS)
        writer.writeheader()
        writer.writerows(rows)

    json_path.write_text(
        json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return csv_path, json_path


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")  # Windows 控制台中文输出

    parser = argparse.ArgumentParser(description="抓取豆瓣电影 Top250")
    parser.add_argument("--pages", type=int, default=10, help="抓取页数，每页 25 条，默认 10")
    args = parser.parse_args()

    rows = crawl(max_pages=max(1, min(args.pages, 10)))
    if not rows:
        print("没有抓到数据，检查网络或选择器")
        return 1

    csv_path, json_path = save(rows)
    print(f"\n共 {len(rows)} 条")
    print("前 3 条预览：")
    for r in rows[:3]:
        print(f"  {r['rank']:>3}. {r['title']}  ★{r['rating']}  {r['quote'][:20]}")
    print(f"\n已保存：\n  {csv_path}\n  {json_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

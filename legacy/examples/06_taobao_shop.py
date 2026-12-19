"""步骤 2：采集淘宝/天猫店铺商品（需先跑 05_taobao_login.py 登录）

运行：
    # 默认抓小米官方旗舰店，只抓一屏+自动滚动加载
    .\\.venv\\Scripts\\python.exe examples\\06_taobao_shop.py

    # 换店铺 + 有头模式（第一次强烈建议加 --headful，亲眼看它在干什么）
    .\\.venv\\Scripts\\python.exe examples\\06_taobao_shop.py --shop https://xiaomi.tmall.com --headful

    # 多滚几屏、把抓到的接口原样存下来方便排查
    .\\.venv\\Scripts\\python.exe examples\\06_taobao_shop.py --scroll 60 --dump-network

产出：
    output/taobao_products.csv / .json

原理（重要，看懂这段你就能自己适配任何店铺）：
    店铺首页的 HTML 里【没有】商品数据，商品是 JS 调接口拿到的。
    所以我们不解析 HTML，而是：
      1. 开浏览器打开店铺页，自动往下滚动，逼它把商品都加载出来
      2. record_requests=True 把这一路所有接口响应原样存下来
      3. 从响应里递归挖出“像商品”的 JSON 对象（有 id + 标题 + 价格）
      4. 再用 DOM 解析做兜底（防止接口结构变了就全抓不到）
      5. 按商品 id 去重，导出 CSV
    淘宝接口字段名经常改，所以这里用“多候选字段名 + 兜底”策略，比写死字段更耐改。
"""

import argparse
import csv
import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # 让同目录的 _env_setup 可导入
from _env_setup import BROWSER_CHOICES, browser_kwargs, is_authenticated, use_project_temp  # noqa: E402

from scrapling.fetchers import StealthySession  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
PROFILE_DIR = ROOT / ".browser_profile" / "taobao"
OUTPUT_DIR = ROOT / "output"
NETWORK_DIR = OUTPUT_DIR / "taobao_network"

FIELDS = ["item_id", "title", "price", "sales", "shop", "url", "source"]

# ---- 淘宝/天猫 JSON 里商品字段的各种历史写法（多候选，谁有取谁）----
ID_KEYS = ("itemId", "item_id", "nid", "itemid", "auctionId", "auction_id", "id")
TITLE_KEYS = ("title", "raw_title", "rawTitle", "itemTitle", "name", "itemName", "shortTitle")
PRICE_KEYS = ("price", "priceShow", "priceText", "promotionPrice", "zkPrice", "reservePrice", "priceWithRate", "salePrice")
SALES_KEYS = ("sold", "realSales", "sales", "totalSold", "dealCnt", "soldCount", "soldNum", "volume")
SHOP_KEYS = ("shopName", "nick", "shopTitle", "sellerNick", "shop_name")


# ============================ 工具函数 ============================
def pick(obj: dict, keys: tuple) -> str:
    """按候选键名依次取值，兼容 price 是 dict 的嵌套写法。"""
    for key in keys:
        if key not in obj:
            continue
        value = obj[key]
        if value is None or value == "":
            continue
        if isinstance(value, dict):
            for sub in ("priceText", "value", "price", "text", "amount"):
                if value.get(sub) not in (None, ""):
                    return str(value[sub])
            continue
        if isinstance(value, (list, tuple)):
            continue
        return str(value)
    return ""


def looks_like_product(obj: dict) -> bool:
    """判断一个 dict 是不是商品：有 id、有标题，且 id 看起来像商品 id。"""
    rid = pick(obj, ID_KEYS)
    title = pick(obj, TITLE_KEYS)
    if not rid or not title or len(title) < 2:
        return False
    if not re.fullmatch(r"\d{6,20}", rid):  # 商品 id 是纯数字
        return False
    # 至少还要有价格或销量之一，排除一堆带 id 的无关配置对象
    return bool(pick(obj, PRICE_KEYS) or pick(obj, SALES_KEYS))


def walk_json(node, depth: int = 0):
    """在任意嵌套 JSON 里递归找商品对象，最多 12 层，防跑飞。"""
    if depth > 12:
        return
    if isinstance(node, dict):
        if looks_like_product(node):
            yield node
        for value in node.values():
            yield from walk_json(value, depth + 1)
    elif isinstance(node, list):
        for value in node:
            yield from walk_json(value, depth + 1)


def auto_scroll(page, rounds: int, pause: float, verbose: bool = True):
    """在浏览器里往下滚，逼页面把懒加载的商品都渲染出来。"""
    prev_height = 0
    stable = 0
    for i in range(rounds):
        try:
            page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            page.wait_for_timeout(int(pause * 1000))
            height = page.evaluate("document.body.scrollHeight")
        except Exception as e:  # 页面被跳转/关掉时会抛错
            if verbose:
                print(f"  [滚动中断] {type(e).__name__}: {e}")
            return

        if height == prev_height:
            stable += 1
            if stable >= 2:  # 连续两次高度不变 = 到底了
                if verbose:
                    print(f"  滚动结束：第 {i + 1} 次后高度不再增长（{height}px）")
                return
            # 有些店铺是"加载更多"按钮，试一下
            try:
                page.get_by_text("加载更多").first.click(timeout=1200)
            except Exception:
                pass
        else:
            stable = 0
            prev_height = height

    if verbose:
        print(f"  滚动 {rounds} 次后停止（未触底）")


# ============================ 两种提取方式 ============================
def extract_from_network(session) -> list[dict]:
    """方式 A：从捕获的接口响应里挖商品（最准，含真实价格/销量）。"""
    rows: dict[str, dict] = {}
    endpoints: set[str] = set()

    # limit=None 表示取全部；只看 xhr/fetch 类请求更快
    for resp in session.network.search(limit=None, include_static=False):
        try:
            payload = json.loads(resp.body)
        except Exception:
            continue  # 不是 JSON 就跳过
        found_here = 0
        for obj in walk_json(payload):
            item_id = pick(obj, ID_KEYS)
            rows.setdefault(
                item_id,
                {
                    "item_id": item_id,
                    "title": pick(obj, TITLE_KEYS),
                    "price": pick(obj, PRICE_KEYS),
                    "sales": pick(obj, SALES_KEYS),
                    "shop": pick(obj, SHOP_KEYS),
                    "url": f"https://item.taobao.com/item.htm?id={item_id}",
                    "source": "api",
                },
            )
            found_here += 1
        if found_here:
            endpoints.add(re.sub(r"([?&](?:_|spm|t|sign|timestamp|appKey|v|data)=)[^&]*", r"\1*", resp.url)[:160])

    if endpoints:
        print(f"\n  命中接口 {len(endpoints)} 个：")
        for url in sorted(endpoints)[:10]:
            print(f"    - {url}")

    return list(rows.values())


def item_context(link, max_len: int = 300, max_levels: int = 4) -> str:
    """向上找“最像商品卡片”的容器：逐层往上，取第一个文字量合理的节点。

    直接取 parent 会把隔壁商品的价格一起抓进来（列表页很常见），
    所以这里限制层级和文字长度，宁缺勿滥。
    """
    try:
        for level, ancestor in enumerate(link.iterancestors()):
            if level > max_levels:
                break
            text = ancestor.get_all_text() or ""
            if 0 < len(text) <= max_len:
                return text
            if len(text) > max_len:  # 已经太大，说明爬过头了，用上一层的
                break
    except Exception:
        pass
    try:
        return link.parent.get_all_text() if link.parent else ""
    except Exception:
        return ""


def extract_from_dom(page) -> list[dict]:
    """方式 B：DOM 兜底。抓所有指向商品详情页的链接，再从附近文字里抠价格/销量。"""
    rows: dict[str, dict] = {}
    links = page.css('a[href*="item.htm"], a[href*="detail.tmall.com/item"], a[href*="item.taobao.com/item"]')

    for link in links:
        href = link.attrib.get("href") or ""
        match = re.search(r"[?&]id=(\d{6,20})", href)
        if not match:
            continue
        item_id = match.group(1)

        title = (link.attrib.get("title") or link.get_all_text() or "").strip()
        if len(title) < 2:
            continue

        # 价格/销量：先看“商品卡片”范围内的文字，再看链接自身文字
        context = item_context(link) or title

        price_match = re.search(r"[¥￥]\s*([\d,]+(?:\.\d+)?)", context) or re.search(r"[¥￥]\s*([\d,]+(?:\.\d+)?)", title)
        sales_match = re.search(r"(\d+(?:\.\d+)?[万wW]?\+?)\s*人?(?:付款|购买|已售|销量)", context)

        absolute = href if href.startswith("http") else "https:" + href if href.startswith("//") else href

        rows.setdefault(
            item_id,
            {
                "item_id": item_id,
                "title": re.sub(r"\s+", " ", title)[:120],
                "price": price_match.group(1).replace(",", "") if price_match else "",
                "sales": sales_match.group(1) if sales_match else "",
                "shop": "",
                "url": absolute,
                "source": "dom",
            },
        )

    return list(rows.values())


def login_state_note(session) -> str | None:
    """登录态提示，返回 None 表示没问题。

    ⚠️ 历史教训：不要用页面文字判断！
      · 用"页面长度 < 20000"判断 → 正常短页面会被误杀
      · 用"文字里出现 亲，请登录/扫码登录"判断 → 747KB 的正常店铺页里就有这些字样，
        会把【已登录】的正常页面误判成"被拦截"
    唯一可靠的依据是【登录凭证 Cookie】（tracknick / _l_g_ / lgc / uc1）。
    """
    if is_authenticated(session):
        return None
    return "未检测到登录凭证 Cookie（tracknick/_l_g_/lgc），可能登录态已失效"


def build_page_urls(shop_url: str, pages: int) -> list[str]:
    """把店铺地址展开成多页 URL。

    淘宝/天猫店铺列表页的页码参数有两种历史写法：pageNo= 和 page=
    传进来的 URL 里已经有哪个就替换哪个，都没有就在末尾追加 pageNo=
    """
    if pages <= 1:
        return [shop_url]

    urls = []
    for page_no in range(1, pages + 1):
        if re.search(r"([?&]pageNo=)\d+", shop_url):
            urls.append(re.sub(r"([?&]pageNo=)\d+", rf"\g<1>{page_no}", shop_url))
        elif re.search(r"([?&]page=)\d+", shop_url):
            urls.append(re.sub(r"([?&]page=)\d+", rf"\g<1>{page_no}", shop_url))
        else:
            sep = "&" if "?" in shop_url else "?"
            urls.append(f"{shop_url}{sep}pageNo={page_no}")
    return urls


# ============================ 主流程 ============================
def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")

    # 关键：必须在启动浏览器之前把临时目录改到项目内
    use_project_temp(ROOT)

    parser = argparse.ArgumentParser(description="采集淘宝/天猫店铺商品")
    parser.add_argument("--shop", default="https://xiaomi.tmall.com", help="店铺首页或'所有商品'页地址")
    parser.add_argument("--pages", type=int, default=1, help="翻多少页（默认 1；有多页就配合 --shop 里的页码参数）")
    parser.add_argument("--scroll", type=int, default=30, help="每页最多向下滚动几次（默认 30）")
    parser.add_argument("--pause", type=float, default=1.2, help="每次滚动后的等待秒数")
    parser.add_argument("--headful", action="store_true", help="显示浏览器窗口（首次调试建议加）")
    parser.add_argument(
        "--browser",
        choices=BROWSER_CHOICES,
        default="auto",
        help="用哪个浏览器：auto(默认) / chrome / edge / chromium。要和 05 登录时用的一致",
    )
    parser.add_argument("--dump-network", action="store_true", help="把捕获的 JSON 接口存到 output/taobao_network/")
    args = parser.parse_args()

    if not PROFILE_DIR.exists():
        print("❌ 没找到登录态。请先运行：")
        print("   .\\.venv\\Scripts\\python.exe examples\\05_taobao_login.py")
        return 2

    OUTPUT_DIR.mkdir(exist_ok=True)
    urls = build_page_urls(args.shop, args.pages)

    # 滚动要放在 page_action 里：页面加载完后由我们接管
    scroll_action = lambda page: auto_scroll(page, args.scroll, args.pause)  # noqa: E731

    api_rows: list[dict] = []
    dom_rows: list[dict] = []

    with StealthySession(
        headless=not args.headful,
        user_data_dir=str(PROFILE_DIR),
        record_requests=True,          # 关键：打开接口录制
        max_recorded_requests=2000,
        block_ads=True,
        timeout=60_000,                # ⚠️ 浏览器抓取器单位是【毫秒】
        retries=1,
        **browser_kwargs(args.browser),
    ) as session:
        for index, url in enumerate(urls, start=1):
            print(f"\n[{index}/{len(urls)}] 打开：{url}")
            page = session.fetch(
                url,
                page_action=scroll_action,
                network_idle=False,  # 已经有自动滚动控制节奏，不需要等网络空闲
                wait_selector='a[href*="item.htm"], a[href*="detail.tmall.com/item"]',
                wait_selector_state="attached",
            )
            print(f"  状态码 {page.status}，页面长度 {len(page.html_content)} 字符")

            # 登录态检查：只看 Cookie，不因为页面文字就退出
            note = login_state_note(session)
            if note:
                print(f"  ⚠️  {note}")
                print("     （仍会继续尝试；如果最后抓到 0 条，请重跑 examples\\05_taobao_login.py）")

            print("  [方式 A] 从接口响应里提取 ...")
            api_rows.extend(extract_from_network(session))

            print("  [方式 B] 从 DOM 兜底提取 ...")
            dom_rows.extend(extract_from_dom(page))

            if index < len(urls):
                time.sleep(1.5)  # 翻页间隔，别太急

        if args.dump_network:
            NETWORK_DIR.mkdir(parents=True, exist_ok=True)
            saved = 0
            for resp in session.network.search(limit=None, include_static=False):
                try:
                    json.loads(resp.body)
                except Exception:
                    continue
                saved += 1
                safe = re.sub(r"[^\w.-]+", "_", resp.url.split("?")[0])[-80:]
                (NETWORK_DIR / f"{saved:03d}_{safe}.json").write_bytes(resp.body)
            print(f"\n  已导出 {saved} 个 JSON 接口到 {NETWORK_DIR}")

    print(f"\n  接口提取 {len(api_rows)} 条，DOM 提取 {len(dom_rows)} 条")

    # 合并：接口数据优先（更准），DOM 补缺
    merged: dict[str, dict] = {row["item_id"]: row for row in dom_rows}
    for row in api_rows:
        merged[row["item_id"]] = {**merged.get(row["item_id"], {}), **row}

    rows = sorted(merged.values(), key=lambda r: r["item_id"])
    if not rows:
        print("\n❌ 一条都没抓到。排查顺序：")
        print("   1. 先跑一次带 --headful 看浏览器里到底显示了什么（可能弹了滑块）")
        print("   2. 加 --dump-network，看 output/taobao_network/ 里有没有商品 JSON")
        print("   3. 换个店铺地址（用'所有商品'页，别用首页活动页）")
        return 1

    csv_path = OUTPUT_DIR / "taobao_products.csv"
    json_path = OUTPUT_DIR / "taobao_products.json"
    with csv_path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=FIELDS, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    json_path.write_text(json.dumps(rows, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"\n✅ 去重后共 {len(rows)} 件商品")
    for row in rows[:5]:
        print(f"  {row['item_id']}  ¥{row['price']:<8}  {row['title'][:40]}")
    print(f"\n已保存：\n  {csv_path}\n  {json_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

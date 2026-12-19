"""小米商城采集器（mi.com）

数据源（全部是 2026-12 实测可用的公开接口）：
  1) 搜索列表  GET https://api2.order.mi.com/search/index        （JSONP，需 callback 参数）
  2) 商品详情  GET https://api2.order.mi.com/product/view?version=2  （含 SKU / 款式 / 价格）
  3) 评论      —— 未能定位公开接口（候选路径全 404），默认不抓，日志里会说明

必需请求头（前端 JS 里找到的）：
  X-User-Agent: channel/mishop platform/mishop.pc
  Referer / Origin 指向 www.mi.com（否则 406 或空响应）
"""

from __future__ import annotations

import json
import re
import time
from contextlib import ExitStack
from pathlib import Path
from urllib.parse import quote

from scrapling.fetchers import Fetcher

from ..env_setup import browser_kwargs, use_project_temp
from .base import CollectorBase, RunContext

SEARCH_API = "https://api2.order.mi.com/search/index"
VIEW_API = "https://api2.order.mi.com/product/view"
COMMENT_API = "https://api2.service.order.mi.com/user_comment/get_list"
COMMENT_PAGE_SIZE_MAX = 20  # 实测：传 50 也只返回 20 条，但 page_total 按 50 算 → 必须用 20
SEARCH_PAGE = "https://www.mi.com/shop/search?keyword={kw}"
DETAIL_PAGE = "https://www.mi.com/shop/buy?product_id={pid}"
COMMENT_PAGE = "https://www.mi.com/shop/comment/{pid}.html"
BUY_DETAIL_PAGE = "https://www.mi.com/shop/buy/detail?product_id={pid}"


def parse_specs_fields(text: str) -> dict:
    """把规格页文本里 "键：值" 的行解析成字典（其余内容保留在全文里）。"""
    out: dict = {}
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        m = re.match(r"^([^：:]{1,24})[：:]\s*(.+)$", line)
        if m:
            key, value = m.group(1).strip(), m.group(2).strip()
            if key not in out:
                out[key] = value
    return out


BASE_HEADERS = {
    "X-User-Agent": "channel/mishop platform/mishop.pc",
    "Origin": "https://www.mi.com",
    "Accept": "application/json, text/plain, */*",
}


def parse_jsonp(raw: str):
    """解析 callback({...}); 形式，也兼容纯 JSON。"""
    text = raw.strip()
    m = re.match(r"^[A-Za-z_$][\w$]*\((.*)\)\s*;?\s*$", text, re.S)
    if m:
        text = m.group(1)
    return json.loads(text)


class XiaomiCollector(CollectorBase):
    platform = "xiaomi"

    def __init__(self, settings: dict | None = None):
        self.settings = settings or {}

    # ---------------- HTTP ----------------
    def _get(self, url: str, params: dict, referer: str) -> dict:
        timeout = float(self.settings.get("timeout", 20))
        retries = max(1, int(self.settings.get("retries", 2)))
        headers = {**BASE_HEADERS, "Referer": referer}
        last_err = None
        for attempt in range(retries):
            try:
                r = Fetcher.get(url, params=params, headers=headers, timeout=timeout)
                raw = r.body.decode("utf-8", "ignore")
                payload = parse_jsonp(raw)
                if payload.get("code") != 200:
                    raise RuntimeError(f"接口返回 code={payload.get('code')} msg={payload.get('msg')}")
                return payload.get("data") or {}
            except Exception as e:  # 网络抖动重试
                last_err = e
                time.sleep(1.2 * (attempt + 1))
        raise RuntimeError(f"请求失败 {url}: {last_err}")

    # ---------------- 列表 ----------------
    def search(self, keyword: str, page: int, page_size: int) -> dict:
        return self._get(
            SEARCH_API,
            {
                "query": keyword,
                "page_index": page,
                "page_size": page_size,
                "filter_tag": 0,
                "main_sort": 0,
                "sort_by": "asc",
                "callback": "cb",
            },
            referer=SEARCH_PAGE.format(kw=quote(keyword)),  # 中文必须 URL 编码，否则 header 编码失败
        )

    def list_products(self, keyword: str, max_products: int, page_size: int, delay: float, ctx: RunContext) -> list[dict]:
        found: dict[str, dict] = {}
        page = 1
        total = None
        while len(found) < max_products:
            data = self.search(keyword, page, page_size)
            if total is None:
                total = int(data.get("total") or 0)
                ctx.set_total(min(total, max_products) if total else max_products)
                ctx.log(f"搜索结果 total={total}（取前 {max_products} 个）")
            pc_list = data.get("pc_list") or []
            if not pc_list:
                break
            added = 0
            for group in pc_list:
                for c in group.get("commodity_list") or []:
                    pid = str(c.get("product_id") or c.get("commodity_id") or "")
                    if not pid or pid in found:
                        continue
                    found[pid] = {
                        "platform": "xiaomi",
                        "product_id": pid,
                        "name": c.get("name") or c.get("desc") or "",
                        "price": str(c.get("price") or ""),
                        "market_price": str(c.get("market_price") or ""),
                        "image": c.get("image") or "",
                        "desc": c.get("desc") or "",
                        "url": DETAIL_PAGE.format(pid=pid),
                        "skus": [],
                        "params": {},
                        "raw": {"list_item": c},
                    }
                    added += 1
                    if len(found) >= max_products:
                        break
                if len(found) >= max_products:
                    break
            ctx.log(f"第 {page} 页：新增 {added} 个商品，累计 {len(found)}")
            if added == 0 or (total and page * page_size >= total):
                break
            page += 1
            time.sleep(delay)
        return list(found.values())

    # ---------------- 详情 ----------------
    def view(self, product_id: str) -> dict:
        return self._get(
            VIEW_API,
            {"product_id": product_id, "version": 2},
            referer=DETAIL_PAGE.format(pid=product_id),
        )

    def build_detail(self, product_id: str, data: dict) -> tuple[list[dict], dict, dict]:
        """从 product/view 返回里拆出 SKU 列表和参数。"""
        skus = []
        for g in data.get("goods_list") or []:
            gi = g.get("goods_info") or {}
            skus.append(
                {
                    "sku_id": str(gi.get("goods_id") or gi.get("sku") or ""),
                    "name": gi.get("name") or "",
                    "price": str(gi.get("price") or ""),
                    "market_price": str(gi.get("market_price") or ""),
                    "reduce_price": str(gi.get("reduce_price") or ""),
                }
            )
        params: dict = {}
        pi = data.get("product_info") or {}
        for key in ("name", "product_desc", "price_tips", "activity_tips", "hidden_price_tips"):
            if pi.get(key):
                params[key] = pi[key]
        options = []
        for opt in data.get("buy_option") or []:
            names = [x.get("name") for x in (opt.get("list") or []) if x.get("name")]
            options.append({"维度": opt.get("name") or "", "选项": names})
        if options:
            params["款式维度"] = options
        return skus, params, {"product_info": pi, "buy_option": data.get("buy_option")}

    # ---------------- 评论 ----------------
    def fetch_comments(self, product_id: str, ctx: RunContext) -> list[dict]:
        """分页抓取评论（默认全部分页，page_size 固定用接口上限 20）。

        接口：api2.service.order.mi.com/user_comment/get_list（JSONP）
        参数：goods_id / v_pid / order_by / page_index / page_size / profile_id / show_img / callback
        实测（2026-12）：Xiaomi 18 返回 total_count=10535 / page_total=527（每页 20）。
        注意：该接口的分页并不总是稳定 —— 某些页会重复返回前面页的内容
        （实测 order_by=23 时更稳，仍有少量跨页重复，所以按 comment_id 去重；
        整页都是重复时就认为翻不动了，提前停止，避免空转刷接口）。
        """
        cfg = ctx.config
        page_size = min(int(cfg.get("comment_page_size") or COMMENT_PAGE_SIZE_MAX), COMMENT_PAGE_SIZE_MAX)
        max_comments = int(cfg.get("max_comments") or 0)  # 0 = 全部
        delay = float(cfg.get("comment_delay", cfg.get("delay", 0.8)) or 0)

        out: list[dict] = []
        seen_ids: set[str] = set()
        page = 1
        page_total: int | None = None
        while True:
            if ctx.stopped:
                break
            data = self._get(
                COMMENT_API,
                {
                    "goods_id": product_id,
                    "v_pid": product_id,
                    "order_by": 23,  # 实测 23 翻页最稳；21/22 更容易出现整页重复
                    "page_index": page,
                    "page_size": page_size,
                    "profile_id": 0,
                    "show_img": 0,
                    "callback": "cb",
                },
                referer=COMMENT_PAGE.format(pid=product_id),
            )
            if page_total is None:
                page_total = int(data.get("page_total") or 0)
                total_count = data.get("total_count")
                ctx.log(f"  评论：共 {total_count} 条 / {page_total} 页（每页 {page_size}）")
            items = data.get("comments") or []
            if not items:
                break
            new_here = 0
            for c in items:
                cid = str(c.get("comment_id") or "")
                if cid and cid in seen_ids:
                    continue  # 分页漂移时会有跨页重复，按 comment_id 去重
                if cid:
                    seen_ids.add(cid)
                out.append(self._map_comment(product_id, c))
                new_here += 1
                if max_comments and len(out) >= max_comments:
                    break
            if new_here == 0:
                # 整页都是重复 = 后端在重复返回同一页，继续翻没有意义
                ctx.log(f"  评论：第 {page} 页没有新评论（疑似接口分页漂移），停止翻页")
                break
            if max_comments and len(out) >= max_comments:
                ctx.log(f"  评论：达到 max_comments={max_comments}，停止翻页")
                break
            if page >= page_total:
                break
            page += 1
            time.sleep(delay)
        return out

    @staticmethod
    def _map_comment(product_id: str, c: dict) -> dict:
        return {
            "platform": "xiaomi",
            "product_id": product_id,
            "comment_id": str(c.get("comment_id") or ""),
            "user": c.get("user_name") or ("匿名" if c.get("is_anonymous") else ""),
            "content": c.get("comment_content") or "",
            "rating": str(c.get("average_grade") or c.get("comment_grade") or ""),
            "time": c.get("add_time") or "",
            "raw": c,
        }

    # ---------------- 详细参数（浏览器渲染参数页） ----------------
    def open_browser(self):
        """打开一个 headless 浏览器会话（规格页是 JS 渲染的，必须用浏览器）。"""
        use_project_temp(Path(__file__).resolve().parents[2])
        from scrapling.fetchers import StealthySession

        return StealthySession(
            headless=True,
            timeout=60_000,
            retries=1,
            block_ads=False,
            **browser_kwargs(str(self.settings.get("browser", "auto"))),
        )

    def fetch_specs(self, browser, product_id: str, ctx: RunContext) -> dict:
        holder: dict = {}

        def find_specs_link(page):
            page.wait_for_timeout(1200)
            holder["url"] = page.evaluate(
                "() => { const a=[...document.querySelectorAll('a')].find(x=>/参数页/.test(x.innerText||''));"
                " return a ? a.getAttribute('href') : null; }"
            )

        try:
            browser.fetch(BUY_DETAIL_PAGE.format(pid=product_id), page_action=find_specs_link, network_idle=False)
        except Exception as e:
            ctx.log(f"  参数页链接查找失败：{type(e).__name__}: {e}", "warn")
            return {}

        url = holder.get("url")
        if not url:
            return {}
        if url.startswith("//"):
            url = "https:" + url

        holder["text"] = ""

        def grab_specs(page):
            page.wait_for_timeout(1500)
            holder["text"] = page.evaluate(
                "() => { const e=document.querySelector('#app'); return e ? (e.innerText||'') : ''; }"
            )

        try:
            browser.fetch(url, page_action=grab_specs, network_idle=False)
        except Exception as e:
            ctx.log(f"  参数页抓取失败：{type(e).__name__}: {e}", "warn")
            return {}

        text = (holder.get("text") or "").strip()
        if not text:
            return {}
        return {"参数页": url, "规格参数": text, "规格字段": parse_specs_fields(text)}

    # ---------------- 主流程 ----------------
    def run(self, ctx: RunContext) -> None:
        cfg = ctx.config
        keyword = cfg.get("keyword") or "手机"
        max_products = int(cfg.get("max_products", 20))
        page_size = int(cfg.get("page_size", 20))
        delay = float(cfg.get("delay", 1.0))
        get_sku = bool(cfg.get("fetch_sku", True))
        get_comments = bool(cfg.get("fetch_comments", False))
        get_params = bool(cfg.get("fetch_params", False))

        ctx.log(f"平台=小米商城 关键词=「{keyword}」 最多 {max_products} 个商品")
        products = self.list_products(keyword, max_products, page_size, delay, ctx)
        ctx.log(f"列表阶段完成：共 {len(products)} 个商品", "info")

        with ExitStack() as stack:
            browser = stack.enter_context(self.open_browser()) if get_params else None
            if browser is not None:
                ctx.log("详细参数：用浏览器渲染每个商品的「参数页」（较慢，每商品约 3~6 秒）")

            for index, item in enumerate(products, start=1):
                if ctx.stopped:
                    ctx.log("收到停止信号，提前结束", "warn")
                    break
                pid = item["product_id"]
                try:
                    data = self.view(pid)
                    skus, params, extra = self.build_detail(pid, data)
                    if get_sku and skus:
                        item["skus"] = skus
                    item["params"] = params
                    item["raw"] = {**item.get("raw", {}), **extra}

                    comments = self.fetch_comments(pid, ctx) if get_comments else []
                    if browser is not None:
                        specs = self.fetch_specs(browser, pid, ctx)
                        if specs:
                            item["params"].update(specs)

                    ctx.save_product(item)
                    for c in comments:
                        ctx.save_comment(c)

                    ctx.log(
                        f"[{index}/{len(products)}] {pid} {item['name'][:30]} ¥{item['price']} "
                        f"SKU={len(skus)} 评论={len(comments)} 规格={'有' if item['params'].get('规格参数') else '无'}"
                    )
                except Exception as e:
                    ctx.fail()
                    ctx.log(f"[{index}/{len(products)}] {pid} 失败：{type(e).__name__}: {e}", "error")
                if index < len(products):
                    time.sleep(delay)

        ctx.log("采集结束", "info")

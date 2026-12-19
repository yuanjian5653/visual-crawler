"""平台预置模板（八爪鱼的可视化模板思路）。"""

from __future__ import annotations

TEMPLATES = [
    {
        "key": "xiaomi_phone",
        "name": "小米商城 · 手机",
        "platform": "xiaomi",
        "available": True,
        "desc": "手机分类商品列表 + 款式(SKU)各价格 + 参数简介 + 评论（全部分页，每页 20）。详细规格需渲染参数页，较慢。",
        "config": {
            "keyword": "手机",
            "max_products": 20,
            "page_size": 20,
            "delay": 0.8,
            "timeout": 20,
            "retries": 2,
            "fetch_sku": True,
            "fetch_params": True,
            "fetch_comments": True,
            "max_comments": 0,
            "comment_page_size": 20,
            "comment_delay": 0.3,
            "fields": ["name", "price", "market_price", "sku", "params", "comments"],
            "steps": [
                {"type": "open", "title": "打开搜索页", "url": "https://www.mi.com/shop/search?keyword=手机"},
                {"type": "loop", "title": "翻页循环", "loop_type": "url_list"},
                {"type": "extract", "title": "提取列表字段", "fields": ["product_id", "name", "price", "market_price"]},
                {"type": "loop", "title": "逐个商品循环", "loop_type": "item_list"},
                {"type": "extract", "title": "调用商品详情接口", "fields": ["skus", "params"]},
                {"type": "loop", "title": "评论分页循环", "loop_type": "url_list"},
                {"type": "extract", "title": "提取评论字段", "fields": ["user", "content", "rating", "time"]},
                {"type": "extract", "title": "渲染参数页取规格", "fields": ["规格参数"]},
            ],
        },
    },
    {
        "key": "jd_goods",
        "name": "京东 · 商品（待适配）",
        "platform": "jd",
        "available": False,
        "desc": "第一版为占位模板：需要先处理签名与登录态。",
        "config": {"keyword": "手机", "max_products": 20, "field_placeholder": True},
    },
    {
        "key": "taobao_shop",
        "name": "淘宝/天猫 · 店铺（待适配）",
        "platform": "taobao",
        "available": False,
        "desc": "第一版为占位模板：必须登录（Cookie 凭证）+ 抓接口响应。",
        "config": {"keyword": "手机", "max_products": 20, "field_placeholder": True},
    },
    {
        "key": "pdd_goods",
        "name": "拼多多 · 商品（待适配）",
        "platform": "pdd",
        "available": False,
        "desc": "第一版为占位模板：登录门槛与风控较高。",
        "config": {"keyword": "手机", "max_products": 20, "field_placeholder": True},
    },
]


def list_templates() -> list[dict]:
    return TEMPLATES


def get_template(key: str) -> dict | None:
    for t in TEMPLATES:
        if t["key"] == key:
            return t
    return None

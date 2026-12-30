"""离线自检：不联网、不启动浏览器。

覆盖：流程校验 / 字段格式化 / schema 收集 / SQLite / 导出(CSV·JSON·XLSX) /
RunContext 行与子表落库+去重+预览 / 自动识别翻页打分 / REST API / 前端文件齐全 / 模板。
运行：.venv\\Scripts\\python.exe tests\\offline_check.py
"""
from __future__ import annotations

import io
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 用临时 DB，避免污染 data/app.db（放在项目 .tmp 下，结束清理）
(ROOT / ".tmp").mkdir(exist_ok=True)
TMP_DIR = Path(tempfile.mkdtemp(prefix="octo_check_", dir=str(ROOT / ".tmp")))
DB_FILE = TMP_DIR / "check.db"
os.environ["APP_DB_PATH"] = str(DB_FILE)

from app import data_model as dm  # noqa: E402
from app import db, templates  # noqa: E402
from app import layout as layout_mod  # noqa: E402
from app.autodetect import score_next_candidates  # noqa: E402
from app.engine.context import RunContext  # noqa: E402
from app.engine.formatters import apply_format  # noqa: E402
from app.export import export_csv, export_json, export_xlsx  # noqa: E402
from app.flow import collect_schema, iter_nodes, validate_flow, validate_task_payload  # noqa: E402

FAILS: list[str] = []
PASSES = 0


def check(name: str, cond, detail: str = ""):
    global PASSES
    if cond:
        PASSES += 1
        print(f"  ok   {name}")
    else:
        FAILS.append(f"{name} {detail}")
        print(f"  FAIL {name} {detail}")


def section(t):
    print(f"\n== {t} ==")


def main():
    db.set_db_path(DB_FILE)
    db.init_db()

    # ---------------- 模板 & 流程校验 ----------------
    section("模板与流程校验")
    tpls = templates.list_templates()
    check("模板数量 = 5", len(tpls) == 5, str([t["key"] for t in tpls]))
    check("books 模板存在且非骨架", any(t["key"] == "books" and not t["skeleton"] for t in tpls))
    for t in tpls:
        flow, settings, errors = validate_flow(t["flow"], t["settings"])
        check(f"模板 {t['key']} 校验通过", errors == [], str(errors[:2]))
    books = templates.get_template("books")
    bflow, bsettings, _ = validate_flow(books["flow"], books["settings"])
    schema = collect_schema(bflow, bsettings)
    check("books 主表字段 8 个且顺序正确",
          [c["key"] for c in schema["main"]] == ["title", "link", "price", "detail_title", "detail_price", "rating", "availability", "description"],
          str([c["key"] for c in schema["main"]]))
    check("books 子表 detail_rows 2 列", schema["subtables"].get("detail_rows", {}).get("columns") == [{"key": "name", "name": "参数名", "mode": "text"}, {"key": "value", "name": "参数值", "mode": "text"}], str(schema["subtables"]))
    check("books 子表显示名 = 商品参数", schema["subtables"]["detail_rows"]["title"] == "商品参数")

    # 小米模板：分类 → 系列 → 列表 → 详情（三层嵌套 + 循环变量）
    xiaomi = templates.get_template("xiaomi")
    check("xiaomi 模板存在且非骨架", xiaomi is not None and not xiaomi["skeleton"])
    xflow, xsettings, xerrors = validate_flow(xiaomi["flow"], xiaomi["settings"])
    check("xiaomi 模板校验通过", xerrors == [], str(xerrors[:2]))
    xschema = collect_schema(xflow, xsettings)
    check("xiaomi 主表 14 列且顺序正确",
          [c["key"] for c in xschema["main"]] == ["category", "series", "name", "price", "link", "image",
                                                  "detail_name", "detail_price", "sale_desc", "versions", "colors", "comment_link",
                                                  "satisfied_count", "satisfaction"],
          str([c["key"] for c in xschema["main"]]))
    check("xiaomi 主表 category/series 用循环变量取值", [c["mode"] for c in xschema["main"][:2]] == ["var", "var"])
    check("xiaomi 子表为 sku_options / review_tags / reviews（loop_vars 不进入 schema）",
          list(xschema["subtables"].keys()) == ["sku_options", "review_tags", "reviews"] and "loop_vars" not in xsettings["subtables"],
          str(list(xschema["subtables"].keys())))
    check("xiaomi 子表 sku_options 2 列", [c["key"] for c in xschema["subtables"]["sku_options"]["columns"]] == ["opt_type", "opt_values"])
    check("xiaomi 评论标签子表 review_tags 2 列", [c["key"] for c in xschema["subtables"]["review_tags"]["columns"]] == ["tag_name", "tag_count"]
          and xschema["subtables"]["review_tags"]["title"] == "评论标签")
    check("xiaomi 用户评论子表 reviews 6 列", [c["key"] for c in xschema["subtables"]["reviews"]["columns"]] ==
          ["reviewer", "review_date", "rating", "content", "likes", "review_link"]
          and xschema["subtables"]["reviews"]["title"] == "用户评论")
    check("xiaomi 延迟设置有随机抖动", xsettings["action_delay_ms"] == 700 and xsettings["action_delay_jitter_ms"] == 400,
          str((xsettings.get("action_delay_ms"), xsettings.get("action_delay_jitter_ms"))))
    # 京东 / 淘宝 / 拼多多：完整流程模板（搜索 → 列表 → 详情 + 评价子表）
    def count_type(nodes, ntype):
        n = 0
        for x in nodes or []:
            if x.get("type") == ntype:
                n += 1
            n += count_type(x.get("children") or [], ntype)
        return n

    for tkey, plat in (("jd", "jd.com"), ("taobao", "taobao.com"), ("pdd", "yangkeduo.com")):
        tpl = templates.get_template(tkey)
        check(f"{tkey} 模板存在、非骨架且平台正确", tpl is not None and not tpl["skeleton"] and tpl["platform"] == plat,
              str(tpl and (tpl["skeleton"], tpl["platform"])))
        tflow, tsettings, terrors = validate_flow(tpl["flow"], tpl["settings"])
        check(f"{tkey} 模板完整流程校验通过", terrors == [], str(terrors[:2]))
        tschema = collect_schema(tflow, tsettings)
        tmain = [c["key"] for c in tschema["main"]]
        check(f"{tkey} 主表含列表+详情字段",
              all(k in tmain for k in ("name", "price", "link", "image", "shop", "sales", "detail_name", "detail_price", "detail_image", "detail_shop")),
              str(tmain))
        check(f"{tkey} 评价子表 reviews 3 列",
              [c["key"] for c in tschema["subtables"].get("reviews", {}).get("columns", [])] == ["reviewer", "review_date", "content"],
              str(tschema["subtables"]))
        roots = tflow["flow"]
        check(f"{tkey} 含登录节点与关键步骤（循环/详情点击/提取/返回）",
              count_type(roots, "login") == 1 and count_type(roots, "loop_list") == 1 and count_type(roots, "extract") >= 3
              and count_type(roots, "click") == 1 and count_type(roots, "back") == 1,
              f"login={count_type(roots, 'login')} loop_list={count_type(roots, 'loop_list')} extract={count_type(roots, 'extract')} click={count_type(roots, 'click')} back={count_type(roots, 'back')}")
    jd_tpl = templates.get_template("jd")
    jd_flow, jd_settings, _ = validate_flow(jd_tpl["flow"], jd_tpl["settings"])
    jd_schema = collect_schema(jd_flow, jd_settings)
    check("jd 规格选项子表 sku_options 2 列",
          [c["key"] for c in jd_schema["subtables"].get("sku_options", {}).get("columns", [])] == ["opt_type", "opt_values"], str(jd_schema["subtables"]))
    jd_nodes = list(iter_nodes(jd_flow["flow"]))
    jd_open_search = next((n for n, _, _ in jd_nodes if n.get("id") == "jd_open_search"), {})
    check("jd 模板搜索关键词为「小米手机」",
          "%E5%B0%8F%E7%B1%B3%E6%89%8B%E6%9C%BA" in str(jd_open_search.get("url", "")), str(jd_open_search.get("url")))
    jd_filter = next((n for n, _, _ in jd_nodes if n.get("type") == "filter"), None)
    check(
        "jd 模板含店铺筛选节点（包含任一：小米京东自营旗舰店 / 小米官方旗舰店）",
        jd_filter is not None
        and jd_filter.get("match", {}).get("op") == "contains_any"
        and jd_filter.get("match", {}).get("values") == ["小米京东自营旗舰店", "小米官方旗舰店"]
        and jd_filter.get("source", {}).get("mode") == "text"
        and jd_filter.get("source", {}).get("target", {}).get("within") == "loop_item"
        and jd_filter.get("source", {}).get("target", {}).get("selector") == '.p-shop .curr-shop, .p-shop a, .p-shopnum a, span[class*="_name_"]',
        str(jd_filter),
    )
    jd_fields = {f.get("key"): f for n, _, _ in jd_nodes if n.get("id") == "jd_ext_list" for f in (n.get("fields") or [])}
    check(
        "jd 模板列表字段兼容新版搜索页（卡片/标题/价格/店铺/评价 + SKU 与链接来自 data-sku）",
        "goods_title_container" in jd_fields["name"]["target"]["selector"]
        and "_price_" in jd_fields["price"]["target"]["selector"]
        and "_name_" in jd_fields["shop"]["target"]["selector"]
        and "goods_volume" in jd_fields["sales"]["target"]["selector"]
        and jd_fields["sku"]["mode"] == "attr" and jd_fields["sku"]["attr"] == "data-sku" and jd_fields["sku"]["target"]["selector"] == ":scope"
        and jd_fields["link"]["attr"] == "data-sku" and jd_fields["link"]["target"]["selector"] == ":scope"
        and [x.get("op") for x in jd_fields["link"]["format"]] == ["prefix", "suffix"],
        str({k: (v.get("target"), v.get("attr")) for k, v in jd_fields.items()}),
    )
    jd_wait_list = next((n for n, _, _ in jd_nodes if n.get("id") == "jd_wait_list"), {})
    jd_click = next((n for n, _, _ in jd_nodes if n.get("id") == "jd_click_prod"), {})
    jd_next = next((n for n, _, _ in jd_nodes if n.get("id") == "jd_page"), {}).get("next", {})
    check(
        "jd 模板等待/点击/翻页选择器兼容新旧两版搜索页",
        "div.plugin_goodsCardWrapper" in jd_wait_list.get("target", {}).get("selector", "")
        and "goods_title_container" in jd_click.get("target", {}).get("selector", "")
        and "pagination_next" in jd_next.get("selector", ""),
        str((jd_wait_list.get("target"), jd_click.get("target"), jd_next)),
    )
    jd_detail = {f.get("key"): f for n, _, _ in jd_nodes if n.get("id") == "jd_ext_detail" for f in (n.get("fields") or [])}
    jd_wait_detail = next((n for n, _, _ in jd_nodes if n.get("id") == "jd_wait_detail"), {})
    check(
        "jd 模板详情字段兼容新版详情页（sku-title-name / product-price--value / top-name）",
        (jd_wait_detail.get("target") or {}).get("selector") == ".page-right-skuname .sku-title-name, .sku-name"
        and jd_detail["detail_name"]["target"]["selector"] == ".sku-title-name, .sku-name"
        and jd_detail["detail_price"]["target"]["selector"] == ".product-price--value, .summary-price .p-price .price, .p-price .price"
        and ".top-shop-info .top-name" in jd_detail["detail_shop"]["target"]["selector"],
        str(jd_detail),
    )
    jd_options = next((n for n, _, _ in jd_nodes if n.get("id") == "jd_ext_options"), {})
    jd_reviews = next((n for n, _, _ in jd_nodes if n.get("id") == "jd_ext_reviews"), {})
    check(
        "jd 模板规格/评价子表兼容新版详情页（specification-group / comment-root li.item）",
        ".specification-group" in jd_options.get("repeat", {}).get("selector", "")
        and jd_options["fields"][0]["target"]["selector"] == ".specification-group-label, .dt"
        and "specification-group-content" in jd_options["fields"][1]["target"]["selector"]
        and "#comment-root ul.list > li.item" in jd_reviews.get("repeat", {}).get("selector", "")
        and jd_reviews["fields"][0]["target"]["selector"] == ".nickname, .u-name, .user-info .name"
        and jd_reviews["fields"][2]["target"]["selector"] == ".info, .comment-con",
        str((jd_options.get("repeat"), jd_reviews.get("repeat"), jd_reviews.get("fields"))),
    )
    jd_prod_loop = next((n for n, _, _ in jd_nodes if n.get("id") == "jd_prod_loop"), {})
    jd_child_ids = [c.get("id") for c in (jd_prod_loop.get("children") or [])]
    check(
        "jd 模板商品循环顺序：提取列表字段 → 店铺筛选 → 点击进入详情",
        all(k in jd_child_ids for k in ("jd_ext_list", "jd_filter_shop", "jd_click_prod"))
        and jd_child_ids.index("jd_ext_list") < jd_child_ids.index("jd_filter_shop") < jd_child_ids.index("jd_click_prod"),
        str(jd_child_ids),
    )
    jd_page = next((n for n, _, _ in jd_nodes if n.get("id") == "jd_page"), {})
    jd_page_children = [c for c in (jd_page.get("children") or []) if isinstance(c, dict)]
    check("jd 模板翻页循环内先滚动加载再进入商品循环",
          len(jd_page_children) >= 1 and jd_page_children[0].get("type") == "scroll" and jd_page_children[0].get("mode") == "bottom",
          str([c.get("id") for c in jd_page_children]))

    # iframe 路径（frames）校验
    frflow = {"version": 1, "flow": [
        {"id": "f_open", "type": "open", "title": "打开", "url": "https://example.com/"},
        {"id": "f_click", "type": "click", "title": "点击", "target": {"selector_type": "css", "selector": "button", "nth": 0, "within": "page", "frames": [" #frameA ", "", "iframe#b"]}},
    ]}
    ff, _fs, fe = validate_flow(frflow, {})
    check("frames 合法时校验通过并清理空白", fe == [] and ff["flow"][1]["target"]["frames"] == ["#frameA", "iframe#b"], str((fe, ff["flow"][1]["target"].get("frames"))))
    badfr = {"version": 1, "flow": [{"id": "b_click", "type": "click", "title": "点击", "target": {"selector_type": "css", "selector": "a", "nth": 0, "within": "page", "frames": "iframe"}}]}
    _, _, efr = validate_flow(badfr, {})
    check("frames 非数组被拒绝", any("frames" in x for x in efr), str(efr))
    badfr2 = {"version": 1, "flow": [{"id": "b_click", "type": "click", "title": "点击", "target": {"selector_type": "css", "selector": "a", "nth": 0, "within": "page", "frames": ["iframe", 3]}}]}
    _, _, efr2 = validate_flow(badfr2, {})
    check("frames 含非字符串被拒绝", any("frames" in x for x in efr2), str(efr2))

    # 非法流程：mode=var 缺变量名 / 非法 within / 负数 wait_ms
    badv = {"version": 1, "flow": [{"id": "a", "type": "extract", "title": "提取", "table": "main",
                                    "fields": [{"key": "k", "name": "K", "mode": "var"}]}]}
    _, _, ev = validate_flow(badv, {})
    check("mode=var 缺 var 被拒绝", any("变量名" in x for x in ev), str(ev))
    badwl = {"version": 1, "flow": [{"id": "a", "type": "loop_list", "title": "循环", "items": {"selector_type": "css", "selector": "li", "nth": 0, "within": "page"}, "wait_ms": -1, "children": []}]}
    _, _, ewl = validate_flow(badwl, {})
    check("负数 loop_list.wait_ms 被拒绝", any("wait_ms" in x for x in ewl), str(ewl))
    badw = {"version": 1, "flow": [{"id": "a", "type": "click", "title": "点击",
                                    "target": {"selector_type": "css", "selector": "a", "nth": 0, "within": "loop_nope"}}]}
    _, _, ew = validate_flow(badw, {})
    check("非法 within 被拒绝", any("within" in x for x in ew), str(ew))
    okloop = {"version": 1, "flow": [{"id": "a", "type": "click", "title": "点击",
                                      "target": {"selector_type": "css", "selector": "a", "nth": 0, "within": "loop_outer2"}}]}
    _, _, eok = validate_flow(okloop, {})
    check("within=loop_outer2 校验通过", eok == [], str(eok))

    # 非法流程
    bad1 = {"version": 1, "flow": [{"id": "a", "type": "click", "title": "点击", "target": {"selector_type": "css", "selector": "", "nth": 0, "within": "page"}}]}
    _, _, e1 = validate_flow(bad1, {})
    check("空选择器被拒绝", any("选择器无效" in x for x in e1), str(e1))
    bad2 = {"version": 1, "flow": [
        {"id": "x", "type": "extract", "title": "提取1", "table": "main", "fields": [{"key": "k", "name": "K", "mode": "text", "target": {"selector_type": "css", "selector": "a", "nth": 0, "within": "page"}}]},
        {"id": "y", "type": "extract", "title": "提取2", "table": "main", "fields": [{"key": "k", "name": "K2", "mode": "text", "target": {"selector_type": "css", "selector": "b", "nth": 0, "within": "page"}}]},
    ]}
    _, _, e2 = validate_flow(bad2, {})
    check("重复字段 key 被拒绝", any("重复" in x for x in e2), str(e2))
    bad3 = {"version": 1, "flow": [{"id": "a", "type": "loop_page", "title": "翻页", "mode": "click_next", "next": {"selector_type": "css", "selector": "a.next", "nth": 0, "within": "page"}, "children": []}]}
    _, _, e3 = validate_flow(bad3, {})
    check("loop_page 缺 max_pages 用默认值可过", e3 == [], str(e3))
    bad4 = {"version": 1, "flow": [{"id": "a", "type": "unknown_x", "title": "?"}]}
    _, _, e4 = validate_flow(bad4, {})
    check("未知节点类型被拒绝", any("未知类型" in x for x in e4), str(e4))
    bad5 = {"version": 1, "flow": [{"id": "a", "type": "open", "title": "打开", "url": "ftp://x"}]}
    _, _, e5 = validate_flow(bad5, {})
    check("非 http 网址被拒绝", any("http" in x for x in e5), str(e5))
    bad6 = {"version": 1, "flow": [{"id": "a", "type": "loop_page", "title": "翻页", "mode": "url_template", "url_template": "https://x/list", "children": []}]}
    _, _, e6 = validate_flow(bad6, {})
    check("url_template 缺 {page} 被拒绝", any("{page}" in x for x in e6), str(e6))
    bad7 = {"version": 1, "flow": [{"id": "a", "type": "extract", "title": "提取", "table": "comments", "fields": [{"key": "c", "name": "评论", "mode": "text", "target": {"selector_type": "css", "selector": ".c", "nth": 0, "within": "page"}}]}]}
    f7, s7, e7 = validate_flow(bad7, {})
    check("子表自动登记到 settings.subtables", e7 == [] and "comments" in s7["subtables"] and s7["subtables"]["comments"]["columns"][0]["key"] == "c", str(s7.get("subtables")))
    check("validate_task_payload 容错空 flow", validate_task_payload(None, None)[2] != [])

    # 筛选节点校验
    flt_ok = {"version": 1, "flow": [{"id": "fl_l", "type": "loop_list", "title": "循环",
                                     "items": {"selector_type": "css", "selector": "li", "nth": 0, "within": "page"}, "children": [
        {"id": "fl_f", "type": "filter", "title": "筛选", "source": {"mode": "var", "var": "shop"},
         "match": {"op": "contains_any", "values": [" 小米官方旗舰店 ", ""]}},
    ]}]}
    ff_ok, _, efo = validate_flow(flt_ok, {})
    check("筛选节点（列表循环内）校验通过并清理关键词",
          efo == [] and ff_ok["flow"][0]["children"][0]["match"]["values"] == ["小米官方旗舰店"] and ff_ok["flow"][0]["children"][0]["on_mismatch"] == "skip_iteration",
          str((efo, ff_ok["flow"][0]["children"][0].get("match"))))
    flt_out = {"version": 1, "flow": [{"id": "fl_f", "type": "filter", "title": "筛选", "source": {"mode": "var", "var": "shop"},
                                        "match": {"op": "contains_any", "values": ["a"]}}]}
    _, _, efo2 = validate_flow(flt_out, {})
    check("筛选节点放在列表循环外被拒绝", any("列表循环" in x for x in efo2), str(efo2))
    flt_noval = {"version": 1, "flow": [{"id": "fl_l", "type": "loop_list", "title": "循环",
                                         "items": {"selector_type": "css", "selector": "li", "nth": 0, "within": "page"}, "children": [
        {"id": "fl_f", "type": "filter", "title": "筛选", "source": {"mode": "var", "var": "shop"},
         "match": {"op": "contains_any", "values": ["  "]}},
    ]}]}
    _, _, efo3 = validate_flow(flt_noval, {})
    check("筛选节点缺少关键词被拒绝", any("关键词" in x for x in efo3), str(efo3))
    flt_badre = {"version": 1, "flow": [{"id": "fl_l", "type": "loop_list", "title": "循环",
                                         "items": {"selector_type": "css", "selector": "li", "nth": 0, "within": "page"}, "children": [
        {"id": "fl_f", "type": "filter", "title": "筛选", "source": {"mode": "var", "var": "shop"},
         "match": {"op": "regex", "value": "("}},
    ]}]}
    _, _, efo4 = validate_flow(flt_badre, {})
    check("筛选节点非法正则被拒绝", any("正则" in x for x in efo4), str(efo4))
    flt_badsrc = {"version": 1, "flow": [{"id": "fl_l", "type": "loop_list", "title": "循环",
                                          "items": {"selector_type": "css", "selector": "li", "nth": 0, "within": "page"}, "children": [
        {"id": "fl_f", "type": "filter", "title": "筛选", "source": {"mode": "text", "target": {"selector_type": "css", "selector": "", "nth": 0, "within": "loop_item"}},
         "match": {"op": "contains", "value": "x"}},
    ]}]}
    _, _, efo5 = validate_flow(flt_badsrc, {})
    check("筛选节点选择器为空被拒绝", any("选择器无效" in x for x in efo5), str(efo5))

    # ---------------- 格式化 ----------------
    section("字段格式化")
    check("trim", apply_format("  hi  ", [{"op": "trim"}]) == "hi")
    check("collapse_space", apply_format(" a \n\t b ", [{"op": "collapse_space"}]) == "a b")
    check("replace", apply_format("abcabc", [{"op": "replace", "find": "a", "replace": "X"}]) == "XbcXbc")
    check("regex", apply_format("star-rating Three", [{"op": "regex", "pattern": r"star-rating\s+(\w+)", "replacement": r"\1"}]) == "Three")
    check("prefix/suffix 空值不加", apply_format("", [{"op": "prefix", "text": "¥"}]) == "" and apply_format("12", [{"op": "prefix", "text": "¥"}, {"op": "suffix", "text": "元"}]) == "¥12元")
    check("html_decode", apply_format("A &amp; B", [{"op": "html_decode"}]) == "A & B")
    check("链式 & 忽略未知操作", apply_format("  <b>x</b>  ", [{"op": "trim"}, {"op": "unknown"}, {"op": "regex", "pattern": "<[^>]+>", "replacement": ""}]) == "x")

    # ---------------- DB CRUD ----------------
    section("SQLite CRUD")
    task = db.create_task("测试任务", "描述", bflow, bsettings)
    check("create_task", task["id"] >= 1 and task["name"] == "测试任务")
    check("list_tasks node_count=9", db.list_tasks()[0]["node_count"] == 9, str(db.list_tasks()[0]["node_count"]))
    upd = db.update_task(task["id"], "改名", "", bflow, bsettings)
    check("update_task", upd["name"] == "改名")
    dup = db.duplicate_task(task["id"])
    check("duplicate_task", dup["name"] == "改名 (副本)" and dup["flow"]["flow"][0]["id"] == "n_open")
    db.delete_task(dup["id"])
    check("delete_task", db.get_task(dup["id"]) is None)
    db.save_session(task["id"], {"cookies": [{"name": "a", "value": "b"}], "origins": []}, "1 cookies · x.com")
    check("save_session + get_session", db.get_session(task["id"])["summary"] == "1 cookies · x.com")
    check("session_meta", db.get_session_meta(task["id"])["summary"] == "1 cookies · x.com")
    db.save_session(task["id"], {"cookies": [], "origins": []}, "覆盖")
    check("save_session upsert", db.get_session(task["id"])["summary"] == "覆盖")
    db.delete_session(task["id"])
    check("delete_session", db.get_session(task["id"]) is None)

    # ---------------- RunContext / 落库 / 去重 / 预览 ----------------
    section("RunContext：行/子表/去重/预览")

    class DummyCtx(RunContext):
        pass

    run = db.create_run(task["id"], bflow, bsettings)
    rid = run["id"]
    ctx = DummyCtx(flow=bflow, settings=bsettings, run_id=rid, preview_only=False)
    ctx.begin_row()
    ctx.add_main_values("main", {"title": "A", "link": "http://x/a", "price": "£1"})
    ctx.add_sub_row("detail_rows", {"name": "UPC", "value": "1"})
    ctx.add_sub_row("detail_rows", {"name": "Tax", "value": "0"})
    ctx.end_row()
    mid_stats = db.get_run(rid)["stats"]
    check("运行中每次落库实时写回 stats（主表/子表行数）",
          mid_stats.get("rows") == 1 and mid_stats.get("subtables", {}).get("detail_rows") == 2, str(mid_stats))
    ctx.set_pages(3)
    ctx.set_pages(2)
    check("翻页页数实时落库且只增不减", db.get_run(rid)["stats"].get("pages") == 3, str(db.get_run(rid)["stats"]))
    prog_run = db.create_run(task["id"], bflow, bsettings)
    pctx_prog = DummyCtx(flow=bflow, settings=bsettings, run_id=prog_run["id"], preview_only=False)
    pctx_prog.push_loop({"kind": "page", "index": 2, "node_id": "n_page", "title": "翻页循环"})
    pctx_prog.push_loop({"kind": "list", "index": 18, "node_id": "n_list", "title": "循环本页商品", "total": 60})
    prog1 = db.get_run(prog_run["id"])["stats"].get("progress") or {}
    check("循环进度实时写入 stats（页 + 列表项/总数/标题）",
          prog1.get("text") == "第 2 页 / 第 18/60 项 · 循环本页商品" and len(prog1.get("parts") or []) == 2,
          str(prog1))
    pctx_prog.pop_loop()
    prog2 = db.get_run(prog_run["id"])["stats"].get("progress") or {}
    check("退出内层循环后进度回到外层页", prog2.get("text") == "第 2 页", str(prog2))
    pctx_prog.pop_loop()
    prog3 = db.get_run(prog_run["id"])["stats"].get("progress")
    check("循环结束后清除进度", prog3 is None, str(prog3))
    ctx.begin_row()
    ctx.add_main_values("main", {"title": "A-dup", "link": "http://x/a", "price": "£9"})
    ctx.add_sub_row("detail_rows", {"name": "X", "value": "Y"})
    ctx.end_row()
    ctx.begin_row()  # 空行不落库
    ctx.end_row()
    ctx.begin_row()
    ctx.add_main_values("main", {"title": "B", "link": "http://x/b", "price": "£2"})
    ctx.end_row()
    ctx.finalize()
    items = db.all_items(rid)
    check("落库 2 条主行（去重 + 空行丢弃）", len(items) == 2, str(len(items)))
    check("去重保留第一行", items[0]["data"]["title"] == "A" and items[1]["data"]["title"] == "B")
    subs = db.all_subtable_rows(rid)
    check("子表只保留非重复主行的 2 行", len(subs.get("detail_rows", [])) == 2 and subs["detail_rows"][0]["parent_seq"] == 1, str(subs))
    check("count_items", db.count_items(rid, "main") == 2 and db.count_items(rid, "sub:detail_rows") == 2)
    page = db.get_items_page(rid, "sub:detail_rows", 0, 10)
    check("子表分页 parent_seq", [r["parent_seq"] for r in page] == [1, 1], str(page))
    check("get_items_page main", [r["data"]["title"] for r in db.get_items_page(rid, "main")] == ["A", "B"])

    # 预览模式（不写库）
    pctx = DummyCtx(flow=bflow, settings=bsettings, preview_only=True)
    evs = []
    pctx._emitter = evs.append
    pctx.begin_row()
    pctx.add_main_values("main", {"title": "P1", "link": "u1"})
    pctx.add_sub_row("detail_rows", {"name": "n", "value": "v"})
    pctx.end_row()
    pctx.finalize()
    check("预览不写库且产出 preview_rows", len(pctx.preview_rows) == 1 and len(db.all_items(rid)) == 2, str(pctx.preview_rows))
    check("预览 data 事件", any(e.get("t") == "data" and e.get("data", {}).get("title") == "P1" for e in evs))
    check("预览 stats", pctx.stats["rows"] == 1 and pctx.stats["subtables"].get("detail_rows") == 1)

    # 循环变量：外层循环层写入，内层循环继承读取（不产生数据行）
    lctx = DummyCtx(flow=bflow, settings=bsettings, preview_only=True)
    lctx.push_loop({"kind": "list", "index": 1, "root": object()})
    lctx.set_loop_vars({"v_category": "手机"})
    lctx.push_loop({"kind": "list", "index": 1, "root": object()})
    lctx.set_loop_vars({"v_series": "Xiaomi 数字旗舰"})
    check("循环变量：内层可读自身与外层变量", lctx.get_var("v_category") == "手机" and lctx.get_var("v_series") == "Xiaomi 数字旗舰")
    check("循环变量：不存在返回空串", lctx.get_var("nope") == "")
    check("循环变量：不写数据行", lctx.stats["rows"] == 0 and lctx.current_row is None)
    lctx.pop_loop()
    check("循环变量：内层弹出后只剩外层", lctx.get_var("v_series") == "" and lctx.get_var("v_category") == "手机")
    lctx.pop_loop()

    # ---------------- 运行设置：重试 / 跨运行去重 / 断点 ----------------
    section("运行设置：重试 / 跨运行去重 / 断点")
    from app.flow import normalize_settings  # noqa: E402

    dflt = normalize_settings({})
    check(
        "默认设置：retry_times=1 / retry_delay_ms=1000 / across_runs=False",
        dflt["retry_times"] == 1 and dflt["retry_delay_ms"] == 1000 and dflt["dedup"]["across_runs"] is False,
        str({k: dflt.get(k) for k in ("retry_times", "retry_delay_ms", "dedup")}),
    )
    _, ns, nerrs = validate_task_payload(
        {"version": 1, "flow": []},
        {"retry_times": 9, "retry_delay_ms": -5, "dedup": {"main": [" link ", "", "link", "title"], "across_runs": 1}},
    )
    check("设置规范化：retry_times 限制 0~5", not nerrs and ns["retry_times"] == 5, str(ns.get("retry_times")))
    check("设置规范化：retry_delay_ms 下限 0", ns["retry_delay_ms"] == 0, str(ns.get("retry_delay_ms")))
    check(
        "设置规范化：dedup.main 去空去重、across_runs 转布尔",
        ns["dedup"]["main"] == ["link", "title"] and ns["dedup"]["across_runs"] is True,
        str(ns["dedup"]),
    )

    dedup_flow = {"version": 1, "flow": [
        {"id": "d_open", "type": "open", "title": "打开", "url": "https://example.com", "wait_until": "domcontentloaded", "timeout_ms": 5000, "wait_after_ms": 0},
    ]}
    dedup_set = {"headless": True, "dedup": {"main": ["link"], "across_runs": True}}
    d_task = db.create_task("去重任务", "", dedup_flow, dedup_set)
    d_run1 = db.create_run(d_task["id"], dedup_flow, dedup_set)
    c1 = DummyCtx(flow=dedup_flow, settings=dedup_set, run_id=d_run1["id"], task_id=d_task["id"])
    c1.begin_row()
    c1.add_main_values("main", {"title": "A", "link": "u/a"})
    c1.end_row()
    c1.begin_row()
    c1.add_main_values("main", {"title": "A2", "link": "u/a"})
    c1.end_row()
    c1.begin_row()
    c1.add_main_values("main", {"title": "B", "link": "u/b"})
    c1.end_row()
    c1.begin_row()
    c1.add_main_values("main", {"title": "空键", "link": ""})
    c1.end_row()
    c1.finalize()
    check("跨运行去重：首次运行正常落库（同 run 内去重）", [i["data"]["title"] for i in db.all_items(d_run1["id"])] == ["A", "B", "空键"], str([i["data"]["title"] for i in db.all_items(d_run1["id"])]))
    d_run2 = db.create_run(d_task["id"], dedup_flow, dedup_set)
    c2 = DummyCtx(flow=dedup_flow, settings=dedup_set, run_id=d_run2["id"], task_id=d_task["id"])
    c2.begin_row()
    c2.add_main_values("main", {"title": "A-re", "link": "u/a"})
    c2.end_row()
    c2.begin_row()
    c2.add_main_values("main", {"title": "C", "link": "u/c"})
    c2.end_row()
    c2.finalize()
    check("跨运行去重：历史已采键跳过、新键写入", [i["data"]["title"] for i in db.all_items(d_run2["id"])] == ["C"], str([i["data"]["title"] for i in db.all_items(d_run2["id"])]))
    db.delete_task(d_task["id"])
    with db.db() as conn:
        left = conn.execute("SELECT COUNT(*) FROM task_dedupe").fetchone()[0]
    check("删除任务级联清理去重键", left == 0, str(left))

    ck_run = db.create_run(task["id"], bflow, bsettings)
    cctx = DummyCtx(flow=bflow, settings=bsettings, run_id=ck_run["id"])
    cctx.push_loop({"kind": "page", "index": 2, "node_id": "n_page"})
    cctx.push_loop({"kind": "list", "index": 1, "node_id": "n_list"})
    kb_inner = cctx.loop_checkpoint_key("n_inner")
    cctx.pop_loop()
    cctx.pop_loop()
    kb_outer = cctx.loop_checkpoint_key("n_page")
    check("断点键：嵌套循环带外层迭代号", kb_inner == "n_page@2/n_list@1/n_inner", kb_inner)
    check("断点键：外层循环只用自己的节点 id", kb_outer == "n_page", kb_outer)
    cctx.ckpt_mark(kb_outer, 2)
    saved_ck = db.get_run(ck_run["id"])["checkpoint"]
    check("断点写入 runs.checkpoint", '"n_page": 2' in (saved_ck or ""), str(saved_ck))
    cctx.checkpoint = {"loops": {kb_outer: 2, kb_inner: 3}}
    check("断点读取", cctx.ckpt_get(kb_outer) == 2 and cctx.ckpt_get(kb_inner) == 3 and cctx.ckpt_get("nope") == 0)
    cctx.clear_checkpoint()
    check("断点清除", (db.get_run(ck_run["id"])["checkpoint"] or "") == "")

    # ---------------- 日志 / 截图 ----------------
    section("日志与截图")
    db.add_log(rid, "info", "hello", "n1")
    db.add_log(rid, "error", "boom", "n2")
    logs = db.get_logs(rid)
    check("日志写入/读取", len(logs) >= 3 and logs[-1]["level"] == "error" and logs[-1]["message"] == "boom", str([log["message"] for log in logs]))
    check("日志增量 after_id", [log["message"] for log in db.get_logs(rid, after_id=logs[-2]["id"])] == ["boom"])
    shot_path = TMP_DIR / "s.png"
    shot_path.write_bytes(b"\x89PNG\r\n\x1a\n")
    sid = db.add_shot(rid, "n2", "fail", str(shot_path))
    got = db.get_shot(sid)
    check("截图记录", got is not None and got["node_id"] == "n2")
    run_detail = db.get_run(rid)
    check("get_run 带 shots 与 task_name", len(run_detail["shots"]) == 1 and run_detail["task_name"] == "改名")

    # ---------------- 导出 ----------------
    section("导出：CSV / JSON / XLSX")
    run_info = {"id": rid, "task_id": task["id"], "task_name": "改名", "status": "success", "finished_at": "2026-12-17 12:00:00"}
    csv_bytes = export_csv(run_info, schema)
    text = csv_bytes.decode("utf-8-sig")
    lines = text.strip().splitlines()
    check("CSV 带 BOM", csv_bytes.startswith(b"\xef\xbb\xbf"))
    check("CSV 表头 = 8 列中文名", lines[0].split(",")[0] == "标题" and len(lines[0].split(",")) == 8, lines[0])
    check("CSV 2 行数据", len(lines) == 3, str(len(lines)))
    j = json.loads(export_json(run_info, schema).decode("utf-8"))
    check("JSON 结构", j["run"]["id"] == rid and [r["title"] for r in j["main"]] == ["A", "B"] and len(j["subtables"]["detail_rows"]) == 2)
    check("JSON 字段按 schema 输出", j["main"][0]["price"] == "£1" and "detail_title" in j["main"][0])
    from openpyxl import load_workbook
    wb = load_workbook(io.BytesIO(export_xlsx(run_info, schema)))
    check("XLSX sheet: 主表 + 商品参数", wb.sheetnames == ["主表", "商品参数"], str(wb.sheetnames))
    ws = wb["主表"]
    check("XLSX 主表表头/数据", ws.cell(1, 1).value == "标题" and ws.cell(2, 1).value == "A" and ws.max_row == 3, f"{ws.cell(1,1).value},{ws.max_row}")
    ws2 = wb["商品参数"]
    check("XLSX 子表首列主表行号 + 列", ws2.cell(1, 1).value == "主表行号" and ws2.cell(1, 2).value == "参数名" and ws2.cell(2, 1).value == 1 and ws2.max_row == 3, f"{ws2.cell(1,1).value},{ws2.max_row}")
    weird_schema = {"main": [{"key": "a", "name": "A"}], "subtables": {
        "s1": {"title": "主表", "columns": [{"key": "x", "name": "X"}]},
        "s2": {"title": "a/b:c[d]*?", "columns": [{"key": "x", "name": "X"}]},
        "s3": {"title": "very_long_" + "x" * 40, "columns": [{"key": "x", "name": "X"}]},
    }}
    wb_weird = load_workbook(io.BytesIO(export_xlsx({"id": rid, "task_id": task["id"], "task_name": "t", "status": "success", "finished_at": ""}, weird_schema)))
    check(
        "XLSX 子表名非法字符/与主表重名/超长自动规避",
        len(wb_weird.sheetnames) == 4 and len(set(n.lower() for n in wb_weird.sheetnames)) == 4
        and all(len(n) <= 31 for n in wb_weird.sheetnames) and "主表" in wb_weird.sheetnames,
        str(wb_weird.sheetnames),
    )

    # ---------------- 字段布局（自定义字段放到哪个表） ----------------
    section("字段布局：自定义字段放到哪个表/列顺序/显示名")
    base_layout = layout_mod.base_schema_to_layout(schema)
    check(
        "默认布局 = 原 schema（主表列顺序 + 子表列齐全）",
        [c["key"] for c in base_layout["tables"]["main"]["columns"]] == [c["key"] for c in schema["main"]]
        and [c["key"] for c in base_layout["tables"]["sub:detail_rows"]["columns"]] == ["name", "value"]
        and all(c["from"] == "main" for c in base_layout["tables"]["main"]["columns"]),
        str(base_layout),
    )
    custom_in = {"version": 1, "tables": {
        "main": {"columns": [
            {"key": "link", "name": "商品链接"},
            {"key": "value", "name": "首个参数值"},
            {"key": "price", "name": "售价"},
        ]},
        "sub:detail_rows": {"columns": [
            {"key": "title", "name": "书名"},
            {"key": "name", "name": "参数名"},
            {"key": "unknown_key", "name": "未知"},
            {"key": "title", "name": "重复"},
        ]},
        "sub:ghost": {"columns": [{"key": "name", "name": "x"}]},
    }}
    norm = layout_mod.normalize_layout(custom_in, schema)
    cols_main = [c["key"] for c in norm["tables"]["main"]["columns"]]
    cols_sub = [c["key"] for c in norm["tables"]["sub:detail_rows"]["columns"]]
    check(
        "布局规范化：换表/改名/排序保留，未知/重复/未知表丢弃，漏掉字段补回原表",
        cols_main[:3] == ["link", "value", "price"]
        and norm["tables"]["main"]["columns"][1]["from"] == "sub:detail_rows"
        and norm["tables"]["main"]["columns"][2]["name"] == "售价"
        and cols_sub[:2] == ["title", "name"]
        and norm["tables"]["sub:detail_rows"]["columns"][0]["from"] == "main"
        and "unknown_key" not in cols_sub and len(cols_sub) == len(set(cols_sub))
        and "sub:ghost" not in norm["tables"]
        and set(cols_main + cols_sub) == {c["key"] for c in schema["main"]} | {"name", "value"},
        str((cols_main, cols_sub)),
    )
    eff = layout_mod.layout_to_schema(norm, schema)
    check(
        "生效 schema 保留显示名/顺序与列来源 from",
        [c["key"] for c in eff["main"]] == cols_main and eff["main"][2]["name"] == "售价"
        and eff["main"][1]["from"] == "sub:detail_rows"
        and eff["subtables"]["detail_rows"]["columns"][0]["name"] == "书名"
        and eff["subtables"]["detail_rows"]["columns"][0]["from"] == "main",
        str(eff),
    )
    mrows = layout_mod.resolve_main_rows(rid, eff)
    srows = layout_mod.resolve_sub_rows(rid, "detail_rows", eff)
    check(
        "跨表取值：子表→主表取同主表行原表第一个非空值（A=1，B 空）",
        [r["data"].get("value") for r in mrows] == ["1", ""] and [r["data"].get("price") for r in mrows] == ["£1", "£2"],
        str([r["data"] for r in mrows]),
    )
    check(
        "跨表取值：主表→子表复制到该子表每一行（书名 A）",
        [r["data"].get("title") for r in srows] == ["A", "A"] and [r["data"].get("name") for r in srows] == ["UPC", "Tax"],
        str([r["data"] for r in srows]),
    )
    csv_layout = export_csv(run_info, eff).decode("utf-8-sig").strip().splitlines()
    check(
        "导出 CSV 按自定义布局：表头改名/顺序、跨表列有值",
        csv_layout[0].startswith("商品链接,首个参数值,售价,") and csv_layout[1].split(",")[1] == "1" and len(csv_layout) == 3,
        str(csv_layout[:2]),
    )
    j_layout = json.loads(export_json(run_info, eff).decode("utf-8"))
    check(
        "导出 JSON 按自定义布局：主表含移入的 value、子表含移入的 title",
        j_layout["main"][0].get("value") == "1" and "title" not in j_layout["main"][0]
        and j_layout["subtables"]["detail_rows"][0].get("title") == "A" and j_layout["subtables"]["detail_rows"][0].get("name") == "UPC",
        str(j_layout["main"][:1]) + str(j_layout["subtables"]["detail_rows"][:1]),
    )
    wb_layout = load_workbook(io.BytesIO(export_xlsx(run_info, eff)))
    ws_main = wb_layout["主表"]
    ws_sub = wb_layout["detail_rows"] if "detail_rows" in wb_layout.sheetnames else wb_layout[wb_layout.sheetnames[1]]
    check(
        "导出 Excel 按自定义布局：主表表头/值、子表移入列有值",
        ws_main.cell(1, 2).value == "首个参数值" and ws_main.cell(2, 2).value == "1"
        and ws_sub.cell(1, 2).value == "书名" and ws_sub.cell(2, 2).value == "A" and ws_sub.cell(2, 3).value == "UPC",
        f"{ws_main.cell(1,2).value}/{ws_main.cell(2,2).value} | {ws_sub.cell(1,2).value}/{ws_sub.cell(2,2).value}/{ws_sub.cell(2,3).value}",
    )
    check("layout_to_schema：所有字段被移走的子表不进入生效 schema",
          "detail_rows" not in layout_mod.layout_to_schema(
              {"version": 1, "tables": {"main": {"columns": [{"key": "name", "name": "参数名"}, {"key": "value", "name": "值"}]}}, "sub:detail_rows": {"columns": []}},
              {"main": [{"key": "title", "name": "标题", "mode": "text"}], "subtables": {"detail_rows": {"title": "参数", "columns": [{"key": "name", "name": "参数名", "mode": "text"}, {"key": "value", "name": "值", "mode": "text"}]}}},
          )["subtables"])

    # ---------------- 任务级数据模型（Power BI 风格） ----------------
    section("任务级数据模型：建表/行来源/字段池/连接/快照/宽表")
    _dummy_t = {"selector_type": "css", "selector": ".x", "nth": 0, "within": "page"}
    MODEL_FLOW = {"version": 1, "flow": [
        {"id": "m_e1", "type": "extract", "title": "主表提取", "table": "main", "fields": [
            {"key": "order_id", "name": "订单号", "mode": "text", "target": _dummy_t},
            {"key": "customer", "name": "客户", "mode": "text", "target": _dummy_t},
            {"key": "summary_ref", "name": "汇总关联号", "mode": "text", "target": _dummy_t},
            {"key": "amount", "name": "金额", "mode": "text", "target": _dummy_t},
            {"key": "chain_note", "name": "链备注", "mode": "text", "target": _dummy_t},
        ]},
        {"id": "m_e2", "type": "extract", "title": "明细提取", "table": "items", "fields": [
            {"key": "item_order_id", "name": "订单号", "mode": "text", "target": _dummy_t},
            {"key": "sku", "name": "商品", "mode": "text", "target": _dummy_t},
            {"key": "qty", "name": "数量", "mode": "text", "target": _dummy_t},
            {"key": "copy_sku", "name": "副商品", "mode": "text", "target": _dummy_t},
        ]},
        {"id": "m_e3", "type": "extract", "title": "标签提取", "table": "tags", "fields": [
            {"key": "tag", "name": "标签", "mode": "text", "target": _dummy_t},
        ]},
    ]}
    MODEL_SETTINGS = {"subtables": {"items": {"name": "商品明细", "columns": []}, "tags": {"name": "标签", "columns": []}}}
    mbase = collect_schema(MODEL_FLOW, MODEL_SETTINGS)
    check("模型基础 schema：主表 5 列 + items 4 列 + tags 1 列",
          [c["key"] for c in mbase["main"]] == ["order_id", "customer", "summary_ref", "amount", "chain_note"]
          and [c["key"] for c in mbase["subtables"]["items"]["columns"]] == ["item_order_id", "sku", "qty", "copy_sku"]
          and [c["key"] for c in mbase["subtables"]["tags"]["columns"]] == ["tag"], str(mbase))
    dm_def = dm.default_model(mbase)
    check("默认模型：主表 + 原有子表，字段按原表归位、无池无连接",
          [t["id"] for t in dm_def["tables"]] == ["main", "sub:items", "sub:tags"]
          and [c["key"] for c in dm_def["tables"][0]["columns"]] == ["order_id", "customer", "summary_ref", "amount", "chain_note"]
          and dm_def["pool"] == [] and dm_def["relations"] == [],
          str([(t["id"], [c["key"] for c in t["columns"]]) for t in dm_def["tables"]]))

    def _col(k, n=None, **extra):
        return {"key": k, "name": n or k, **extra}

    MODEL_M1 = {
        "version": 1, "view": {"zoom": 1.2},
        "tables": [
            {"id": "main", "name": "商品主表", "kind": "main", "origin": "main", "row_source": None, "x": 40, "y": 40,
             "columns": [_col("order_id", "订单号"), _col("customer", "客户")]},
            {"id": "sub:items", "name": "商品明细", "kind": "sub", "origin": "sub:items", "row_source": "main", "x": 420, "y": 40,
             "columns": [_col("item_order_id", "订单号"), _col("sku", "商品"), _col("qty", "数量")]},
            {"id": "sub:tags", "name": "标签", "kind": "sub", "origin": "sub:tags", "row_source": "main", "x": 420, "y": 300,
             "columns": [_col("tag", "标签")]},
            {"id": "t_summary", "name": "汇总表", "kind": "custom", "origin": None, "row_source": "main", "x": 800, "y": 40,
             "columns": [_col("summary_ref", "关联订单号"), _col("amount", "金额")]},
            {"id": "t_chain", "name": "链路表", "kind": "custom", "origin": None, "row_source": "t_summary", "x": 1160, "y": 40,
             "columns": [_col("chain_note", "链备注")]},
            {"id": "t_items_copy", "name": "明细副表", "kind": "custom", "origin": None, "row_source": "sub:items", "x": 800, "y": 300,
             "columns": [_col("copy_sku", "副商品")]},
        ],
        "pool": [],
        "relations": [
            {"id": "rel_1", "from_table": "main", "from_field": "order_id", "to_table": "sub:items", "to_field": "item_order_id", "cardinality": "1:N", "direction": "single"},
            {"id": "rel_2", "from_table": "main", "from_field": "order_id", "to_table": "t_summary", "to_field": "summary_ref", "cardinality": "1:N", "direction": "single"},
            {"id": "rel_3", "from_table": "sub:items", "from_field": "sku", "to_table": "t_items_copy", "to_field": "copy_sku", "cardinality": "1:N", "direction": "both"},
        ],
    }
    m1, m1_errs = dm.normalize_model(MODEL_M1, mbase, strict=True)
    check("模型规范化：保存显示名/顺序/位置/缩放/行来源/连接（正常无错误）",
          m1_errs == [] and [t["id"] for t in m1["tables"]] == ["main", "sub:items", "sub:tags", "t_summary", "t_chain", "t_items_copy"]
          and m1["tables"][0]["name"] == "商品主表" and m1["tables"][0]["x"] == 40
          and m1["tables"][3]["row_source"] == "main" and m1["tables"][4]["row_source"] == "t_summary"
          and m1["view"]["zoom"] == 1.2 and len(m1["relations"]) == 3
          and m1["relations"][0]["cardinality"] == "1:N" and m1["relations"][2]["direction"] == "both",
          str((m1_errs, m1.get("view"), m1.get("relations"))))
    m_sync, ms_errs = dm.normalize_model({
        "tables": [
            {"id": "main", "columns": [{"key": "order_id"}], "x": 10, "y": 20},
            {"id": "sub:items", "columns": [{"key": "qty"}, {"key": "ghost_key"}]},
            {"id": "t_summary", "name": "汇总", "row_source": "t_chain", "columns": [{"key": "amount", "name": "金额2"}]},
            {"id": "t_chain", "name": "链", "row_source": "t_summary", "columns": [{"key": "chain_note"}]},
        ],
        "pool": [{"key": "tag", "name": "标签池"}],
        "relations": [{"from_table": "main", "from_field": "order_id", "to_table": "sub:items", "to_field": "item_order_id", "cardinality": "1:N"}],
    }, mbase, strict=False)
    m_sync_map = {t["id"]: t for t in m_sync["tables"]}
    check("模型同步：新字段回原表、未知字段丢弃、字段池保留、循环行来源回退主表",
          [c["key"] for c in m_sync_map["sub:items"]["columns"]] == ["qty", "item_order_id", "sku", "copy_sku"]
          and "ghost_key" not in [c["key"] for c in m_sync_map["main"]["columns"]]
          and m_sync_map["t_summary"]["row_source"] == "main" and m_sync_map["t_chain"]["row_source"] == "main"
          and [c["key"] for c in m_sync["pool"]] == ["tag"] and any(t["id"] == "sub:tags" for t in m_sync["tables"])
          and all(c["key"] != "tag" for t in m_sync["tables"] for c in t["columns"]),
          str(([c["key"] for c in m_sync_map["sub:items"]["columns"]], m_sync.get("pool"), [(t["id"], t["row_source"]) for t in m_sync["tables"]])))
    _, cyc_errs = dm.normalize_model({"tables": [
        {"id": "t_a", "name": "A", "row_source": "t_b", "columns": []},
        {"id": "t_b", "name": "B", "row_source": "t_a", "columns": []},
    ]}, mbase, strict=True)
    check("模型校验：行来源循环依赖报错", any("循环" in x for x in cyc_errs), str(cyc_errs))
    m_pool = {**dm.default_model(mbase)}
    m_pool["pool"] = [{"key": "tag", "name": "标签池"}]
    for t in m_pool["tables"]:
        t["columns"] = [c for c in t["columns"] if c["key"] != "tag"]
    mp, _ = dm.normalize_model(m_pool, mbase, strict=False)
    mp_schema = dm.model_to_schema(mp, mbase)
    check("字段池：字段唯一归属池中、原 sub:tags 表无字段时不进入生效 schema",
          [c["key"] for c in mp["pool"]] == ["tag"] and "sub:tags" not in mp_schema["subtables"]
          and all(t["id"] != "sub:tags" for t in mp_schema["tables"]),
          str(([c["key"] for c in mp["pool"]], list(mp_schema["subtables"]))))

    # 测试数据：2 条主表行 + 3 条明细 + 3 条标签
    mrun = db.create_run(task["id"], MODEL_FLOW, MODEL_SETTINGS, model=m1)
    mrid = mrun["id"]
    i1 = db.add_item(mrid, 1, {"order_id": "O1", "customer": "张三", "summary_ref": "O1", "amount": "100", "chain_note": "C1"})
    i2 = db.add_item(mrid, 2, {"order_id": "O2", "customer": "李四", "summary_ref": "O2", "amount": "200", "chain_note": "C2"})
    db.add_subtable_row(mrid, i1, "items", 1, {"item_order_id": "O1", "sku": "手机", "qty": "1", "copy_sku": "手机"})
    db.add_subtable_row(mrid, i1, "items", 2, {"item_order_id": "O1", "sku": "耳机", "qty": "2", "copy_sku": "耳机"})
    db.add_subtable_row(mrid, i2, "items", 1, {"item_order_id": "O2", "sku": "平板", "qty": "3", "copy_sku": "平板"})
    db.add_subtable_row(mrid, i1, "tags", 1, {"tag": "加急"})
    db.add_subtable_row(mrid, i1, "tags", 2, {"tag": "会员"})
    db.add_subtable_row(mrid, i2, "tags", 1, {"tag": "普通"})
    m_schema = dm.model_to_schema(m1, mbase)
    check("模型生效 schema：表顺序/主表列/自定义表/关系/字段池",
          [t["id"] for t in m_schema["tables"]] == ["main", "sub:items", "sub:tags", "t_summary", "t_chain", "t_items_copy"]
          and [c["key"] for c in m_schema["main"]] == ["order_id", "customer"]
          and len(m_schema["relations"]) == 3 and m_schema["tables"][0]["name"] == "商品主表",
          str([(t["id"], [c["key"] for c in t["columns"]]) for t in m_schema["tables"]]))
    runner = dm.ModelRunner(mrid, m1, mbase)
    r_main = runner.rows_public("main")
    r_sum = runner.rows_public("t_summary")
    r_chain = runner.rows_public("t_chain")
    r_copy = runner.rows_public("t_items_copy")
    check("行解析：主表字段已移走（amount 不再在主表 data）", [r["data"] for r in r_main] == [
        {"order_id": "O1", "customer": "张三"}, {"order_id": "O2", "customer": "李四"}], str(r_main))
    check("行解析：新建表行来源=主表（每主表行 1 行）并取主表字段",
          [r["data"] for r in r_sum] == [{"summary_ref": "O1", "amount": "100"}, {"summary_ref": "O2", "amount": "200"}], str(r_sum))
    check("行解析：行来源链式（t_chain → t_summary → main）",
          [r["data"].get("chain_note") for r in r_chain] == ["C1", "C2"], str(r_chain))
    check("行解析：新建表行来源=原流程子表（t_items_copy → sub:items，沿用明细行数并取原始字段）",
          [r["data"].get("copy_sku") for r in r_copy] == ["手机", "耳机", "平板"], str(r_copy))
    rc = runner.relation_checks()
    check("关系校验：1 端字段唯一时全部通过",
          len(rc) == 3 and all(c["ok"] for c in rc) and runner.relations_ok(), str([(c["id"], c["ok"], c["message"]) for c in rc]))
    check("连接可达表：仅通过连接与主表可达且有字段的表（子表互连路径可达，未连接的 sub:tags/t_chain 不在内）",
          [t["id"] for t in runner.connected_targets()] == ["sub:items", "t_summary", "t_items_copy"],
          str([t["id"] for t in runner.connected_targets()]))
    dw = dm.build_detail_wide(runner, m1, ["order_id", "customer"], [
        {"table": "sub:items", "fields": [{"key": "qty"}, {"key": "sku"}]},
        {"table": "t_summary", "fields": [{"key": "amount"}]},
        {"table": "t_items_copy", "fields": [{"key": "copy_sku"}]},
    ])
    check("明细宽表（LEFT JOIN）：主表为基准按连接拼子表记录，多表按路径逐级 JOIN",
          len(dw["rows"]) == 3
          and [r["order_id"] for r in dw["rows"]] == ["O1", "O1", "O2"]
          and [r["sku"] for r in dw["rows"]] == ["手机", "耳机", "平板"]
          and [r["qty"] for r in dw["rows"]] == ["1", "2", "3"]
          and [r["amount"] for r in dw["rows"]] == ["100", "100", "200"]
          and [r["copy_sku"] for r in dw["rows"]] == ["手机", "耳机", "平板"]
          and [c["label"] for c in dw["columns"]][:4] == ["商品主表·订单号", "商品主表·客户", "商品明细·数量", "商品明细·商品"],
          str(dw["rows"]))
    aw = dm.build_aggregate_wide(runner, m1, ["order_id"], [
        {"table": "sub:items", "fields": [{"key": "qty", "agg": "sum"}]},
        {"table": "t_items_copy", "fields": [{"key": "copy_sku", "agg": "distinct_join"}]},
    ])
    check("聚合宽表：主表保持一行，数值求和 / 去重拼接",
          len(aw["rows"]) == 2 and [r["qty"] for r in aw["rows"]] == [3, 3]
          and [r["copy_sku"] for r in aw["rows"]] == ["手机、耳机", "平板"],
          str(aw["rows"]))
    agg_cases = {
        "first": dm.aggregate_values(["1", "2", ""], "first"),
        "distinct_join": dm.aggregate_values(["b", "a", "b"], "distinct_join"),
        "count": dm.aggregate_values(["1", "", "2"], "count"),
        "sum": dm.aggregate_values(["1", "2.5", "x"], "sum"),
        "avg": dm.aggregate_values(["1", "2"], "avg"),
        "max": dm.aggregate_values(["1", "5", "3"], "max"),
        "min": dm.aggregate_values(["¥4", "2"], "min"),
    }
    check("聚合函数：首非空/去重拼接/计数/求和/平均/最大/最小（文本数值自动转换、非数字忽略）",
          agg_cases == {"first": "1", "distinct_join": "b、a", "count": 2, "sum": 3.5, "avg": 1.5, "max": 5, "min": 2}, str(agg_cases))

    # 关系校验失败：sub:items.item_order_id 作 1 端（O1 重复）
    m_bad = {**m1, "relations": m1["relations"] + [
        {"id": "rel_bad", "from_table": "sub:items", "from_field": "item_order_id", "to_table": "t_summary", "to_field": "amount", "cardinality": "1:N", "direction": "single"},
    ]}
    m_bad, _ = dm.normalize_model(m_bad, mbase, strict=False)
    mrun_bad = db.create_run(task["id"], MODEL_FLOW, MODEL_SETTINGS, model=m_bad)
    mb_id = mrun_bad["id"]
    bi1 = db.add_item(mb_id, 1, {"order_id": "O1", "customer": "张三", "summary_ref": "O1", "amount": "100", "chain_note": "C1"})
    bi2 = db.add_item(mb_id, 2, {"order_id": "O2", "customer": "李四", "summary_ref": "O2", "amount": "200", "chain_note": "C2"})
    db.add_subtable_row(mb_id, bi1, "items", 1, {"item_order_id": "O1", "sku": "手机", "qty": "1", "copy_sku": "手机"})
    db.add_subtable_row(mb_id, bi1, "items", 2, {"item_order_id": "O1", "sku": "耳机", "qty": "2", "copy_sku": "耳机"})
    db.add_subtable_row(mb_id, bi2, "items", 1, {"item_order_id": "O2", "sku": "平板", "qty": "3", "copy_sku": "平板"})
    bad_runner = dm.ModelRunner(mb_id, m_bad, mbase)
    bad_checks = bad_runner.relation_checks()
    bad_rel = next((c for c in bad_checks if c["id"] == "rel_bad"), {})
    check("关系校验：1 端字段重复时标出不通过及重复值（O1 ×2）",
          bad_rel.get("ok") is False and "O1" in str(bad_rel.get("issues")) and "不唯一" in bad_rel.get("message", ""),
          str(bad_rel))
    m_info = {"id": mrid, "task_id": task["id"], "task_name": "模型测试", "status": "success", "finished_at": "2026-12-23 12:00:00"}
    csv_m = export_csv(m_info, m_schema, main_resolver=lambda sch: runner.rows_public("main")).decode("utf-8-sig").strip().splitlines()
    check("模型导出 CSV：主表使用模型列（改名/顺序/移走字段不导出）",
          csv_m == ["订单号,客户", "O1,张三", "O2,李四"], str(csv_m))
    wb_m = load_workbook(io.BytesIO(export_xlsx(
        m_info, m_schema,
        main_resolver=lambda sch: runner.rows_public("main"),
        sub_resolver=lambda key, sch: runner.rows_public(key),
        extra_sheets=[{"title": "明细宽表", "columns": dw["columns"], "rows": dw["rows"]}],
        main_title="商品主表",
    )))
    check("模型导出 Excel：主表名/子表 sheet/附加宽表 sheet",
          wb_m.sheetnames == ["商品主表", "商品明细", "标签", "汇总表", "链路表", "明细副表", "明细宽表"]
          and wb_m["商品主表"].cell(1, 1).value == "订单号" and wb_m["明细宽表"].cell(1, 3).value == "商品明细·数量",
          str(wb_m.sheetnames))
    fk_cols = runner.relation_fk_columns("sub:items")
    fk_vals = runner.fk_values_for_rows("sub:items")
    check("导出附带关联外键：N 端表按关系生成外键列并取 1 端主表关联字段值",
          len(fk_cols) == 1 and fk_cols[0]["name"] == "关联外键 · 商品主表·订单号"
          and [fk_vals.get(i, {}).get(fk_cols[0]["key"]) for i in (1, 2, 3)] == ["O1", "O1", "O2"]
          and runner.relation_fk_columns("sub:tags") == [],
          str((fk_cols, fk_vals)))
    j_m = json.loads(export_json(m_info, m_schema,
                                main_resolver=lambda sch: runner.rows_public("main"),
                                sub_resolver=lambda key, sch: runner.rows_public(key)).decode("utf-8"))
    check("模型导出 JSON：按表 id 输出子表与行数据",
          j_m["main"][0] == {"seq": 1, "order_id": "O1", "customer": "张三"}
          and [r["copy_sku"] for r in j_m["subtables"]["t_items_copy"]] == ["手机", "耳机", "平板"]
          and len(j_m["subtables"]["tags"]) == 3,
          str(j_m["main"][:1]) + str(list(j_m["subtables"])))

    # ---------------- 引擎逻辑修复回归 ----------------
    section("引擎逻辑：StopAfter 传播 / 翻页每页成行 / 孤立运行清理")
    import asyncio as _asyncio  # noqa: E402

    from app.engine import nodes as _nodes_mod  # noqa: E402
    from app.engine.errors import StopRun as _StopRun  # noqa: E402
    from app.engine.interpreter import FlowInterpreter  # noqa: E402

    # 1) StopAfter：只有最外层 run 吞掉；嵌套循环 children 的 run 必须上抛，命中即停
    calls: list[tuple[str, int]] = []
    orig_handlers = dict(_nodes_mod.HANDLERS)

    async def _fake_loop(interp, node):
        for i in range(3):
            interp.ctx.push_loop({"kind": "list", "index": i + 1, "node_id": node["id"]})
            try:
                await interp.run(node.get("children") or [])
            finally:
                interp.ctx.pop_loop()

    async def _fake_mark(interp, node):
        calls.append((node["id"], interp.ctx.loop_stack[-1]["index"] if interp.ctx.loop_stack else 1))

    _nodes_mod.HANDLERS["loop_list"] = _fake_loop
    _nodes_mod.HANDLERS["extract"] = _fake_mark
    try:
        sflow = {"version": 1, "flow": [
            {"id": "n_loop", "type": "loop_list", "title": "循环", "items": {"selector_type": "css", "selector": "li", "nth": 0, "within": "page"}, "children": [
                {"id": "n_a", "type": "extract", "title": "a", "fields": [{"key": "a", "name": "a"}]},
                {"id": "n_b", "type": "extract", "title": "b", "fields": [{"key": "b", "name": "b"}]},
            ]},
            {"id": "n_after", "type": "extract", "title": "after", "fields": [{"key": "c", "name": "c"}]},
        ]}
        iset = {"action_delay_ms": 0, "action_delay_jitter_ms": 0}
        ictx = RunContext(flow=sflow, settings=iset, preview_only=True)
        interp = FlowInterpreter(ictx, session=object())
        _asyncio.run(interp.run_to(sflow["flow"], "n_a"))
        check("运行到选中（循环内第一个子节点）：只执行一项即停止", calls == [("n_a", 1)], str(calls))
        calls.clear()
        _asyncio.run(interp.run_to(sflow["flow"], "n_b"))
        check("运行到选中（循环内靠后子节点）：同样只执行一项即停止", calls == [("n_a", 1), ("n_b", 1)], str(calls))
        calls.clear()
        _asyncio.run(interp.run_to(sflow["flow"], "n_after"))
        check("运行到循环之后的节点：循环完整跑完 3 项再执行后续节点", calls == [("n_a", 1), ("n_b", 1), ("n_a", 2), ("n_b", 2), ("n_a", 3), ("n_b", 3), ("n_after", 1)], str(calls))
    finally:
        _nodes_mod.HANDLERS.clear()
        _nodes_mod.HANDLERS.update(orig_handlers)

    # 2) 翻页循环：每页独立成行；嵌套列表循环不产生额外页面行；中途停止丢弃未完成页行
    class _FakePage:
        def __init__(self):
            self.url = "https://example.com/list?page=1"

        async def goto(self, url, wait_until=None, timeout=None):
            self.url = url

        async def evaluate(self, js, *a):
            return 0

    class _FakeSession:
        def __init__(self, page):
            self.page = page

    class _FakeInterp:
        def __init__(self, ctx, fn):
            self.ctx = ctx
            self.fn = fn

        async def run(self, children):
            await self.fn(self.ctx)

    ptpl = {
        "id": "n_pg", "type": "loop_page", "title": "翻页", "mode": "url_template",
        "url_template": "https://example.com/list?page={page}", "max_pages": 3, "wait_after_click_ms": 0,
        "children": [{"id": "n_x", "type": "extract", "title": "x", "table": "main", "fields": []}],
    }
    pset = {"action_delay_ms": 0, "action_delay_jitter_ms": 0}

    async def _add_page(ctx):
        ctx.add_main_values("main", {"page": str(ctx.page_no), "title": f"第{ctx.page_no}页"})

    pctx = RunContext(session=_FakeSession(_FakePage()), flow={"version": 1, "flow": []}, settings=pset, preview_only=True)
    _asyncio.run(_nodes_mod.h_loop_page(_FakeInterp(pctx, _add_page), ptpl))
    check("URL 翻页循环：每页直接提取各成一行（3 页 = 3 行）", [r["data"].get("page") for r in pctx.preview_rows] == ["1", "2", "3"], str(pctx.preview_rows))

    async def _nested_list(ctx):
        for j in (1, 2):
            ctx.begin_row()
            ctx.add_main_values("main", {"page": str(ctx.page_no), "item": f"{ctx.page_no}-{j}"})
            ctx.end_row()

    pctx2 = RunContext(session=_FakeSession(_FakePage()), flow={"version": 1, "flow": []}, settings=pset, preview_only=True)
    _asyncio.run(_nodes_mod.h_loop_page(_FakeInterp(pctx2, _nested_list), dict(ptpl, max_pages=2)))
    check("翻页内嵌套列表循环：只产生列表项行，无额外页面空行", [r["data"].get("item") for r in pctx2.preview_rows] == ["1-1", "1-2", "2-1", "2-2"], str(pctx2.preview_rows))

    async def _stop_mid(ctx):
        ctx.add_main_values("main", {"page": str(ctx.page_no), "title": "半行"})
        if ctx.page_no == 2:
            raise _StopRun()

    pctx3 = RunContext(session=_FakeSession(_FakePage()), flow={"version": 1, "flow": []}, settings=pset, preview_only=True)
    _stopped = False
    try:
        _asyncio.run(_nodes_mod.h_loop_page(_FakeInterp(pctx3, _stop_mid), ptpl))
    except _StopRun:
        _stopped = True
    check("翻页中途停止：丢弃未完成页行并上抛 StopRun", _stopped and [r["data"].get("page") for r in pctx3.preview_rows] == ["1"] and pctx3.current_row is None, (_stopped, pctx3.preview_rows))

    # 3) 筛选节点：match 规则 + 列表循环未命中跳过本项（丢弃该项数据、后续步骤不执行、节点不算失败）
    _shops = ["小米京东自营旗舰店", "Apple 京东自营旗舰店", "小米官方旗舰店", "小米之家专卖店"]
    _jm = {"op": "contains_any", "values": ["小米京东自营旗舰店", "小米官方旗舰店"]}
    check("筛选匹配：小米京东自营旗舰店 / 小米官方旗舰店命中，其他店铺不命中",
          [_nodes_mod.match_filter(s, _jm) for s in _shops] == [True, False, True, False],
          str([_nodes_mod.match_filter(s, _jm) for s in _shops]))
    check("筛选匹配：包含 / 不包含 / 等于 / 全部包含 / 正则",
          _nodes_mod.match_filter("小米官方旗舰店", {"op": "contains", "value": "官方"})
          and _nodes_mod.match_filter("小米官方旗舰店", {"op": "not_contains", "value": "自营"})
          and _nodes_mod.match_filter(" 小米官方旗舰店 ", {"op": "equals", "value": "小米官方旗舰店"})
          and _nodes_mod.match_filter("小米官方旗舰店", {"op": "contains_all", "values": ["小米", "旗舰店"]})
          and not _nodes_mod.match_filter("小米官方旗舰店", {"op": "contains_all", "values": ["小米", "自营"]})
          and _nodes_mod.match_filter("小米官方旗舰店", {"op": "regex", "value": "^小米.*店$"})
          and not _nodes_mod.match_filter("小米官方旗舰店", {"op": "regex", "value": "^京东"})
          and _nodes_mod.match_filter("Apple 旗舰店", {"op": "not_regex", "value": "^小米"}))

    class _FakeLocAll:
        def __init__(self, n):
            self._n = n

        async def count(self):
            return self._n

        def nth(self, i):
            return {"index": i}

    def _fake_locate(ctx, target, use_nth=True):
        return _FakeLocAll(len(_shops))

    async def _fake_extract_field(ctx, field, node_id):
        idx = ctx.loop_stack[-1]["index"] - 1
        if field.get("var") == "shop":
            return _shops[idx]
        if field.get("var") == "title":
            return "商品" + str(idx + 1)
        return ""

    _flt_logs: list[str] = []
    _flt_events: list[dict] = []
    _flt_flow = {"version": 1, "flow": [
        {"id": "n_list", "type": "loop_list", "title": "商品循环",
         "items": {"selector_type": "css", "selector": "li", "nth": 0, "within": "page"}, "children": [
            {"id": "n_ext", "type": "extract", "title": "提取", "table": "main",
             "fields": [{"key": "title", "name": "商品", "mode": "var", "var": "title"}]},
            {"id": "n_flt", "type": "filter", "title": "店铺筛选", "source": {"mode": "var", "var": "shop"}, "match": _jm},
            {"id": "n_after", "type": "extract", "title": "提取2", "table": "main",
             "fields": [{"key": "after", "name": "后续", "mode": "var", "var": "title"}]},
        ]},
    ]}

    def _flt_emit(m):
        _flt_events.append(m)
        if m.get("t") == "log":
            _flt_logs.append(str(m.get("message") or ""))

    _flt_ctx = RunContext(session=_FakeSession(_FakePage()), flow=_flt_flow, settings=pset, preview_only=True, emitter=_flt_emit)
    _orig_locate = _nodes_mod._locator
    _orig_extract_field = _nodes_mod._extract_field
    _nodes_mod._locator = _fake_locate
    _nodes_mod._extract_field = _fake_extract_field
    try:
        _asyncio.run(FlowInterpreter(_flt_ctx, session=_flt_ctx.session).run(_flt_flow["flow"]))
    finally:
        _nodes_mod._locator = _orig_locate
        _nodes_mod._extract_field = _orig_extract_field
    check("筛选跳过：只落库命中的 2 项（小米京东自营旗舰店 / 小米官方旗舰店）",
          [r["data"].get("title") for r in _flt_ctx.preview_rows] == ["商品1", "商品3"], str(_flt_ctx.preview_rows))
    check("筛选跳过：只有命中项执行了后续步骤（未命中项后续提取不执行）",
          [r["data"].get("after") for r in _flt_ctx.preview_rows] == ["商品1", "商品3"], str(_flt_ctx.preview_rows))
    check("筛选跳过：日志记录未通过（跳过本项）", any("未通过，跳过本项" in m for m in _flt_logs), str(_flt_logs[:8]))
    check("筛选跳过：筛选节点事件 ok=True（不算失败、不触发重试）",
          [e.get("ok") for e in _flt_events if e.get("t") == "node" and e.get("node_id") == "n_flt" and e.get("phase") == "end"] == [True, True, True, True]
          and not any(e.get("phase") == "retry" for e in _flt_events),
          str([e for e in _flt_events if e.get("node_id") == "n_flt"]))

    orun = db.create_run(task["id"], bflow, bsettings)
    db.update_run(orun["id"], status="running", checkpoint=json.dumps({"loops": {"n_page": 1}}))
    qrun = db.create_run(task["id"], bflow, bsettings)
    srun = db.create_run(task["id"], bflow, bsettings)
    db.update_run(srun["id"], status="success")
    n_fixed = db.reconcile_orphan_runs()
    d_orun, d_qrun, d_srun = db.get_run(orun["id"]), db.get_run(qrun["id"]), db.get_run(srun["id"])
    check(
        "服务重启清理孤立运行：running/queued → failed、保留断点并提示可续跑",
        n_fixed >= 2 and d_orun["status"] == "failed" and "续跑" in (d_orun["error"] or "")
        and '"n_page": 1' in (d_orun["checkpoint"] or "") and d_qrun["status"] == "failed",
        (n_fixed, d_orun["status"], d_orun["error"], d_qrun["status"]),
    )
    check("清理孤立运行不影响已完成运行", d_srun["status"] == "success")

    # ---------------- 自动识别打分 ----------------
    section("启发式自动识别（翻页打分）")
    best = score_next_candidates([
        {"selector": "a.prev", "text": "上一页", "cls": "prev", "id": "", "rel": "", "aria": "", "parent_cls": "pager", "disabled": False},
        {"selector": "a.next", "text": "next", "cls": "", "id": "", "rel": "", "aria": "", "parent_cls": "pager", "disabled": False},
        {"selector": "a.home", "text": "首页", "cls": "", "id": "", "rel": "", "aria": "", "parent_cls": "", "disabled": False},
    ])
    check("书籍站 next 被选中", best is not None and best["selector"] == "a.next" and best["kind"] == "click_next", str(best))
    best2 = score_next_candidates([
        {"selector": "a.more", "text": "加载更多", "cls": "more", "id": "", "rel": "", "aria": "", "parent_cls": "list", "disabled": False},
    ])
    check("加载更多识别为 load_more", best2 is not None and best2["kind"] == "load_more", str(best2))
    best3 = score_next_candidates([
        {"selector": "button.next", "text": "下一页", "cls": "next disabled", "id": "", "rel": "", "aria": "", "parent_cls": "", "disabled": True},
    ])
    check("禁用按钮忽略", best3 is None, str(best3))
    check("无候选返回 None", score_next_candidates([{"selector": "a.x", "text": "hello", "cls": "", "id": "", "rel": "", "aria": "", "parent_cls": "", "disabled": False}]) is None)

    # ---------------- REST API ----------------
    section("REST API（TestClient）")
    from fastapi.testclient import TestClient

    from app.main import app

    # ---------------- 媒体采集：纯函数 ----------------
    section("媒体采集：地址/文件名/类型判断")
    import base64 as _b64

    from app import media as _media_mod

    check("媒体类型判断（URL 后缀 / Content-Type）",
          _media_mod.guess_kind("/a/b.jpg") == "image"
          and _media_mod.guess_kind("/v.MP4?x=1") == "video"
          and _media_mod.guess_kind("", "video/mp4") == "video"
          and _media_mod.guess_kind("https://x/y", "image/png; charset=b") == "image"
          and _media_mod.guess_kind("https://x/y.bin") == "file")
    check("媒体扩展名（Content-Type 优先 / URL 兜底）",
          _media_mod.ext_for("https://x/a", "image/jpeg") == ".jpg"
          and _media_mod.ext_for("https://x/a.webp") == ".webp"
          and _media_mod.ext_for("https://x/noext", "", "video") == ".mp4")
    _f1 = _media_mod.make_filename("https://cdn.example.com/path/%E5%9B%BE%E7%89%87.png?w=800", "image/png")
    _f2 = _media_mod.make_filename("https://cdn.example.com/path/%E5%9B%BE%E7%89%87.png?w=1200", "image/png")
    check("媒体文件名：hash 防冲突 + 清理非法字符 + 保留扩展名",
          _f1 != _f2 and _f1.endswith(".png") and " " not in _f1 and "?" not in _f1 and "/" not in _f1, _f1)
    _d = _b64.b64encode(b"\x89PNG-fake").decode()
    _bytes, _ctype = _media_mod.decode_data_url("data:image/png;base64," + _d)
    check("data: URL 解码", _bytes == b"\x89PNG-fake" and _ctype == "image/png")
    check("媒体相对路径与目录命名（run_/task_/adhoc）",
          _media_mod.media_rel_path("run_12", "a.jpg") == "media/run_12/a.jpg"
          and _media_mod.run_rel_dir(run_id=5) == "run_5"
          and _media_mod.run_rel_dir(task_id=7, preview_only=True) == "task_7_debug"
          and _media_mod.run_rel_dir() == "adhoc")
    _eng = (ROOT / "app" / "engine" / "nodes.py").read_text(encoding="utf-8")
    check("引擎 extract 字段支持 mode=media（媒体解析 + 下载 + 失败回退 URL）",
          "async def _extract_media" in _eng and 'mode == "media"' in _eng and "_extract_media(ctx, loc.first, field, node_id)" in _eng
          and "MAX_MEDIA_BYTES" in _eng and "media_rel_path" in _eng)

    # ---------------- 禁用节点跳过 + 节点运行统计 ----------------
    section("禁用节点跳过 + 节点运行统计")
    _calls = []
    _orig_wait = _nodes_mod.HANDLERS.get("wait")

    async def _fake_wait(_interp, node):
        _calls.append(node.get("id"))

    _nodes_mod.HANDLERS["wait"] = _fake_wait
    try:
        _dis_ctx = RunContext(flow={"version": 1, "flow": []}, settings={}, preview_only=True)
        _dis_interp = FlowInterpreter(_dis_ctx, session=object())
        _asyncio.run(_dis_interp.run([
            {"id": "a", "type": "wait", "disabled": True},
            {"id": "b", "type": "wait"},
            {"id": "c", "type": "wait", "disabled": True},
        ]))
        check("禁用节点（disabled）跳过执行但保留在流程中", _calls == ["b"], str(_calls))
        _calls.clear()
        _asyncio.run(_dis_interp.run_to([
            {"id": "b", "type": "wait"},
            {"id": "a", "type": "wait", "disabled": True},
            {"id": "d", "type": "wait"},
        ], "a"))
        check("运行到禁用节点：停在它之前，不执行后续节点", _calls == ["b"], str(_calls))
        _stat_ctx = RunContext(flow={"version": 1, "flow": []}, settings={}, preview_only=True)
        _stat_ctx.emit({"t": "node", "phase": "retry", "node_id": "n1"})
        _stat_ctx.emit({"t": "node", "phase": "end", "node_id": "n1", "ok": True, "elapsed_ms": 120})
        _stat_ctx.emit({"t": "node", "phase": "end", "node_id": "n1", "ok": False, "elapsed_ms": 80})
        _ns = (_stat_ctx.stats.get("nodes") or {}).get("n1") or {}
        check("RunContext 统计节点执行次数/失败次数/耗时",
              _ns.get("runs") == 2 and _ns.get("fails") == 2 and _ns.get("total_ms") == 200
              and _ns.get("last_ms") == 80 and _ns.get("last_ok") is False, str(_ns))
    finally:
        if _orig_wait is not None:
            _nodes_mod.HANDLERS["wait"] = _orig_wait

    with TestClient(app) as client:
        r = client.get("/api/health")
        check("GET /api/health", r.status_code == 200 and r.json()["ok"] is True)
        r = client.get("/api/templates")
        check("GET /api/templates", r.status_code == 200 and len(r.json()) == 5)
        r = client.post("/api/templates/books/use")
        check("POST /api/templates/books/use", r.status_code == 200 and r.json()["name"].startswith("Books"))
        tid = r.json()["id"]
        r = client.get("/api/tasks")
        check("GET /api/tasks", r.status_code == 200 and any(t["id"] == tid for t in r.json()))
        r = client.get(f"/api/tasks/{tid}")
        check("GET /api/tasks/{id}", r.status_code == 200 and len(r.json()["flow"]["flow"]) == 2)
        r = client.post("/api/tasks", json={"name": "空任务", "start_url": ""})
        check("POST /api/tasks（空流程）", r.status_code == 200 and r.json()["flow"]["flow"] == [])
        empty_id = r.json()["id"]
        r = client.post(f"/api/tasks/{empty_id}/runs")
        check("空流程运行被拒绝 400", r.status_code == 400 and "流程为空" in r.json()["detail"], str(r.status_code))
        r = client.post("/api/tasks", json={"name": "带网址", "start_url": "https://books.toscrape.com/"})
        check("start_url 生成 open 节点", r.status_code == 200 and r.json()["flow"]["flow"][0]["type"] == "open" and r.json()["flow"]["flow"][0]["url"] == "https://books.toscrape.com/")
        bad = client.get(f"/api/tasks/{tid}").json()
        bad["flow"]["flow"][0]["url"] = "not-a-url"
        r = client.put(f"/api/tasks/{tid}", json={"name": "Books", "description": "", "flow": bad["flow"], "settings": bad["settings"]})
        check("PUT 非法保存 400", r.status_code == 400, str(r.status_code))
        r = client.post(f"/api/tasks/{tid}/duplicate")
        check("POST duplicate", r.status_code == 200 and "(副本)" in r.json()["name"])
        r = client.post("/api/tasks", json={"name": "分组任务", "start_url": "https://example.com/", "folder": "电商/手机", "tags": ["每日", "价格", "每日"]})
        ft_created = r.json()
        check("POST /api/tasks 保存文件夹与标签（去重）",
              r.status_code == 200 and ft_created.get("folder") == "电商/手机" and ft_created.get("tags") == ["每日", "价格"], r.text[:160])
        ft_id = ft_created["id"]
        _ft_row = next((x for x in client.get("/api/tasks").json() if x["id"] == ft_id), None)
        check("GET /api/tasks 返回文件夹与标签", bool(_ft_row) and _ft_row.get("folder") == "电商/手机" and _ft_row.get("tags") == ["每日", "价格"], str(_ft_row))
        r = client.put(f"/api/tasks/{ft_id}", json={"name": "分组任务2", "description": "d", "flow": ft_created["flow"], "settings": ft_created["settings"]})
        check("PUT 仅改流程时保留文件夹/标签", r.status_code == 200 and r.json().get("folder") == "电商/手机" and r.json().get("tags") == ["每日", "价格"], r.text[:160])
        r = client.get(f"/api/tasks/{ft_id}")
        check("GET /api/tasks/{id} 含 last_run / node_stats 字段",
              r.status_code == 200 and "last_run" in r.json() and "node_stats" in r.json() and r.json()["node_stats"] == {})
        r = client.get(f"/api/runs/{rid}")
        check("GET /api/runs/{id} 带 schema", r.status_code == 200 and len(r.json()["schema"]["main"]) == 8)
        r = client.get(f"/api/runs/{rid}/items?table=main")
        check("GET items main", r.status_code == 200 and r.json()["total"] == 2 and len(r.json()["rows"]) == 2)
        r = client.get(f"/api/runs/{rid}/items?table=sub:detail_rows")
        check("GET items subtable", r.status_code == 200 and r.json()["total"] == 2)
        r = client.get(f"/api/runs/{rid}/items?table=sub:nope")
        check("GET items 未知子表 400", r.status_code == 400)
        r = client.get(f"/api/runs/{rid}/logs?after_id=0")
        check("GET logs", r.status_code == 200 and len(r.json()) >= 2)
        r = client.get(f"/api/runs/{rid}/export?fmt=csv")
        check("GET export csv", r.status_code == 200 and r.content.startswith(b"\xef\xbb\xbf"))
        r = client.get(f"/api/runs/{rid}/export?fmt=xlsx")
        check("GET export xlsx", r.status_code == 200 and r.content[:2] == b"PK")
        r = client.get(f"/api/runs/{rid}/export?fmt=json")
        check("GET export json", r.status_code == 200 and r.json()["run"]["id"] == rid)
        # 字段布局：PUT 保存 -> schema/明细/导出同步 -> layout=null 重置
        r = client.put(f"/api/runs/{rid}/layout", json={"layout": custom_in})
        check("PUT layout 保存自定义布局", r.status_code == 200 and r.json()["layout_custom"] is True and r.json()["schema"]["main"][1]["key"] == "value", r.text[:200])
        rr = client.get(f"/api/runs/{rid}").json()
        check("GET run 返回生效 schema/base_schema/layout", rr["layout_custom"] is True and "base_schema" in rr and rr["schema"]["main"][1]["from"] == "sub:detail_rows" and rr["base_schema"]["main"][0]["key"] == "title", str(rr.get("layout_custom")))
        ri = client.get(f"/api/runs/{rid}/items?table=main").json()
        check("GET items 按布局返回跨表列值", ri["rows"][0]["data"].get("value") == "1" and ri["rows"][1]["data"].get("value") == "", str(ri["rows"]))
        rs = client.get(f"/api/runs/{rid}/items?table=sub:detail_rows").json()
        check("GET items 子表按布局返回移入列", rs["rows"][0]["data"].get("title") == "A" and rs["rows"][0]["data"].get("name") == "UPC", str(rs["rows"]))
        rc = client.get(f"/api/runs/{rid}/export?fmt=csv")
        check("GET export csv 按布局", rc.status_code == 200 and "首个参数值" in rc.content.decode("utf-8-sig").splitlines()[0], rc.text[:120])
        rj = client.get(f"/api/runs/{rid}/export?fmt=json").json()
        check("GET export json 按布局", rj["main"][0].get("value") == "1" and rj["subtables"]["detail_rows"][0].get("title") == "A", str(rj["main"][:1]))
        r = client.put(f"/api/runs/{rid}/layout", json={"layout": None})
        check("PUT layout=null 恢复默认布局", r.status_code == 200 and r.json()["layout_custom"] is False and [c["key"] for c in r.json()["schema"]["main"]] == [c["key"] for c in schema["main"]], r.text[:160])
        rr2 = client.get(f"/api/runs/{rid}").json()
        check("恢复默认后 schema 回到原字段", rr2["layout_custom"] is False and len(rr2["schema"]["main"]) == 8 and "from" not in rr2["schema"]["main"][0], str(rr2["layout_custom"]))
        ri2 = client.get(f"/api/runs/{rid}/items?table=main").json()
        check("恢复默认后主表数据不含 value 列", ri2["rows"][0]["data"].get("value") is None and ri2["rows"][0]["data"].get("title") == "A", str(ri2["rows"][:1]))
        # 运行页数据结构画布（board）：保存卡片位置 -> 运行详情返回 -> 重置
        r = client.put(f"/api/runs/{rid}/board", json={"positions": {"main": {"x": 120, "y": 40}, "sub:detail_rows": {"x": 420, "y": 80}, "bad": {"x": "x"}}})
        check("PUT /api/runs/{id}/board 保存卡片位置（过滤非法值）",
              r.status_code == 200 and r.json()["board"]["positions"].get("main") == {"x": 120, "y": 40}
              and "bad" not in r.json()["board"]["positions"], r.text[:200])
        rb = client.get(f"/api/runs/{rid}").json()
        check("GET run 返回 board 布局", rb.get("board", {}).get("positions", {}).get("sub:detail_rows") == {"x": 420, "y": 80}, str(rb.get("board")))
        r = client.put(f"/api/runs/{rid}/board", json={"positions": {}})
        check("PUT board 空位置可重置", r.status_code == 200 and r.json()["board"]["positions"] == {})
        # ---------------- 任务级数据模型 & 宽表导出 API ----------------
        r = client.get(f"/api/tasks/{task['id']}")
        td = r.json()
        check("GET task 含默认数据模型与 base_schema",
              "model" in td and "base_schema" in td and any(t["id"] == "main" for t in td["model"]["tables"])
              and [c["key"] for c in td["base_schema"]["main"]] == [c["key"] for c in schema["main"]], str(td.get("model_errors")))
        r = client.post("/api/tasks", json={"name": "模型任务", "flow": MODEL_FLOW, "settings": MODEL_SETTINGS, "model": MODEL_M1})
        check("POST /api/tasks 带数据模型创建任务",
              r.status_code == 200 and r.json()["model"]["tables"][0]["name"] == "商品主表" and len(r.json()["model"]["relations"]) == 3, r.text[:200])
        mt_id = r.json()["id"]
        r = client.post("/api/model/normalize", json={"flow": MODEL_FLOW, "settings": MODEL_SETTINGS, "model": m1})
        check("POST /api/model/normalize 同步返回模型/base_schema",
              r.status_code == 200 and r.json()["model"]["relations"][0]["id"] == "rel_1" and "items" in r.json()["base_schema"]["subtables"], r.text[:150])
        r = client.post("/api/tasks", json={"name": "坏模型", "flow": MODEL_FLOW, "settings": MODEL_SETTINGS,
                                            "model": {"tables": [{"id": "t_a", "name": "A", "row_source": "t_b", "columns": []},
                                                                  {"id": "t_b", "name": "B", "row_source": "t_a", "columns": []}]}})
        check("POST /api/tasks 行来源循环被拒绝 400", r.status_code == 400 and "循环" in r.text, r.text[:160])
        upd = client.get(f"/api/tasks/{mt_id}").json()
        upd_model = upd["model"]
        upd_model["tables"][0]["name"] = "模型任务改名表"
        r = client.put(f"/api/tasks/{mt_id}", json={"name": "模型任务", "description": "", "flow": MODEL_FLOW, "settings": MODEL_SETTINGS, "model": upd_model})
        check("PUT task 保存数据模型", r.status_code == 200 and r.json()["model"]["tables"][0]["name"] == "模型任务改名表", r.text[:150])
        r = client.put(f"/api/tasks/{mt_id}", json={"name": "模型任务", "description": "", "flow": MODEL_FLOW, "settings": MODEL_SETTINGS})
        check("PUT task 不带 model：自动按流程字段同步已有模型",
              r.status_code == 200 and len(r.json()["model"]["tables"][0]["columns"]) == 2 and len(r.json()["model"]["relations"]) == 3, r.text[:150])
        r = client.get(f"/api/runs/{mrid}").json()
        check("GET run（模型快照）：model_active/生效 schema/关系校验/宽表可用/各表行数",
              r["model_active"] is True and len(r["schema"]["tables"]) == 6 and len(r["relation_checks"]) == 3
              and all(c["ok"] for c in r["relation_checks"]) and r["wide_possible"] is True
              and r["table_counts"].get("main") == 2 and r["table_counts"].get("sub:items") == 3
              and r["table_counts"].get("t_summary") == 2 and r["table_counts"].get("t_items_copy") == 3,
              str(r.get("model_active")) + str(len(r.get("relation_checks") or [])) + str(r.get("table_counts")))
        r = client.get(f"/api/runs/{mrid}/items?table=main").json()
        check("模型运行 items main：主表按模型列输出（移走字段隐藏）",
              r["total"] == 2 and r["rows"][0]["data"] == {"order_id": "O1", "customer": "张三"}, str(r["rows"][:1]))
        r = client.get(f"/api/runs/{mrid}/items?table=t_chain").json()
        check("模型运行 items 链式新建表：行来源链取值",
              r["total"] == 2 and [x["data"].get("chain_note") for x in r["rows"]] == ["C1", "C2"], str(r["rows"]))
        r = client.get(f"/api/runs/{mrid}/items?table=sub:items&limit=2").json()
        check("模型运行 items 分页（按表 id）",
              r["total"] == 3 and len(r["rows"]) == 2 and r["rows"][0]["data"]["sku"] == "手机", str(r["rows"]))
        r = client.get(f"/api/runs/{mrid}/items?table=nope")
        check("模型运行 items 未知表 400", r.status_code == 400, r.text[:120])
        r = client.get(f"/api/runs/{mrid}/export?fmt=csv")
        check("模型运行导出 CSV（主表列按模型）",
              r.status_code == 200 and r.content.decode("utf-8-sig").strip().splitlines() == ["订单号,客户", "O1,张三", "O2,李四"], r.text[:120])
        wb_ex = load_workbook(io.BytesIO(client.get(f"/api/runs/{mrid}/export?fmt=xlsx").content))
        check("模型运行导出 Excel：按模型表名 + 自动附明细/聚合宽表 sheets",
              all(n in wb_ex.sheetnames for n in ("商品主表", "商品明细", "标签", "汇总表", "链路表", "明细副表", "明细宽表", "聚合宽表")),
              str(wb_ex.sheetnames))
        items_headers = [c.value for c in wb_ex["商品明细"][1]]
        items_row2 = [c.value for c in wb_ex["商品明细"][2]]
        check("模型运行导出 Excel 子表附带关联外键列（主表订单号）",
              "关联外键 · 商品主表·订单号" in items_headers and items_row2[items_headers.index("关联外键 · 商品主表·订单号")] == "O1",
              str((items_headers, items_row2)))
        rj_m = client.get(f"/api/runs/{mrid}/export?fmt=json").json()
        check("模型运行导出 JSON：主表/子表按模型输出",
              rj_m["main"][0]["customer"] == "张三" and len(rj_m["subtables"]["t_items_copy"]) == 3, str(list(rj_m["subtables"])))
        ro = client.get(f"/api/runs/{mrid}/wide/options").json()
        check("GET wide/options：列出可达表/主表字段/聚合方式",
              ro["valid"] is True and [t["id"] for t in ro["tables"]] == ["sub:items", "t_summary", "t_items_copy"]
              and [c["key"] for c in ro["main"]["columns"]] == ["order_id", "customer"] and len(ro["agg_ops"]) == 7,
              str([t["id"] for t in ro.get("tables") or []]))
        body = {"mode": "detail", "fmt": "csv", "main_fields": ["order_id", "customer"], "targets": [{"table": "sub:items", "fields": [{"key": "qty"}, {"key": "sku"}]}]}
        rw = client.post(f"/api/runs/{mrid}/wide/export", json=body)
        lines = rw.content.decode("utf-8-sig").strip().splitlines() if rw.status_code == 200 else []
        check("POST wide/export 明细宽表 CSV（LEFT JOIN 3 行）",
              rw.status_code == 200 and len(lines) == 4 and lines[0] == "商品主表·订单号,商品主表·客户,商品明细·数量,商品明细·商品"
              and lines[1] == "O1,张三,1,手机" and lines[2] == "O1,张三,2,耳机", str(lines[:3]))
        body_agg = {"mode": "aggregate", "fmt": "xlsx", "main_fields": ["order_id"], "targets": [
            {"table": "sub:items", "fields": [{"key": "qty", "agg": "sum"}]},
            {"table": "t_items_copy", "fields": [{"key": "copy_sku", "agg": "distinct_join"}]},
        ]}
        rw = client.post(f"/api/runs/{mrid}/wide/export", json=body_agg)
        wb_w = load_workbook(io.BytesIO(rw.content)) if rw.status_code == 200 else None
        check("POST wide/export 聚合宽表 Excel",
              rw.status_code == 200 and wb_w is not None and wb_w.sheetnames == ["聚合宽表"]
              and str(wb_w["聚合宽表"].cell(2, 2).value) == "3" and wb_w["聚合宽表"].cell(2, 3).value == "手机、耳机"
              and str(wb_w["聚合宽表"].cell(3, 2).value) == "3",
              str((rw.status_code, wb_w.sheetnames if wb_w else None, [[c.value for c in wb_w["聚合宽表"][r]] for r in (1, 2, 3)] if wb_w else None)))
        body_json = {"mode": "detail", "fmt": "json", "main_fields": ["order_id"], "targets": [{"table": "t_summary", "fields": [{"key": "amount"}]}]}
        rw = client.post(f"/api/runs/{mrid}/wide/export", json=body_json)
        wj = rw.json() if rw.status_code == 200 else {}
        check("POST wide/export 明细宽表 JSON",
              rw.status_code == 200 and wj.get("mode") == "detail" and len(wj.get("rows", [])) == 2
              and wj["rows"][0].get("amount") == "100" and wj["columns"][1]["agg"] is None, str(wj)[:180])
        rw = client.post(f"/api/runs/{mrid}/wide/export", json={"mode": "detail", "fmt": "csv", "targets": [{"table": "t_chain", "fields": [{"key": "chain_note"}]}]})
        check("宽表目标表未与主表连接被拒绝 400", rw.status_code == 400 and "未与主表建立连接" in rw.text, rw.text[:150])
        rb = client.get(f"/api/runs/{mb_id}").json()
        check("GET run（关系校验失败）：标出不通过/宽表禁用，仍可查看",
              rb["wide_possible"] is False and any(not c["ok"] and "O1" in str(c["issues"]) for c in rb["relation_checks"]),
              str([(c["id"], c["ok"]) for c in rb["relation_checks"]]))
        rw = client.post(f"/api/runs/{mb_id}/wide/export", json={"mode": "detail", "fmt": "csv"})
        check("关系校验失败时宽表导出被拒绝 400", rw.status_code == 400 and "唯一" in rw.text, rw.text[:160])
        r = client.get(f"/api/runs/{mb_id}/export?fmt=xlsx")
        wb_bad = load_workbook(io.BytesIO(r.content)) if r.status_code == 200 else None
        check("关系校验失败时基础 Excel 仍可导出且不附宽表 sheets",
              r.status_code == 200 and wb_bad is not None and "商品主表" in wb_bad.sheetnames and "明细宽表" not in wb_bad.sheetnames,
              str(wb_bad.sheetnames if wb_bad else None))
        r = client.put(f"/api/runs/{mrid}/layout", json={"layout": None})
        check("模型运行的按运行字段布局接口已禁用 400", r.status_code == 400 and "数据模型" in r.text, r.text[:150])
        r = client.get("/api/runs/999999/wide/options")
        check("GET wide/options 不存在运行 404", r.status_code == 404)
        r = client.get(f"/api/runs/{rid}/export?fmt=pdf")
        check("GET export 非法格式 400", r.status_code == 400)
        r = client.get(f"/api/runs/{rid}/shots/{sid}")
        check("GET shot png", r.status_code == 200 and r.content.startswith(b"\x89PNG"))
        r = client.get(f"/api/runs/{rid}/shots/99999")
        check("GET 不存在 shot 404", r.status_code == 404)
        r = client.get("/api/tasks/99999")
        check("GET 不存在任务 404", r.status_code == 404)
        r = client.get("/")
        check("GET / 返回 index.html", r.status_code == 200 and "织数" in r.text and "DataLoom" in r.text)
        # 只有失败/已停止的运行才能「继续运行」
        _sr = db.create_run(tid, {"version": 1, "flow": [
            {"id": "n1", "type": "open", "title": "打开", "url": "https://example.com", "wait_until": "domcontentloaded", "timeout_ms": 5000, "wait_after_ms": 0},
        ]}, {})
        db.update_run(_sr["id"], status="success", checkpoint=json.dumps({"loops": {"n_loop": 1}}))
        r = client.post(f"/api/runs/{_sr['id']}/resume")
        check("已成功运行不允许继续运行（400）", r.status_code == 400 and "失败或已停止" in r.json()["detail"], r.text[:140])
        import app.api_runs as _api_runs  # noqa: E402
        _submitted: list = []
        _orig_submit = _api_runs.run_manager.submit

        async def _fake_submit(rid, attach=None, resume=False):
            _submitted.append((rid, resume))

        _api_runs.run_manager.submit = _fake_submit
        try:
            r = client.post(f"/api/runs/{orun['id']}/resume")
            check("失败且带断点的运行允许继续运行（进入队列）", r.status_code == 200 and r.json().get("status") == "queued" and _submitted == [(orun["id"], True)], (r.text[:140], _submitted))
        finally:
            _api_runs.run_manager.submit = _orig_submit
            db.update_run(orun["id"], status="failed")
        r = client.delete(f"/api/tasks/{empty_id}")
        check("DELETE task", r.status_code == 200 and client.get(f"/api/tasks/{empty_id}").status_code == 404)
        r = client.post("/api/editor/not-exist/selector-check", json={"checks": []})
        check("POST /api/editor/{sid}/selector-check 路由存在（会话不存在返回 404）", r.status_code == 404)

    # ---------------- 前端文件 ----------------
    section("前端文件")
    web = ROOT / "web"
    for rel in ["index.html", "style.css", "app.js", "lib/ui.js", "components/screencast.js", "components/flow_canvas.js",
                "components/data_model_editor.js", "components/wide_export.js", "views/tasks.js", "views/templates.js",
                "views/data.js", "views/editor.js", "views/run.js"]:
        p = web / rel
        check(f"web/{rel} 存在且非空", p.exists() and p.stat().st_size > 200)
    check("index.html 引用 app.js 与 style.css", "/static/app.js" in (web / "index.html").read_text(encoding="utf-8") and "/static/style.css" in (web / "index.html").read_text(encoding="utf-8"))
    for keyword, f in [("class Screencast", "components/screencast.js"), ("onDrop", "components/flow_canvas.js"), ("autodetect", "views/editor.js"), ("api/runs", "views/run.js"), ("commitHistory", "views/editor.js"), ("resolveTargetFrames", "views/editor.js"), ("frame-in", "views/editor.js"),
                       ("togglePreviewFocus", "views/editor.js"), ("preview-focus", "style.css"), ("startWatchResize", "views/run.js"), ("setWatchFull", "views/run.js"), ("watch-full", "style.css"), ("holdView", "lib/ui.js"), ("_fitStage", "components/screencast.js"),
                       ("FILTER_OP_LABELS", "components/flow_canvas.js"), ("node.type === 'filter'", "views/editor.js"), ("filter:", "lib/icons.js"),
                       ("DataModelEditor", "components/data_model_editor.js"), ("openWideExportModal", "components/wide_export.js"),
                       ("openWideExport", "views/run.js"), ("DataModelEditor", "views/editor.js"),
                       ("dme-table", "style.css"), ("we-section", "style.css"), ("modal-wide", "style.css"),
                       ("setVisible", "components/desktop_preview.js"), ("sc.setVisible(!isModel)", "views/editor.js"),
                       ("visible: editorView !== 'model'", "views/editor.js"),
                       ("collectNodeChecks", "views/editor.js"), ("openHealthModal", "views/editor.js"),
                       ("runFlowHealthCheck", "views/editor.js"),
                       ("node-health", "style.css"), ("sel-test-out", "style.css"),
                       ("hc-modal", "style.css"),
                       ("flowPageLinks", "views/editor.js"), ("jumpToUrl", "views/editor.js"), ("page-jump-menu", "style.css"),
                       ("dm-tail-toggle", "components/data_model.js"), ("TAIL_ROWS", "components/data_model.js"),
                       ("log-toolbar", "views/run.js"), ("logAutoScroll", "views/run.js"), ("run-live-progress", "views/run.js"),
                       ("run-live-progress", "style.css"), ("log-toolbar", "style.css"),
                       ("computeFlowPages", "views/editor.js"), ("samePage", "views/editor.js"),
                       ("hc-pagegroup-head", "style.css"), ("hc-notice", "style.css"),
                       ("pageMismatchNotice", "views/editor.js"), ("runToNodeNotice", "views/editor.js"),
                       ("runToNodeForCheck", "views/editor.js"), ("validNavUrl", "views/editor.js"),
                       ("testBtn.dataset.testTk = tk", "views/editor.js"), ("freshBtn", "views/editor.js"),
                       ("opts.cancelled", "views/editor.js"), ("restoreOriginal", "views/editor.js"),
                       ("正在调试运行中，请等调试结束后再巡检", "views/editor.js"),
                       ("testBtn.dataset.testTk = tk", "views/editor.js"), ("freshBtn", "views/editor.js"),
                       ("opts.cancelled", "views/editor.js"), ("restoreOriginal", "views/editor.js"),
                       ("正在调试运行中，请等调试结束后再巡检", "views/editor.js"),
                       ("onSelect: (id) => selectNode(id)", "views/editor.js"),
                       ("toggleToolbox", "views/editor.js"), ("syncToolboxUi", "views/editor.js"),
                       ("wb_editor_toolbox_collapsed", "views/editor.js"), ("wb_editor_left_w", "views/editor.js"),
                       ("ed-resize", "views/editor.js"), ("ed-tb-panel", "style.css"),
                       ("--ed-left-w", "style.css"), ("ed-resizing", "style.css"),
                       ("onToggleCollapse", "components/flow_canvas.js"), ("search-hit", "components/flow_canvas.js"),
                       ("node-collapsed-hint", "components/flow_canvas.js"), ("onToggleDisabled", "components/flow_canvas.js"),
                       ("copySelectedNode", "views/editor.js"), ("pasteNode", "views/editor.js"),
                       ("cycleSearch", "views/editor.js"), ("renderMiniMap", "views/editor.js"),
                       ("renderNodeRunStats", "views/editor.js"), ("openShortcutHelp", "views/editor.js"),
                       ("toggleLoopCollapsed", "views/editor.js"), ("flow-mini", "style.css"),
                       ("node-run-stats", "style.css"), ("shortcut-help", "style.css"), ("flow-empty-guide", "style.css"),
                       ("task-tools", "views/tasks.js"), ("task-folder", "views/tasks.js"), ("task-tag", "views/tasks.js"),
                       ("openEdit", "views/tasks.js"), ("task-tools", "style.css"), ("task-folder", "style.css"),
                       ("notifyRunDone", "views/run.js"), ("rerunRun", "views/run.js"),
                       ("notify_on_done", "views/editor.js"), ("notify_silent", "views/editor.js")]:
        check(f"{f} 含关键实现 {keyword}", keyword in (web / f).read_text(encoding="utf-8"))
    ed_js = (web / "views" / "editor.js").read_text(encoding="utf-8")
    css_txt = (web / "style.css").read_text(encoding="utf-8")
    check("选择器健康检查已简化：移除顶部自动巡检横幅（不随页面变化自动巡检），仅保留手动巡检弹窗与字段/节点检测",
          "scheduleAutoHealth" not in ed_js and "renderHealthBar" not in ed_js and "healthState" not in ed_js
          and "ed-health" not in css_txt and "runFlowHealthCheck" in ed_js and "openHealthModal" in ed_js)
    check("编辑时不自动跳转：已移除选中节点自动跳转/自动复用标签页逻辑",
          "autoJumpToNodePage" not in ed_js and "ensureOnNodePage" not in ed_js
          and "desktopOpenPageTab" not in ed_js and "reachedPageUrls" not in ed_js)
    check("编辑体验：禁用节点/复制粘贴/搜索/收起循环/缩略导航/运行统计/快捷键面板",
          '"disabled"' in (ROOT / "app" / "engine" / "interpreter.py").read_text(encoding="utf-8")
          and all(k in ed_js for k in ["toggleNodeDisabled", "copySelectedNode", "pasteNode", "applySearch", "renderMiniMap", "renderNodeRunStats", "openShortcutHelp", "renderEmptyGuide"])
          and "disabled" in (web / "components" / "flow_canvas.js").read_text(encoding="utf-8"))
    check("任务文件夹/标签/搜索/筛选/一键重跑/编辑信息",
          all(k in (web / "views" / "tasks.js").read_text(encoding="utf-8") for k in ["folder", "tags", "task-tools", "openEdit", "filteredTasks"]))
    _tasks_txt = (web / "views" / "tasks.js").read_text(encoding="utf-8")
    _data_txt = (web / "views" / "data.js").read_text(encoding="utf-8")
    check("视觉对齐：设计 token（字号阶梯/间距/控件高度/圆角）与统一控件尺寸",
          all(k in css_txt for k in ["--fs-caption", "--fs-body", "--fs-display", "--ctl-h:", "--ctl-h-sm:", "--r-sm", "--panel-head-h"])
          and "height: var(--ctl-h)" in css_txt and "height: var(--ctl-h-sm)" in css_txt
          and "border-radius: var(--r-sm)" in css_txt)
    check("视觉对齐：统一键盘焦点环与面板头高度",
          ".btn:focus-visible" in css_txt and ".sc-ibtn:focus-visible" in css_txt
          and "height: var(--panel-head-h)" in css_txt)
    check("视觉对齐：表格数字列右对齐、任务页统计条分段构建（不输出 null）、数据页操作列同行",
          ".table th.num-col, .table td.num-col" in css_txt
          and "ledParts.push" in _tasks_txt and "ledger.append(...ledParts)" in _tasks_txt
          and "num-col" in _tasks_txt and "actions nowrap" in _data_txt and "table-runs" in _data_txt
          and ".table-runs .runs-task-cell" in css_txt)
    check("节点运行统计（上下文统计 + 任务详情返回 node_stats）",
          "_track_node_stat" in (ROOT / "app" / "engine" / "context.py").read_text(encoding="utf-8")
          and "node_stats" in (ROOT / "app" / "api_tasks.py").read_text(encoding="utf-8"))
    _sess_txt = (ROOT / "app" / "browser" / "session.py").read_text(encoding="utf-8")
    _api_ed_txt = (ROOT / "app" / "api_editor.py").read_text(encoding="utf-8")
    _mgr_txt = (ROOT / "app" / "browser" / "manager.py").read_text(encoding="utf-8")
    check("同类行接口（仅服务循环/重复块）：返回 row_selector/count，不含字段取首个/去 nth 逻辑",
          "SIMILAR_JS" in _sess_txt and "async def similar_selector" in _sess_txt
          and "row_selector" in _sess_txt and "field_selector" not in _sess_txt and "generic_count" not in _sess_txt
          and "similar_selector" in _mgr_txt and "/{sid}/similar" in _api_ed_txt and "class SimilarIn" in _api_ed_txt)
    check("「匹配全部同类」仅用于列表循环 items / 重复块：multiPick + 按钮只在 multiKind 分支创建",
          "multiPick" in ed_js and "useSimilar" in ed_js and "匹配全部同类" in ed_js
          and "sim.row_selector" in ed_js and "/similar`" in ed_js
          and "multiPick: 'loop'" in ed_js and "multiPick: 'repeat'" in ed_js
          and "只有「列表循环 items」和「重复块 repeat」需要匹配多个同类元素" in ed_js)
    _i_multi = ed_js.find("if (multiKind) {", ed_js.find("testBtn.addEventListener"))
    _i_sim = ed_js.find("const simBtn", _i_multi)
    _i_nth = ed_js.find("const nthIn = el('input'", _i_multi)
    check("工程化边界：单值目标（字段/点击/输入/等待/滚动/下一页）不渲染匹配同类按钮，只保留「第 N 个」",
          _i_multi > 0 and _i_multi < _i_sim < _i_nth > 0
          and "let nthIn = null;" not in ed_js
          and "if (nthIn) nthIn.value" not in ed_js)
    check("页面跳转菜单桌面端可见：打开菜单时 holdView(true) 临时隐藏原生视图，关闭时恢复",
          "pageMenuHeld" in ed_js and "holdView(true)" in ed_js and "holdView(false)" in ed_js
          and "原生内嵌 Chromium 视图永远浮在 DOM 之上，会盖住 fixed 菜单" in ed_js)
    _media_txt = (ROOT / "app" / "media.py").read_text(encoding="utf-8")
    _main_py_txt = (ROOT / "app" / "main.py").read_text(encoding="utf-8")
    _dme_js_txt = (web / "components" / "data_model_editor.js").read_text(encoding="utf-8")
    _dmjs_txt = (web / "components" / "data_model.js").read_text(encoding="utf-8")
    _runjs_txt = (web / "views" / "run.js").read_text(encoding="utf-8")
    _css_txt = (web / "style.css").read_text(encoding="utf-8")
    check("媒体采集：字段 mode=media（自动解析真实地址并下载到 media/，可设 media.kind / download）+ /media 访问 + 选点快捷提取",
          "MEDIA_ELEMENT_JS" in _media_txt and "MAX_MEDIA_BYTES" in _media_txt
          and "mode === 'media'" in _sess_txt and "SELECTOR_CHECK_JS" in _sess_txt
          and "媒体地址" in ed_js and "['media', '媒体文件（图片/视频/音频）media']" in ed_js
          and "quickExtractMedia" in ed_js and "提取媒体 · 图片/视频（自动下载保存）" in ed_js
          and "from .media import media_root" in _main_py_txt and 'app.mount("/media"' in _main_py_txt)
    check("媒体采集：自动识别图片默认 media、数据表预览缩略图/视频链接",
          "push('image', '图片', 'media'" in (ROOT / "app" / "browser" / "scan_page.js").read_text(encoding="utf-8")
          and 'fd["media"] = {"kind": "auto", "download": True}' in (ROOT / "app" / "autodetect.py").read_text(encoding="utf-8")
          and "_mediaCell" in _dmjs_txt and "dm-media-cell" in _css_txt and ".dm-media-img img" in _css_txt)
    check("数据模型连接线可选中编辑：画布平移不吞掉连接线点击（阈值启动平移）、支持交换起终点",
          "_panJustDragged" in _dme_js_txt
          and "if (e.target.closest('.dme-table') || e.target.closest('.dme-rel-hit')) return;" in _dme_js_txt
          and ".dme-rel-hit:hover + .dme-rel" in _css_txt and "交换起点/终点" in _dme_js_txt
          and "Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) < 4" in _dme_js_txt)
    check("运行页数据结构：表卡片可拖动（按运行保存 board）+ 按模型真实关系绘制连接线（无关系回退默认外键）",
          "board: run.board || null" in _runjs_txt
          and "_bindCardDrag" in _dmjs_txt and "setPointerCapture" in _dmjs_txt
          and "this.savedPositions" in _dmjs_txt and "/api/runs/${this.runId}/board" in _dmjs_txt
          and "_buildRelations" in _dmjs_txt and "schema.relations" in _dmjs_txt
          and "implicit:" in _dmjs_txt and "resetLayout" in _dmjs_txt
          and "dm-rel-hit" in _dmjs_txt and "selectRelation" in _dmjs_txt and "dm-relbar" in _dmjs_txt
          and ".dm-card.dragging" in _css_txt and ".dm-rel-hit" in _css_txt and ".dm-relbar" in _css_txt)
    check("品牌命名统一为 织数 DataLoom（页面标题/后端标题/桌面标题与包名/安装包名）",
          "织数 DataLoom" in (web / "index.html").read_text(encoding="utf-8")
          and 'title="织数 DataLoom"' in _main_py_txt
          and "DataLoom-Setup" in (ROOT / "desktop" / "package.json").read_text(encoding="utf-8")
          and "织数 DataLoom" in (ROOT / "desktop" / "main.js").read_text(encoding="utf-8"))
    check("工程化整理：CI 配置模板就绪、外部研究样本移除、文档不再引用旧称",
          (ROOT / "docs" / "ci.yml").exists()
          and not (ROOT / "docs" / "research").exists()
          and all("八爪鱼" not in (ROOT / p).read_text(encoding="utf-8") for p in ("README.md", "docs/guide.md", "docs/design.md", "docs/desktop.md")))
    _mainj = (ROOT / "desktop" / "main.js").read_text(encoding="utf-8")
    check("运行/切换闪烁优化：桌面视图 setVisible 显隐（保留挂载，切换先加新再移旧）+ 边界去重；调试状态增量；运行页统计卡局部更新",
          "hideAttachedView" in _mainj and "t.view.setVisible(true)" in _mainj
          and "t._lastBoundsKey" in _mainj and "if (attachedTabId === t.id) {" in _mainj
          and "if (lastBounds && lastBounds.x === nx" in _mainj
          and "syncFlowRunStates" in ed_js and "appendDbgLogs" in ed_js
          and "function onNodeEvent(msg)" in ed_js
          and "lastWatchBoundsKey" in _runjs_txt and "statRefs" in _runjs_txt)
    _dm_txt = (ROOT / "desktop" / "main.js").read_text(encoding="utf-8")
    _dp_txt = (ROOT / "desktop" / "preload.js").read_text(encoding="utf-8")
    check("桌面端：托盘/最小化到托盘/完成通知/偏好持久化",
          all(k in _dm_txt for k in ["createTray", "minimizeToTray", "wb:notify", "Notification", "desktop-prefs.json"])
          and all(k in _dp_txt for k in ["getPrefs", "setPref", "notify"]))
    check("健康检查页面感知：已知网址不匹配只提示并可手动跳转，点击后页面可显式运行到选中并检测",
          "pageMismatchNotice" in ed_js and "runToNodeNotice" in ed_js and "运行到选中并检测" in ed_js
          and "在当前预览页检测本节点所有选择器（不会自动跳转页面）" in ed_js)
    desk_main = (ROOT / "desktop" / "main.js").read_text(encoding="utf-8")
    desk_preload = (ROOT / "desktop" / "preload.js").read_text(encoding="utf-8")
    check("desktop/main.js 支持页面自适应缩放与弹窗收起视图", "fitZoomFor" in desk_main and "wb:hold-view" in desk_main)
    check("desktop/preload.js 暴露 holdView", "holdView" in desk_preload)
    check("有头选点高亮用 rAF 即时跟随滚动", "redrawSoon" in (ROOT / "app" / "browser" / "pick_inpage.js").read_text(encoding="utf-8"))
    check("有头选择器预览用 rAF 即时跟随滚动", "paintNow" in (ROOT / "app" / "browser" / "preview_probe.js").read_text(encoding="utf-8"))
    check("前端路由切换有竞态保护（异步渲染过期视图会被销毁）", "routeSeq" in (web / "app.js").read_text(encoding="utf-8"))
    check("有头/无头切换与切换标签均绑定页内选点回调（_inpage_cb）",
          (ROOT / "app" / "browser" / "manager.py").read_text(encoding="utf-8").count("new_browser._inpage_cb = self._on_inpage_pick") >= 2)
    check("筛选节点：列表循环捕获 SkipIteration 丢弃本项行，解释器对 SkipIteration 记成功并上抛",
          "except SkipIteration" in (ROOT / "app" / "engine" / "nodes.py").read_text(encoding="utf-8")
          and "except SkipIteration" in (ROOT / "app" / "engine" / "interpreter.py").read_text(encoding="utf-8"))
    check("desktop/main.js 单实例锁失败后不再初始化窗口", "hasSingleInstanceLock" in desk_main and "if (!hasSingleInstanceLock) return;" in desk_main)
    check("编辑器调试经过登录节点：to_node 且有已保存会话时跳过人工登录提示",
          'self.debug_mode != "node" and self.task_id and db.get_session(self.task_id)' in (ROOT / "app" / "browser" / "manager.py").read_text(encoding="utf-8"))
    check("列表循环 StopAfter 保留当前页面（不切回列表页，便于查看详情页）",
          "not stop_after and base_page is not None" in (ROOT / "app" / "engine" / "nodes.py").read_text(encoding="utf-8"))
    check("后端选择器健康检查实现（批量检测 + 编辑器 API）",
          "SELECTOR_CHECK_JS" in (ROOT / "app" / "browser" / "session.py").read_text(encoding="utf-8")
          and "def check_selectors" in (ROOT / "app" / "browser" / "session.py").read_text(encoding="utf-8")
          and '"/{sid}/selector-check"' in (ROOT / "app" / "api_editor.py").read_text(encoding="utf-8")
          and "def check_selectors" in (ROOT / "app" / "browser" / "manager.py").read_text(encoding="utf-8"))

    # ---------------- 打包分发 ----------------
    section("打包分发")
    pkg = json.loads((ROOT / "desktop" / "package.json").read_text(encoding="utf-8"))
    build = pkg.get("build", {})
    check("desktop/package.json 配置 electron-builder（nsis + extraResources）",
          build.get("win", {}).get("target") and build.get("nsis", {}).get("oneClick") is False
          and any("backend" in (x.get("to", "") if isinstance(x, dict) else "") for x in build.get("extraResources", [])))
    check("desktop/package.json 提供 build:backend / dist 脚本",
          "build:backend" in pkg.get("scripts", {}) and "dist" in pkg.get("scripts", {}))
    icon = ROOT / "desktop" / "build" / "icon.ico"
    check("应用图标 desktop/build/icon.ico 存在", icon.exists() and icon.stat().st_size > 1000 and icon.read_bytes()[:4] == b"\x00\x00\x01\x00")
    check("PyInstaller 配置与构建脚本存在",
          (ROOT / "scripts" / "wb_backend.spec").exists() and (ROOT / "scripts" / "build_backend.js").exists())
    spec_txt = (ROOT / "scripts" / "wb_backend.spec").read_text(encoding="utf-8")
    check("wb_backend.spec 收集前端/模板/探测脚本资源",
          '"web"' in spec_txt and "app/templates" in spec_txt and "app/browser" in spec_txt and "pagination_dict.json" in spec_txt)
    check("desktop/main.js 支持打包资源根/内置后端候选/端口顺延/数据目录覆盖",
          "process.resourcesPath" in desk_main and "backendCandidates" in desk_main and "chooseBackendPort" in desk_main
          and "WB_USER_DATA" in desk_main and "wb-backend.exe" in desk_main)
    check("desktop/main.js 在 setPath(userData) 前准备用户数据目录", "mkdirSync(USER_DATA_DIR" in desk_main and desk_main.index("mkdirSync(USER_DATA_DIR") < desk_main.index("app.setPath('userData'"))
    rp = (ROOT / "app" / "runtime_paths.py").read_text(encoding="utf-8")
    check("runtime_paths 区分只读资源目录与可写数据目录", "def resource_root" in rp and "def data_dir" in rp and "APP_DATA_DIR" in rp)
    check("db/main/autodetect/manager 使用 runtime_paths 的可写/资源路径",
          "runtime_paths" in (ROOT / "app" / "db.py").read_text(encoding="utf-8")
          and "resource_root" in (ROOT / "app" / "main.py").read_text(encoding="utf-8")
          and "runtime_paths" in (ROOT / "app" / "autodetect.py").read_text(encoding="utf-8")
          and "data_dir" in (ROOT / "app" / "browser" / "manager.py").read_text(encoding="utf-8"))
    nodes_src = (ROOT / "app" / "engine" / "nodes.py").read_text(encoding="utf-8")
    interp_src = (ROOT / "app" / "engine" / "interpreter.py").read_text(encoding="utf-8")
    check("等待/重试延迟监听停止信号（_sleep_ms 接收 ctx）",
          "async def _sleep_ms(ms, ctx=None)" in nodes_src and "stop_event" in nodes_src and "_sleep_ms(retry_delay, ctx)" in interp_src)
    bare = [ln.strip() for ln in nodes_src.splitlines() if "await _sleep_ms(" in ln and "ctx" not in ln]
    check("引擎内所有 await _sleep_ms 调用均传入 ctx", not bare, bare[:3])

    # ---------------- 收尾 ----------------
    print("\n" + "=" * 52)
    print(f"通过 {PASSES} 项，失败 {len(FAILS)} 项")
    if FAILS:
        for f in FAILS:
            print("  FAIL:", f)
    shutil.rmtree(TMP_DIR, ignore_errors=True)
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())

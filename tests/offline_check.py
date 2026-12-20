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

from app import db, templates  # noqa: E402
from app.autodetect import score_next_candidates  # noqa: E402
from app.engine.context import RunContext  # noqa: E402
from app.engine.formatters import apply_format  # noqa: E402
from app.export import export_csv, export_json, export_xlsx  # noqa: E402
from app.flow import collect_schema, validate_flow, validate_task_payload  # noqa: E402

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
    jd_schema = collect_schema(*validate_flow(templates.get_template("jd")["flow"], templates.get_template("jd")["settings"])[:2])
    check("jd 规格选项子表 sku_options 2 列",
          [c["key"] for c in jd_schema["subtables"].get("sku_options", {}).get("columns", [])] == ["opt_type", "opt_values"], str(jd_schema["subtables"]))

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
        r = client.get(f"/api/runs/{rid}/export?fmt=pdf")
        check("GET export 非法格式 400", r.status_code == 400)
        r = client.get(f"/api/runs/{rid}/shots/{sid}")
        check("GET shot png", r.status_code == 200 and r.content.startswith(b"\x89PNG"))
        r = client.get(f"/api/runs/{rid}/shots/99999")
        check("GET 不存在 shot 404", r.status_code == 404)
        r = client.get("/api/tasks/99999")
        check("GET 不存在任务 404", r.status_code == 404)
        r = client.get("/")
        check("GET / 返回 index.html", r.status_code == 200 and "网店数据采集器" in r.text)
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

    # ---------------- 前端文件 ----------------
    section("前端文件")
    web = ROOT / "web"
    for rel in ["index.html", "style.css", "app.js", "lib/ui.js", "components/screencast.js", "components/flow_canvas.js",
                "views/tasks.js", "views/templates.js", "views/data.js", "views/editor.js", "views/run.js"]:
        p = web / rel
        check(f"web/{rel} 存在且非空", p.exists() and p.stat().st_size > 200)
    check("index.html 引用 app.js 与 style.css", "/static/app.js" in (web / "index.html").read_text(encoding="utf-8") and "/static/style.css" in (web / "index.html").read_text(encoding="utf-8"))
    for keyword, f in [("class Screencast", "components/screencast.js"), ("onDrop", "components/flow_canvas.js"), ("autodetect", "views/editor.js"), ("api/runs", "views/run.js"), ("commitHistory", "views/editor.js"), ("resolveTargetFrames", "views/editor.js"), ("frame-in", "views/editor.js"),
                       ("togglePreviewFocus", "views/editor.js"), ("preview-focus", "style.css"), ("startWatchResize", "views/run.js"), ("setWatchFull", "views/run.js"), ("watch-full", "style.css"), ("holdView", "lib/ui.js"), ("_fitStage", "components/screencast.js")]:
        check(f"{f} 含关键实现 {keyword}", keyword in (web / f).read_text(encoding="utf-8"))
    desk_main = (ROOT / "desktop" / "main.js").read_text(encoding="utf-8")
    desk_preload = (ROOT / "desktop" / "preload.js").read_text(encoding="utf-8")
    check("desktop/main.js 支持页面自适应缩放与弹窗收起视图", "fitZoomFor" in desk_main and "wb:hold-view" in desk_main)
    check("desktop/preload.js 暴露 holdView", "holdView" in desk_preload)
    check("有头选点高亮用 rAF 即时跟随滚动", "redrawSoon" in (ROOT / "app" / "browser" / "pick_inpage.js").read_text(encoding="utf-8"))
    check("有头选择器预览用 rAF 即时跟随滚动", "paintNow" in (ROOT / "app" / "browser" / "preview_probe.js").read_text(encoding="utf-8"))
    check("前端路由切换有竞态保护（异步渲染过期视图会被销毁）", "routeSeq" in (web / "app.js").read_text(encoding="utf-8"))
    check("有头/无头切换与切换标签均绑定页内选点回调（_inpage_cb）",
          (ROOT / "app" / "browser" / "manager.py").read_text(encoding="utf-8").count("new_browser._inpage_cb = self._on_inpage_pick") >= 2)
    check("desktop/main.js 单实例锁失败后不再初始化窗口", "hasSingleInstanceLock" in desk_main and "if (!hasSingleInstanceLock) return;" in desk_main)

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

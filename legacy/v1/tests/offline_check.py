"""离线自检：不联网、不开浏览器，验证 数据库/采集器解析/运行器/导出/REST API。

运行： .\\.venv\\Scripts\\python.exe tests\\offline_check.py
"""

import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 用临时数据库，不污染 data/app.db（放在项目内、普通 mkdir，避开 mkdtemp 的窄权限）
_TEST_DIR = ROOT / ".test_tmp"
_TEST_DIR.mkdir(exist_ok=True)
os.environ["SCRAPER_DB"] = str(_TEST_DIR / "test.db")

from app import db  # noqa: E402
from app.collectors import xiaomi as xiaomi_mod  # noqa: E402
from app.collectors.base import RunContext  # noqa: E402
from app.runner import export_csv, export_xlsx  # noqa: E402

SEARCH_PAYLOAD = {
    "code": 200,
    "msg": "success",
    "data": {
        "total": 2,
        "pc_list": [
            {
                "commodity_list": [
                    {"product_id": 1001, "name": "小米手机 A", "price": "3999", "market_price": "4999", "desc": "A 描述", "image": "a.png"},
                    {"product_id": 1002, "name": "小米手机 B", "price": "2999", "market_price": "3299", "desc": "B 描述", "image": "b.png"},
                ]
            }
        ],
    },
}

VIEW_PAYLOAD = {
    "code": 200,
    "msg": "success",
    "data": {
        "goods_list": [
            {"goods_info": {"goods_id": 11, "name": "小米手机 A 8+256", "price": "3999", "market_price": "4999", "reduce_price": "1000"}},
            {"goods_info": {"goods_id": 12, "name": "小米手机 A 12+512", "price": "4599", "market_price": "5599", "reduce_price": "1000"}},
        ],
        "product_info": {"name": "小米手机 A", "product_desc": "好手机"},
        "buy_option": [{"name": "内存", "list": [{"name": "8+256"}, {"name": "12+512"}]}],
    },
}


COMMENT_PAGES = {
    1: {
        "code": 200, "msg": "success",
        "data": {
            "page_current": 1, "page_total": 2, "total_count": 3,
            "comments": [
                {"comment_id": "c1", "user_name": "用户甲", "comment_content": "很好用", "average_grade": "5", "add_time": "2026-12-01", "is_anonymous": False},
                {"comment_id": "c2", "user_name": "", "comment_content": "匿名评价", "average_grade": "4", "add_time": "2026-12-02", "is_anonymous": True},
            ],
        },
    },
    2: {
        "code": 200, "msg": "success",
        "data": {
            "page_current": 2, "page_total": 2, "total_count": 3,
            "comments": [
                {"comment_id": "c3", "user_name": "用户丙", "comment_content": "第三页", "average_grade": "3", "add_time": "2026-12-03", "is_anonymous": False},
            ],
        },
    },
}


class FakeFetcher:
    def __init__(self):
        self.calls = 0

    class _Resp:
        def __init__(self, text):
            self.body = text.encode("utf-8")

    @classmethod
    def get(cls, url, **kwargs):
        params = kwargs.get("params") or {}
        if "search/index" in url:
            return cls._Resp("cb(" + json.dumps(SEARCH_PAYLOAD, ensure_ascii=False) + ");")
        if "product/view" in url:
            return cls._Resp(json.dumps(VIEW_PAYLOAD, ensure_ascii=False))
        if "user_comment/get_list" in url:
            page = int(params.get("page_index", 1))
            return cls._Resp("cb(" + json.dumps(COMMENT_PAGES.get(page, COMMENT_PAGES[1]), ensure_ascii=False) + ");")
        raise AssertionError("意外请求：" + url)


def test_xiaomi_offline():
    print("=== 小米采集器（离线）===")
    xiaomi_mod.Fetcher = FakeFetcher

    logs, products, comments = [], [], []
    ctx = RunContext(
        task_id=1,
        run_id=1,
        config={
            "keyword": "手机", "max_products": 2, "page_size": 20, "delay": 0,
            "fetch_sku": True, "fetch_comments": True, "fetch_params": False,
            "max_comments": 0, "comment_delay": 0,
        },
        log=lambda m, l: logs.append((l, m)),
        save_product=products.append,
        save_comment=comments.append,
        update_stats=lambda s: None,
        stop_event=__import__("threading").Event(),
    )
    xiaomi_mod.XiaomiCollector().run(ctx)

    assert len(products) == 2, products
    assert products[0]["product_id"] == "1001"
    assert len(products[0]["skus"]) == 2
    assert products[0]["skus"][0]["price"] == "3999"
    assert products[0]["params"]["款式维度"][0]["维度"] == "内存"
    assert any("total=2" in m for _, m in logs)
    # 评论：2 个商品 × 2 页 = 6 条，匿名用户落到"匿名"
    assert len(comments) == 6, len(comments)
    assert any(c["comment_id"] == "c2" and c["user"] == "匿名" for c in comments)
    assert any("共 3 条 / 2 页" in m for _, m in logs)
    assert any("共 3 条 / 2 页" in m for _, m in logs)

    # 规格文本解析
    fields = xiaomi_mod.parse_specs_fields("屏幕显示\n分辨率：2436×1120\n类型: AMOLED\n\n无冒号的行")
    assert fields["分辨率"] == "2436×1120" and fields["类型"] == "AMOLED", fields
    print("  ✅ 搜索解析 / 详情解析 / SKU 各价格 / 参数 / 评论分页 / 规格解析 / 日志 全部正确\n")


def test_db_and_runner():
    print("=== 数据库 + 运行器 ===")
    db.init_db()
    tid = db.create_task("测试任务", "xiaomi", "custom", {"keyword": "手机", "max_products": 1})
    task = db.get_task(tid)
    assert task and task["config"]["keyword"] == "手机"

    # 用假采集器走完整 runner 流程
    import app.runner as runner_mod

    class FakeCollector:
        def run(self, ctx):
            ctx.set_total(1)
            ctx.log("假的采集开始")
            ctx.save_product({"platform": "xiaomi", "product_id": "p1", "name": "假商品", "price": "99", "url": "u", "skus": [], "params": {}})
            ctx.save_comment({"platform": "xiaomi", "product_id": "p1", "comment_id": "c1", "user": "u1", "content": "好评"})

    original = runner_mod.get_collector
    runner_mod.get_collector = lambda platform, settings=None: FakeCollector()
    try:
        rid = db.create_run(tid)
        runner_mod.get_manager()._execute(rid)
    finally:
        runner_mod.get_collector = original

    run = db.get_run(rid)
    assert run["status"] == "success", run
    assert run["stats"]["products"] == 1 and run["stats"]["comments"] == 1
    assert db.get_products(run_id=rid)[0]["name"] == "假商品"
    assert db.get_comments(run_id=rid)[0]["content"] == "好评"
    logs = db.get_logs(rid)
    assert any("假的采集开始" in l["message"] for l in logs)
    print(f"  ✅ 运行状态={run['status']}，商品/评论/日志 已落库\n")
    return rid


def test_export(rid):
    print("=== 导出 CSV / Excel ===")
    csv_text = export_csv(rid).decode("utf-8-sig")
    assert "假商品" in csv_text and "product_id" in csv_text
    xlsx = export_xlsx(rid)
    assert xlsx[:2] == b"PK", "xlsx 不是有效 zip"
    from openpyxl import load_workbook
    import io

    wb = load_workbook(io.BytesIO(xlsx))
    assert "商品" in wb.sheetnames and "评论" in wb.sheetnames
    print("  ✅ CSV 内容正确，Excel 双 sheet 可读\n")


def test_api():
    print("=== REST API（FastAPI TestClient，离线）===")
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as client:
        assert client.get("/api/stats").json()["tasks"] >= 1
        assert client.get("/api/platforms").json()["xiaomi"] == "小米商城"
        tpls = client.get("/api/templates").json()
        assert any(t["key"] == "xiaomi_phone" and t["available"] for t in tpls)

        r = client.post("/api/tasks", json={"name": "API任务", "platform": "xiaomi", "type": "custom", "config": {"keyword": "手机"}})
        assert r.status_code == 200, r.text
        new_id = r.json()["id"]
        assert client.get(f"/api/tasks/{new_id}").json()["name"] == "API任务"
        r = client.put(f"/api/tasks/{new_id}", json={"name": "API任务2", "platform": "xiaomi", "type": "custom", "config": {}})
        assert r.json()["name"] == "API任务2"
        assert client.get("/api/picker/status").json()["status"] == "idle"
        # 不存在的资源
        assert client.get("/api/tasks/999999").status_code == 404
        assert client.delete(f"/api/tasks/{new_id}").json()["ok"] is True
        # 未适配模板不允许创建
        assert client.post("/api/tasks/from-template/jd_goods").status_code == 400
        # 导出接口（用前面造的 run）
        runs = client.get("/api/runs").json()
        rid = runs[0]["id"]
        assert client.get(f"/api/runs/{rid}/export?fmt=csv").status_code == 200
        assert client.get(f"/api/runs/{rid}/export?fmt=xlsx").content[:2] == b"PK"
        assert client.get(f"/api/runs/{rid}/logs").status_code == 200
        assert client.get(f"/api/runs/{rid}/items").json()["products"][0]["name"] == "假商品"
    print("  ✅ 任务 CRUD / 模板 / 导出 / 404 / 未适配拦截 / 选点状态 全部通过\n")


def test_web_files():
    print("=== 前端文件 ===")
    for name in ("index.html", "app.js", "style.css"):
        p = ROOT / "web" / name
        assert p.exists() and p.stat().st_size > 200, f"缺少 {name}"
    js = (ROOT / "web" / "app.js").read_text(encoding="utf-8")
    for needle in ("renderTasks", "showTaskEditor", "renderRunDetail", "renderPicker", "export?fmt=xlsx"):
        assert needle in js, f"app.js 缺少 {needle}"
    print("  ✅ index.html / app.js / style.css 存在且关键函数齐全\n")


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        test_xiaomi_offline()
        rid = test_db_and_runner()
        test_export(rid)
        test_api()
        test_web_files()
    except AssertionError as e:
        print(f"\n❌ 自检失败：{e}")
        return 1
    print("✅ 全部离线自检通过")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

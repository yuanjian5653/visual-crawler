"""离线自检：不开浏览器、不联网，验证 05/06 两个脚本的参数合法性和提取逻辑。

运行：
    .\\.venv\\Scripts\\python.exe tests\\offline_check.py

它做的事：
  1. 用【真实的 msgspec 校验器】检查 StealthySession(...) 和 session.fetch(...) 的每一个参数
     —— 参数写错（比如 retries=0）会立刻抛和真浏览器一模一样的 TypeError
  2. 用假的页面 / 假的接口响应跑完整的 main() 流程
     —— 验证 JSON 挖商品、DOM 兜底、去重合并、CSV 导出都正常

为什么需要它：
  淘宝脚本必须真浏览器才能端到端跑，而浏览器启动依赖交互环境。
  有了这个自检器，90% 的低级错误（参数名/类型写错）不用开浏览器就能发现。
"""

import importlib.util
import json
import sys
import time
from pathlib import Path

from scrapling.engines._browsers._validators import StealthConfig, validate, validate_fetch
from scrapling.parser import Selector

ROOT = Path(__file__).resolve().parent.parent


# ============================ 假的浏览器 ============================
class FakeNetworkResponse:
    def __init__(self, url: str, payload: dict):
        self.url = url
        self.body = json.dumps(payload, ensure_ascii=False).encode()


class FakeNetwork:
    def __init__(self, responses):
        self._responses = responses

    def search(self, **_kwargs):
        return self._responses


class FakePage:
    """只实现脚本真正用到的那几个属性和方法。"""

    def __init__(self, html: str, url: str, status: int = 200):
        self._selector = Selector(html)
        self.url = url
        self.status = status

    @property
    def html_content(self) -> str:
        return self._selector.html_content

    def css(self, *args, **kwargs):
        return self._selector.css(*args, **kwargs)

    def get_all_text(self) -> str:
        return self._selector.get_all_text()


class FakeTab:
    """假标签页，只需要 url。"""

    def __init__(self, url: str):
        self.url = url


class FakeContext:
    """假浏览器上下文：提供 cookies() 和 pages，供登录态轮询使用。

    特意区分了两种 Cookie：
      anonymous_cookies —— 访客也会有的（cookie2 / _tb_token_），不能当登录凭证
      auth_cookies      —— 只有登录后才会出现的（tracknick / _l_g_ / lgc / uc1）
    """

    def cookies(self):
        if FakeStealthySession.browser_closed:
            return []
        names = list(FakeStealthySession.anonymous_cookies)
        if FakeStealthySession.logged_in:
            names += FakeStealthySession.auth_cookies
        return [{"name": name, "value": "fake"} for name in names]

    @property
    def pages(self):
        if FakeStealthySession.browser_closed:
            return []
        return [FakeTab(url) for url in FakeStealthySession.current_urls]


class FakeStealthySession:
    """关键：构造和 fetch 都走真实校验器，只是不真的启动浏览器。"""

    pages: list = []
    network_payloads: list = []
    last_kwargs: dict = {}
    logged_in: bool = True
    browser_closed: bool = False
    anonymous_cookies: list = ["cookie2", "_tb_token_"]
    auth_cookies: list = ["tracknick", "_l_g_", "lgc"]
    current_urls: list = ["https://login.taobao.com/member/login.jhtml"]

    def __init__(self, **kwargs):
        # 真实脚本里 __init__ 就是这么校验的，参数错了这里就会抛错
        self._config = validate(kwargs, StealthConfig)
        self.kwargs = kwargs
        FakeStealthySession.last_kwargs = dict(kwargs)
        self.context = FakeContext()
        self.network = FakeNetwork([FakeNetworkResponse(u, p) for u, p in self.network_payloads])

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def fetch(self, url, **kwargs):
        validate_fetch(kwargs, self, StealthConfig)  # 真实校验，抓 fetch 参数错误
        if not self.pages:
            raise AssertionError(f"FakeStealthySession 没有更多页面可返回了，请求的是 {url}")
        return self.pages.pop(0)


# ============================ 测试夹具 ============================
# 模拟"未登录"的淘宝首页
LOGGED_OUT_HTML = "<html><body><div>亲，请登录</div><a href='/login'>扫码登录</a></body></html>"
# 模拟"已登录"的我的淘宝
LOGGED_IN_HTML = "<html><body><div>我的淘宝 欢迎你</div><a href='/order'>已买到的宝贝</a></body></html>"
# 模拟店铺商品列表（两张商品卡片）
SHOP_HTML = """<html><body>
<div class="card"><a href="//detail.tmall.com/item.htm?id=612345678" title="小米15 Ultra 手机">小米15 Ultra</a>
  <span>¥6499</span><span>3.2万人付款</span></div>
<div class="card"><a href="//detail.tmall.com/item.htm?id=698765432" title="小米空气净化器 5">净化器</a>
  <span>¥1299</span><span>8000人付款</span></div>
<a href="/help">帮助中心（不是商品）</a>
</body></html>"""

# 模拟 mtop 接口返回（字段名故意混用不同历史写法，检验多候选提取）
MTop_PAYLOAD = {
    "api": "mtop.taobao.shop.itemlist",
    "data": {
        "itemList": [
            {"itemId": "612345678", "title": "小米15 Ultra 手机", "price": {"priceText": "6499"}, "sold": "3.2万"},
            {"itemId": 698765432, "raw_title": "小米空气净化器 5", "priceShow": "1299", "realSales": "8000"},
            {"itemId": "612345678", "title": "小米15 Ultra 手机", "price": "6499"},  # 重复项，测去重
            {"nonsense": "这不是商品"},
        ]
    },
}


def check_browser_timeout(who: str) -> None:
    """回归检查：浏览器抓取器的 timeout 单位是【毫秒】。

    这个坑真踩过：timeout=120 被当成 120 毫秒，页面直接超时，
    报错是 `Page.goto: Timeout 120ms exceeded`，很容易误判成网络问题。
    """
    timeout = FakeStealthySession.last_kwargs.get("timeout")
    assert timeout is not None, f"{who} 没有设置 timeout"
    assert timeout >= 5000, (
        f"{who} 的 timeout={timeout} 太小 —— 浏览器抓取器单位是毫秒，"
        "写 120 就是 120 毫秒，应当写 60000 表示 60 秒"
    )


def load_module(relative_path: str, module_name: str):
    spec = importlib.util.spec_from_file_location(module_name, ROOT / relative_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_login_script() -> None:
    print("=== 05_taobao_login.py ===")
    module = load_module("examples/05_taobao_login.py", "m05")
    module.StealthySession = FakeStealthySession  # 替换成假的

    FakeStealthySession.pages = [
        FakePage(LOGGED_OUT_HTML, "https://login.taobao.com/member/login.jhtml"),  # ① 登录页（未登录）
        FakePage(LOGGED_IN_HTML, "https://i.taobao.com/my_taobao.htm"),  # ② 验证登录
        FakePage("<html><body>店铺首页</body></html>", "https://xiaomi.tmall.com"),  # ③ 打开店铺
    ]
    FakeStealthySession.network_payloads = []
    # 模拟"已经登录成功"：轮询会发现【登录凭证】Cookie（tracknick/_l_g_/lgc）
    FakeStealthySession.logged_in = True
    FakeStealthySession.browser_closed = False
    FakeStealthySession.current_urls = ["https://i.taobao.com/my_taobao.htm"]

    original_argv = sys.argv
    sys.argv = ["05_taobao_login.py"]
    try:
        code = module.main()
    finally:
        sys.argv = original_argv

    assert code == 0, f"05 返回码应为 0，实际 {code}"
    check_browser_timeout("05_taobao_login.py")
    print("  ✅ 参数校验通过，登录流程跑通（登录页→检测登录→验证→打开店铺）\n")


def run_guest_cookie_case() -> None:
    """回归检查（真踩过的坑）：访客 Cookie 不能被当成登录成功。

    cookie2 是跟踪 Cookie、_tb_token_ 是 CSRF 令牌，未登录的访客也有。
    早期版本用它们判断，导致"还没扫码就报登录成功"，随后验证失败退出。
    """
    print("=== 05 访客 Cookie 误判回归 ===")
    module = load_module("examples/05_taobao_login.py", "m05_guest")
    module.StealthySession = FakeStealthySession

    FakeStealthySession.pages = [FakePage(LOGGED_OUT_HTML, "https://login.taobao.com/member/login.jhtml")]
    FakeStealthySession.network_payloads = []
    FakeStealthySession.logged_in = False  # 没登录，但访客 Cookie 存在
    FakeStealthySession.browser_closed = False
    FakeStealthySession.anonymous_cookies = ["cookie2", "_tb_token_", "sgcookie"]
    FakeStealthySession.current_urls = ["https://login.taobao.com/member/login.jhtml"]

    original_argv = sys.argv
    sys.argv = ["05_taobao_login.py", "--login-timeout", "4"]
    try:
        code = module.main()
    finally:
        sys.argv = original_argv

    assert code == 1, f"只有访客 Cookie 时必须判定未登录（返回 1），实际返回 {code}"
    print("  ✅ 只有 cookie2/_tb_token_ 时没有误判为已登录\n")


def run_browser_closed_case() -> None:
    """回归检查：浏览器被关掉时应尽快退出，不要干等满 300 秒。"""
    print("=== 05 浏览器被关闭的处理 ===")
    module = load_module("examples/05_taobao_login.py", "m05_closed")
    module.StealthySession = FakeStealthySession

    FakeStealthySession.pages = [FakePage(LOGGED_OUT_HTML, "https://login.taobao.com/member/login.jhtml")]
    FakeStealthySession.network_payloads = []
    FakeStealthySession.logged_in = False
    FakeStealthySession.anonymous_cookies = []
    FakeStealthySession.browser_closed = True  # cookies()/pages 都拿不到
    FakeStealthySession.current_urls = []

    original_argv = sys.argv
    sys.argv = ["05_taobao_login.py", "--login-timeout", "120"]
    started = time.time()
    try:
        code = module.main()
    finally:
        sys.argv = original_argv
    elapsed = time.time() - started

    assert code == 1, f"浏览器关闭后应返回 1，实际 {code}"
    assert elapsed < 20, f"浏览器关闭后应尽快退出，实际等了 {elapsed:.1f} 秒"
    print(f"  ✅ 检测到窗口消失后提前退出（{elapsed:.1f} 秒，没有干等 120 秒）\n")


def run_login_timeout_case() -> None:
    """回归检查：扫码一直没成功时，应当超时退出（返回 1）而不是死等。"""
    print("=== 05_taobao_login.py 超时路径 ===")
    module = load_module("examples/05_taobao_login.py", "m05_timeout")
    module.StealthySession = FakeStealthySession

    FakeStealthySession.pages = [FakePage(LOGGED_OUT_HTML, "https://login.taobao.com/member/login.jhtml")]
    FakeStealthySession.network_payloads = []
    FakeStealthySession.logged_in = False  # 永远不登录成功
    FakeStealthySession.browser_closed = False
    FakeStealthySession.anonymous_cookies = ["cookie2", "_tb_token_"]
    FakeStealthySession.current_urls = ["https://login.taobao.com/member/login.jhtml"]

    original_argv = sys.argv
    sys.argv = ["05_taobao_login.py", "--login-timeout", "4"]
    started = time.time()
    try:
        code = module.main()
    finally:
        sys.argv = original_argv
    elapsed = time.time() - started

    assert code == 1, f"未登录时应返回 1，实际 {code}"
    assert elapsed < 20, f"超时后应尽快退出，实际耗时 {elapsed:.1f} 秒"
    print(f"  ✅ 未登录时按预期退出（返回 1，耗时 {elapsed:.1f} 秒，没有死等）\n")


def run_shop_script() -> None:
    print("=== 06_taobao_shop.py ===")
    module = load_module("examples/06_taobao_shop.py", "m06")
    module.StealthySession = FakeStealthySession

    FakeStealthySession.pages = [FakePage(SHOP_HTML, "https://xiaomi.tmall.com/search.htm?pageNo=1")]
    FakeStealthySession.network_payloads = [("https://h5api.m.tmall.com/h5/mtop.taobao.shop.itemlist/1.0/?x=1", MTop_PAYLOAD)]

    original_argv = sys.argv
    sys.argv = ["06_taobao_shop.py", "--shop", "https://xiaomi.tmall.com/search.htm?pageNo=1", "--pages", "1"]
    try:
        code = module.main()
    finally:
        sys.argv = original_argv

    assert code == 0, f"06 返回码应为 0，实际 {code}"
    check_browser_timeout("06_taobao_shop.py")

    import csv

    csv_path = ROOT / "output" / "taobao_products.csv"
    assert csv_path.exists(), "没有生成 CSV"
    with csv_path.open(encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))

    assert len(rows) == 2, f"去重后应剩 2 条（夹具里故意放了重复项），实际 {len(rows)}"
    ids = {r["item_id"] for r in rows}
    assert ids == {"612345678", "698765432"}, f"商品 id 不对：{ids}"
    for row in rows:
        assert row["title"], f"{row['item_id']} 标题为空"
        assert row["price"], f"{row['item_id']} 价格为空：{row}"
        assert row["source"] == "api", f"{row['item_id']} 应优先取接口数据，实际 {row['source']}"
    print("  ✅ 参数校验通过，接口提取 2 条、去重正确、价格/标题/来源都对")

    # 清理夹具产物，避免和真实数据混淆
    for name in ("taobao_products.csv", "taobao_products.json"):
        (ROOT / "output" / name).unlink(missing_ok=True)
    print("  （已清理夹具生成的 CSV，避免和真实数据混淆）\n")


def run_shop_page_text_case() -> None:
    """回归检查（真踩过的坑）：页面里带"亲，请登录"字样，不代表被拦截。

    真实日志：已登录的店铺页 747KB，里面必然含"亲，请登录/扫码登录"（页头组件、隐藏模板）。
    早期版本用页面文字判断，会把正常页面误判成"未登录/被拦"直接退出。
    现在只认登录凭证 Cookie，并且不因为提示而中断。
    """
    print("=== 06 页面含登录字样不误判 ===")
    module = load_module("examples/06_taobao_shop.py", "m06_text")
    module.StealthySession = FakeStealthySession

    # 店铺页里塞进"亲，请登录"，但 Cookie 显示已登录
    noisy_html = SHOP_HTML.replace(
        "<body>", "<body><div class='login-tip'>亲，请登录 / 扫码登录</div>"
    )
    FakeStealthySession.pages = [FakePage(noisy_html, "https://xiaomi.tmall.com/shop/view_shop.htm")]
    FakeStealthySession.network_payloads = [
        ("https://h5api.m.tmall.com/h5/mtop.taobao.shop.itemlist/1.0/?x=1", MTop_PAYLOAD)
    ]
    FakeStealthySession.logged_in = True
    FakeStealthySession.browser_closed = False
    FakeStealthySession.anonymous_cookies = ["cookie2", "_tb_token_"]
    FakeStealthySession.auth_cookies = ["tracknick", "_l_g_", "lgc"]
    FakeStealthySession.current_urls = ["https://xiaomi.tmall.com/shop/view_shop.htm"]

    original_argv = sys.argv
    sys.argv = ["06_taobao_shop.py", "--shop", "https://xiaomi.tmall.com/shop/view_shop.htm"]
    try:
        code = module.main()
    finally:
        sys.argv = original_argv

    assert code == 0, f"页面含登录字样不应导致退出，实际返回 {code}"
    for name in ("taobao_products.csv", "taobao_products.json"):
        (ROOT / "output" / name).unlink(missing_ok=True)
    print("  ✅ 页面含\"亲，请登录\"但已登录时，正常继续采集\n")


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")
    if not (ROOT / ".browser_profile" / "taobao").exists():
        (ROOT / ".browser_profile" / "taobao").mkdir(parents=True, exist_ok=True)
        print("（已创建占位登录态目录，仅为让自检能跑）\n")

    try:
        run_login_script()
        run_guest_cookie_case()
        run_browser_closed_case()
        run_login_timeout_case()
        run_shop_script()
        run_shop_page_text_case()
    except AssertionError as e:
        print(f"\n❌ 自检失败：{e}")
        return 1
    except TypeError as e:
        print(f"\n❌ 参数不合法（真跑浏览器时也会这样报）：{e}")
        return 1

    print("✅ 全部离线自检通过：参数合法 + 提取逻辑正确")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

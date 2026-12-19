"""步骤 1（只需做一次）：登录淘宝/天猫，把登录态保存到本地

运行：
    .\\.venv\\Scripts\\python.exe examples\\05_taobao_login.py
    .\\.venv\\Scripts\\python.exe examples\\05_taobao_login.py --browser edge
    .\\.venv\\Scripts\\python.exe examples\\05_taobao_login.py --shop https://xiaomi.tmall.com

会发生什么：
  1. 弹出一个真实的浏览器窗口，直接打开【轻量登录页】（不过淘宝首页，快很多）
  2. 你在这个窗口里用【手机淘宝扫码】登录，并在手机上点"确认登录"
  3. 脚本每 2 秒自动检测一次登录态（看 Cookie），**不需要你按回车**
  4. 检测到登录成功后，把 Cookie、localStorage 等整套状态写进 .browser_profile/taobao/

为什么必须登录：
  淘宝/天猫对未登录访客只返回一个 JS 空壳（实测 xiaomi.tmall.com 只有 5.9KB），
  商品数据要靠登录后的接口才会返回。这不是选择，是硬性前提。

常见问题：
  · 扫完码页面不跳转 —— 登录场景默认已关闭广告拦截（拦截规则可能误伤登录回调域名）；
    仍不行就在页面上点"密码登录"改用账号密码，或加 --browser edge 换浏览器
  · 二维码出不来 —— 等几秒或按 F5；也可以 --browser edge 换浏览器
"""

import argparse
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # 让同目录的 _env_setup 可导入
from _env_setup import (  # noqa: E402
    AUTH_COOKIES,
    BROWSER_CHOICES,
    LOGIN_URL_HINTS,
    auth_cookie_values,
    browser_kwargs,
    cookie_names,
    page_urls,
    urls_off_login,
    use_project_temp,
)

from scrapling.fetchers import StealthySession  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
PROFILE_DIR = ROOT / ".browser_profile" / "taobao"

LOGIN_HINTS = LOGIN_URL_HINTS  # 兼容旧命名

ALL_COOKIE_NAMES = cookie_names  # 兼容旧命名


def is_logged_in(page) -> bool:
    """页面内容层面的校验（只在拿到页面后做二次确认用）。"""
    if any(hint in (page.url or "") for hint in LOGIN_HINTS):
        return False
    # 已登录时页面通常有用户名/我的淘宝入口；未登录会有"亲，请登录"
    text = page.get_all_text() or ""
    if "亲，请登录" in text or "扫码登录" in text:
        return False
    return True


def wait_for_login(session, timeout_s: int = 300, poll_s: float = 2.0) -> bool:
    """轮询检测登录态，直到成功或超时。不依赖人工按回车。

    判定依据（任一成立即认为登录成功，之后还会再验证一次）：
      1. 出现了【登录凭证】Cookie（tracknick / _l_g_ / lgc / uc1）
      2. 页面已经跳离登录域名
    注意：绝不能用 cookie2 / _tb_token_ 判断，访客也有这两个。
    """
    deadline = time.time() + timeout_s
    print(f"\n正在等待登录（最多 {timeout_s} 秒，检测到会自动继续，也可以随时 Ctrl+C 退出）...")

    closed_count = 0

    while time.time() < deadline:
        names = cookie_names(session)
        creds = auth_cookie_values(session)  # 名字 + 值都有效才算
        found = set(creds) & set(AUTH_COOKIES)
        urls = page_urls(session)
        current = urls[-1] if urls else "（无标签页）"

        # 浏览器被关掉时 cookies()/pages 会失败，连续几次就提前退出，别干等
        if not names and not urls:
            closed_count += 1
            if closed_count >= 3:
                print("\n❌ 检测不到浏览器窗口（可能已被关闭）。请重新运行本脚本。")
                return False
        else:
            closed_count = 0

        if found:
            print(f"\n✅ 检测到登录凭证 Cookie: {', '.join(sorted(found))}")
            return True

        if urls_off_login(session):
            print(f"\n✅ 页面已跳离登录域名: {current[:90]}")
            return True

        remain = int(deadline - time.time())
        print(f"  等待中… 剩余 {remain:>3}s  当前页面: {current[:70]}")
        time.sleep(poll_s)

    print("\n⏰ 等待超时，未检测到登录成功。")
    print(f"   当前已存在的 Cookie（供排查）: {', '.join(sorted(cookie_names(session))) or '无'}")
    return False


def main() -> int:
    sys.stdout.reconfigure(encoding="utf-8")

    # 关键：必须在启动浏览器之前把临时目录改到项目内，
    # 否则 %TEMP% 不可写时会在启动阶段报 EPERM: mkdtemp
    use_project_temp(ROOT)

    parser = argparse.ArgumentParser(description="登录淘宝并保存登录态")
    parser.add_argument("--shop", default="https://www.taobao.com", help="登录后顺便打开的店铺首页")
    parser.add_argument(
        "--browser",
        choices=BROWSER_CHOICES,
        default="auto",
        help="用哪个浏览器：auto(默认，Chrome→Edge→自带) / chrome / edge / chromium。页面卡就换 edge 试试",
    )
    parser.add_argument(
        "--login-url",
        default="https://login.taobao.com/member/login.jhtml",
        help="登录页地址。默认直接用轻量登录页，比淘宝首页快得多",
    )
    parser.add_argument(
        "--ads-block",
        action="store_true",
        help="开启广告拦截（默认关闭：拦截规则可能误伤登录回调域名，导致扫完码不跳转）",
    )
    parser.add_argument("--login-timeout", type=int, default=300, help="等待扫码登录的最长秒数，默认 300")
    args = parser.parse_args()

    PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    print(f"登录态将保存到: {PROFILE_DIR}")

    # 选浏览器：默认 Chrome，可用 --browser edge 换 Edge
    launch_opts = browser_kwargs(args.browser)

    # headless=False：必须能看见窗口，你才能扫码
    # user_data_dir ：持久化目录，登录一次，永久复用
    # retries       ：注意这个参数下限是 1，写 0 会被 msgspec 校验直接拒绝
    # timeout       ：⚠️ 浏览器抓取器的单位是【毫秒】（HTTP 的 Fetcher 才是秒）
    # block_ads     ：登录场景默认【关闭】。广告拦截会注入大量域名规则，
    #                 淘宝登录成功的回调可能被误杀 → 表现为"扫完码页面不动"
    with StealthySession(
        headless=False,
        user_data_dir=str(PROFILE_DIR),
        timeout=60_000,  # 60 秒；写 120 会被当成 120 毫秒，直接超时
        retries=1,
        block_ads=args.ads_block,
        **launch_opts,
    ) as session:
        # 直接用轻量登录页：淘宝首页有几百个请求，容易卡到二维码都出不来
        print(f"\n正在打开登录页: {args.login_url}")
        page = session.fetch(args.login_url)
        print(f"状态码 {page.status}")

        if is_logged_in(page):
            print("✅ 检测到已有登录态，无需再次登录。")
        else:
            print("\n" + "=" * 60)
            print("请在弹出的浏览器窗口里完成登录：")
            print("   1) 用【手机淘宝 App】扫窗口里的二维码（不是微信扫）")
            print("   2) 手机上点【确认登录】")
            print("   3) 脚本会自动检测，检测到就继续，不用按任何键")
            print("   · 二维码过期/不刷新？在窗口里按 F5")
            print("   · 扫完码页面不动？试试页面上方的【密码登录】改用账号密码")
            print("=" * 60)

            if not wait_for_login(session, timeout_s=args.login_timeout):
                print("\n排查建议：")
                print("   1. 确认手机扫的是窗口里的二维码，且手机上点了【确认登录】")
                print("   2. 换浏览器：加 --browser edge")
                print("   3. 改用密码登录：在窗口里点【密码登录】，输账号密码后等脚本自动检测")
                print("   4. 加 --login-timeout 600 多等一会儿（淘宝有时很快，有时很慢）")
                return 1

        # 登录后立刻验证一次，避免“以为登录了其实没有”
        print("\n正在验证登录状态 ...")
        check = session.fetch("https://i.taobao.com/my_taobao.htm")
        if is_logged_in(check):
            print(f"✅ 登录态有效（当前页面: {check.url}）")
        else:
            print(f"❌ 仍未登录，请重跑本脚本（当前页面: {check.url}）")
            return 1

        # 顺手打开你的店铺，确认能正常访问（这一步也把店铺域的 Cookie 写进 profile）
        print(f"\n正在打开店铺: {args.shop}")
        shop_page = session.fetch(args.shop)
        print(f"状态码 {shop_page.status}，页面长度 {len(shop_page.html_content)} 字符")

        # 登录态落盘的时机：session 关闭时持久化上下文会把状态写回 user_data_dir
        print("\n正在保存登录态 ...")

    print(f"\n✅ 完成。登录态已保存在: {PROFILE_DIR}")
    print("现在可以运行采集脚本： examples\\06_taobao_shop.py")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

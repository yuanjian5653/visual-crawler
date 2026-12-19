"""示例 01：Scrapling 最小可用流程（HTTP 抓取 + 选择器提取）

运行：
    .\\.venv\\Scripts\\python.exe examples\\01_quickstart.py

这个示例只用最轻的 Fetcher（底层 curl_cffi，模拟浏览器 TLS 指纹），
不启动浏览器，速度最快，适合静态 HTML 页面和接口。
"""

from scrapling.fetchers import Fetcher

# ---- 1. 发请求 ---------------------------------------------------------------
# Fetcher.get 支持 timeout / retries / headers / proxy / impersonate(伪装哪个浏览器) 等参数
page = Fetcher.get(
    "https://www.baidu.com",
    timeout=20,
    retries=2,
    # impersonate="chrome",  # 默认已开启浏览器指纹伪装，一般不用改
)

print(f"HTTP 状态码: {page.status}")
print(f"最终 URL   : {page.url}")
print(f"响应头      : keys={list(page.headers)[:8]} ...")
print(f"HTML 长度   : {len(page.html_content)} 字符")

# ---- 2. 用 CSS 选择器提取 ----------------------------------------------------
# 语法与 Scrapy/Parsel 一致，额外支持 ::text 和 ::attr() 伪元素
title = page.css("title::text").get()
print(f"\n页面标题: {title}")

# getall() 取全部，get() 取第一个，返回 None 时不会抛异常
hrefs = page.css("a::attr(href)").getall()
print(f"页面共有 {len(hrefs)} 个链接，前 5 个：")
for h in hrefs[:5]:
    print("  -", h)

# ---- 3. 同一个节点上的多种取值方式 ------------------------------------------
first_link = page.css("a").first  # .first / [0] 都可以
print("\n第一个 <a> 节点：")
print("  标签名  :", first_link.tag)
print("  文本    :", first_link.get_all_text()[:40])
print("  属性字典:", dict(first_link.attrib))
print("  href    :", first_link.attrib.get("href"))

# ---- 4. XPath 也可以混用 -----------------------------------------------------
print("\nXPath 取 title：", page.xpath("//title/text()").get())

# ---- 5. 正则筛选 -------------------------------------------------------------
# 场景：字段混在一段文字里，比如 "3372275人评价"、"评分 9.7 分"，用正则最省事。
# 方式 A：在某个节点上直接用 .re_first() / .re()（只在该节点的文本里匹配）
anchors_text = page.css("a").re_first(r"\w+")  # 取第一个 <a> 里的第一个单词
print("第一个链接文本里的首个单词:", anchors_text)

# 方式 B：先拿整页纯文本，再用 Python 自带的 re（适合全页搜索）
import re  # noqa: E402  （放这里是为了让上面示例更先出现）

digits = re.findall(r"\d{3,}", page.get_all_text())[:5]
print("全页 3 位以上数字（前 5 个）:", digits)

print("\n✅ 示例 01 运行完毕：HTTP 抓取 → CSS/XPath 提取 → 取值")

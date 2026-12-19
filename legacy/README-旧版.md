# Scrapling 爬虫项目 · 使用指南

本目录已装好 [Scrapling](https://github.com/D4Vinci/Scrapling)（GitHub 上的 Python 爬虫框架），
以下是**在本机实测跑通**的用法说明，不是照抄文档。

---

## 一、环境现状

| 项目 | 值 |
|---|---|
| Python | 3.13.3（虚拟环境 `.venv`） |
| Scrapling | **0.5.3**（最新版） |
| 已装组件 | 核心 + `fetchers`（curl_cffi、playwright、patchright、browserforge…）+ `rag`（markdownify） |
| 浏览器内核 | **不需要下载**：直接驱动你系统已装的 **Google Chrome**（脚本自动检测，`real_chrome=True`） |
| 解释器路径 | `.\.venv\Scripts\python.exe` |

已验证可用：HTTP 抓取 ✅、CSS/XPath/正则提取 ✅、序列化导出 ✅、Spider 并发爬取 ✅（17 秒抓完豆瓣 Top250 全部 250 条，10 个请求 0 失败）。

> ⚠️ 本机网络实测：**国内站点可直连**（百度、新浪、豆瓣、gov.cn 均 200），
> **国际站点全部超时**（toscrape、python.org、example.com 都连不上）。
> 所以官方文档里的 `quotes.toscrape.com` 例子在你这台机器上会失败，本项目的示例都改用了国内可达站点。

---

## 二、三条命令就能跑起来

```powershell
# 1) 最小示例：发请求 + 用选择器取数据
.\.venv\Scripts\python.exe examples\01_quickstart.py

# 2) 完整实战：翻 10 页抓豆瓣 Top250，存 CSV + JSON
.\.venv\Scripts\python.exe examples\02_douban_top250.py

# 3) Spider 并发版：引擎自动调度、限速、去重、导出
.\.venv\Scripts\python.exe examples\03_spider.py
```

PyCharm 里：`Settings → Project → Python Interpreter → Add → Existing → 选 .venv\Scripts\python.exe`，
之后直接右键运行脚本即可。

---

## 三、四种抓取器，什么时候用哪个

| 类 | 底层 | 速度 | 适用场景 |
|---|---|---|---|
| `Fetcher` | curl_cffi（模拟浏览器 TLS 指纹） | ⚡⚡⚡ | **首选**。静态 HTML、接口、大多数网站 |
| `FetcherSession` | 同上 + 连接/Cookie 复用 | ⚡⚡⚡ | 要连续抓多页、需要保持登录态 |
| `StealthyFetcher` | patchright（真实 Chromium） | ⚡ | 数据靠 JS 渲染、有 Cloudflare 盾、需要点击滚动 |
| `StealthySession` | 同上 + 会话复用 | ⚡ | 需要登录后连续操作多个页面 |
| `AsyncFetcher` / `AsyncStealthySession` | 同上，异步版 | — | 要自己写 asyncio 时 |

**选型原则：先用 `Fetcher`，抓不到再换 `StealthyFetcher`。** 后者慢 10 倍以上且吃内存。

```python
from scrapling.fetchers import Fetcher, StealthyFetcher

page = Fetcher.get("https://example.com", timeout=20, retries=2)
page = StealthyFetcher.fetch("https://example.com", headless=True, network_idle=True)
```

常用参数（`Fetcher.get` 全部支持）：

> ⚠️ **单位陷阱（很容易踩）**：`Fetcher`（HTTP）的 `timeout` 单位是**秒**，
> 而 `StealthyFetcher` / `StealthySession`（浏览器）的 `timeout` 单位是**毫秒**（默认 30000）。
> 浏览器里写 `timeout=120` 会被当成 120 **毫秒**，直接 `Page.goto: Timeout 120ms exceeded`。

| 参数 | 说明 |
|---|---|
| `timeout` / `retries` / `retry_delay` | 超时、重试次数、重试间隔 |
| `headers` / `cookies` | 自定义请求头 / Cookie |
| `impersonate="chrome"` | 伪装哪种浏览器指纹 |
| `proxy="http://127.0.0.1:7890"` | 单个代理；`proxies={...}` 分协议；`ProxyRotator` 轮换 |
| `stealthy_headers=True` | 自动生成配套的浏览器请求头 |
| `follow_redirects` / `verify` | 跟随跳转 / 校验证书 |

---

## 四、解析速查（核心就这几行）

```python
page.css(".item")                  # 选中所有节点，返回列表
page.css(".item")[0]               # 第一个节点
page.css(".item").first            # 同上

page.css("h1::text").get()         # 第一个文本 → "百度一下，你就知道"
page.css(".title::text").getall()  # 全部文本 → ['肖申克的救赎', '/ The Shawshank...']
page.css("a::attr(href)").get()    # 第一个属性值
page.css("a::attr(href)").getall() # 所有属性值

page.xpath("//title/text()").get() # XPath 同样可用，可和 CSS 混用
node.get_all_text()                # 节点内全部纯文本（去掉标签）
node.attrib                        # 属性字典
node.tag                           # 标签名

node.re_first(r"\d+")              # 在该节点文本上跑正则，取第一个
node.re(r"\d+")                    # 取全部
page.get_all_text()                # 整页纯文本（再配 Python 自带 re 最灵活）
```

其他好用的：`find_by_text()` 按文字找、`find_similar()` 找相似元素、`relocate()` 网站改版后重新定位元素、`page.status` / `page.url` / `page.headers`。

### 一键转成干净的 Markdown（喂给 AI / 做 RAG 知识库）

```python
md = page.markdown()                          # 整页转 Markdown
md = page.markdown(main_content_only=True)    # 只留正文，去掉导航/广告
md = page.markdown(css_selector=".article")   # 只转某个区块
```
（`markdown()` 是 `Response` 的方法，`page.css(...)` 返回的节点上没有；实测政府网首页整页转出约 1.3 万字。）

> 注意：`::text` 只取**直接文本**，要整段文字用 `get_all_text()`。
> 豆瓣这类字段混排的（"3372275人评价"），用 `re` 从 `get_all_text()` 里抠最稳。

---

## 五、自己写一个爬虫：5 步

1. **看结构**：浏览器 F12 → 右键要的字段 → Copy selector，先 `.get()` 试一个。
2. **选抓取器**：默认 `Fetcher`；HTML 里搜不到数据 → `StealthyFetcher`。
3. **取字段**：每条数据用一个父节点 `for item in page.css(".item")`，再在 `item` 内部 `.css()`，别用全页选择器。
4. **翻页**：找"下一页"的 `href`，用 `urljoin(page.url, href)` 转绝对地址；或直接按 `?page=1,2,3` 拼。
5. **存盘**：`csv.DictWriter`（`encoding="utf-8-sig"` 让 Excel 不乱码）或 `json.dumps(..., ensure_ascii=False)`；Spider 模式下用 `result.items.to_csv("x.csv")` / `to_json()` / `to_jsonl()` / `to_xml()`。

改一个站点时，只需要动三处：`BASE_URL`、`FIELDS`、`parse_items()` 里的选择器。

---

## 六、浏览器抓取（可选，抓到 JS 页面时才需要）

```powershell
# 不需要下载内核，直接用系统 Chrome：
.\.venv\Scripts\python.exe examples\04_browser.py
```

> **关于浏览器内核（重要）**
> Scrapling 默认要用自己下载的 Chromium（`chromium-1248`），但 `cdn.playwright.dev` 在国内连不上、
> npmmirror 也没有这个构建 —— 下载这条路走不通。
> 本项目的脚本已改为**自动优先使用系统 Google Chrome**（`examples\_env_setup.py` 负责检测），
> 不需要下载任何内核。`%LOCALAPPDATA%\ms-playwright` 里那个 `chromium-1217` 是你以前装的旧版本，
> 与 patchright 要求的 1248 不匹配，不会被使用。

遇到 Cloudflare 五秒盾，加 `solve_cloudflare=True`；
等特定元素出现再解析，用 `wait_selector=".item"`；
想省流量提速，加 `block_ads=True` 和 `disable_resources=True`。

---

## 七、命令行免写代码

```powershell
.\.venv\Scripts\scrapling.exe --version

# 直接把网页存成 HTML/文本/Markdown（不写一行 Python）
.\.venv\Scripts\scrapling.exe extract get "https://www.gov.cn" gov.html
.\.venv\Scripts\scrapling.exe extract get "https://www.gov.cn" gov.md      # 存 Markdown
.\.venv\Scripts\scrapling.exe extract fetch "https://某JS站点.com" out.html # 用浏览器抓

.\.venv\Scripts\scrapling.exe shell     # 交互式调试控制台
.\.venv\Scripts\scrapling.exe mcp       # 给 AI 客户端用的 MCP 服务
```

---

## 八、常见问题（都是本机真实踩过的）

| 现象 | 原因 / 解法 |
|---|---|
| `curl: (28) Failed to connect ... timed out` | 目标站不可达。本机国际站点全部不通，需挂代理：`Fetcher.get(url, proxy="http://127.0.0.1:7890")` |
| `ModuleNotFoundError: No module named 'curl_cffi'` | 只装了核心包，需 `pip install "scrapling[fetchers]"` |
| 控制台中文乱码 | 脚本里加 `sys.stdout.reconfigure(encoding="utf-8")`，并设 `$env:PYTHONIOENCODING="utf-8"` |
| 选择器返回 `None` | 先用 `page.css("...").getall()` 确认选到没有；再 `page.html_content` 搜索关键词看真实标签 |
| 403 / 被识别成爬虫 | `impersonate="chrome"` + `stealthy_headers=True`；仍不行换 `StealthyFetcher` |
| `403` 但浏览器能打开 | 多半是 JS 渲染或盾，换 `StealthyFetcher` |
| pip 装包报 `Permission denied` 或连接被重置 | 本机需用清华源：`-i https://pypi.tuna.tsinghua.edu.cn/simple` |

---

## 九、文件清单

```
Pythonscrapling爬虫项目/
├─ README.md                      ← 本文件
├─ requirements.txt               ← 依赖清单
├─ examples/
│  ├─ 01_quickstart.py            ← 最小闭环：请求 + 提取
│  ├─ 02_douban_top250.py         ← 实战：翻页 + 存 CSV/JSON
│  ├─ 03_spider.py                ← Spider 并发框架
│  ├─ 04_browser.py               ← 浏览器抓取（需先 scrapling install）
│  ├─ 05_taobao_login.py          ← 淘宝登录并持久化登录态（做一次）
│  └─ 06_taobao_shop.py           ← 淘宝/天猫店铺商品采集（接口 + DOM 双路）
├─ docs/
│  └─ 淘宝店铺抓取指南.md          ← 强反爬站的完整作战手册
├─ tests/
│  └─ offline_check.py            ← 不开浏览器的离线自检（校验参数 + 提取逻辑）
└─ output/
   ├─ douban_top250.csv           ← 250 条（Excel 可直接打开）
   ├─ douban_top250.json
   ├─ douban_spider.csv
   ├─ taobao_products.csv         ← 淘宝采集结果（跑 06 后生成）
   └─ taobao_network/             ← --dump-network 导出的接口快照（排查用）
```

---

## 十一、淘宝 / 天猫这类强反爬站怎么抓

豆瓣、政府网这级别，`Fetcher` 就能解决。但淘宝/天猫完全不同：**未登录只返回 5.9KB 空壳，商品数据全在带签名的接口里**。
必须「真实浏览器 + 人工登录一次 + 抓接口」三件套：

```powershell
.\.venv\Scripts\python.exe examples\05_taobao_login.py    # 扫码登录，登录态存本地
.\.venv\Scripts\python.exe examples\06_taobao_shop.py --shop https://xiaomi.tmall.com --headful --dump-network

# 页面卡 / 二维码不出来 → 换 Edge（本机已装，无需下载）
.\.venv\Scripts\python.exe examples\05_taobao_login.py --browser edge
```

完整步骤、原理拆解、9 条排错表、合规风险都在 [docs/淘宝店铺抓取指南.md](docs/淘宝店铺抓取指南.md)。

⚠️ 这两个脚本**请在你的 PyCharm / PowerShell 终端里跑**，不要在 AI 助手的沙箱环境里跑 —— 沙箱禁止子进程使用管道，浏览器驱动起不来（报 `EPERM` / `拒绝访问`）。

---

## 十、合规提醒

- 抓取前看目标站 `robots.txt` 与用户协议，商业用途务必确认授权；
- 加上 `download_delay` / `concurrent_requests` 限速，别把对方服务器打崩（示例已设 1~1.5 秒间隔、并发 2）；
- 不要抓取个人隐私、付费内容，不要绕过登录权限；
- Scrapling 的 `robots_txt_obey = True` 可让 Spider 自动遵守 robots 规则。

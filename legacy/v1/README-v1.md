# 网店数据采集器（基于 Scrapling）

一个本地 Web 版的网店商品数据采集工具，工作模式参考「八爪鱼采集器」：
**任务 → 表单式配置 → 运行 → 日志/进度 → 数据预览 → 导出 CSV/Excel**，外加**可视化选点**（弹出真实浏览器窗口，高亮并点选元素）。

> 旧版脚本与文档已归档到 `legacy/`（保留未删）。
> 八爪鱼客户端的逆向分析见 [`docs/octoparse-analysis/八爪鱼工作模式分析.md`](docs/octoparse-analysis/八爪鱼工作模式分析.md)。

---

## 快速开始

```powershell
# 1) 启动（也可以双击 start.bat）
.\.venv\Scripts\python.exe run.py

# 2) 浏览器打开
http://127.0.0.1:8000
```

页面左侧导航：**任务 / 模板 / 运行记录 / 数据 / 选点工具**。

1. 进「模板」→ 点「使用模板」创建「小米商城 · 手机」任务
2. 回「任务」→ 点「▶ 运行」
3. 自动跳到运行详情页：进度、日志、商品表（含 SKU 各价格）
4. 顶部「导出 CSV / Excel / JSON」

---

## 功能一览（第一版）

| 功能 | 状态 |
|---|---|
| 任务管理（新建/编辑/删除/列表） | ✅ |
| 表单式任务配置（八爪鱼式工作流） | ✅ |
| 平台模板 | ✅ 小米商城可用；京东/淘宝/拼多多为占位 |
| 运行队列 + 状态/进度 | ✅ 单线程队列，可停止 |
| 运行日志（按级别、前端实时刷新） | ✅ |
| 数据预览（商品 + 评论） | ✅ |
| 导出 CSV / Excel / JSON | ✅ |
| SQLite 存储 + 去重（任务+平台+商品ID） | ✅ |
| 可视化选点（真实浏览器高亮、点选回传 CSS/XPath） | ✅ 已用本地测试页自动点击端到端验证 |
| 小米商城采集：列表 / 详情 / SKU 各价格 / 基本参数 | ✅ 已真实跑通 |
| 小米商城评论（分页，全量可配置） | ✅ `max_comments=0` 即全部分页，按 `comment_id` 去重 |
| 小米商城详细规格参数（渲染参数页） | ✅ 浏览器渲染 `…/specs` 页，文本 + 键值字段 |
| 京东 / 淘宝 / 拼多多采集 | ⏳ 占位，需后续适配 |

---

## 小米商城采集器怎么工作的

四个实测可用的公开接口：

| 用途 | 接口 | 关键点 |
|---|---|---|
| 商品列表 | `GET api2.order.mi.com/search/index` | **JSONP**，必须带 `callback` 参数；中文 referer 要 URL 编码 |
| 商品详情/SKU | `GET api2.order.mi.com/product/view?version=2` | 返回 `goods_list`（各 SKU 价格）+ `buy_option`（款式维度） |
| 评论 | `GET api2.service.order.mi.com/user_comment/get_list` | JSONP；`page_size` 上限 **20**；默认全部分页，`comment_id` 去重 |
| 详细规格 | 浏览器渲染 `https://www.mi.com/prod/<产品>/specs` | 规格页是 JS 渲染的（`#app` 文本），需要浏览器；从购买页找“参数页”链接 |

必需请求头（从前端 JS 里找到的）：

```
X-User-Agent: channel/mishop platform/mishop.pc
Origin: https://www.mi.com
Referer: https://www.mi.com/shop/search?keyword=<url编码>   # 列表
Referer: https://www.mi.com/shop/comment/<pid>.html         # 评论
```

**实测（2026-12）**：关键词「手机」total=38；`Xiaomi 18` 解析出 12 个 SKU；
评论 total_count=10535 / page_total=527（每页 20），参数页约 5110 字、解析出 46 个字段。

**评论分页的坑**：该接口分页并不总是稳定——某些页会重复返回前面页的内容。
采集器按 `comment_id` 去重，遇到"整页都是重复"就提前停止并在日志里说明；
`order_by` 固定用 23（实测比 21/22 稳）。所以实际拿到的条数可能少于 `total_count`，这是接口行为，不是漏抓。

---

## 已知限制（诚实说明）

1. **评论**：接口可翻页，但后端分页不稳定（见上），全量结果可能少于 `total_count`；单商品评论上万条时（如 Xiaomi 18 有 1 万+）全部分页很慢，
   可在任务配置里用 `max_comments` 限制（0 = 全部）。
2. **详细参数**：需要浏览器渲染参数页，每个商品约 3~6 秒；部分商品没有“参数页”（如赠品/订金链接），会只保留 `product/view` 的基本信息。
3. **京东/淘宝/拼多多**：只放了占位模板，点运行会明确提示"尚未适配"。
4. **选点工具**：代码已完成（`app/picker.py`），已用本地测试页自动点击验证过完整链路（回传 CSS `#title` / XPath）；
   本机需有 Chrome/Edge。日常使用请在你自己终端操作。
5. **系统环境变量 `PYTHONUTF8=1` 会让 curl_cffi 报 `curl: (77) error adding trust anchors`**（CA 证书加载失败）。
   启动本应用时不要设置它（`run.py` 不设置；如果你的终端设了，先 `Remove-Item Env:PYTHONUTF8`）。
6. **商用/合规**：只抓公开商品信息；控制频率（任务配置里有请求间隔与评论翻页间隔）；商用请走官方 API。

---

## 项目结构

```
app/
  main.py          FastAPI 入口 + REST API + 静态前端
  db.py            SQLite：任务/运行/日志/商品/评论
  runner.py        运行队列 + CSV/Excel/JSON 导出
  templates.py     平台预置模板
  picker.py        可视化选点（真实浏览器 + 高亮脚本 + CSS/XPath 回传）
  env_setup.py     临时目录重定向 + Chrome/Edge/自带内核自动选择
  collectors/
    base.py        采集器基类 + 运行上下文（日志/存数据/进度/停止）
    xiaomi.py      小米商城采集器（已跑通）
    placeholders.py 京东/淘宝/拼多多占位
web/
  index.html       单页前端
  app.js           原生 JS（无构建）
  style.css        样式
tests/
  offline_check.py 离线自检（DB/采集器解析/运行器/导出/API/前端文件）
docs/
  DESIGN.md        设计文档
  octoparse-analysis/  八爪鱼客户端逆向分析（REA 证据 + 结论）
data/              运行时生成：app.db、sample_run.xlsx
legacy/            旧脚本与文档归档
tools/             工具脚本（asar 读取器、探测脚本）
run.py / start.bat 启动入口
```

---

## 运行自检

```powershell
.\.venv\Scripts\python.exe tests\offline_check.py
```

不联网、不开浏览器，验证：采集器解析、DB、运行器、CSV/Excel 导出、全部 REST API、前端文件齐全。

---

## 如何加一个新平台

1. 在 `app/collectors/` 新建 `jd.py`，实现 `CollectorBase`：
   ```python
   class JdCollector(CollectorBase):
       platform = "jd"
       def run(self, ctx: RunContext):
           ...
           ctx.log("...")
           ctx.save_product({...})
   ```
2. 在 `app/collectors/__init__.py` 的 `get_collector` 里注册。
3. 在 `app/templates.py` 加一个 `available: True` 的模板。
4. 在 `tests/offline_check.py` 加解析单元测试（用假响应，不联网）。

# 网店数据采集器（八爪鱼式可视化采集）

本地 Web 版的可视化网页数据采集工具：**任务 → 流程编辑器（嵌套块式流程 + 实时投屏选点）→ 运行（数据结果页）→ 数据预览 → 导出 CSV / Excel / JSON**。
设计参考八爪鱼采集器 10.2.1 的 REA 逆向分析（`docs/research/octoparse-analysis/`），实现见 `docs/design.md`。
**详细操作教程见 [`docs/guide.md`](docs/guide.md)**（界面说明、10 节点配置、手动复刻小米模板、排查清单）。
**桌面原型（Electron 内嵌 Chromium，复刻八爪鱼流畅交互）见 [`docs/desktop.md`](docs/desktop.md)**：双击 `start_desktop.bat` 或 `cd desktop && npm start`（多标签内嵌浏览器、桌面选点键盘导航 ↑↓←→/Enter/Esc、正式运行复用内嵌页面、登录态保存与复用）。
**Windows 安装包（双击即用，无需装 Python）**：`dist/VisualCrawler-Setup-1.0.0.exe`（约 179MB，Electron 外壳 + PyInstaller 内置后端）；重新构建见下方「打包分发」。

> 旧版 v1（表单式任务 + 小米专用接口采集器）已从当前仓库移除，仍可在 Git 历史中查阅。

> 文档入口：[`docs/README.md`](docs/README.md)（操作指南 / 设计方案 / 桌面版与打包 / 逆向分析资料索引）。

---

## 快速开始

```powershell
# 1) 安装依赖（只需一次；浏览器用本机 Chrome / Edge 即可）
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# 2) 启动（也可以双击 start.bat）
.\.venv\Scripts\python.exe run.py
# 可选参数：--port 8000  --host 127.0.0.1

# 3) 浏览器打开
http://127.0.0.1:8000
```

快速体验：

1. 顶栏「模板」→ 用 **Books to Scrape · 图书完整示例** 创建任务
2. 自动进入流程编辑器：左侧工具箱 + 流程画布，中间浏览器实时画面，右侧属性面板
3. 点工具栏 **▶ 运行** → 运行结果页以数据为中心：概览统计卡片（主表/子表行数、耗时）+「数据（数据模型 + 明细表）/ 日志 / 截图」标签页，顶部导出 Excel / CSV / JSON；运行中显示最新动态并每 3 秒自动刷新数据
4. 或在编辑器里玩：**✨ 自动识别** 一键生成流程骨架；**✛ 选点** 在画面上点元素弹出操作菜单（提取数据 / 点击 / 循环列表 / 循环点击）；**测试选中节点 / 运行到选中节点** 调试

**小米商城模板**（顶栏「模板」→ `小米商城 · 分类→系列→列表→详情+评价（手机）`）：
- 访问 `https://www.mi.com/shop/category/list` → 循环大类 → 逐个点击系列进入商品列表（写主表）→ 循环点击商品（新标签进详情页）提取详情字段 + 款式选项子表 → 点击导航栏「用户评价」进评价页（新标签）：满意人数 / 满意度写回主表，评论标签写 `review_tags` 子表（每产品不同：综合 / 价格实惠 / 颜值够高…），热门评论前 5 条写 `reviews` 子表 → 逐级返回
- 导出/数据模型共 4 张表：主表 + 款式选项（`sku_options`）+ 评论标签（`review_tags`）+ 用户评论（`reviews`，`评价人/日期/评分/评价内容/点赞数/评价链接`）；热门评论条数改 `reviews` 提取节点的 `repeat.max_items`
- 默认只跑第 1 个大类「手机」的 7 个系列（把「循环商品大类」的 `max_loops` 改为 `0` 可覆盖全部 10 个大类；电视/笔记本/出行穿戴/耳机等大类里直达详情页的系列没有列表页，会被自动跳过）
- 防风控延迟：节点间 `700ms + 0~400ms 随机抖动`、点系列后等 `2.2s`、详情页等价格元素出现再提取、评价页等标签/评论列表元素出现（可选等待，超时不报错）再提取、提取后停 `0.5~0.6s`、系列之间停 `1.2s`；想小规模验证可把「循环商品系列 / 循环商品列表」的 `max_loops` 调小

---

## 功能一览

| 模块 | 说明 |
|---|---|
| 任务 / 模板 | 任务 CRUD、复制、模板创建；内置 books 完整示例、**小米商城「分类→系列→列表→详情」完整流程**（三层嵌套循环 + 防风控延迟 + 款式选项子表）、**京东 / 淘宝 / 拼多多完整流程**（首页→登录→搜索结果→翻页/列表循环→详情→评价子表，需先登录保存会话；拼多多为移动版 H5） |
| 嵌套块式流程 | 步骤按顺序排列；`列表循环`/`翻页循环` 为可嵌套容器块，支持拖拽排序、拖入循环、添加/删除/配置；工具栏**撤销/重做**（`Ctrl+Z` / `Ctrl+Shift+Z`·`Ctrl+Y`，连续输入合并为一步，覆盖增删/拖拽/选择器/字段/设置） |
| 核心节点（10） | 打开网页、等待/延时、点击、输入文字、滚动、登录（手动登录保存会话）、列表循环、翻页循环（点击下一页 / 滚动加载 / URL 模板）、提取数据、返回上一页；**所有节点选择器支持 iframe 链（`frames`）** |
| 实时投屏 | CDP `Page.startScreencast` → WebSocket → `<canvas>`；悬停高亮、点击选点；支持鼠标点击/键盘输入/滚轮/后退/刷新/地址栏导航；**选择器预览**：点击/聚焦选择器输入框、选中流程节点或点放大镜按钮，画面黄色高亮匹配元素（主匹配+其余虚线分布 + 绿色作用范围根框），显示匹配数、视口外提示与语法错误；有头模式直接画进真实页面；滚轮滚动时高亮框跟随页面元素移动 |
| 选点与操作菜单 | 字段/节点属性里的「选取」定向绑定选择器；「选点」在画面上点元素弹出操作卡片：提取文本/链接/文本+链接、点击、循环列表（全部相似 N 个）、循环点击；自动处理 loop_item / repeat_item 相对选择器；嵌套循环时支持 `loop_outer` / `loop_outer2` 指向外层循环项；`loop_vars` 循环变量可把外层名字带进内层数据行；**选点增强**：↑父级 ↓子级 ←→兄弟键盘导航、Enter 确认、Esc 取消、选点中可用滚轮滚动并重新探测、底部显示标签/文本/相似数；有头模式在真实浏览器窗口内悬停高亮、点击选取；进入选点顶部显示选点模式横幅 + 橙色边框；预览断线自动提示并重连/重建会话；多标签页各自独立会话 |
| iframe 支持 | 选点/选取自动下钻 iframe（多层用 `;` 记录路径），预览/高亮框画进 iframe 并随滚动跟随，引擎等待/点击/输入/循环/重复块/提取全部支持 `frames`；循环内字段继承循环的 iframe 路径 |
| 启发式自动识别 | 页面结构扫描：相似元素聚类 + 打分选出数据列表、字段候选与命名（标题/价格/图片/链接/日期…）、翻页/加载更多词典定位（data/pagination_dict.json），生成可运行流程骨架 |
| 登录会话 | 流程里的「登录」节点：调试运行到此处切到浏览模式，在画面里手动登录（扫码/密码）后点【已完成登录】→ 保存 `storage_state` 到任务；正式运行自动携带 |
| 调试 | 测试选中节点 / 运行到选中节点；画布高亮当前节点；调试日志、数据预览（主表/子表切换）、失败截图、当前页面 DOM 快照；默认无头不弹浏览器窗口，需要时在工具栏打开「有头」 |
| 运行 | 单任务串行队列；节点失败自动重试 + 断点续跑（继续运行）+ 跨运行去重；运行结果页以数据为中心（概览统计卡片 + 数据模型/明细表 / 深色日志终端 / 失败截图，运行中最新动态条 + 数据 3 秒静默刷新，可停止）；**Electron 桌面版**可在结果页右侧「观看运行画面」看本次运行内嵌标签页的实时页面（面板可拖宽、可放大铺满窗口，固定宽度站点自动缩小适配），也可观看断点续跑的画面 |
| 数据模型 | 动态字段（任务内 key 唯一）；主表（items）+ 子表（subtable_rows，按主表行关联）；每次运行独立快照；任务可配去重键（settings.dedup.main） |
| 导出 | CSV（UTF-8 BOM，主表）、JSON（主表+子表结构化）、Excel（主表 + 每个子表一个 sheet，子表首列为主表行号） |
| 字段格式化 | trim / collapse_space / replace / regex / prefix / suffix / html_decode，按步骤顺序执行 |
| 条件块 | 首期不做：分支、条件、下拉选择、鼠标悬停、验证码破解、代理/IP 轮换、定时调度、多用户/云同步 |

---

## 流程 JSON（`tasks.flow`）速览

```json
{
  "version": 1,
  "flow": [
    {"id": "n_open", "type": "open", "title": "打开分类页", "url": "https://books.toscrape.com/...", "wait_until": "domcontentloaded", "timeout_ms": 20000, "wait_after_ms": 500},
    {"id": "n_page", "type": "loop_page", "title": "翻页循环", "mode": "click_next",
     "next": {"selector_type": "css", "selector": "ul.pager li.next a", "nth": 0, "within": "page"},
     "max_pages": 10, "stop_if_repeat": true, "wait_after_click_ms": 700,
     "children": [
       {"id": "n_list", "type": "loop_list", "title": "循环商品", "items": {"selector_type": "css", "selector": "ol.row > li", "nth": 0, "within": "page"}, "max_loops": 0,
        "children": [
          {"id": "n_ext", "type": "extract", "title": "提取", "table": "main", "fields": [
            {"key": "title", "name": "标题", "mode": "text", "target": {"selector_type": "css", "selector": "h3 a", "nth": 0, "within": "loop_item"}},
            {"key": "price", "name": "价格", "mode": "text", "format": [{"op": "collapse_space"}], "target": {"selector_type": "css", "selector": ".price_color", "nth": 0, "within": "loop_item"}}
          ]}
        ]}
     ]}
  ]
}
```

- 选择器 `target`：`selector_type`（css/xpath）、`selector`、`nth`（第 N 个，0 起）、`within`（`page` 整页 / `loop_item` 当前列表循环项 / `loop_outer` 外一层循环项 / `loop_outer2` 更外层循环项 / `repeat_item` 当前子表重复项）
- 字段 `field`：`key`（任务内唯一）、`name`、`mode`（`text` / `href` / `attr` + `attr` / `html` / `var` + `var`）、`format[]`；`mode=var` 从循环变量取值
- 循环变量：`extract.table = "loop_vars"` 把值记到当前所在循环层（不产生数据行、不进入 schema/导出），内层循环字段用 `"mode": "var", "var": "v_系列名"` 引用（页面跳转后外层循环元素已不在 DOM，外层字段需用这种方式传递）
- 子表：`extract.table != "main"`；开启 `repeat` 时每个匹配元素生成一条子表记录（`repeat.max_items` 限制）
- 节点可选参数：`wait.optional=true` 元素等待超时不报错继续（元素可能不存在时用）；`loop_list.wait_ms` 进入循环前最多等列表项出现这么久（超时按 0 项跳过）；`click.popup_wait_ms` 等新标签页的时长（`target=_blank` 默认 6000ms）
- 占位符：`{page}`（翻页页码，用于 `url_template` / 输入框 / 打开网页）、`{loop_index}`
- `settings`：`headless`、`default_timeout_ms`、`action_delay_ms`、`action_delay_jitter_ms`（每个节点额外随机等待 0~jitter 毫秒，防固定节拍）、`subtables{name:{name,columns}}`、`dedup.main[]`、`common_fields[]`

---

## 项目结构

```
.
├─ app/                         FastAPI 后端
│   ├─ main.py                  应用装配（REST + WebSocket + 静态前端 + 生命周期）
│   ├─ db.py                    SQLite schema 与查询
│   ├─ runtime_paths.py         只读资源目录（源码/打包 _MEIPASS）与可写数据目录（%APPDATA% / 项目 data）
│   ├─ env_setup.py             临时目录重定向（规避 %TEMP% 不可写导致 Playwright EPERM）
│   ├─ flow.py                  流程校验 / 规范化 / 字段 schema 收集
│   ├─ api_*.py                 tasks / runs / editor / misc 路由
│   ├─ engine/                  interpreter.py（解释器）、nodes.py（10 节点）、context.py、formatters.py、errors.py
│   ├─ browser/                 session.py（Playwright + CDP 投屏/输入/探测）、manager.py（编辑器会话/运行队列）
│   │                           pick_probe.js / pick_inpage.js / preview_probe.js / scan_page.js（页面内脚本）
│   ├─ autodetect.py            启发式识别（列表候选 / 翻页打分 / 流程骨架）
│   ├─ export.py                CSV / JSON / XLSX 导出
│   └─ templates/               books.json + xiaomi / jd / taobao / pdd 流程模板
├─ web/                         原生 ESM 前端（无需构建）
│   ├─ index.html style.css app.js（hash 路由）
│   ├─ lib/                     ui.js（api / DOM 工具 / toast / modal）、icons.js（自绘 SVG 图标）
│   ├─ components/              screencast.js、flow_canvas.js、data_model.js、desktop_preview.js
│   └─ views/                   tasks.js templates.js data.js editor.js run.js
├─ desktop/                     Electron 桌面外壳（main.js / preload.js / launch.js / package.json + electron-builder 配置）
├─ scripts/                     构建与维护脚本
│   ├─ build_backend.js         PyInstaller 构建（node scripts/build_backend.js）
│   ├─ wb_backend.spec          PyInstaller 配置（内置后端：FastAPI + Playwright + 模板/前端资源）
│   └─ asar_reader.py           Electron ASAR 读取器（逆向/排查用）
├─ tests/offline_check.py       离线自检（186 项，不联网、不启浏览器）
├─ docs/                        文档（见 docs/README.md）
│   ├─ guide.md                 操作指南
│   ├─ design.md                设计方案
│   ├─ desktop.md               Electron 桌面版与打包分发
│   ├─ ci-workflow.yml          GitHub Actions 配置模板（自检矩阵 + Ruff + JS 语法）
│   └─ research/octoparse-analysis/  八爪鱼逆向分析资料
├─ data/                        运行数据目录（仅 pagination_dict.json 入库；app.db / shots 运行时生成）
├─ run.py / start.bat / start_desktop.bat   启动入口
├─ requirements.txt / requirements-dev.txt  运行依赖 / 开发构建依赖
├─ pyproject.toml               Ruff 代码规范配置
└─ .editorconfig / .gitattributes           缩进 / 行尾规范（.bat 强制 CRLF）
```

## 开发与工程规范

- Python 代码规范由 [Ruff](https://docs.astral.sh/ruff/) 管理，规则见 `pyproject.toml`；JS 代码至少通过 `node --check` 语法检查；缩进和行尾约定见 `.editorconfig` 与 `.gitattributes`。
- 开发依赖（打包与规范检查）：
  ```powershell
  .\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
  ```
- 提交前建议执行：
  ```powershell
  .\.venv\Scripts\python.exe -m ruff check .
  .\.venv\Scripts\python.exe tests\offline_check.py
  ```
- 持续集成模板见 `docs/ci-workflow.yml`：复制到 `.github/workflows/ci.yml` 即可在 push / PR 时自动运行离线自检、Ruff 与全部 JS 文件语法检查。

## 关键实现说明

- **浏览器**：Playwright Async + 系统 Chrome / Edge（自动回退），视口 1280×800；投屏 JPEG q60、约 12fps 上限；页面操作都会自动把新标签页纳入页面栈，「返回上一页」会关闭新标签回原页或 `go_back`。
- **选点**：`pick_probe.js` 在页面内 `elementFromPoint` → 生成短 CSS / 绝对 XPath / 相对选择器；向上找同类兄弟元素给出 `similar{row_selector,count}`；带 `root_selector` 时返回相对该容器（循环项）的选择器。
- **自动识别**：`scan_page.js` 扫描容器子元素结构 → 排序候选列表；`autodetect.py` 用词典给翻页/加载更多候选打分（文本 74 项、next class 27 项、分页容器 12 项、排除词），并生成流程骨架（open → loop_page → loop_list → extract）。
- **登录**：会话存 `task_sessions` 表（Playwright `storage_state`，含 cookies + localStorage）；编辑器打开/运行开始时作为 context 初始状态注入。
- **并发**：编辑器和运行各用独立浏览器；运行队列单任务串行；编辑器会话仅保留最新的一个。
- **无头默认**：编辑器会话与运行任务默认无头（`settings.headless = true`），不会自动弹出真实浏览器窗口；浏览/选点/登录都在页面内投屏完成。确实需要真实窗口时，在编辑器工具栏打开「有头」开关（会重建为有头浏览器并记入任务设置）。
- **数据结构模型**：运行页「数据」tab 由 `web/components/data_model.js` 渲染 —— 主表/子表卡片只显示列标签（含主键 `seq`、外键 `parent_seq`），主表与子表用 SVG 曲线连成 1:N；点击表卡片切换下方详细数据，点击列标签定位并高亮对应列。
- **Windows 注意**：`%TEMP%` 不可写会让 Playwright 报 EPERM，`run.py` 启动时把 TMP/TEMP 指到项目 `.tmp/`；`data/app.db` 为运行时生成的 SQLite 库（不入库）。
- **循环与续跑语义**：列表循环 / 翻页循环每完成一轮迭代即落行并记断点；翻页循环里直接放「提取数据」时每页独立成行（嵌套列表循环时只按列表项成行）；停止或失败的那一轮若未完成会丢弃半行、不记断点，续跑重做该轮。服务重启时会把上次遗留的「排队中/运行中」运行标记为失败并保留断点，可点「继续运行」。
- **导出表名**：Excel 子表名自动去掉 `\ / * ? : [ ]`、截断到 31 字并避免与「主表」或彼此重名。

## 打包分发（Windows 安装包）

```powershell
cd desktop
npm install          # 首次：安装 electron / electron-builder
npm run build        # 构建内置后端（PyInstaller）+ electron-builder 打 NSIS 安装包
# 产物：dist/VisualCrawler-Setup-1.0.0.exe（约 179MB）与免安装目录 dist/win-unpacked/
```

- **安装包**：双击安装（默认按用户装到 `%LOCALAPPDATA%\Programs\VisualCrawler`，可改目录），创建桌面/开始菜单快捷方式「网店数据采集器」；卸载在 Windows「设置 → 应用」或安装目录的 `Uninstall VisualCrawler.exe`。
- **内置后端**：`resources/backend/wb-backend.exe`（PyInstaller，带 Python 运行时与 Playwright 驱动），用户机无需装 Python；若内置后端缺失/启动失败，依次回退 `WB_PYTHON`、`resources/backend-src/.venv`、PATH 里的 `python` / `py -3` 运行 `backend-src/run.py`。每次尝试写入 `%APPDATA%\VisualCrawlerDesktop\backend.log`。
- **数据位置**：打包版把数据库、登录态、Chromium 用户数据、临时文件、截图都写到 `%APPDATA%\VisualCrawlerDesktop\`（安装目录只读）；`WB_USER_DATA=<目录>` 可改位置（便携/测试），不可写时回退 `%TEMP%\VisualCrawlerDesktop`。
- **端口**：默认后端 8000 / CDP 9223；8000 被占用时自动顺延 8001~8010。
- **浏览器**：正式运行仍用本机 Chrome 或 Edge（Win10/11 自带 Edge 即可）。
- 详细构建步骤、产物清单与实测记录见 [`docs/desktop.md`](docs/desktop.md) 的「打包分发」一节。

## 运行自检

```powershell
.\.venv\Scripts\python.exe tests\offline_check.py
```

不联网、不启浏览器：验证流程校验、格式化、DB、RunContext（落库/去重/预览）、导出、翻页打分、REST API（TestClient）、前端文件。

## 已知限制

- 选择器依赖页面结构，改版后需要在编辑器里重新选点；可用 `loop_item` 相对选择器 + 动态字段减少维护。
- `loop_page` 的 `scroll` 模式会把子步骤在每次滚动后重复执行，请配合去重键（`settings.dedup.main`）使用；防重复内容翻页依赖 `stop_if_repeat`。
- 淘宝/拼多多等强反爬站点需先在「登录」节点保存会话，并将任务延迟调大；不做验证码破解与代理池。
- 自动识别为启发式：对图表/复杂 SPA 可能需要切换候选或手动选点补充。
- 同一时间只允许一个编辑器会话；`自动识别` 依赖当前画面所在页面。

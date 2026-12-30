# 织数 DataLoom

**可视化数据采集与建模工作台** —— 在本地浏览器里编排采集流程、采集网页数据、建立表关系并导出结构化结果。

```
任务 → 可视化流程编辑器（嵌套块流程 + 实时选点）→ 浏览器执行引擎 → 数据结构 / 数据模型 → 导出 CSV / Excel / JSON / 宽表
```

- **Web 版**：`python run.py` 启动，浏览器访问 `http://127.0.0.1:8000`（或双击 `start.bat`）
- **桌面版**：Electron 内嵌 Chromium 多标签浏览器，双击 `start_desktop.bat` 或 `cd desktop && npm start`
- **Windows 安装包**：`dist/DataLoom-Setup-1.0.0.exe`（Electron 外壳 + PyInstaller 内置后端，目标机无需安装 Python）
- **文档**：[操作指南](docs/guide.md) · [架构设计](docs/design.md) · [桌面版与打包](docs/desktop.md) · [文档索引](docs/README.md)

---

## 核心能力

| 能力 | 说明 |
|---|---|
| 流程编排 | 嵌套块式流程：11 类节点（打开网页、等待/延时、点击、输入文字、滚动、登录、列表循环、翻页循环、筛选、提取数据、返回上一页）；循环块可嵌套；支持拖拽排序、撤销/重做、搜索、循环块收起、步骤禁用、节点复制粘贴。 |
| 可视化选点 | 页面内悬停高亮、点击选取，自动生成 CSS / XPath 选择器；支持元素树父级/子级/兄弟键盘导航；支持 iframe 内元素；循环项内相对选择器自动换算。 |
| 同类识别 | 循环 / 重复块的集合目标可一键「匹配全部同类」：自动识别重复结构并生成匹配多个元素的通用选择器，无需手写 CSS。 |
| 数据建模 | 编辑器内「数据模型」视图：自由拖放表卡片与字段、从字段池分配字段、设置行来源、在任意两张表的字段间建立表连接（1:N / N:1 / 1:1，单向/双向）；连接线可选中编辑、交换起终点或删除。 |
| 运行与数据 | 任务串行队列；节点失败自动重试与断点续跑；跨运行去重；运行结果页实时刷新统计、数据结构、明细数据、日志与失败截图；桌面版可观看本次运行的实时画面。 |
| 数据结构画布 | 运行页「数据」区域以画布展示表与字段：表卡片可自由拖动并保存布局；连接线按任务数据模型的真实关系绘制（字段级锚点、基数与方向），点击连接线查看关系详情；没有显式关系时回退到默认外键关联（`parent_seq → seq`）。 |
| 导出 | CSV（UTF-8 BOM）、Excel（主表 + 每个子表一个 sheet）、JSON；按运行时冻结的数据模型快照输出；模型存在有效连接时可导出明细宽表（LEFT JOIN）与聚合宽表（首值/拼接/计数/求和/平均/最值）。 |
| 媒体采集 | 字段取值方式支持 `media`：解析图片、视频、音频的真实地址并下载到本地媒体库，数据预览自动显示图片缩略图与音视频链接。 |
| 自动识别 | 基于页面结构的启发式识别：相似元素聚类找出数据列表、词典与结构特征定位翻页/加载更多、字段命名建议，一键生成可编辑的流程骨架。 |
| 任务管理 | 任务列表支持文件夹、标签、关键词搜索、状态筛选、编辑任务信息、复制、一键重跑；空状态提供引导。 |
| 桌面体验 | 多标签内嵌浏览器、页面跳转菜单、正式运行复用内嵌标签页、系统托盘、完成/失败系统通知、观看运行画面（可调宽/放大）。 |

---

## 快速开始

```powershell
# 1) 安装依赖（首次）
.\.venv\Scripts\python.exe -m pip install -r requirements.txt

# 2) 启动 Web 服务（也可双击 start.bat）
.\.venv\Scripts\python.exe run.py
# 可选参数：--port 8000  --host 127.0.0.1

# 3) 浏览器访问
http://127.0.0.1:8000
```

浏览器使用本机 Chrome / Edge，未安装时回退 Playwright 自带 Chromium（`playwright install chromium`）。

**快速体验**

1. 打开「模板」页 → 选择 **Books to Scrape · 图书完整示例** → 创建任务并进入流程编辑器。
2. 观察三栏布局：左侧工具箱与流程画布、中间浏览器实时画面、右侧属性面板。
3. 点击工具栏 **▶ 运行** → 在运行结果页查看统计卡、数据结构、明细数据、日志与截图，右上角可直接导出。
4. 在编辑器中可继续使用 **自动识别** 生成流程骨架、**选点** 在画面上拾取元素、**测试选中节点 / 运行到选中节点** 进行调试。

**内置模板**

| 模板 | 说明 |
|---|---|
| Books to Scrape | 翻页循环 → 列表循环 → 详情页 → 提取字段与子表，覆盖核心节点。 |
| 小米商城 | 分类 → 系列 → 商品列表 → 详情 → 评价多级流程（三层嵌套循环、循环变量、多个子表）。 |
| 京东 | 搜索「小米手机」→ 翻页 → 列表循环内按店铺名筛选（仅保留官方/自营旗舰店）→ 进入详情页提取规格与评价；需先保存登录会话。 |
| 淘宝 / 拼多多 | 首页 → 登录 → 搜索结果 → 翻页/列表循环 → 详情 → 评价子表；需先登录保存会话（拼多多为移动版页面）。 |

模板中的选择器可随时在编辑器里用「选取」重新指定；站点结构变化后重新选取即可。

---

## 功能模块概览

| 模块 | 要点 |
|---|---|
| 流程画布 | 步骤顺序排列，循环容器可嵌套；流程搜索（标题/选择器/字段命中高亮）；循环块收起与状态记忆；右侧缩略导航；步骤禁用（运行时跳过、配置保留）；节点复制/粘贴（子树、自动重生成 id）；属性面板显示节点最近一次运行统计。 |
| 浏览器画面 | 实时投屏（CDP screencast）、地址栏、前进/后退/刷新、页面跳转菜单（列出流程中各「打开网页」URL）；选点与浏览两种鼠标模式；选点模式键盘导航。 |
| 选择器健康检查 | 属性面板字段/节点「检测」与工具栏「巡检」：在当前预览页验证选择器匹配数量与样例值；步骤属于其他已知页面时给出跳转提示；点击后进入的页面给出「运行到选中并检测」提示。编辑过程中不会自动跳转页面或切换标签。 |
| 数据模型 | 主表 / 子表 / 自定义输出表；字段池；字段可跨表移动与排序；行来源可基于主表或其他表；表连接任意两表字段；字段唯一归属；运行后校验 1 端字段唯一性，未通过时禁用宽表导出。 |
| 运行 | 单任务串行队列；失败重试、断点续跑、跨运行去重；运行页实时统计、最新动态、循环进度、日志级别筛选与搜索、自动滚动、明细表增量追加、只看最新 100 行、截图。 |
| 数据结构画布 | 布局按运行保存（表卡片位置）；拖动表头移动表；点击表或列查看明细并定位列；点击连接线查看起止字段、基数与方向；「重置布局」恢复默认排列。 |
| 媒体库 | 媒体文件保存于 `<数据目录>/media/run_<运行id>/`，通过 `/media/...` 静态访问；单文件上限 200MB；超限或下载失败保留原始 URL 并记录警告。 |
| 视觉规范 | 以 `web/style.css` 的 CSS 变量为设计源：字号阶梯、控件高度、圆角、间距、键盘焦点环、数字列对齐、表格与统计卡基线统一；支持 `prefers-reduced-motion`。 |

---

## 流程 JSON 速览

任务流程存于 `tasks.flow`，结构版本 `version: 1`：

```json
{
  "version": 1,
  "flow": [
    {"id": "n_open", "type": "open", "title": "打开列表页", "url": "https://example.com/list", "wait_until": "domcontentloaded", "timeout_ms": 20000, "wait_after_ms": 500},
    {"id": "n_page", "type": "loop_page", "title": "翻页", "mode": "click_next",
     "next": {"selector_type": "css", "selector": "a.next", "nth": 0, "within": "page"},
     "max_pages": 10, "stop_if_repeat": true,
     "children": [
       {"id": "n_list", "type": "loop_list", "title": "循环条目",
        "items": {"selector_type": "css", "selector": "ul.list > li", "nth": 0, "within": "page"},
        "max_loops": 0,
        "children": [
          {"id": "n_ext", "type": "extract", "title": "提取", "table": "main", "fields": [
            {"key": "title", "name": "标题", "mode": "text",
             "target": {"selector_type": "css", "selector": "h3", "nth": 0, "within": "loop_item"}},
            {"key": "price", "name": "价格", "mode": "text",
             "target": {"selector_type": "css", "selector": ".price", "nth": 0, "within": "loop_item"}}
          ]}
        ]}
     ]}
  ]
}
```

- **选择器 `target`**：`selector_type`（`css` / `xpath`）、`selector`、`nth`（0 起）、`frames`（iframe 路径，可选）、`within`（`page` 整页 / `loop_item` 当前列表项 / `loop_outer` / `loop_outer2` 外层循环项 / `repeat_item` 当前重复项）。
- **字段 `field`**：`key`、`name`、`mode`（`text` / `href` / `attr` + `attr` / `html` / `media` + `media:{kind,download}` / `var` + `var`）、`format[]`、`required`。
- **格式化步骤**：`trim`、`collapse_space`、`replace`、`regex`、`prefix`、`suffix`、`html_decode`。
- **提取目标表**：`main` 主表；`loop_vars` 循环变量（不产生数据行）；其他名称为子表；`repeat` 开启时每个匹配元素生成一条子表记录。
- **占位符**：`{page}`（翻页页码）、`{loop_index}`（当前循环序号）。
- **任务设置 `settings`**：`headless`、`default_timeout_ms`、`action_delay_ms`、`action_delay_jitter_ms`、`retry_times`、`retry_delay_ms`、`subtables`、`dedup{main, across_runs}`、`common_fields`。

完整字段定义与节点语义见 [`docs/guide.md`](docs/guide.md) 与 [`docs/design.md`](docs/design.md)。

---

## 项目结构

```
.
├─ app/                          FastAPI 后端
│   ├─ main.py                   应用装配（REST + WebSocket + 静态资源 + 生命周期）
│   ├─ api_tasks.py              任务 / 模板 API
│   ├─ api_runs.py               运行 / 日志 / 数据 / 导出 / 宽表 API
│   ├─ api_editor.py             编辑器会话 / 选点 / 自动识别 / 调试 / 检测 API
│   ├─ api_misc.py               健康检查等杂项 API
│   ├─ db.py                     SQLite 结构与访问层
│   ├─ flow.py                   流程校验 / 规范化 / 字段 schema 收集
│   ├─ engine/                   interpreter.py、nodes.py、context.py、formatters.py、errors.py
│   ├─ browser/                  session.py（Playwright + CDP 投屏/输入/探测）、manager.py（会话与运行队列）
│   │                            pick_probe.js / pick_inpage.js / preview_probe.js / scan_page.js
│   ├─ data_model.py             任务级数据模型（表 / 字段池 / 行来源 / 连接 / 快照 / 宽表构建）
│   ├─ media.py                  媒体地址解析与下载（图片 / 视频 / 音频）
│   ├─ autodetect.py             启发式自动识别
│   ├─ export.py                 CSV / JSON / XLSX / 宽表导出
│   ├─ layout.py                 按运行的旧版字段布局（历史运行兼容）
│   ├─ runtime_paths.py          只读资源目录与可写数据目录
│   ├─ env_setup.py              临时目录重定向
│   └─ templates/                books / xiaomi / jd / taobao / pdd 流程模板
├─ web/                          原生 ESM 前端（无需构建）
│   ├─ index.html  style.css  app.js（hash 路由）
│   ├─ lib/                      ui.js（API / DOM / toast / modal / 图标）、icons.js
│   ├─ components/               flow_canvas.js、screencast.js、data_model.js、data_model_editor.js、
│   │                            wide_export.js、desktop_preview.js
│   └─ views/                    tasks.js、templates.js、editor.js、run.js、data.js
├─ desktop/                      Electron 桌面外壳（main.js、preload.js、launch.js、package.json、build/）
├─ scripts/                      构建与维护脚本（build_backend.js、wb_backend.spec、asar_reader.py）
├─ tests/offline_check.py        离线自检（不联网、不启动浏览器）
├─ docs/                         文档（guide.md / design.md / desktop.md）与 CI 配置模板（ci.yml）
├─ data/                         运行数据目录（仅 pagination_dict.json 入库）
├─ run.py / start.bat / start_desktop.bat
├─ requirements.txt / requirements-dev.txt
├─ pyproject.toml / .editorconfig / .gitattributes / .gitignore
```

---

## 开发与工程规范

- Python 代码规范由 [Ruff](https://docs.astral.sh/ruff/) 管理（规则见 `pyproject.toml`）；前端为浏览器原生 ES Modules，可直接通过 Node 做语法检查；缩进和行尾约定见 `.editorconfig` 与 `.gitattributes`。
- 开发依赖：

  ```powershell
  .\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
  ```

- 提交前检查：

  ```powershell
  .\.venv\Scripts\python.exe -m ruff check .
  .\.venv\Scripts\python.exe tests\offline_check.py
  ```

- 持续集成：CI 配置位于 `docs/ci.yml`（离线自检 Python 3.11 / 3.13、Ruff 与全部前端 / 桌面 JS 语法检查）；将其复制为 `.github/workflows/ci.yml` 即可在 push / PR 时自动运行。

---

## 关键实现说明

- **浏览器**：Playwright Async + 本机 Chrome / Edge（自动回退 Chromium），视口 1280×800；投屏 JPEG 约 12fps 上限；新标签页自动纳入页面栈，「返回上一页」优先关闭标签回原页，否则 `go_back`。
- **选点**：`pick_probe.js` 在页面内定位元素，生成短 CSS / 绝对 XPath / 相对选择器；向上寻找同类元素返回 `{row_selector, count}`；在循环项内返回相对该容器的选择器。
- **自动识别**：`scan_page.js` 扫描容器子元素结构并聚类打分；`autodetect.py` 使用 `data/pagination_dict.json` 对翻页/加载更多候选打分，生成 `open → loop_page → loop_list → extract` 流程骨架。
- **登录会话**：`task_sessions` 表保存 Playwright `storage_state`（cookies + localStorage），编辑器打开与运行开始时注入。
- **并发模型**：编辑器会话常驻一个；运行队列单任务串行；两者浏览器上下文相互独立。
- **循环与续跑**：每完成一轮迭代即落行并记录断点；翻页循环内直接提取时每页独立成行；停止或失败的未完成轮次丢弃半行、续跑重做该轮；服务启动时把遗留的排队/运行中记录标记失败并保留断点。
- **数据模型快照**：任务数据模型在运行开始时冻结到 `runs.model_snapshot`；运行页、导出、宽表均按快照解析，历史运行不受后续模型调整影响。
- **数据结构布局**：运行页画布中卡片位置保存于 `runs.board`（`{positions: {表id: {x, y}}}`），仅影响展示。
- **临时目录**：`run.py` 启动时把 TMP/TEMP 指向项目 `.tmp/`，避免系统临时目录不可写导致浏览器驱动启动失败。

---

## 打包分发（Windows 安装包）

```powershell
cd desktop
npm install          # 首次：安装 Electron / electron-builder
npm run build        # PyInstaller 构建内置后端 + electron-builder 打 NSIS 安装包
# 产物：dist/DataLoom-Setup-1.0.0.exe 与免安装目录 dist/win-unpacked/
```

- **安装包**：按用户安装（默认 `%LOCALAPPDATA%\Programs\DataLoom`，可自选目录），创建桌面与开始菜单快捷方式「织数 DataLoom」；卸载可在 Windows「设置 → 应用」中完成。
- **内置后端**：`resources/backend/wb-backend.exe`（PyInstaller，自带 Python 运行时与 Playwright 驱动）；内置后端不可用时依次回退 `WB_PYTHON`、`resources/backend-src/.venv`、系统 `python` / `py -3` 运行 `backend-src/run.py`。日志写入 `%APPDATA%\DataLoom\backend.log`。
- **数据目录**：打包版数据库、登录态、Chromium 用户数据、临时文件、截图与媒体文件均写入 `%APPDATA%\DataLoom\`；升级时若新目录尚不存在而旧版数据目录存在，会自动沿用旧目录以保留任务与登录态。可用 `WB_USER_DATA=<目录>` 指定自定义位置；不可写时回退 `%TEMP%\DataLoom`。
- **端口**：后端默认 8000（被占用时自动顺延 8001~8010），CDP 默认 9223。
- 详细架构、构建步骤与运行行为见 [`docs/desktop.md`](docs/desktop.md)。

---

## 运行自检

```powershell
.\.venv\Scripts\python.exe tests\offline_check.py
```

离线执行、不联网、不启动浏览器：覆盖流程校验与格式化、数据库、运行上下文、导出、翻页打分、REST API、前端资源与关键交互脚本的静态断言。

---

## 使用边界与合规提示

- 选择器依赖页面结构；站点改版后需要在编辑器中重新选取或调整选择器。
- `loop_page` 的 scroll 模式会在每次滚动后重复执行子步骤，建议配合去重键使用；翻页防重复依赖「内容相同即停止」。
- 需要登录的站点请先在登录节点保存会话，并适当调大操作间隔；本工具不提供验证码破解与代理池。
- 自动识别为启发式结果，复杂站点可能需要在候选中切换或手动补充字段。
- 同一时间只允许一个编辑器会话；自动识别基于当前画面所在页面。
- 请遵守目标网站的 robots 协议、用户协议与相关法律法规，仅采集你有权获取的数据，控制访问频率，不对目标服务造成不当负担。

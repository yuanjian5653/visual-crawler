# 织数 DataLoom · 架构设计

本文描述 DataLoom 的总体架构、数据模型、执行引擎、接口与前端结构。使用者向的操作说明见 [`guide.md`](guide.md)，桌面端与打包见 [`desktop.md`](desktop.md)。

---

## 1. 定位与设计原则

DataLoom 是一个本地运行的可视化数据采集与建模工作台：用户在浏览器（或桌面外壳）中编排采集流程，由通用浏览器引擎执行真实 DOM 操作，结果以结构化数据表与数据模型输出，并支持多种格式导出与二次建模。

| 原则 | 说明 |
|---|---|
| 本地优先 | 后端与浏览器运行在本机，数据保存在本地 SQLite 与文件目录，不依赖云端服务。 |
| 无构建前端 | 前端使用浏览器原生 ES Modules 与 CSS 变量，无需打包构建即可维护与部署。 |
| 通用执行 | 提供通用浏览器引擎（Playwright），通过流程节点组合覆盖绝大多数网页采集场景。 |
| 流程即数据 | 任务流程、任务设置、数据模型均以 JSON 存储，可导出、复制、模板化。 |
| 运行快照 | 每次运行冻结流程、设置与数据模型快照，保证历史结果可复现、不受后续修改影响。 |
| 数据建模分离 | 采集（流程）与输出结构（数据模型）解耦：流程只负责提取字段，模型负责字段归属、表连接与导出结构。 |

---

## 2. 总体架构

```
┌──────────────────────────── 客户端 ────────────────────────────┐
│  web/ 单页应用（原生 ESM，hash 路由）                             │
│  任务 │ 模板 │ 流程编辑器（画布 + 投屏 + 属性 + 数据模型） │ 运行详情 │ 数据 │
│  Electron 桌面外壳（可选）：原生多标签内嵌浏览器 + 系统托盘/通知     │
└───────────────▲──────────────────────────────────▲─────────────┘
        REST + WebSocket（帧/输入/探测/日志）          REST
┌───────────────┴──────────────────────────────────┴─────────────┐
│ FastAPI（app/main.py）  REST + WS + 静态资源 + 单任务运行队列        │
│  ├─ api_tasks / api_runs / api_editor / api_misc                 │
│  ├─ flow.py        流程 JSON 校验、规范化、字段 schema 收集          │
│  ├─ engine/        嵌套块解释器 + 11 类节点执行器（异步）             │
│  ├─ browser/       BrowserSession（Playwright + CDP 投屏/输入/探测）  │
│  ├─ autodetect.py  启发式自动识别（列表聚类 / 翻页定位 / 字段建议）    │
│  ├─ data_model.py  任务级数据模型（表 / 字段池 / 行来源 / 连接 / 宽表）  │
│  ├─ media.py       媒体地址解析与本地下载                            │
│  ├─ export.py      CSV / XLSX / JSON / 宽表导出                     │
│  ├─ db.py          SQLite（sqlite3，JSON 列）                        │
│  └─ templates/     books / xiaomi / jd / taobao / pdd 模板            │
└───────────────┬─────────────────────────────────────────────────┘
                ▼
    Playwright（Chromium / 本机 Chrome / Edge）
    CDP：Page.startScreencast / Input.* / Runtime.evaluate / DOM 快照
```

- **运行模式**：Web 版由 `run.py` 启动 Uvicorn；桌面版由 Electron 启动同一后端，并通过 CDP 把内嵌标签页提供给后端执行。
- **并发**：编辑器会话常驻 1 个；运行队列单任务串行（`asyncio.Semaphore(1)`）；编辑器与运行使用独立浏览器上下文。
- **数据位置**：开发环境 `data/app.db`、`data/shots/`、`data/media/`；打包版默认 `%APPDATA%\DataLoom\`；可用环境变量 `APP_DATA_DIR` / `APP_DB_PATH` / `APP_TMP_DIR` 覆盖。

---

## 3. 流程模型（`tasks.flow`）

流程为嵌套块结构：`flow` 是节点数组；`loop_list` / `loop_page` 是容器节点，携带 `children: []`。所有节点包含 `id`、`type`、`title`，可选 `disabled`（禁用后跳过执行，配置保留）。

### 3.1 节点类型与字段

| type | 字段 |
|---|---|
| `open` | `url`（支持 `{page}`）、`wait_until`（`load` / `domcontentloaded` / `networkidle`）、`timeout_ms`、`wait_after_ms` |
| `wait` | `mode`：`delay` \| `element`；`ms`；`target`；`timeout_ms`；`optional`（元素超时不报错） |
| `click` | `target`；`open_new_tab`（是否等待新标签页） |
| `input` | `target`；`text`（支持 `{page}` / `{loop_index}` 占位）；`clear_first`；`press_enter` |
| `scroll` | `scope`：`page` \| `container`；`container`（target）；`mode`：`screen` \| `bottom` \| `times`；`times`；`interval_ms` |
| `login` | `timeout_ms`（拦截等待）；会话保存于 `task_sessions` |
| `loop_list` | `items`（target）；`max_loops`（0 = 不限，内部上限 500）；`wait_ms`；`children[]` |
| `loop_page` | `mode`：`click_next` \| `scroll` \| `url_template`；`next`（target）；`max_pages`；`stop_if_repeat`；`wait_after_click_ms`；`url_template` / `start_page`；`scroll_times` / `scroll_interval_ms`；`children[]` |
| `filter` | `field`/取值方式与目标（`mode`、`attr`、`var`、`target`）；`match`（包含任一/包含全部/包含/不包含/等于/正则匹配/正则不匹配）；`keywords` / `value` |
| `extract` | `table`：`main` \| 子表名 \| `loop_vars`；`fields[]`；可选 `repeat`（重复块 target 与 `max_items`） |
| `back` | 无（页面栈非空时关闭当前标签回上一页，否则 `page.go_back()`） |

### 3.2 选择器结构 `target`

```json
{"selector_type": "css", "selector": "ul.list > li", "nth": 0, "within": "page", "frames": []}
```

- `selector_type`：`css` 或 `xpath`。
- `nth`：第 N 个匹配元素（0 起）。
- `within`：`page` 整页；`loop_item` 当前列表循环项；`loop_outer` / `loop_outer2` 外层循环项；`repeat_item` 当前重复块元素。循环内字段默认继承循环项的 iframe 路径。
- `frames`：iframe 路径数组（多层以序列表示），支持等待/点击/输入/滚动/循环/重复块/提取。

### 3.3 提取字段 `field`

```json
{"key": "title", "name": "标题", "mode": "text", "attr": "", "var": "",
 "media": {"kind": "auto", "download": true},
 "target": {"selector_type": "css", "selector": "h3", "nth": 0, "within": "loop_item"},
 "format": [{"op": "collapse_space"}], "required": false}
```

| `mode` | 取值 |
|---|---|
| `text` | 元素 `innerText` |
| `href` | `href` 属性并转为绝对地址 |
| `attr` | 指定属性（`attr`） |
| `html` | 元素 `innerHTML` |
| `media` | 解析元素真实媒体地址并下载（`media.kind`：`auto` / `image` / `video` / `audio`；`media.download=false` 仅记录 URL） |
| `var` | 从循环变量（`var`）取值 |

- `key` 在任务内唯一（小写英文/数字/下划线）。
- 格式化 `format[]` 为字符串流水线，支持 `trim`、`collapse_space`、`replace`、`regex`、`prefix`、`suffix`、`html_decode`。
- 空提取值记录为空串；`required=true` 时缺失会在日志中警告。

### 3.4 `tasks.settings`

```json
{
  "headless": true,
  "default_timeout_ms": 15000,
  "action_delay_ms": 300,
  "action_delay_jitter_ms": 0,
  "retry_times": 1,
  "retry_delay_ms": 1000,
  "subtables": {"reviews": {"name": "热门评价", "columns": [{"key": "text", "name": "内容"}]}},
  "dedup": {"main": ["link"], "across_runs": false},
  "common_fields": []
}
```

`subtables` 由编辑器在提取节点新增/重命名子表时自动维护；`dedup.main` 为主表去重键列表；`dedup.across_runs=true` 时任务历史运行已采集的行会被跳过（`task_dedupe` 表）。

### 3.5 校验与规范化

`flow.py` 的 `validate_flow(flow, settings)` 负责：

- 校验节点类型、必填字段与选择器格式（`selector_type`、`selector` 非空、`nth` 非负）；
- 校验字段 `key` 唯一性与合法字符集，`mode` 合法，`media.kind` 合法；
- 规范化缺省值（`within`、`nth`、`format`、`repeat.max_items` 等）；
- 收集任务的基础 schema（主表字段、子表字段、`loop_vars` 字段），供数据模型与导出使用。

---

## 4. 执行引擎（`app/engine/`）

### 4.1 解释器与上下文

- `interpreter.py`：顺序执行节点数组；容器节点递归执行 `children`；支持：
  - `run()`：完整运行；
  - `run_to(node_id)`：从开始执行到指定节点结束（用于「运行到选中」）；
  - `stop_after`：执行到目标节点后停止（`StopAfter`）；
  - 跳过 `disabled` 节点；
  - 单步测试（只执行选中节点子树）；
  - 每个节点执行前后检查停止信号（`stop_event`），支持运行中停止；
  - 迭代级异常 `SkipIteration`（由筛选节点未通过触发）：跳过当前迭代剩余步骤并丢弃本项已提取数据，迭代记为成功。
- `context.py`：`RunContext` 持有 `run_id`、`stop_event`、循环帧栈 `LoopFrame`、循环变量表、待落库行与子表行、`stats` 与事件输出 `emit()`：
  - 事件类型：`node`（节点开始/结束，带 `ok`/`ms`/`error`）、`log`、`row`、`shot`、`stats`、`progress`；
  - `stats` 字段：`rows`、`subtables`、`pages`、`nodes`（按节点的执行次数、失败次数、累计耗时、最近耗时、最近状态）、`media`（文件数、字节数）；
  - `save_stats()` / `set_pages()`：运行过程中按节流频率同步至数据库并广播；进度信息用于运行页实时展示。

### 4.2 节点语义

- **target 解析**：按 `within` 选择作用域（`page` / 当前 `loop_item` / 外层循环项 / `repeat_item`，并按 `frames` 定位 iframe），`css` 匹配后取 `.nth(nth)`，`xpath` 同理；`nth` 越界视为未找到。
- **等待与点击**：`wait` 元素模式执行可见等待；`click` 使用定位器点击；若点击触发新标签页（`target=_blank` / `window.open`），新页面进入页面栈并成为当前页；`back` 优先关闭当前标签回原页，否则浏览器后退。
- **输入与滚动**：`input` 支持清空后输入与回车提交；`scroll` 支持整页/容器、一屏/底部/多次滚动。
- **loop_list**：进入循环前按 `wait_ms` 最多等待列表项出现（超时按 0 项处理）；将匹配元素转为元素句柄列表，逐项压入循环帧执行 `children`；单项失败记录警告并跳过该轮剩余步骤；默认单轮上限 500。
- **loop_page**：
  - `click_next`：每页执行 `children` → 定位下一页元素（不存在/不可见/禁用则结束）→ 点击并等待加载 → 比较页面签名（URL 或列表首项文本），相同则结束（`stop_if_repeat`）；
  - `scroll`：执行 `children` → 滚动 → 连续两次页面高度不变则结束；
  - `url_template`：按 `start_page` 起逐页导航到模板 URL（`{page}` 替换）后执行 `children`；
  - 直接位于翻页循环内的提取节点每页成行；未完成页的行在停止/失败时丢弃且不记入断点。
- **extract**：按字段 `mode` 取值并依次应用 `format`；写入当前主表行或子表行；带 `repeat` 时对每个匹配元素生成一条子表行，`within=repeat_item` 的字段相对该重复项取值；`table=loop_vars` 仅写入循环变量，不产生数据行。
- **filter**：读取目标取值，按匹配方式判断是否通过；未通过时记录日志、跳过当前迭代剩余步骤并丢弃本项已提取数据；筛选不视为节点失败，不触发重试。
- **login**：运行时若任务已保存会话，登录上下文沿用该会话；编辑器调试到登录节点时进入人工登录流程，保存 `storage_state` 到 `task_sessions`。
- **失败与重试**：节点失败按 `retry_times` 自动重试（间隔 `retry_delay_ms`）；重试仍失败则中止运行并按失败截图；已采集数据保留。停止信号与「运行到选中」不会触发重试。
- **取消失败与清理**：运行前若有遗留的排队/运行中记录，服务启动时统一标记失败并保留断点，可续跑。

### 4.3 运行快照与并发

- 提交运行时创建 `runs` 记录，冻结 `flow_snapshot`、`settings_snapshot`、`model_snapshot`（任务数据模型规范化结果）与 `attach`（桌面内嵌标签页信息）。
- 运行队列串行执行；运行期间通过 WebSocket `/ws/runs/{run_id}` 广播帧、节点、日志、统计与完成事件。
- 续跑（`resume`）：从 `checkpoint`（循环层级、页码、已完成项）恢复；停止或失败轮的半行不落库、不记入断点。

---

## 5. 浏览器会话与交互（`app/browser/`）

### 5.1 BrowserSession

- 启动：Playwright `launch`（默认无头，可切换有头）；上下文视口 1280×800、`locale=zh-CN`，可注入任务 `storage_state`；桌面模式下经 CDP 9223 接入 Electron 内嵌标签页。
- 投屏：`Page.startScreencast`（JPEG q60，约 12fps 上限），`Page.screencastFrame` 回调确认后通过 WebSocket 推送帧。
- 输入转发：WebSocket 接收鼠标（move/down/up/wheel）与键盘（key/text）事件，经 `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` / `Input.insertText` 转发到页面（浏览模式）。
- 导航：`goto` / `back` / `reload` / `nav`，页面栈维护多标签页面切换。
- 有头/无头切换：重建浏览器上下文并保留 cookies 与当前 URL。

### 5.2 选点与探测

- `pick_probe.js`：`elementFromPoint` 定位元素，向上取可见元素，生成稳定 CSS（优先 `#id`、`[data-*]`、语义 class，回退 `nth-of-type` 路径）、绝对 XPath、相对 XPath，并返回 `{tag, text, rect, attrs, similar}`。
- 同类识别：从命中元素向上寻找同类组（有 class 时只认同 class 组，否则继续向上），返回 `row_selector` 与 `count`，供循环项/重复块使用。
- 循环项内选点：返回相对当前循环项根元素的选择器（`within=loop_item`），并保留 iframe 路径。
- 选点增强：`pick_inpage.js` 支持有头真实窗口内高亮与键盘导航（↑父级 ↓子级 ←→兄弟 Enter 确认 Esc 取消）；桌面模式下由主进程捕获按键转交 UI。
- 选择器预览：`preview_probe.js` 在页面内高亮匹配元素（主匹配与其余分布、作用范围根框），支持视口外提示与语法错误反馈。
- 选择器健康检查：`SELECTOR_CHECK_JS` 与 `MEDIA_ELEMENT_JS` 在当前页面/循环项范围/iframe 内批量检测选择器，返回匹配数、样例值与错误；`mode=media` 时返回解析出的媒体地址。
- 自动识别用的 `scan_page.js` 扫描容器子元素结构，输出列表候选与字段候选。

### 5.3 编辑器会话管理（`manager.py`）

- 维护当前编辑器会话（仅保留最新一个）；提供打开、复用、关闭、切模式、导航、选点、检测、同类识别、自动识别、调试、登录保存、DOM 快照等能力。
- 调试运行与正式运行分离：调试复用编辑器会话的当前页面，正式运行启动独立浏览器上下文（桌面模式下可附着内嵌标签页）。
- 单任务运行队列：入队、启动、停止、续跑；日志与状态增量写入数据库。

---

## 6. 自动识别（`app/autodetect.py` + `data/pagination_dict.json`）

1. **列表候选**：`scan_page.js` 遍历可见容器，统计直接子元素数量、标签/class 签名与文本/链接/图片密度；对子元素数 ≥3 且结构相似度足够的容器打分（数量 × 一致度 × 密度权重），返回前若干候选及行内字段候选。
2. **翻页 / 加载更多定位**：结合 `data/pagination_dict.json` 的通用词典（下一页/加载更多的文本、class、容器关键词，不含站点专属规则）、`rel=next`、`aria-label` 与容器特征打分。
3. **字段名建议**：根据标签、class/id、aria-label 与文本模式（价格、日期、评分等）映射中文显示名与类型。
4. **流程骨架**：`open(当前 URL)` → 有翻页候选时生成 `loop_page(click_next)[loop_list(候选)[extract(建议字段) + 详情跳转 + 提取]]`，否则生成 `loop_list[extract]`；生成的节点为普通节点，可继续编辑。

---

## 7. 数据结构与数据模型

### 7.1 SQLite 表结构（`data/app.db`）

| 表 | 主要列 | 说明 |
|---|---|---|
| `tasks` | `id, name, description, flow, settings, model, folder, tags, created_at, updated_at` | 任务定义；`model` 为任务数据模型 JSON（空则按流程字段自动生成） |
| `task_sessions` | `id, task_id, name, storage_state, summary, created_at, updated_at` | 登录会话（Playwright `storage_state`） |
| `runs` | `id, task_id, status, flow_snapshot, settings_snapshot, error, stats, checkpoint, attach, layout, model_snapshot, board, started_at, finished_at` | 运行记录；`stats` 统计、`checkpoint` 断点、`board` 运行页数据结构画布位置、`model_snapshot` 数据模型快照 |
| `run_logs` | `id, run_id, ts, level, node_id, message` | 运行日志 |
| `run_shots` | `id, run_id, node_id, kind, path, ts` | 失败/手动截图 |
| `items` | `id, run_id, seq, data, created_at` | 主表行（`data` 为字段 JSON） |
| `subtable_rows` | `id, run_id, parent_item_id, table_name, seq, data` | 子表行（按 `parent_item_id` 关联主表行） |
| `task_dedupe` | `task_id, dedup_key, run_id, created_at` | 跨运行去重键 |

索引：`items(run_id, seq)`、`subtable_rows(run_id, table_name, parent_item_id, seq)`、`run_logs(run_id, id)`。

### 7.2 任务级数据模型（`app/data_model.py`）

```json
{
  "version": 1,
  "view": {"zoom": 1},
  "tables": [
    {"id": "main", "name": "主表", "kind": "main", "origin": "main", "row_source": null, "x": 40, "y": 40,
     "columns": [{"key": "title", "name": "标题", "source": "main", "mode": "text"}]},
    {"id": "sub:reviews", "name": "热门评价", "kind": "sub", "origin": "sub:reviews", "row_source": "main", "x": 420, "y": 40,
     "columns": [{"key": "text", "name": "内容", "source": "sub:reviews", "mode": "text"}]},
    {"id": "t_ab12cd34", "name": "评价汇总", "kind": "custom", "origin": null, "row_source": "sub:reviews", "x": 800, "y": 40, "columns": []}
  ],
  "pool": [],
  "relations": [
    {"id": "rel_x", "from_table": "main", "from_field": "title", "to_table": "sub:reviews", "to_field": "text",
     "cardinality": "1:N", "direction": "single"}
  ]
}
```

- **表种类**：`main` 主表（不可删）、`sub:<name>` 流程原有子表（由提取节点产生，不可删）、`t_xxxx` 建模新建表（可删，字段回到字段池）。
- **字段归属**：每个流程提取字段 `key` 唯一归属某张表的 `columns` 或 `pool`；`pool` 中的字段不参与输出与导出。
- **行来源 `row_source`**：新建表可基于主表或任意已有表（支持链式），循环依赖在规范化时报错；原流程子表固定为 `main`。
- **表连接 `relations`**：任意两张表的字段之间，`cardinality` 相对 `from → to` 为 `1:N` / `N:1` / `1:1`，`direction` 为 `single` / `both`。
- **规范化**：`normalize_model(raw, base_schema, strict)` 校验表/字段/关系合法性、补全默认值、保证字段唯一归属与表名不重复。
- **快照与解析**：`task_effective_model()` 得到任务生效模型；提交运行写入 `runs.model_snapshot`；`model_to_schema(model, base)` 转为运行期 schema（主表/子表列、`relations`、`pool`、表元数据），运行页、明细查询、导出与宽表均按此解析。
- **跨表取值**：字段原表在行来源链路上直接取对应行值；主表字段广播到每行；其他表字段取同一主表行原表的第一个非空值。
- **1 端唯一性校验**：`ModelRunner.relation_checks()` 对每条关系校验 1 端字段在对应表中是否唯一；未通过时记录校验结果，运行页显示警告并禁用宽表导出（基础导出不受影响）。
- **宽表构建**：`build_detail_wide()` 按连接路径逐级 LEFT JOIN（子表多条时主表行重复，未匹配保留）；`build_aggregate_wide()` 主表保持一行，子表字段按聚合方式合并（首个非空值 / 去重拼接 / 计数 / 求和 / 平均 / 最大 / 最小）。

### 7.3 运行页数据结构画布（`web/components/data_model.js`）

- 读取运行详情返回的 `schema.tables`、`schema.relations`、`board.positions`：
  - 表卡片绝对定位渲染在画布上；拖动表头移动卡片（4px 阈值区分点击与拖动），拖动过程实时重绘连线并更新画布尺寸；位置防抖保存到 `PUT /api/runs/{id}/board`；
  - 「重置布局」恢复默认排列（主表在左，其余表在右列依次排列）并清空保存的位置；
  - 连接线优先使用 `schema.relations`（真实模型关系）：起点/终点锚定到对应字段列，曲线路径带箭头（`direction=both` 双端箭头），线上标注基数（`1 : N` 等），`<title>` 提供完整关系说明；
  - 未定义任何关系时，对每个子表生成默认外键关联 `main.seq → sub.parent_seq`（`1:N` 单向，标注为默认外键关联）；
  - 点击连接线（透明加宽命中区）选中该关系：两端表卡片与对应字段高亮，顶部信息条显示起止字段、基数、方向与来源说明；点击画布空白或关闭按钮取消选中；
  - 点击表或列仍可切换明细表与定位列；明细表在运行中静默增量刷新（末尾追加新行、保持滚动位置、支持只看最新 100 行）。

---

## 8. 导出（`app/export.py`）

- **CSV**：主表数据，UTF-8 BOM，按 RFC 4180 转义。
- **JSON**：`{run, main: [...], subtables: {name: [...]}}`。
- **XLSX**：openpyxl；主表为第一个 sheet，每个子表单独一个 sheet（首列为主表行号），表头加粗并冻结首行，列宽自适应（上限 60）；模型存在有效连接时自动追加「明细宽表」「聚合宽表」sheet。
- **宽表导出**：`GET /api/runs/{id}/wide/options` 返回可达表、主表字段、聚合方式与关系校验；`POST /api/runs/{id}/wide/export` 支持 `mode=detail|aggregate`、`fmt=csv|xlsx|json`、`main_fields`、`targets`；1 端不唯一时返回 400。
- **媒体字段**：值为 `media/run_<id>/<文件名>` 相对路径；运行页渲染为图片缩略图或音视频链接，导出保持相对路径与原始 URL 字段。
- 表名处理：Excel 子表名去除 `\ / * ? : [ ]`、截断至 31 字符并避免重名。

---

## 9. REST API 与 WebSocket

### 9.1 REST

| 方法与路径 | 说明 |
|---|---|
| `GET /api/tasks` | 任务列表（含最近运行摘要、文件夹、标签） |
| `POST /api/tasks` | 新建任务（`name`、`description?`、`flow?`、`settings?`、`model?`、`folder?`、`tags?`） |
| `GET /api/tasks/{id}` | 任务详情（flow、settings、base_schema、model、model_errors、最近运行、节点统计） |
| `PUT /api/tasks/{id}` | 保存任务（校验流程、字段唯一性、模型规范化） |
| `DELETE /api/tasks/{id}` | 删除任务（级联运行与数据） |
| `POST /api/tasks/{id}/duplicate` | 复制任务 |
| `POST /api/model/normalize` | 按流程字段规范化数据模型 |
| `GET /api/tasks/{id}/session` / `DELETE /api/tasks/{id}/session` | 登录会话摘要 / 删除会话 |
| `GET /api/templates` / `POST /api/templates/{key}/use` | 模板列表 / 用模板创建任务 |
| `POST /api/tasks/{id}/runs` | 提交运行（可选 `attach_cdp` / `attach_tab` 复用内嵌标签页） |
| `GET /api/runs?task_id=` / `GET /api/runs/{id}` | 运行列表 / 详情（schema、model、table_counts、relation_checks、wide_possible、board、resumable 等） |
| `PUT /api/runs/{id}/layout` | 历史运行（无模型快照）的按运行字段布局 |
| `PUT /api/runs/{id}/board` | 保存运行页数据结构画布位置（`{positions: {table_id: {x, y}}}`） |
| `POST /api/runs/{id}/stop` / `POST /api/runs/{id}/resume` | 停止 / 断点续跑 |
| `GET /api/runs/{id}/logs?after_id=&limit=` | 增量日志 |
| `GET /api/runs/{id}/items?table=main\\|sub:name&offset=&limit=` | 数据分页（列由生效 schema 推导） |
| `GET /api/runs/{id}/wide/options` / `POST /api/runs/{id}/wide/export` | 宽表导出选项 / 宽表导出 |
| `GET /api/runs/{id}/export?fmt=csv\\|xlsx\\|json` | 基础导出 |
| `GET /api/runs/{id}/shots/{shot_id}` | 截图文件 |
| `GET /media/{run_dir}/{filename}` | 媒体文件静态访问（本地媒体库） |
| `GET /api/templates`、`GET /api/health`、`GET /api/overview` | 模板、健康检查、概览 |
| `POST /api/editor/open` | 打开/复用编辑器会话 → `{session_id, url}` |
| `GET /api/editor/{sid}` / `GET /api/editor/{sid}/alive` | 会话信息 / 存活检查 |
| `POST /api/editor/{sid}/goto` / `reload` / `back` / `nav` | 导航控制 |
| `POST /api/editor/{sid}/mode` | 投屏交互模式（`pick` / `browse`） |
| `POST /api/editor/{sid}/headed` | 有头/无头切换 |
| `POST /api/editor/{sid}/probe` / `pick` / `preview` | 元素探测 / 选点结果 / 选择器预览 |
| `POST /api/editor/{sid}/selector-check` | 选择器健康检查（批量匹配数、样例值、错误、媒体地址） |
| `POST /api/editor/{sid}/similar` | 循环/重复块专用同类识别（返回 `row_selector` 与 `count`） |
| `POST /api/editor/{sid}/inpage_pick` / `attach_tab` | 有头窗口内选点回调 / 附着内嵌标签页 |
| `POST /api/editor/{sid}/autodetect` | 自动识别 |
| `POST /api/editor/{sid}/debug` / `debug/stop` | 调试运行（单节点 / 运行到选中）与停止 |
| `POST /api/editor/{sid}/login/save` | 保存登录会话 |
| `GET /api/editor/{sid}/dom` | 当前页面 DOM 快照 |
| `POST /api/editor/{sid}/close` | 关闭编辑器会话 |

### 9.2 WebSocket

- `WS /ws/editor/{sid}`：编辑器投屏与交互。
  - S→C：`frame`（base64 JPEG 与尺寸）、`nav`（URL/标题/加载状态）、`probe`、`pick`、`debug`（`node_start` / `node_end` / `log` / `done` / `error`）、`mode`。
  - C→S：`in`（`move` / `down` / `up` / `wheel` / `key` / `text`）、`probe`、`pick`。
- `WS /ws/runs/{run_id}`：运行事件流（`frame`、`nav`、`node`、`log`、`stats`、`done`）；客户端仅发送 `ping`。

---

## 10. 前端结构（`web/`）

### 10.1 路由与页面

| 路由 | 页面 | 说明 |
|---|---|---|
| `#/tasks` | 任务列表 | 文件夹、标签、搜索、状态筛选、编辑任务信息、复制、重跑、空状态引导 |
| `#/templates` | 模板库 | 内置模板卡片与一键使用 |
| `#/editor/{taskId}` | 流程编辑器 | 三栏（工具箱 + 流程画布 / 实时画面 / 属性面板）+ 顶部「流程编辑 / 数据模型」标签 + 调试抽屉 |
| `#/run/{runId}` | 运行详情 | 统计卡、数据结构画布、明细表、日志、截图、宽表导出；桌面版右侧观看运行画面 |
| `#/data` | 数据 | 运行列表、行数与子表摘要、导出入口 |

### 10.2 模块划分

```
web/index.html           顶栏（品牌 / 主导航 / 引擎状态）与静态资源版本
web/style.css            设计 token 与全部组件样式
web/app.js               hash 路由与视图生命周期
web/lib/ui.js            api()、DOM 构造 el()、图标 ic()、toast、modal、格式化工具
web/lib/icons.js         内联 SVG 图标集
web/components/flow_canvas.js        嵌套块流程渲染、拖拽排序、搜索、收起、禁用、缩略导航
web/components/screencast.js         投屏帧→canvas、输入转发、选点/高亮/预览
web/components/data_model.js         运行页数据结构画布（拖动、连接线、明细表、媒体单元格）
web/components/data_model_editor.js  任务数据模型编辑器（字段池、表卡片、字段拖放、关系连线与设置）
web/components/wide_export.js        宽表导出弹窗
web/components/desktop_preview.js    桌面内嵌视图占位与边界同步
web/views/tasks.js templates.js editor.js run.js data.js
```

- 静态资源通过 `?v=<版本>` 标记版本，后端对 `/` 与 `/static/` 返回 `Cache-Control: no-store`，资源更新后普通刷新即可生效。
- 拖拽使用原生 HTML5 DnD / Pointer Events，不引入第三方库。

### 10.3 视觉规范

- **设计源**：`:root` CSS 变量统一颜色、字号、间距、圆角与控件高度；品牌色为纸灰绿底、松绿主色、朱砂信号色。
- **字号阶梯**：`--fs-caption 11`、`--fs-small 12`、`--fs-body 13`、`--fs-lead 14`、`--fs-title 16`、`--fs-h1 24`、`--fs-display 28`。
- **控件高度**：`--ctl-h 32`、`--ctl-h-sm 28`、`--ctl-h-xs 24`；同行按钮、输入框、下拉框高度一致。
- **圆角与间距**：`--r-xs 6 / --r-sm 8 / --r-lg 12 / --r-xl 14`；`--sp-1..6` 为 4/8/12/16/20/24；面板标题条高度 `--panel-head-h 34`。
- **焦点与表格**：`:focus-visible` 统一 2px 主色焦点环（深色预览条内用浅绿）；数字列右对齐并使用等宽数字；首末列 16px 内边距；操作列不换行。
- **运行统计卡**：等高布局，标签行、数值行与底部脚注固定行高，局部刷新数值不重建卡片。
- **动效**：150–250ms 过渡，`prefers-reduced-motion` 下降级。

---

## 11. 桌面外壳（摘要）

Electron 主进程（`desktop/main.js`）负责：启动/复用本地后端（打包版优先内置后端，端口顺延）、创建主窗口与多个 `WebContentsView` 内嵌标签页、通过 CDP 暴露给后端、选点键盘导航转发、系统托盘、通知与偏好持久化、观看运行画面时的视图显隐与边界管理。详细设计见 [`desktop.md`](desktop.md)。

---

## 12. 目录结构与依赖

```
app/     FastAPI 后端（api_* / flow / engine / browser / data_model / media / export / db / templates）
web/     原生 ESM 前端（index.html / style.css / app.js / lib / components / views）
desktop/ Electron 外壳（main.js / preload.js / launch.js / package.json / build）
scripts/ build_backend.js、wb_backend.spec、asar_reader.py
tests/   offline_check.py
docs/    README.md、guide.md、design.md、desktop.md、ci.yml（CI 配置模板）
data/    pagination_dict.json（运行数据本地生成）
```

运行依赖见 `requirements.txt`（FastAPI、Uvicorn、wsproto、Playwright、openpyxl、httpx）；开发与构建依赖见 `requirements-dev.txt`。

---

## 13. 安全与边界

- 服务默认只监听 `127.0.0.1`，面向本机单用户使用；不提供身份认证与多租户隔离，不应直接暴露到公网。
- 登录会话以 Playwright `storage_state` 明文保存在本地 SQLite；登录凭证与采集数据属本机敏感数据，请妥善保管数据目录。
- 媒体下载仅接受解析出的媒体地址，单文件上限 200MB；不执行页面脚本以外的外部程序。
- 工具不提供验证码破解、代理池或反检测规避能力；使用者应遵守目标网站的 robots 协议、服务条款与适用法律，合理控制访问频率。

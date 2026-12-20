# 网店数据采集工具（八爪鱼式可视化采集器）· 设计方案 v2

> 本方案取代旧版 v1 表单式方案（旧代码与旧文档已从当前仓库移除，可在 Git 历史中查看）。
> 依据：`docs/research/octoparse-analysis/八爪鱼工作模式分析.md` + `八爪鱼编辑器与智能识别-REA分析.md`（REA 7.2.0 逆向）。
> 状态：**待确认**（确认后按 §11 里程碑开发）。

---

## 1. 目标与范围（已与用户逐条确认）

| 项 | 结论 |
|---|---|
| 形态 | 全新重写的本地 Web 应用：FastAPI + SQLite + 原生 HTML/CSS/JS（无构建）；`run.py` / `start.bat` 一键启动，`http://127.0.0.1:8000` |
| 旧资产 | 旧版 v1 代码已从当前工作树移除（保留在 Git 历史）；`docs/` 保留并整理 |
| 流程编辑器 | **嵌套块式流程**：步骤块按顺序排列，循环是容器块（可嵌套），拖入/排序/删除/选中查看属性 |
| 执行引擎 | 通用浏览器引擎（Playwright，Chromium/CDP）；所有节点走真实 DOM，平台通用 |
| 核心节点 10 个 | 打开网页、等待/延时、点击、输入文字、滚动、登录、列表循环（相似元素）、翻页循环（点击下一页 / 滚动 / URL）、提取数据、返回上一页 |
| 选点预览 | **内嵌实时投屏**（CDP screencast 到网页 `<canvas>`），悬停高亮、点击选取、选后弹操作卡片；运行页同样实时投屏 |
| 自动识别 | **启发式规则识别**（不用大模型）：相似元素聚类→列表候选、翻页/加载更多词典定位、字段名推荐、一键生成流程骨架 |
| 调试 | 单步/运行到选中节点、节点级日志+失败截图、有头/无头切换、当前页面 DOM 快照 |
| 登录 | 登录节点：弹受控浏览器，用户在投屏画面里手动登录后点「已完成登录」，保存会话（storage_state）到任务，后续运行复用 |
| 字段 | **动态字段**（任务内字段 key/名称/类型/格式化）；内置「商品通用字段」模板可一键套用 |
| 数据 | **主表 + 子表**拆分（商品一行；评论/款式等多条数存子表，按主键关联）；每次运行独立快照；任务可选配去重键；导出 CSV / Excel(多 sheet) / JSON |
| 模板 | `books.toscrape.com` 完整可运行示例流程（覆盖核心节点）+ 小米商城完整示例（分类→系列→列表→详情+评价）+ 京东/淘宝/拼多多完整流程（搜索→列表→详情+评价，需先登录保存会话；选择器如遇改版可用「选取」调整） |
| 首期不做 | 验证码破解、代理/IP 轮换、定时调度/多任务并发、多用户/云同步/权限 |
| 后续顺序 | 平台适配：小米 → 京东 → 淘宝/拼多多 |

**首期验收标准**：在 `books.toscrape.com` 上用可视化流程完成「打开分类页 → 登录节点(演示/可选) → 翻页循环(点击下一页) → 列表循环(相似商品) → 点击进详情 → 提取字段 → 子表(详情参数) → 返回列表」，运行页可看实时投屏+日志+数据，可导出 Excel 多 sheet。

---

## 2. 总体架构

```
┌────────────────────────── 浏览器（用户） ──────────────────────────┐
│  web/ 单页应用（原生 ESM，hash 路由）                               │
│  任务列表 │ 流程编辑器(画布+投屏+属性) │ 运行详情 │ 数据 │ 模板      │
└───────────────▲──────────────────────────────────▲───────────────┘
        REST + WebSocket(帧/输入/日志)        REST
┌───────────────┴──────────────────────────────────┴───────────────┐
│ FastAPI  app/main.py  (REST + WS + 静态文件 + 单任务运行队列)        │
│  ├─ api/           任务/运行/数据/导出/编辑器会话/自检              │
│  ├─ flow.py        流程 JSON schema 校验 + 遍历（字段收集/校验）    │
│  ├─ engine/        嵌套块解释器 + 10 个节点执行器（异步）            │
│  ├─ browser/       BrowserSession（Playwright+CDP 投屏/输入/探测）  │
│  ├─ autodetect.py  启发式自动识别（相似元素/翻页/字段）             │
│  ├─ export.py      CSV / Excel(多 sheet) / JSON                     │
│  ├─ db.py          SQLite（sqlite3，JSON 列）                       │
│  └─ templates/     books 示例 + 4 平台骨架（flow JSON）             │
└───────────────┬──────────────────────────────────────────────────┘
                ▼
    Playwright Chromium（编辑器会话 1 个常驻；每次运行启动 1 个浏览器）
    └─ CDP: Page.startScreencast / Input.* / Runtime.evaluate / DOM 快照
```

**关键决策**
- 浏览器后端用 **Playwright Async API**（venv 已装 playwright 1.66 + 浏览器缓存）：需要长期持有 page、CDP screencast、坐标点击/键盘输入、storage_state；`browser/session.py` 抽象成 `BrowserSession`，以后如需反检测可替换为 Scrapling 等实现（当前运行依赖不包含 Scrapling）。
- 执行并发：**单任务串行**；编辑器会话常驻 1 个、运行会话每次 1 个（`asyncio.Semaphore(1)` 队列）。
- 编辑器会话与运行会话彼此独立，互不抢占；默认**有头**，可切无头（任务 settings 与编辑器工具栏都有开关）。
- 端口 8000；数据 `data/app.db`；截图 `data/shots/`；导出即时生成不落盘。

---

## 3. 流程 JSON Schema（`tasks.flow`）

嵌套块式：`flow` 是节点数组；`loop_*` 节点带 `children: []`。所有节点都有 `id/title/type`（以及可选 `run_if`，首期不用）。

```json
{
  "version": 1,
  "flow": [
    {"id":"n_open","type":"open","title":"打开分类页","url":"https://books.toscrape.com/catalogue/category/books/sequential-art_5/index.html","wait_until":"load","timeout_ms":15000,"wait_after_ms":300},
    {"id":"n_login","type":"login","title":"登录（可选）","timeout_ms":300000},
    {"id":"n_page","type":"loop_page","title":"翻页循环","mode":"click_next",
     "next":{"selector_type":"css","selector":"li.next a","nth":0},
     "max_pages":20,"stop_if_repeat":true,"wait_after_click_ms":800,
     "children":[
       {"id":"n_list","type":"loop_list","title":"循环商品","items":{"selector_type":"css","selector":"ol.row li","nth":0},
        "max_loops":0,"children":[
          {"id":"n_ext_list","type":"extract","title":"提取列表字段","table":"main","fields":[
            {"key":"title","name":"标题","mode":"text","target":{"selector_type":"css","selector":"h3 a","nth":0,"within":"loop_item"}},
            {"key":"link","name":"链接","mode":"href","target":{"selector_type":"css","selector":"h3 a","nth":0,"within":"loop_item"}},
            {"key":"price","name":"价格","mode":"text","target":{"selector_type":"css","selector":".price_color","nth":0,"within":"loop_item"}}
          ]},
          {"id":"n_click","type":"click","title":"进入详情","target":{"selector_type":"css","selector":"h3 a","nth":0,"within":"loop_item"}},
          {"id":"n_wait","type":"wait","title":"等待详情","mode":"element","target":{"selector_type":"css","selector":"h1","nth":0,"within":"page"},"timeout_ms":8000},
          {"id":"n_ext_detail","type":"extract","title":"提取详情","table":"main","fields":[
            {"key":"rating","name":"评分","mode":"attr","attr":"class","target":{"selector_type":"css","selector":"p.star-rating","nth":0,"within":"page"}}
          ]},
          {"id":"n_ext_sub","type":"extract","title":"详情参数(子表)","table":"detail_rows",
           "repeat":{"selector_type":"css","selector":"#product_description ~ table tr" ,"nth":0,"within":"page","max_items":50},
           "fields":[
             {"key":"name","name":"参数名","mode":"text","target":{"selector_type":"css","selector":"th","nth":0,"within":"repeat_item"}},
             {"key":"value","name":"参数值","mode":"text","target":{"selector_type":"css","selector":"td","nth":0,"within":"repeat_item"}}
           ]},
          {"id":"n_back","type":"back","title":"返回列表"}
        ]},
       {"id":"n_next","type":"click","title":"点击下一页","target":{"selector_type":"css","selector":"li.next a","nth":0,"within":"page"}}
     ]}
  ]
}
```

### 3.1 节点字段定义

| type | 必填/可选字段 |
|---|---|
| `open` | `url`（支持 `{page}` 占位）、`wait_until`: load/domcontentloaded/networkidle、`timeout_ms`、`wait_after_ms`、`open_new_tab`(忽略) |
| `wait` | `mode`: `delay` \| `element`；`ms`；`target`；`timeout_ms` |
| `click` | `target`；`open_new_tab`（点击后若开新标签页则纳入页面栈，供 `back` 返回） |
| `input` | `target`；`text`（支持 `{page}`/`{loop_index}` 占位）；`clear_first`；`press_enter` |
| `scroll` | `scope`: `page` \| `container`；`container`(target)；`mode`: `screen` \| `bottom` \| `times`；`times`；`interval_ms` |
| `login` | `timeout_ms`（仅拦截用）；保存结果到 `task_sessions` |
| `loop_list` | `items: {selector_type: css\|xpath, selector, nth, within: page}`；`max_loops`（0=不限，默认上限 500 防跑飞）；`children[]` |
| `loop_page` | `mode`: `click_next` \| `scroll` \| `url_template`；`next`(click_next)；`scroll_*`；`url_template`(含 `{page}`，从 `start_page` 起)；`max_pages`；`stop_if_repeat`；`children[]` |
| `extract` | `table`: `main` \| 子表名（`settings.subtables` 里定义列名/中文名）；`fields[]`；可选 `repeat`（子表重复块：每个匹配元素产生一行子表记录） |
| `back` | 无（页面栈非空→关闭当前标签回上一页；否则 `page.go_back()`） |

**选择器结构 `target`**：`{selector_type: "css"|"xpath", selector, nth: 0, within: "page"|"loop_item"|"repeat_item"}`。
`loop_item` = 相对当前列表循环元素；`repeat_item` = 相对当前子表重复元素；其余相对整页。

**字段 `field`**：`key`（任务内唯一，小写英文/数字/下划线）、`name`（显示名）、`mode`: `text|href|attr|html`、`attr`（mode=attr 时）、`target`、`format[]`（字符串流水线，首期支持 `trim / collapse_space / replace / regex / prefix / suffix / html_decode`，UI 用「添加步骤」逐条配置，对应八爪鱼 FormatType 的常用子集）、`required`（默认 false，缺失记空串并在日志 warn）。

**占位符**：`{page}`（loop_page 当前页号，url_template/输入框）、`{loop_index}`（loop_list 当前序号，从 1 起）。

### 3.2 `tasks.settings`（JSON）

```json
{
  "headless": false,
  "default_timeout_ms": 15000,
  "action_delay_ms": 300,
  "subtables": {"detail_rows": {"name": "详情参数", "columns": [{"key":"name","name":"参数名"},{"key":"value","name":"参数值"}]}},
  "dedup": {"main": ["title", "link"]},
  "common_fields": ["title", "price", "link", "image", "shop", "sales"]
}
```
`subtables` 由编辑器自动维护（提取节点的 `table` 改名/新增时同步列定义）；`dedup.main` 为空表示不去重（默认）。去重仅在同一 run 内生效：重复主行的子表数据被丢弃并写日志。

---

## 4. 数据模型（SQLite `data/app.db`）

```sql
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  flow TEXT NOT NULL DEFAULT '{"version":1,"flow":[]}',
  settings TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE task_sessions (            -- 登录会话（storage_state）
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  name TEXT DEFAULT '默认会话',
  storage_state TEXT NOT NULL,           -- Playwright storage_state JSON（cookies + origins localStorage）
  summary TEXT DEFAULT '',              -- 如 "xiaomi.com · 12 cookies · 保存于 2026-12-17 12:30"
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  status TEXT NOT NULL,                  -- queued|running|success|failed|stopped
  flow_snapshot TEXT NOT NULL,           -- 运行时冻结的 flow（字段列以此为准）
  settings_snapshot TEXT NOT NULL,
  started_at TEXT, finished_at TEXT,
  error TEXT DEFAULT '',
  stats TEXT DEFAULT '{}'                -- {"rows":123,"subtables":{"detail_rows":45},"pages":5,"duration_ms":12345}
);

CREATE TABLE run_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  ts TEXT NOT NULL, level TEXT NOT NULL, -- info|warn|error|success
  node_id TEXT DEFAULT '', message TEXT NOT NULL
);

CREATE TABLE run_shots (                 -- 节点失败截图 / 手动截图
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node_id TEXT DEFAULT '', kind TEXT DEFAULT 'fail', path TEXT NOT NULL, ts TEXT NOT NULL
);

CREATE TABLE items (                     -- 主表：一次 run 内的商品/条目行
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,                  -- 行序号（采集顺序，1 起）
  data TEXT NOT NULL,                    -- {字段key: 值} JSON
  created_at TEXT NOT NULL
);

CREATE TABLE subtable_rows (             -- 子表：评论/款式/详情参数等多条数据
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  parent_item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  table_name TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL                     -- {字段key: 值} JSON
);
-- 索引：items(run_id, seq)；subtable_rows(run_id, table_name, parent_item_id, seq)；run_logs(run_id, id)
```
- 动态字段全在 `data` JSON 中；**导出列顺序** = 按 `flow_snapshot` 中 `extract` 节点出现顺序收集字段（`key`→`name`），子表同理。编辑器保存时校验任务内 `key` 唯一。
- 每次运行独立快照（新 run → 新 items），重跑不覆盖历史。

---

## 5. 执行引擎设计（`app/engine/`）

### 5.1 解释器
```python
class Interpreter:
    async def run_flow(flow, settings, session, ctx, start_node_id=None, stop_node_id=None):
        # 顺序遍历节点数组；loop 节点递归处理 children；
        # 支持「执行选中节点」（只跑该节点子树）与「运行到选中节点」（从头跑到该节点结束）
```
`RunContext`：`run_id`、`stop_event`、`emit(event)`（node_start/node_end/log/rows/shot → 写 DB + 广播给编辑器/运行页 WS）、`add_main_row(fields)`、`add_sub_row(table, fields)`、当前 loop 栈 `LoopFrame(kind, index, element, page_no)`。

节点执行约定：
- 每节点：`emit node_start` → 执行（带 `default_timeout_ms`）→ 失败自动截图（存 `run_shots` + 日志 error）→ `emit node_end`；
- 失败策略：节点级 `on_error` 首期固定 `abort`（整次运行 failed，保留已采集数据）；循环内元素找不到 → 记录 warn 并跳过该元素（loop_list 单元素失败不终止整轮，元素内首次点击失败则跳过该轮）；
- 步骤间 `await asyncio.sleep(action_delay_ms/1000)` 限速（配置项）；
- 每节点前后检查 `stop_event`（停止信号 → status=stopped）。

### 5.2 节点语义要点
- **target 解析**：`resolve(target, ctx)` → 按 `within` 选作用域（page / 当前 loop_item / 当前 repeat_item），`css` 用 `locator(css).nth(nth)`，`xpath` 用 `locator("xpath=" + xp).nth(nth)`；`nth` 超界视为未找到；等待可见 `wait_for(state="visible", timeout=...)`（click/input 用）。
- **loop_list**：开始时把 items 定位结果转成 `ElementHandle` 列表（`await locator.element_handles()`，上限 `max_loops`）；对每个 handle：push `LoopFrame(element=handle)` → 执行 children → pop；每轮先创建当前主行 `row_ref`（首个 `extract(table=main)` 写入；循环结束若该行无任何字段且有主行已产生…按实际字段落库：若 fields 全空且无子表行 → 不落库）；支持 `max_loops=0` 时默认 500 上限并 warn。
- **loop_page**：
  - `click_next`：`for page in 1..max_pages`：执行 children → 找 `next` 元素；不存在/不可见/disabled → 结束；记录当前 URL/列表首项文本摘要 `page_sig`；点击 → 等 load/networkidle → 若新页 `page_sig` 与上一页相同（或 URL 相同）→ 结束；`wait_after_click_ms`。
  - `scroll`：循环：执行 children → `mouse.wheel(0, 900)` / `scrollTo(bottom)` → 等 `interval_ms` → 用 `document.body.scrollHeight` 与上次比较，连续 2 次不变 → 结束；`max_pages` 控制滚动次数。
  - `url_template`：`page = start_page..start_page+max_pages-1`：`ctx.page_no=page` → `goto(url_template.format(page=page))` → 等待 → 执行 children；导航失败即结束。
- **extract**：遍历 `fields` 取值（`text`: `inner_text()`；`href`: `get_attribute("href")` 并相对 URL 转绝对；`attr`: 指定属性；`html`: `inner_html()`），空值→`""`；`format[]` 顺序应用；写入当前 row（`table=main`）或当前子表行。带 `repeat`：对 `repeat.selector` 的所有匹配（≤ max_items）各建一条子表行，`within:"repeat_item"` 的字段相对该元素，`within:"page"` 相对整页。
- **click**：`locator.click()`；若 `open_new_tab` 或点击导致新标签：`async with context.expect_page()` 捕获 → push 页面栈 → 切换当前 page 并等 load。
- **back**：页面栈非空 → close 当前 page 并 pop；否则 `page.go_back(wait_until="load")`。
- **login**（运行中）：从 `task_sessions` 取任务最新会话 → `context.add_cookies(storage_state["cookies"])` + 注入 origins localStorage（`storage_state` 整体可用 `context.set_storage_state` 或新建 context 时 `storage_state` 参数；设计为运行 context 启动时若任务有会话则直接传入 `storage_state`，login 节点运行时若当时才加载失败则报错；若任务无会话 → login 节点报错「任务未保存登录会话，请在编辑器中执行登录节点」）。
- **login**（编辑器调试时）：将投屏切 browse 模式并弹出提示条；用户点「已完成登录」→ `context.storage_state()` → 保存 `task_sessions`（覆盖或新建）→ 返回成功。

### 5.3 编辑器会话（`app/browser/session.py`）
- `BrowserSession`：`launch(headless)` → persistent? 普通 `launch` + `new_context(viewport=1280x800, locale="zh-CN", storage_state=可选)` → `new_page()`。
- **投屏**：`cdp = await context.new_cdp_session(page)`；`Page.enable`；`Page.startScreencast {format:"jpeg", quality:60, maxWidth:1280, maxHeight:800, everyNthFrame:1}`；`Page.screencastFrame` 回调 → `Page.screencastFrameAck` → 通过 WS 推 `frame`（base64）。页面跳转自动持续。
- **输入转发**：WS 收 `mouse`（move/down/up/wheel）→ `Input.dispatchMouseEvent`（坐标按画布/帧尺寸比例换算成 viewport 像素）；`key/text` → `Input.dispatchKeyEvent` / `Input.insertText`（browse 模式）。
- **选点探测 `probe(x,y)`**：`page.evaluate` 注入 `pick_probe.js`（由 session 持有，内联字符串）：`document.elementFromPoint(x,y)` → 向上取可见元素 → 生成稳定 CSS（优先 `#id`/`[data-*]`/语义 class，回退 `nth-of-type` 路径）与绝对 XPath + 简版相对 XPath（相对最近列表父容器，参考八爪鱼 `HtmlHelper`）+ `{tag, text, rect, attrs, similar:{selector, count, sample}}`。
  - **相似元素** 前端/后端启发式：从命中元素向上找"同伴"（同 tag+相似 class 签名 或同类结构兄弟节点），返回 `row_selector`（尽量是 parent + tag / class 组合的 CSS）与 `count`；`similar.count>=2` 时前端操作卡片显示「选择全部相似元素（N 个）」。
- **高亮**：不做页面内注入，前端在画布上根据 `probe.rect` 画矩形框（coords 转 canvas 比例）；`probe` 在 WS 中按 mousemove 节流（≥80ms）下发。

---

## 6. 自动识别（启发式，`app/autodetect.py` + `data/pagination_dict.json`）

对齐八爪鱼的「识别到列表 → 切换候选 → 生成采集设置」：

1. **页面扫描（in-page JS，一次 evaluate）**：对所有可见容器（`ul,ol,tbody,div,section,main`）统计直接子元素：数量、tag 签名、class 签名、每个子元素文本长度/链接数/图片数；候选列表 = 子元素数 ≥3 且结构相似（签名一致度≥0.7）→ 打分 `score = 子元素数 × 结构一致度 × 文本密度权重`；返回 top 3 候选（`row_selector`、`count`、`sample_texts[3]`、`fields`：对行内叶子元素按 class/标签聚类给出候选字段（text/href/attr）+ 推荐名）。
2. **下一页 / 加载更多定位**：在页面中找候选元素并打分：
   - 文本匹配词典：`nextPageTextDict`（74 项中取常用子集）、`moreTextDict`；class/id 匹配 `nextPageClassDict`（67 项）/ `moreClass`；`rel="next"`、`aria-label`；父容器 class 匹配 `pageSectionClassDict`（pagination/pager…）加权；
   - 词典文件 `data/pagination_dict.json` 从八爪鱼 `odc.json` 提炼（仅保留文本/class/标签类词典，不含站点专属规则）。
3. **字段名推荐**：按 `class/id/aria-label/placeholder + tag + 文本模式（¥/$ 价格正则、日期、评分 star/rating）` 映射中文名：`h1/h2/h3 → 标题`，`a → 链接/标题`，`img → 图片`，`价格/price/￥ → 价格`，`评论/comment → 评论数`。
4. **输出给前端**：
```json
{"lists":[{"score":0.92,"row_selector":"ol.row > li","count":20,"fields":[{...}]}],
 "next_page":{"selector":"li.next a","text":"next","kind":"click_next","confidence":0.9},
 "load_more":null, "suggested_flow":[...]}
```
5. **「生成流程骨架」**：`open(当前URL)` → 若 next_page → `loop_page(click_next)[ loop_list(top候选)[ extract(建议字段) + 点击详情链接 + wait + extract(详情建议字段) ] ]`；否则仅 `loop_list[extract]`。生成的节点都是普通节点，可继续编辑；前端插入画布后提示"已生成流程骨架，请检查选择器"。
6. **选点辅助**：`probe` 的 `similar.count ≥ 2` 时操作卡片提供「循环列表：选择全部相似元素」→ 直接创建 `loop_list`（`items.selector = similar.row_selector`），并把源元素作为骨架首字段候选。

---

## 7. 前端设计（`web/`，原生 ESM + CSS，无构建）

### 7.1 路由与页面
`#/tasks` 任务列表（默认）｜`#/editor/{taskId}` 流程编辑器｜`#/run/{runId}` 运行详情｜`#/data` 数据｜`#/templates` 模板库

**任务列表**：卡片/表格：名称、节点数、最近运行状态与时间、数据行数、操作【编辑流程】【▶运行】【复制】【删除】；【+ 新建任务】（名称+可选起始 URL）。
**模板库**：books / 小米示例（可直接运行/复制）+ 京东/淘宝/拼多多完整流程（需先登录保存会话，平台改版可重新选取）→ 【使用模板】。

### 7.2 流程编辑器（核心页面）——三栏 + 顶栏

```
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ [← 任务]  books 示例（未保存）            [保存] [自动识别生成流程] [▶ 运行] [当前节点▼] │  顶栏
│                                           [有头◉/无头○] [投屏◉]                        │
├──────────────┬──────────────────────────────────────────────┬────────────────────────┤
│ 节点工具箱    │  流程画布（嵌套块）                           │  属性面板（选中节点）   │
│ [打开网页]    │  ┌ n_open  打开分类页  ...            [⋯]     │  标题: [翻页循环      ] │
│ [等待]        │  ┌ n_page  ⟳ 翻页循环（点击下一页） [⋯]      │  类型: loop_page       │
│ [点击]        │  │  max_pages 20 · 重复即停                  │  模式: [点击下一页 ▼ 】 │
│ [输入文字]    │  │  ┌ n_list  ⟳ 列表循环 · 20 项   [⋯]        │  下一页: [选择元素]     │
│ [滚动]        │  │  │  ┌ n_ext  ⇩ 提取数据 · 3 字段          │  选择器: css li.next a │
│ [登录]        │  │  │  └ n_click 点击 · 进入详情              │  最大页数: [20]         │
│ [返回上一页]  │  │  │  └ n_back 返回列表                     │  [删除节点] [测试本节点] │
│ [循环列表]    │  └ ...                                       │                        │
│ [翻页循环]    │  [+ 添加步骤]  （拖拽排序 / 拖入循环块内）     │                        │
│ [提取数据]    │                                              │                        │
├──────────────┴──────────────────────────────────────────────┴────────────────────────┤
│  实时投屏区（内嵌浏览器画面，可折叠/放大）                                             │
│  ┌───────────────────────────────────────────────────────────────────────────────┐    │
│  │  [地址栏 https://books.toscrape....] [刷新] [后退]  ● 选点模式 ｜ ○ 浏览模式   │    │
│  │                                                                               │    │
│  │        <canvas> 实时帧（点击/输入/滚轮转发；悬停画高亮框；点击选点）           │    │
│  │                                                                               │    │
│  └───────────────────────────────────────────────────────────────────────────────┘    │
│  操作提示条： 当前：选点模式 · 悬停：<a> "A Light in the Attic" · 相似元素 20 个        │
├──────────────────────────────────────────────────────────────────────────────────────┤
│  调试输出 / 数据预览（可折叠）：最新运行日志一行 / 刚提取的字段表格                      │
└──────────────────────────────────────────────────────────────────────────────────────┘
```
（实现时宽度自适应：左 360px、中 flex、右 340px；投屏区在编辑器中占中下，可拖分栏或折叠成全宽。）

**选点流程**：
1. 属性面板点【选择元素】/ 节点【+选点】/ 字段【选取】→ 投屏进入 `pick` 模式（游标提示，顶条显示"点击页面元素完成选择"）；
2. 悬停 → 画布高亮矩形 + 提示条显示标签/文本/相似数；
3. 点击 → WS `pick` → 服务端返回 `{selector, xpath, text, rect, similar}` → 弹出**操作卡片**（八爪鱼式）：
   - 若为字段选点：直接绑定 `target`（相对前缀 `within` 按当前上下文）；完成；
   - 若为节点选点：显示「提取元素的数据」子项（文本内容 / 链接地址 / 文本+链接）、「点击元素」、「循环点击」、「循环列表（全部相似元素 N 个）」、取消。选「文本+链接」自动生成两个字段；选「循环列表」创建 `loop_list` 包裹后续。
4. 卡片操作只修改流程 JSON（新增/替换节点或字段），不立即执行。

**自动识别**：顶栏【自动识别】→ `POST /api/editor/{sid}/autodetect` → 弹窗：「识别到 N 个列表，当前第 1 个（切换结果下拉）· 共 20 条数据 3 个字段 · 已识别翻页按钮 [下一页]」+ 字段勾选 + 【生成采集流程】→ 插入画布。

**调试**：
- 选中节点 → 【测试本节点】：只执行该节点（含子树）一次，基于当前页面状态；
- 选中节点 → 【运行到选中节点】：从流程开始执行到该节点结束；
- 调试中画布高亮执行节点（当前步骤蓝色边框、失败红色），日志与数据预览实时更新；
- 【运行到选中节点】前可选择从哪一步开始（"从当前页面继续"）；
- 无头/有头切换（编辑器会话重建 context 保留页面 URL 与 storage_state）；
- 【DOM 快照】按钮：查看当前页面 HTML（截断 200KB）或当前元素 outerHTML，新窗口只读展示。

### 7.3 运行详情页 `#/run/{id}`
顶栏：任务名/状态徽章/耗时/已采集行数（主表+各子表）/【停止】【导出 CSV】【导出 Excel】【导出 JSON】【返回任务】；
主体：左（或上）实时投屏（运行会话的 screencast，只读）+ 当前节点高亮名；右侧日志流（级别过滤、自动滚动、节点名标签）；Tab：数据预览（主表表格分页 / 子表选择器表格）、截图（失败截图缩略图，点击放大）、流程快照（只读画布）。

### 7.4 数据页 `#/data`
按运行列出：任务、时间、状态、行数、子表行数、导出按钮；点开查看数据表（主表 + 子表切换）。

### 7.5 前端模块划分（无构建 ES Modules）
```
web/index.html  style.css  app.js(路由+api+toast+ws helper)
web/views/tasks.js  templates.js  run.js  data.js  editor.js
web/components/flow_canvas.js   （嵌套块渲染/拖拽排序/选中/高亮）
web/components/screencast.js    （WS 帧→canvas、输入转发、probe/pick、高亮框、坐标换算）
web/components/props_panel.js   （各节点属性表单 + 字段编辑器）
web/components/pick_menu.js     （操作卡片）
web/lib/dom.js  format.js       （小工具）
```
拖拽排序用原生 HTML5 DnD（或 pointer events），不引第三方库；图标用系统 emoji/内联 SVG 即可。

---

## 8. REST API 与 WebSocket

### 8.1 REST（JSON）
| 方法 路径 | 说明 |
|---|---|
| `GET /api/tasks` | 任务列表（带最近运行摘要） |
| `POST /api/tasks` `{name, description?, flow?, settings?}` | 新建任务 |
| `GET /api/tasks/{id}` | 任务详情（含 flow/settings） |
| `PUT /api/tasks/{id}` `{name, description, flow, settings}` | 保存（服务端校验 flow schema、字段 key 唯一、selector 非空） |
| `DELETE /api/tasks/{id}` | 删除（级联 runs/items） |
| `POST /api/tasks/{id}/duplicate` | 复制任务 |
| `GET /api/templates` / `POST /api/templates/{key}/use` | 模板列表 / 用模板创建任务 |
| `GET /api/tasks/{id}/sessions` | 已保存登录会话摘要（不含完整 storage_state 的敏感值直出？本地工具可回摘要） |
| `DELETE /api/tasks/{id}/sessions/{sid}` | 删除登录会话 |
| `POST /api/tasks/{id}/runs` | 提交运行（入队）→ run |
| `GET /api/runs?task_id=` / `GET /api/runs/{id}` | 运行列表 / 详情（stats、当前节点、错误） |
| `POST /api/runs/{id}/stop` | 停止 |
| `GET /api/runs/{id}/logs?after_id=` | 增量日志 |
| `GET /api/runs/{id}/items?table=main\|sub:name&offset=&limit=` | 数据分页（列由 flow_snapshot 推导） |
| `GET /api/runs/{id}/export?fmt=csv\|xlsx\|json&table=main` | 导出（CSV/JSON 主表单文件；xlsx 主表+所有子表多 sheet） |
| `GET /api/runs/{id}/shots/{shot_id}` | 截图 PNG |
| **编辑器会话** | |
| `POST /api/editor/open` `{task_id?, url?, headed?}` | 打开/复用编辑器会话 → `{session_id, url}` |
| `POST /api/editor/{sid}/goto` `{url}` | 地址栏导航 |
| `POST /api/editor/{sid}/back` / `reload` | 后退/刷新 |
| `POST /api/editor/{sid}/headed` `{value}` | 有头/无头切换（重建 browser，保留 cookies+URL） |
| `POST /api/editor/{sid}/mode` `{mode: pick\|browse}` | 投屏交互模式 |
| `POST /api/editor/{sid}/probe` → 单次 `{x,y}` 探测（WS 为主，REST 备用） | |
| `POST /api/editor/{sid}/pick` `{x, y, want:"element"\|"similar"}` | 返回元素信息 + 相似元素组（selector/count/sample） |
| `POST /api/editor/{sid}/autodetect` | 自动识别（§6） |
| `POST /api/editor/{sid}/debug` `{node_id, mode:"node"\|"to_node", start_node_id?}` | 单步 / 运行到选中 |
| `POST /api/editor/{sid}/login/save` `{task_id, node_id}` | 把当前 storage_state 保存为任务会话并结束登录节点 |
| `GET /api/editor/{sid}/dom?node_id=` | 当前页面 DOM 快照（或指定元素 outerHTML） |
| `POST /api/editor/{sid}/apply_fields` 不需要（前端直接改 flow 并 PUT 保存） | |
| `POST /api/editor/{sid}/close` | 关闭编辑器会话（页面离开/停止） |
| `GET /api/health` | 自检（DB、Playwright 可用性） |

### 8.2 WebSocket
`WS /ws/editor/{sid}`（编辑器投屏+输入+探测+调试事件）
- S→C：`{"t":"frame","data":"<b64 jpeg>","w":1280,"h":800}`；`{"t":"nav","url","title","loading":bool}`；`{"t":"probe","id","info":{...}}`；`{"t":"pick","id","info":{...}}`；`{"t":"debug","event":"node_start|node_end|log|data|done|error","node_id","message"?}`；`{"t":"mode","mode"}`
- C→S：`{"t":"in","kind":"move|down|up|wheel|key|text","x","y","button","key","code","text"}`（browse 模式转发）；`{"t":"probe","id","x","y"}`（节流）；`{"t":"pick","id","x","y"}`

`WS /ws/runs/{run_id}`（运行投屏+事件，只读帧）：S→C `frame / nav / node / log / stats / done`；C→S 仅 `{"t":"ping"}`。

---

## 9. 导出设计（`app/export.py`）
- 列定义：`collect_schema(flow_snapshot)` → `main: [{key,name}]`、`subtables: {name: {title, columns:[{key,name}]}}`（按 extract 节点顺序去重）。
- `csv`：主表（带 BOM `utf-8-sig`，值内换行/引号按 csv 规则转义）；`json`：`{run:{...}, main:[{...}], subtables:{name:[{parent_seq,...}]}}`。
- `xlsx`：openpyxl：`Sheet1=主表`，每个子表一个 sheet（首列 `parent_seq` 主表行号）；表头加粗冻结首行、列宽自适应（上限 60）。
- 去重键生效后的数据即导出所见即所得。

---

## 10. 目录结构（新项目）与依赖

```
app/
  main.py            FastAPI 装配 + 静态 + WS 路由注册
  api_tasks.py api_runs.py api_editor.py api_misc.py
  db.py              schema + 查询函数
  flow.py            校验/遍历/字段收集
  engine/interpreter.py context.py formatters.py  nodes.py
  browser/session.py manager.py pick_probe.js
  autodetect.py
  export.py
  templates/books.json  xiaomi.json  jd.json  taobao.json  pdd.json
web/  index.html style.css app.js views/ components/ lib/
data/ app.db  pagination_dict.json  shots/
tests/ offline_check.py
docs/ design.md（本文件） guide.md desktop.md research/octoparse-analysis/
scripts/            build_backend.js wb_backend.spec asar_reader.py
run.py start.bat requirements.txt requirements-dev.txt
```
`requirements.txt`：`fastapi>=0.110`、`uvicorn>=0.29`、`wsproto>=1.2`、`playwright>=1.50`、`openpyxl>=3.1`、`httpx>=0.27`（测试）；构建/规范工具见 `requirements-dev.txt`。浏览器复用现有 `ms-playwright` Chromium（`playwright install chromium` 已具备）。

---

## 11. 里程碑（每步可独立验收）

| 里程碑 | 内容 | 验收 |
|---|---|---|
| **M0 骨架** | 旧代码从当前工作树移除（保留 Git 历史）；新目录/DB/任务 CRUD/前端壳（路由+任务列表+模板列表+空编辑器）；templates 5 个骨架文件；`offline_check.py` 基础 | `python run.py` 打开页面，可新建/打开任务，模板可创建任务 |
| **M1 会话+投屏+选点** | BrowserSession（Playwright+CDP screencast）、WS 帧/输入转发、browse/pick 模式、probe/pick 选择器与相似元素、画布高亮、操作卡片"提取/点击" | 编辑器打开任意网页，能点选元素得到 CSS/XPath，能点击/输入/滚动 |
| **M2 引擎+编辑器+10 节点** | flow 校验；解释器 + 10 节点；嵌套块画布（拖拽/排序/属性面板/字段编辑器）；单步/运行到选中、日志/失败截图/DOM 快照；items/subtable_rows 落库与数据预览；导出 CSV/Excel/JSON；运行详情页投屏 | 手工搭 books 流程（翻页+列表+详情+提取+子表）跑通，导出多 sheet |
| **M3 自动识别** | 相似元素聚类/列表候选/翻页词典定位/字段名推荐/生成流程骨架；probe 相似组→"循环列表"；自动识别弹窗（切换候选、勾选字段） | books 分类页「自动识别」一键生成可运行流程并跑到数据 |
| **M4 模板+登录+收尾** | books 完整模板（含示例子表）；4 平台骨架；登录节点投屏手动登录保存 storage_state 并在运行时复用；去重键；运行页投屏；`tests/offline_check.py` 覆盖校验/格式化/导出/解释器(fake session)/API | 离线自检全绿；books 模板真实跑通；登录会话保存可复用 |

首期完成即停止；平台适配（小米→京东→淘宝/拼多多）作为下一阶段，每个平台=在编辑器里搭出流程并存为模板。

---

## 12. 默认决策与风险

**我先定的默认值（不同意可在确认时指出）**
1. 端口 8000；SQLite `data/app.db`；截图 `data/shots/`。
2. 单任务串行、编辑器会话常驻 1 个；默认有头、可切无头。
3. 引擎基于 Playwright（Scrapling 保留为备选/反检测后端）；投屏 JPEG q60 / 最大 1280×800；probe 节流 80ms。
4. 字段 key 任务内唯一；空提取值记 `""`；主行在"无字段且无子表行"时不落库。
5. 失败即中止本次运行（已采数据保留）；`loop_list` 单条元素失败跳过该轮。
6. 导出：CSV 带 BOM；Excel 主表 + 每子表一个 sheet（输出 parent_seq）；JSON 结构化。
7. 流程 JSON 存单列（`tasks.flow`），结构版本 `version:1`。

**风险与对策**
- 选择器稳定性：选点生成 short CSS + 绝对 XPath + 相对 XPath（存 `target` 冗余字段 `xpath/rel_xpath` 供人工切换）；动态 XPath 提示。
- 反爬/登录：限速（`action_delay_ms`）+ 手动登录保存会话；不破解验证码；淘宝/拼多多只做骨架，实际适配放后续。
- 投屏性能：限帧率/分辨率/质量，帧只保留最新一帧（丢弃旧帧），WS 背压时跳过。
- Windows 环境：Chrome/Edge 优先、失败回落 Playwright Chromium；沿用旧项目经验（临时目录用 `.tmp`；`PYTHONUTF8=1` 会让 curl_cffi 报 CA 错——新引擎用 Playwright 不受影响，但保留注意）。
- 长任务/大数据：不把全部数据载入内存导出（分页查询写文件）；日志增量拉取。

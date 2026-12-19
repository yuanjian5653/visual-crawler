# 设计文档 · 网店数据采集器（八爪鱼工作模式 + Scrapling）

## 1. 需求结论（你确认过的）

| 维度 | 决策 |
|---|---|
| 形态 | 本地 Web 应用：FastAPI + 原生 HTML/JS/CSS（无构建），浏览器打开 localhost |
| 参考对象 | 八爪鱼采集器 10.2.1（已安装，产品层 + JS 资源结构分析） |
| 首选平台 | 小米商城，先跑通「手机」分类 |
| 采集字段 | 商品名、价格、原价、**款式(SKU)与各自价格**、基本参数、评论（全部分页）；评论优先级靠后 |
| 核心功能 | 表单式任务配置、模板、任务管理+日志、数据预览+导出 CSV/Excel、**可视化选点（弹真实浏览器窗口）**、SQLite+运行历史+去重 |
| 存储 | SQLite（`data/app.db`） |
| 旧资产 | 归档到 `legacy/` 保留 |

## 2. 对标八爪鱼：学了什么、简化了什么

**分析来源**：REA CLI 7.1.0 静态分析 `C:\Program Files\Octopus\resources\app.asar`（434MB，9231 个 JS 源文件，
evidence 保存于 `docs/octoparse-analysis/evidence.json`）+ `tools/asar_reader.py` 抽取关键源码。

### 学了

| 八爪鱼 | 本项目（映射） |
|---|---|
| 16 种 Action 节点（Navigate/Click/ExtractData/Loop/Branch/Condition…） | 采集器内部的步骤列表 `steps`（表单式配置；数据模型预留节点化） |
| LoopType：FixedItem / URLList / Scroll / TextList 等 | 小米采集器用「翻页列表」`search/index` 分页；后续可加 Scroll |
| ExtractData 触发器：EndWorkflow / BreakLoop / NotSave | 采集器 `run` 流程在结束时统一落库（简化） |
| LogType：Info/Error/Resource/DebugLogger | run_logs.level + 前端日志过滤/实时刷新 |
| TaskType：Customize / Template | tasks.type + `templates.py` 预置模板 |
| 检查点 runtime-state | runs 状态机 queued/running/success/failed/stopped + 停止信号 |
| 内置验证码求解/切换 IP | **未做**（合规考虑，且自用场景不需要） |

### 简化

- 不做 Electron 桌面端、不做节点自由连线拖拽、不做调度/云服务；启动后浏览器打开即可。
- 不做多用户/权限；单用户本地使用。

## 3. 架构

```
HTTP API (FastAPI)
  ├─ 任务 CRUD / 模板 / 运行控制 / 数据查询 / 导出 / 选点
  └─ 静态前端（web/）
        │
        ▼
RunManager（单线程队列，可停止）──► Collector（xiaomi / placeholders）
        │                                │
        ▼                                ▼
   SQLite（app.db）◄──── ctx.save_product / ctx.save_comment / ctx.log / stats
                                         │
                                         ▼
                                  Scrapling Fetcher（curl_cffi 指纹伪装）
                                  / StealthySession（选点、需要浏览器时）
```

## 4. 数据模型（SQLite）

- `tasks(id, name, platform, type, config JSON, created_at, updated_at)`
- `runs(id, task_id, status, started_at, finished_at, stats JSON, error)`
- `run_logs(id, run_id, ts, level, message)`
- `products(id, task_id, run_id, platform, product_id, name, price, market_price, url, image, desc, skus JSON, params JSON, raw JSON, collected_at)` — 唯一键 `(task_id, platform, product_id)`，重复采集自动更新
- `comments(id, task_id, run_id, platform, product_id, comment_id, user, content, rating, time, raw JSON, collected_at)` — 唯一键 `(task_id, platform, product_id, comment_id)`

任务 config 示例（小米手机模板）：

```json
{
  "keyword": "手机",
  "max_products": 20,
  "page_size": 20,
  "delay": 0.8,
  "timeout": 20,
  "retries": 2,
  "fetch_sku": true,
  "fetch_comments": false,
  "steps": [
    {"type": "open", "title": "打开搜索页", "url": "https://www.mi.com/shop/search?keyword=手机"},
    {"type": "loop", "title": "翻页循环", "loop_type": "url_list"},
    {"type": "extract", "title": "提取列表字段", "fields": ["product_id","name","price","market_price"]},
    {"type": "loop", "title": "逐个商品循环", "loop_type": "item_list"},
    {"type": "extract", "title": "调用商品详情接口", "fields": ["skus","params"]}
  ]
}
```

## 5. REST API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/stats` | 总览计数 |
| GET | `/api/platforms` | 平台名称表 |
| GET | `/api/templates` | 模板列表 |
| POST | `/api/tasks/from-template/{key}` | 从模板建任务（未适配模板 400） |
| GET/POST | `/api/tasks` | 列表 / 新建 |
| GET/PUT/DELETE | `/api/tasks/{id}` | 详情 / 更新 / 删除 |
| POST | `/api/tasks/{id}/run` | 提交运行 |
| GET | `/api/runs` `/api/runs/{id}` | 运行列表 / 详情 |
| POST | `/api/runs/{id}/stop` | 停止 |
| GET | `/api/runs/{id}/logs?after_id=` | 增量日志 |
| GET | `/api/runs/{id}/items` | 商品+评论 |
| GET | `/api/runs/{id}/export?fmt=csv\|xlsx\|json` | 导出 |
| POST/GET/POST | `/api/picker/start` `/api/picker/status` `/api/picker/stop` | 可视化选点 |

## 6. 关键实现决策

1. **小米商城列表/详情/SKU/评论用 HTTP 接口**（`Fetcher`，不用浏览器），速度快；只有详细规格需要浏览器（渲染参数页）。
2. **JSONP 解析 + 必需请求头**：`callback=cb`、`X-User-Agent: channel/mishop platform/mishop.pc`、
   `Origin/Referer` 指向 `www.mi.com`；中文关键词在 Referer 里必须 `quote()` 编码（否则 latin-1 编码失败——已踩过）。
3. **浏览器自动选择**：Chrome → Edge → 自带内核（`app/env_setup.py`）；临时目录指向项目 `.tmp`，
   规避 `%TEMP%` 权限问题（旧项目已踩过）。
4. **选点工具**：`StealthySession(headless=False)` 打开页面 → `page_action` 注入高亮脚本 →
   `window.__picker_result` 回传 → 前端轮询 `/api/picker/status`。
5. **运行器单线程**：避免多个浏览器/请求并发抢占资源；可停止（Event）。
6. **去重**：`products` 按 `(task_id, platform, product_id)` 唯一，`comments` 按 `(task_id, platform, product_id, comment_id)` 唯一，重复运行覆盖更新；导出按 run 查。
7. **评论分页**：`user_comment/get_list` JSONP，`page_size` 上限 20、固定 `order_by=23`；
   按 `comment_id` 去重，整页无新评论即停止（后端分页存在重复页的真实情况，已在日志和文档说明）。
8. **详细规格**：浏览器打开购买页找“参数页”链接 → 渲染 `https://www.mi.com/prod/<slug>/specs` →
   取 `#app` 的 innerText（全文 5110 字）+ 解析 `键：值` 行（46 个字段）。
9. **`PYTHONUTF8=1` 会让 curl_cffi 报 curl (77) CA 证书错误** —— 应用不设置它，文档里注明。

## 7. 里程碑

- M1（已完成）：骨架 + 小米商城采集（列表/详情/SKU）+ 任务/运行/日志/数据/导出 + 前端 + 离线自检 + 真实验证
- M1.5（已完成）：小米评论分页采集（实测 25 条/2 页、全量 41 页/801 条验证分页与去重）、
  详细规格（浏览器渲染参数页，Xiaomi 18 实测 5110 字 / 46 字段）
- M2（待做）：京东/淘宝/拼多多模板与适配
- M3（可选）：定时任务、节点式流程编辑器、选点结果直接生成提取字段

## 8. 限制与风险

- 小米评论接口分页不稳定：某些页会重复前面页的内容（`order_by=23` 最稳，仍可能少拿）；
  采集器已按 `comment_id` 去重，整页重复即停，实际条数可能少于 `total_count`。
- 详细规格需要浏览器（每商品约 3~6 秒），且部分商品没有参数页（赠品/订金链接等）。
- 选点工具需在用户本机验证（助手沙箱里浏览器受限）。
- 京东/淘宝/拼多多：占位，点运行提示"尚未适配"。
- 商用请走官方开放平台；遵守目标站协议与限速。

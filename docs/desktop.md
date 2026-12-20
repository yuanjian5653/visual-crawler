# Electron 桌面原型（内嵌 Chromium，复刻八爪鱼交互）

本原型在保留现有 FastAPI 后端与 `web/` 编辑器的基础上，增加一个 Electron 桌面外壳，把“服务端投屏 + 输入转发”的预览区换成**原生内嵌 Chromium 视图**，日常浏览/选点不再经过截帧与网络转发。

## 快速启动

```powershell
# 方式 A：双击项目根目录的 start_desktop.bat

# 方式 B：命令行
cd desktop
npm install        # 首次需要（若已有 node_modules/electron/dist 可跳过）
npm start          # 等价于 node launch.js
```

- 默认后端端口 `8000`、CDP 端口 `9223`。如果本机已有 `run.py` 在运行会直接复用；否则 Electron 会自动拉起 `.venv/Scripts/python.exe run.py --port 8000`。
- 可用环境变量覆盖：`WB_BACKEND_PORT`、`WB_CDP_PORT`、`WB_PYTHON`、`WB_USER_DATA`（自定义用户数据目录，见打包分发）。
- 在远程/沙箱环境启动 Electron 若遇到沙箱报错，可附加参数：`node launch.js --no-sandbox --disable-gpu`。

## 功能一览

| 能力 | 说明 |
| --- | --- |
| 内嵌 Chromium 浏览器 | 预览区由多个原生 `WebContentsView` 渲染，鼠标/滚轮/键盘原生直达，不走投屏截帧 |
| 多标签页 | 预览区顶部有页签栏：`+` 新建、点页签切换、`×` 关闭；页面内 `target=_blank` / `window.open` 自动开新标签；切换标签后选点/预览/调试自动跟随当前标签（即使多个标签是同一个 URL） |
| 选点 + 键盘导航 | 页内悬停高亮 + 点击选取；页面持焦时 `↑父级 ↓子级 ←→兄弟 Enter 确认 Esc 取消` 直接在真实页面上生效，高亮框与底部提示同步移动 |
| iframe 内选点/预览 | 页内选点脚本同时注入所有 iframe；悬停/点击/键盘导航/预览高亮框在 iframe 内同样生效（框画在 iframe 文档内，跟随其滚动）；保存的 `frames` 路径供调试/正式运行复用 |
| 正式运行复用内嵌页面 | 编辑器工具栏「运行」或任务列表「运行」会在内嵌浏览器里新建一个标签页执行整个流程（日志写“复用桌面内嵌页面运行任务”），运行结果页仍可正常查看数据/日志/截图 |
| 观看运行画面 | 运行结果页右上角「观看运行画面」：桌面模式运行中自动在右侧展开内嵌标签页的实时画面（左侧数据/日志同步刷新），可收起/再展开；跑完后画面保留最终页面；运行标签被关闭时自动收起并置灰提示；断点续跑会沿用同一标签页并重新观看 |
| 登录态保存与复用 | 调试「登录」节点 → 在内嵌页面里完成登录 → 点「已完成登录」，把当前浏览器上下文 cookies/存储写入任务登录会话；之后 Web 模式（独立浏览器）与桌面内嵌模式的正式运行都携带该登录态 |

## 架构

```
Electron 主窗口（加载现有编辑器 web UI）
  ├─ preload.js 暴露 window.wbDesktop（视图/标签/导航/选点按键）
  ├─ 多标签页 WebContentsView  ← 每个标签一个真实 Chromium 页面（原生渲染），写入唯一标记 window.name / window.__wbTabKey
  │      ▲
  │      │ 本机 CDP（--remote-debugging-port=9223，Playwright connect_over_cdp）
  │      │
  └─ Python FastAPI 后端（复用现有任务/流程/引擎/导出）
        ├─ BrowserSession.start_attached(cdp, exclude, tab_key) → 按标签标记精确接管当前标签页
        ├─ preview_probe.js  → 选择器高亮直接画进内嵌页面
        ├─ pick_inpage.js    → 页内悬停/点击/键盘事件经 console 前缀回传 → WebSocket → 编辑器
        ├─ EditorSession.attach_tab() → 切换标签页时只重新接入页面，会话/日志/WS 不变
        ├─ FlowInterpreter   → 「测试选中 / 运行到选中」直接在内嵌页面执行
        └─ RunManager        → 正式运行可挂到新建内嵌标签页（attach_cdp/attach_tab），失败自动回退独立浏览器
```

关键改动：

- `desktop/main.js`：启动/复用后端；主窗口加载 UI 并写入 `window.__wbShell` 标记（后端据此排除 UI 页面）；多标签管理（`createTab / activateTab / closeTab`）、bounds 只作用于激活标签、popup 开新标签、`wb:tabs` / `wb:nav` 事件广播；选点模式下用 `before-input-event` 截获方向键 / Enter / Esc 发给 UI；整页刷新时自动收起原生视图。新增 `wb:view-state`（当前是否显示内嵌视图、占用区域、接入标签）用于诊断与测试；跟踪 `attachedTabId`。
- `desktop/preload.js`：`contextBridge` 暴露 `wbDesktop`：`ensureView / setBounds / showView / hideView / goto / back / reload / onNav` + 多标签 `tabs / newTab / activateTab / closeTab / onTabs` + `setPickKeys / onPickKey` + `viewState`。
- `desktop/launch.js`：清理 `ELECTRON_RUN_AS_NODE`，首次启动异常退出自动带 `--no-sandbox --disable-gpu` 重试（见文末排查）。
- `web/components/desktop_preview.js`：桌面模式的预览适配器，替代 `Screencast` 画布；同步预览区矩形到原生视图、连接编辑器 WebSocket 接收日志/调试/导航事件。
- `web/views/editor.js`：检测 `window.wbDesktop.enabled` 后走桌面分支；新增页签栏（`renderTabs / onDesktopTabs / reattachActiveTab`）与 `inpage_key / inpage_hover` 事件；`handlePickKey` 统一处理键盘导航（UI 文档按键与页面回传事件会去重）；「运行」与 `tasks.js` 的运行按钮在桌面模式下先新建标签页再把 `attach_cdp / attach_exclude / attach_tab` 传给运行接口。
- `app/browser/session.py`：`BrowserSession.start_attached(cdp_url, exclude_url, tab_key)`：跳过 UI 页面（URL 特征 + `window.__wbShell` 标记），按外壳写入的标签标记（`window.name` / `window.__wbTabKey`）选中目标标签页（支持同 URL 多标签）；关闭时只断开 Playwright，不关闭内嵌页面。
- `app/browser/manager.py`：
  - `EditorSession.attach_tab()`：切标签时新建接入并替换当前 `BrowserSession`（带锁、原选点模式自动退出），sid / 日志 / WS 不变；
  - `_on_inpage_pick()` 新增 `hover`（转发 `inpage_hover`）与 `key`（转发 `inpage_key`）事件；
  - `probe_nav()` 键盘导航后调用页内 `inpage_picker({"focus": selector})` 让真实页面里的高亮框跟到新元素；
  - `save_login()` / `_read_storage_state()`：优先 `context.storage_state()`，CDP 接入下读取异常/为空时回退 `Storage.getCookies` 并规范化；摘要优先展示当前页面域名的 cookie；
  - `RunManager.submit(run_id, attach=...)`：正式运行可复用内嵌标签页，`start_attached` 失败时自动回退独立浏览器并写一条 warn 日志。
- `app/api_editor.py`：`/api/editor/open` 支持 `attach_tab`；新增 `POST /api/editor/{sid}/attach_tab`。
- `app/api_runs.py` / `app/db.py`：`runs` 新增 `attach` 列（运行接入信息持久化，旧库自动迁移）；`POST /api/tasks/{id}/runs` 可选 body `{attach_cdp, attach_tab, attach_exclude}`；运行详情返回 `live = {tab, used}` 供结果页定位内嵌标签页。
- `web/views/run.js` / `web/style.css`：运行结果页新增右侧「观看运行画面」面板——轮询发现 `run.live.used` 后自动展开（用户手动收起后不自动再开），用 `getBoundingClientRect()` 把 `.run-watch-stage` 的位置同步为 `WebContentsView` 的 bounds（滚动/缩放/尺寸变化时重同步，面板 `position: sticky` 吸顶），`onTabs` 跟踪标签标题/URL 与关闭状态；点 ×/按钮收起、离开页面时销毁并 `hideView()`。Web 模式下不渲染面板与按钮。
- `app/browser/pick_inpage.js`：悬停元素变化时上报 `hover`；`onKey` 把方向键/Enter 作为 `key` 事件上报（Esc 仍直接取消）；`focus(selector)` 支持键盘导航后把高亮框移到新元素，并让滚动时保持跟踪该元素；`send()` 优先 `window.__wbPickEvent`（原有有头模式），否则走 console 前缀（桌面接入模式）。
- `web/style.css`：新增 `.dtabs / .dtab / .dtab-spin / .dtab-x / .dtab-add` 页签栏样式（暗色监视器风格，加载中显示旋转小点）。

## 已验证（Playwright 经 CDP 驱动 Electron 窗口实测）

- 打开任务进入编辑器：自动创建内嵌视图并接入；按任务首个 `open` 节点地址导航，地址栏与页签标题同步。
- 多标签：`+` 新建并激活；`goto` 导航后页签标题/地址栏同步；点页签切换，后端编辑器会话自动重新接入当前标签（选点脚本 `#__wb_pick_layer` 只出现在激活标签的页面里）；关闭激活标签后自动激活相邻标签并跟随；在页面里 `window.open` / `target=_blank` 会开新标签；三个标签同一 URL 时仍能靠标签标记精确区分，互不串页。
- 选点与键盘导航（桌面模式）：选点模式下鼠标悬停页内元素 → 底部提示更新为元素描述 + 相似元素数；`ArrowUp` 选中父级 `div.page-header.action`、`→` 移到兄弟 `form.form-horizontal`，页内高亮框坐标/高度与提示同步变化；`Enter` 弹出操作菜单（提取数据/点击/循环/取消）；`Esc` 退出选点并清除页内高亮层；定向「选取」悬停后按 `Enter` 自动回填选择器（如 `div.item:nth-of-type(2) > span.price`）并立即预览高亮。
- 正式运行复用内嵌页面（编辑器「运行」与任务列表「立即运行任务」两个入口）：新建标签页并把运行挂到该标签页，日志出现“复用桌面内嵌页面运行任务”、无回退警告；数据 3 行（商品一/二/三 + 价格）与页面一致，运行结束后该标签停留在页面最终地址。
- 登录态（本地测试站）：调试「登录」节点弹出登录提示 → 在内嵌页面点击登录（服务端 Set-Cookie `sid=abc123`）→「已完成登录」保存成功（会话摘要带 cookie）；随后 Web 模式独立无头运行得到 `who=abc123`（证明 storage_state 恢复生效），桌面内嵌模式运行同样得到 `who=abc123` 且日志含“使用已保存的登录会话”。
- 观看运行画面（本地测试站 + Playwright 经 CDP 9223 驱动）：编辑器「运行」与任务列表「运行」两个入口均进入内嵌运行（`live.used=True`、`live.tab` 指向新建标签）；运行结果页自动显示 `.run-watch`，状态「运行中」，`viewState.visible=True` 且 bounds 落在 `.run-watch-stage` 矩形内（左侧 876px / 右侧 420px 两栏）；运行结束后状态变「已结束」，6 行数据正确、画面保留最终页面；点「收起画面」→ 视图隐藏、面板隐藏、按钮变「观看运行画面」；再点 → 视图重新显示且 activeKey 与 `live.tab` 一致；关闭运行所用标签 → 提示“运行所用的标签页已关闭，已收起运行画面”，画面自动收起、按钮置灰；离开运行页 → 视图隐藏；页面滚动时视图 bounds 跟随面板（8px 内边距）。断点续跑：中途停止（3 行）后点「继续运行」→ 复用同一 `live.tab`（标签 key 不变），页面 reload 后自动重新展开观看面板，续跑成功得到连续 6 行且无重复。Web 模式运行（`live=None`）在独立 Chrome 打开结果页：无 `wbDesktop`、无观看面板/按钮、单栏布局、控制台 0 报错。
- 兼容回归：纯 Web 模式（非 Electron）编辑器仍用投屏画布（1280×800 正常出帧）、页签栏隐藏、选点/取消正常、控制台 0 错误；后端 Web 模式会话打开/预览（total=3）/选点模式/键盘导航/关闭均正常；`tests/offline_check.py` 116 项通过。
- iframe（桌面模式 + 本地跨域 iframe 测试页 8794→8795）：选中 iframe 字段节点，预览高亮层 `#__wb_pv_layer` 出现在 iframe 文档内（主文档无）；进入选点后 `#__wb_pick_layer` 与 `__wbInpagePicker` 同时注入主页面和 2 层 iframe；在内嵌视图 iframe 内悬停「商品B」→ 提示含 `iframe: #goodsFrame`、iframe 内高亮框标签含「iframe 内」；按 `→` 导航到兄弟 `¥20`；点击选中弹出「已选（iframe 内）」菜单 → 提取数据生成带 `frames:['#goodsFrame']` 的节点并保存成功；多层 iframe 预览/提取与 API 探测同批验证通过。

## 当前限制与后续

- 页签栏只在编辑器页内显示；任务列表/运行结果页没有全局标签栏。运行结果页默认仍是数据视图，仅在桌面模式且 `live.used=True` 时可按「观看运行画面」在右侧显示本次运行所用标签页的画面。
- 页面里的 `window.open` / 弹窗级联统一在桌面外壳内开新标签（不做独立弹窗窗口）；`target=_blank` 打开的标签不会自动继承 opener 的脚本关系。
- 桌面模式选点用鼠标或键盘（↑↓←→/Enter/Esc）操作；输入框类元素在选点模式下仍推荐切回浏览模式填写。键盘导航的“当前元素”起点是页面里最后悬停的元素（悬停后才可用方向键移动）。
- 视图尺寸不再固定等于较小的中间列：`preview-focus`（地址栏放大按钮）可隐藏左右侧栏与调试面板让内嵌视图铺满窗口；视图宽度变化时会自动测量页面自然布局宽度并对固定宽度站点按比例缩小（`fitZoomFor`），让完整页面可见，响应式页面保持 100%。
- 原生视图永远盖在 DOM 之上的问题：`wb:hold-view` 计数式临时收起/恢复视图，`openModal` 打开运行设置、DOM 快照等弹窗时自动调用，关闭动画结束后恢复。
- 观看运行画面面板宽度默认约窗口 48%，可拖动左边缘调整并记忆到 `localStorage`（`wb_run_watch_w`）；面板右上角放大按钮/`Esc` 切换铺满窗口模式（`watch-full`）；舞台内边距同步缩到 3px，换用更宽的返回视图。
- 选点操作菜单位于右侧属性栏固定位置；原生视图永远盖在 DOM 之上，无法像普通弹窗那样在页面内浮层显示。
- 正式运行复用内嵌页面时，运行会在新建的标签页里进行；运行期间切到别的标签页不会中断本次运行。切换到别的标签页时结果页的观看面板会继续显示运行标签页（前端会自动把它切回激活标签），也可能出现面板显示的是其他标签页的短暂瞬间。
- 观看画面时原生视图永远盖在右侧面板上方，因此只能看到内嵌页面本身；面板的标题/URL/状态来自标签事件同步。UI 页截图（如 Playwright `page.screenshot`）不会包含原生视图内容，属正常现象。
- Electron 内嵌页面使用独立的持久化分区（`desktop/.user-data`），在桌面模式里登录过的站点下次启动仍保持登录。
- 已提供 Windows 安装包构建（见下方「打包分发」）；日常开发仍可直接 `npm start`。
- Electron 版本：`^43.3.0`（本机已安装 `desktop/node_modules/electron/dist` 并配置 `path.txt`，可直接启动）。

## 打包分发（Windows 安装包，双击即用）

### 一键构建

```powershell
cd desktop
npm install                 # 首次需要：安装 electron / electron-builder
npm run build               # = 构建内置后端（PyInstaller）+ 打包 NSIS 安装包
# 或分开执行：
npm run build:backend       # 仅重建 build_backend/wb-backend/wb-backend.exe
npm run dist                # 仅重新打安装包（复用已有内置后端）
```

- 构建后端需要 `.venv` 里安装 `pyinstaller`（`pip install pyinstaller`）；`scripts/build_backend.js` 会自动查找 `.venv/Scripts/python.exe` 或 `WB_PYTHON` 指定的 Python。
- 国内网络若下载 Electron 二进制慢，先设置镜像：`$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"`、`$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"`。
- 再次打包前若 `dist/win-unpacked` 已存在且被占用，先关闭正在运行的 `VisualCrawler.exe` 并删除（或改名）`dist/win-unpacked`，否则 electron-builder 清理旧目录可能失败。

### 产物

| 路径 | 说明 |
| --- | --- |
| `dist/VisualCrawler-Setup-1.0.0.exe` | Windows x64 安装包（NSIS，约 179MB，含 Electron 外壳 + PyInstaller 内置后端 + 源码/静态资源回退） |
| `dist/win-unpacked/VisualCrawler.exe` | 免安装目录版，整个目录拷走即可运行（约 610MB） |
| `build_backend/wb-backend/` | PyInstaller 输出的后端目录（`wb-backend.exe` + `_internal/`，含 Playwright 驱动与模板/静态资源） |

- 安装包为**按用户安装**（默认装到 `%LOCALAPPDATA%\Programs\VisualCrawler`，可自选目录），安装时创建桌面快捷方式与开始菜单项「网店数据采集器」，卸载在 Windows「设置 → 应用」或安装目录的 `Uninstall VisualCrawler.exe`。
- 应用图标来自 `desktop/build/icon.ico`（`buildResources` 目录，electron-builder 自动嵌入 exe 与卸载器）。

### 运行时行为（和开发版的区别）

- **内置后端优先**：打包版启动时按顺序尝试 `resources/backend/wb-backend.exe`（PyInstaller 自带 Python 运行时，用户机无需装 Python）→ `WB_PYTHON` / `resources/backend-src/.venv` → PATH 里的 `python` / `py -3` 运行 `resources/backend-src/run.py`（源码回退，需要本机 Python + requirements）。全部失败才弹窗报错，并把每次尝试写入 `backend.log`。
- **端口探测**：默认 8000，若被其他程序（例如正在运行的开发版后端）占用会自动顺延 8001~8010；8000 上已是本应用且使用同一数据库的残留实例才会复用。
- **数据目录**：打包版把可写数据放到 `%APPDATA%\VisualCrawlerDesktop\`（Chromium 用户数据/登录态缓存、`backend.log`、`data\app.db`、`data\tmp`、失败截图）；安装目录只读不写。可用环境变量 `WB_USER_DATA=D:\some\dir` 改到自定义位置（便携/测试）；若默认位置不可写，会自动回退到 `%TEMP%\VisualCrawlerDesktop` 并继续启动。
- **浏览器依赖**：正式运行/调试仍由 Playwright 启动本机 Chrome 或 Edge（Win10/11 自带 Edge 即可），内置后端不自带浏览器内核。
- 其余交互（多标签内嵌视图、选点、观看运行画面、弹窗收起视图等）与 `npm start` 开发版完全一致。

### 已实测（本机构建）

- `npm run build:backend` 构建成功，`wb-backend.exe` 独立启动后健康检查、模板接口、静态资源、打开编辑器会话、导航/读取 DOM、预览探针（匹配数正确）均通过。
- `electron-builder --win nsis` 构建成功（`BUILD_EXIT=0`），产出 `VisualCrawler-Setup-1.0.0.exe`（179MB）；exe 内嵌 7 档尺寸的自定义图标资源。
- `dist/win-unpacked/VisualCrawler.exe` 直接启动：自动拉起内置 `wb-backend.exe`（8000，数据库落在用户数据目录）、CDP 9223 就绪；经 CDP 驱动 UI 打开临时任务的编辑器，内嵌视图创建成功且控制台 0 报错；通过 API 正式运行（翻页循环 url_template 3 页、每页提取直接成行）得到 3 行数据并导出 CSV；关闭主窗口后 `wb-backend.exe` 随之退出、端口释放。
- 安装包静默安装（`/S /D=<目录>`）成功，安装目录文件完整（约 609MB），从安装目录启动 `VisualCrawler.exe` 同样拉起内置后端并通过健康检查。
- 说明：本机验证在受限会话里进行，打包版默认的 `%APPDATA%` 目录在该会话不可写，因此验证时用 `WB_USER_DATA` 指到工作区内目录；真实桌面双击运行时使用默认 `%APPDATA%\VisualCrawlerDesktop`（代码路径一致）。卸载器静默卸载的删除阶段在该会话也未完全执行，建议在一台普通 Windows 上再点一次安装/卸载确认快捷方式与卸载清理。
- 重新构建提示：若旧 `build_backend/wb-backend` / `dist/win-unpacked` 目录已存在（尤其被占用或清理旧文件失败时），先把它们移走/删除再执行 `npm run build`，避免覆盖安装目录时失败。

## 启动故障排查（npm start 立刻退出且无输出）

现象：执行 `npm start` 或双击 `start_desktop.bat` 后瞬间回到命令行、没有任何报错，进程退出码为 `3`（即 `2147483651` / `0x80000003`，Chromium 初始化阶段的断点错误）。这是 Electron 在受限会话（沙箱化终端、无桌面权限的会话、部分远程/容器环境）里无法启用 Chromium 沙箱导致的静默崩溃，与项目代码无关。

处理：`desktop/launch.js` 现在会在首次启动 20 秒内异常退出时，自动带 `--no-sandbox --disable-gpu` 重试一次，并在终端打印一行提示：

```
[desktop] Electron 首次启动异常退出（code=2147483651，40ms），正在以 --no-sandbox --disable-gpu 重试…
```

正常桌面环境（资源管理器双击 `start_desktop.bat`、普通 PowerShell）不需要关闭沙箱，不会触发重试。若两次都失败，`launch.js` 会输出错误码与手动命令，`start_desktop.bat` 会 `pause` 保留窗口。也可手动指定参数：`npm start -- --no-sandbox --disable-gpu`。

另一个常见现象：双击 `start_desktop.bat` 完全没反应或窗口一闪而过、只输出乱码「系统找不到指定的路径」。原因是批处理文件之前是 UTF-8 无 BOM + LF 换行，cmd 按 GBK 逐行解析时会把多字节汉字和换行吞掉，导致 `cd` 和 `node launch.js` 没执行。现已改为 CRLF 换行 + 纯 ASCII 提示信息；若以后编辑这两个 `.bat`，请保持 CRLF 换行，或先 `chcp 65001` 再写中文。

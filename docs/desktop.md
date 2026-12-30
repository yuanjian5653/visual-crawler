# 织数 DataLoom · 桌面版与打包分发

桌面版由 Electron 外壳与本地 FastAPI 后端组成：主窗口加载与 Web 版一致的界面，内嵌 Chromium 以原生多标签形式展示目标网页，并提供系统托盘、桌面通知与「观看运行画面」等桌面能力。

---

## 1. 启动方式

| 方式 | 说明 |
|---|---|
| 双击 `start_desktop.bat` | 开发模式启动（使用 `desktop/node_modules` 中的 Electron），依次加载 `launch.js` → Electron 主进程 → 本地后端 |
| `cd desktop && npm start` | 同上 |
| 安装包 `dist/DataLoom-Setup-1.0.0.exe` | 安装后从桌面/开始菜单「织数 DataLoom」启动，内置 Python 后端，无需安装 Node 或 Python |

首次以开发模式运行前需在 `desktop` 目录执行 `npm install`。

`desktop/launch.js` 会清理可能继承的 `ELECTRON_RUN_AS_NODE` 环境变量，并在受限会话（Electron 关闭沙箱后提前退出）下自动附加 `--no-sandbox --disable-gpu` 重试一次。端口通过环境变量 `WB_BACKEND_PORT`、`WB_CDP_PORT` 配置，默认 8000 与 9223。

---

## 2. 架构

```
┌────────────────────────── Electron 主进程（desktop/main.js）──────────────────────────┐
│  · 单实例锁、主窗口（BrowserWindow）、系统托盘、通知、偏好持久化（desktop-prefs.json）      │
│  · 后端进程管理：选择可用端口 → 启动后端（内置 exe / WB_PYTHON / 源码）→ 健康检查          │
│  · 多标签内嵌视图：每个标签一个 WebContentsView，写入标签标记（window.name / __wbTabKey） │
│  · IPC（preload.js 暴露 window.wbDesktop）：标签管理、导航、视图显隐与边界、选点按键、偏好/通知 │
└───────────────▲───────────────────────────────────────────────────▲──────────────────┘
                │ IPC / contextBridge                               │ CDP 9223
┌───────────────┴─────────────────────┐                     ┌────────▼──────────────────┐
│ 主窗口：DataLoom 界面（web/）         │                     │ 本地 FastAPI 后端         │
│  · 编辑器 / 运行页 / 桌面能力调用      │◀── REST / WS ───────│  · Playwright 经 CDP 接入  │
│  · window.wbDesktop                  │                     │    当前内嵌标签页          │
└─────────────────────────────────────┘                     └───────────────────────────┘
```

### 2.1 后端生命周期

- 开发模式：后端由 `run.py` 以子进程方式启动（使用项目 `.venv` 或 `WB_PYTHON`）；打包模式优先使用 `resources/backend/wb-backend.exe`。
- 后端回退顺序：`resources/backend/wb-backend.exe` → `WB_PYTHON` → `resources/backend-src/.venv` → 系统 `python` / `py -3` 运行 `backend-src/run.py`。
- 端口：默认 8000，被占用时依次尝试 8001~8010；选定后通过 `WB_BACKEND_PORT`、`WB_CDP_PORT` 与子进程共享。
- 日志：`<用户数据目录>/backend.log`。
- 退出：关闭主窗口时同步结束后端子进程并释放端口。

### 2.2 内嵌标签页与 CDP

- 每个标签页对应一个 `WebContentsView`，页面内写入唯一标签标记；后端 Playwright 通过 CDP 端点连接，并按标记附着到指定标签页（`attach_tab`）。
- 正式运行可选择复用当前内嵌标签页（任务运行参数 `attach_cdp` / `attach_tab`），使运行的页面切换、登录态与用户浏览保持一致；也可使用独立浏览器上下文。
- 视图显隐：内嵌视图是原生层，始终位于 DOM 之上。弹窗、页面跳转菜单等浮层打开期间，界面调用 `wbDesktop.holdView(true)` 隐藏内嵌视图，关闭后恢复；视图切换优先保留已挂载视图并仅调整可见性与边界，减少重绘。

### 2.3 preload 桥接接口

`desktop/preload.js` 通过 `contextBridge` 暴露 `window.wbDesktop`：

| 接口 | 说明 |
|---|---|
| `enabled` / `backendUrl` / `cdpUrl` | 桌面模式标记与后端 / CDP 地址 |
| `ensureView()` / `setBounds(rect)` / `showView()` / `hideView()` / `holdView(on)` | 内嵌视图创建、边界设置、显隐与临时遮挡 |
| `goto(url)` / `back()` / `reload()` / `onNav(cb)` | 当前标签导航与导航状态订阅 |
| `tabs()` / `viewState()` / `newTab(url)` / `activateTab(id)` / `closeTab(id)` / `onTabs(cb)` | 多标签管理 |
| `setPickKeys(on)` / `onPickKey(cb)` | 选点模式下由主进程截获方向键 / Enter / Esc 并转交界面 |
| `getPrefs()` / `setPref(patch)` / `notify(payload)` | 偏好读写与系统通知 |

---

## 3. 桌面功能

| 功能 | 说明 |
|---|---|
| 多标签内嵌浏览器 | 工具栏地址栏、前进/后退/刷新、标签新增/切换/关闭；内嵌页面由原生 Chromium 渲染，支持任意站点交互与登录 |
| 页面跳转菜单 | 列出流程中「打开网页」节点对应的各页面地址，在当前内嵌标签中跳转；菜单打开期间自动隐藏内嵌视图避免遮挡 |
| 选点键盘导航 | 选点模式下在内嵌页面中直接使用方向键选择父级/子级/兄弟元素，Enter 确认，Esc 取消 |
| 正式运行复用内嵌页面 | 编辑器可选择「内嵌」运行方式，让任务在桌面内嵌标签页中执行（如扫码登录、需人工参与的页面） |
| 观看运行画面 | 运行结果页右侧显示本次运行所用内嵌标签页的实时画面，可拖动调整宽度、放大铺满窗口、收起；桌面视图边界按需同步 |
| 系统托盘 | 最小化到托盘；托盘菜单「显示主窗口 / 退出」；托盘提示为「织数 DataLoom」 |
| 桌面通知 | 任务完成 / 失败 / 停止时发送系统通知（可静音），点击通知恢复主窗口 |
| 偏好持久化 | `<用户数据目录>/desktop-prefs.json`：`minimizeToTray`、`notify`、`notifySilent` |

---

## 4. 构建与打包

### 4.1 前置条件

- Python 3.11+ 虚拟环境已安装 `requirements.txt` 与 `requirements-dev.txt`（含 PyInstaller）。
- Node.js 18+；在 `desktop` 目录执行 `npm install` 安装 Electron 与 electron-builder。
- 打包配置位于 `desktop/package.json` 的 `build` 字段：`appId: com.dataloom.desktop`、`productName: DataLoom`、NSIS（x64）、快捷方式与卸载显示名「织数 DataLoom」。

### 4.2 构建命令

```powershell
cd desktop
npm run build:backend   # 仅构建内置后端：PyInstaller（scripts/wb_backend.spec）→ build_backend/wb-backend/
npm run dist            # 仅打包安装包：electron-builder --win nsis → dist/
npm run build           # 两者依次执行
```

`scripts/wb_backend.spec` 收集后端代码、模板、前端、页面内脚本与 Playwright 驱动；`scripts/build_backend.js` 负责调用 PyInstaller 并校验产物。

### 4.3 产物

| 路径 | 说明 |
|---|---|
| `dist/DataLoom-Setup-1.0.0.exe` | Windows x64 NSIS 安装包（Electron 外壳 + PyInstaller 内置后端 + 源码/静态资源回退） |
| `dist/win-unpacked/` | 免安装目录版，可整体拷贝运行 |
| `build_backend/wb-backend/` | 内置后端目录（被 electron-builder 复制到 `resources/backend/`） |

### 4.4 安装与卸载

- 安装为按用户安装，默认目录 `%LOCALAPPDATA%\Programs\DataLoom`，可自选安装路径；创建桌面与开始菜单快捷方式「织数 DataLoom」。
- 卸载可在 Windows「设置 → 应用」或执行安装目录中的卸载程序；卸载默认不删除用户数据目录 `%APPDATA%\DataLoom`。
- 重新打包前如 `dist/win-unpacked` 中的程序正在运行，请先退出应用，避免 electron-builder 清理输出目录失败。

---

## 5. 运行行为与数据目录

| 项 | 说明 |
|---|---|
| 安装目录 | 只读（`resources/` 包含内置后端、源码回退与静态资源、图标） |
| 用户数据目录 | 打包版默认 `%APPDATA%\DataLoom\`：Chromium 用户数据、`data\app.db`、`data\tmp`、`data\media`、`data\shots`、`backend.log`、`desktop-prefs.json` |
| 旧版本兼容 | 若 `%APPDATA%\DataLoom` 尚不存在而旧版数据目录 `%APPDATA%\VisualCrawlerDesktop` 存在，自动沿用旧目录，升级后任务与登录态保持可用 |
| 自定义位置 | 环境变量 `WB_USER_DATA=<目录>`（便携包或测试）；若目标目录不可写，回退到系统临时目录 `%TEMP%\DataLoom` 并记录日志 |
| 独立后端数据目录 | 单独运行 PyInstaller 后端时使用 `%LOCALAPPDATA%\DataLoom\data`（同样兼容旧目录） |
| 端口 | 后端 8000 起顺延，CDP 9223 起顺延 |
| 浏览器 | 页面执行使用本机 Chrome / Edge（Windows 10/11 自带 Edge），缺失时回退 Playwright Chromium |

---

## 6. 运维排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 启动后无窗口或立即退出 | 单实例锁（已有实例运行）或 Electron 启动参数不适用 | 检查任务栏/托盘是否已有实例；开发模式可执行 `node node_modules\electron\dist\electron.exe . --no-sandbox --disable-gpu` 查看输出 |
| 后端未就绪 | 端口被占用、内置后端缺失、Python 不可用 | 查看 `%APPDATA%\DataLoom\backend.log`；确认 8000~8010 端口可用；开发模式确认 `.venv` 已安装依赖；打包版确认 `resources\backend\wb-backend.exe` 存在 |
| 数据目录无权限 | `%APPDATA%` 只读或受限会话 | 设置 `WB_USER_DATA` 到可写目录后重新启动 |
| 内嵌视图不显示或遮挡浮层 | 原生视图位于 DOM 之上 | 界面已在弹窗/菜单期间调用 `holdView`；自定义桌面功能时在浮层显示/隐藏时成对调用 `holdView(true/false)` |
| 通知不出现 | 系统通知被关闭或偏好中禁用 | 检查系统通知设置与任务「设置 → 桌面通知」开关 |

---

## 7. 安全说明

- 桌面外壳仅暴露有限的桥接能力（标签管理、导航、视图控制、偏好与通知），未开启 `nodeIntegration`，启用 `contextIsolation`。
- 本地后端仅监听 `127.0.0.1`，不应暴露到外部网络。
- 数据目录包含任务配置、采集数据与登录态，请限制访问权限并妥善保管。

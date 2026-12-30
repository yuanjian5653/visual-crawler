// Electron 桌面外壳：
// - 启动/复用本地 FastAPI 后端，主窗口加载现有采集器 Web UI
// - 用多个 WebContentsView 实现多标签内嵌浏览器（原生 Chromium 渲染，不走投屏）
// - 每个标签写入唯一标记（window.name / window.__wbTabKey），Python 后端 Playwright 经 CDP 按标记接入当前标签
// - 选点模式下截获方向键 / Enter / Esc 转交 UI，实现桌面模式的键盘导航
const { app, BrowserWindow, WebContentsView, ipcMain, dialog, Tray, Menu, Notification, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');

const IS_PACKAGED = app.isPackaged;
// 开发运行：项目根目录；打包后：安装目录 resources/（后端可执行文件、源码回退与静态资源都在这里）
const ROOT = IS_PACKAGED ? process.resourcesPath : path.resolve(__dirname, '..');
const BACKEND_PORT = Number(process.env.WB_BACKEND_PORT || 8000);
const CDP_PORT = Number(process.env.WB_CDP_PORT || 9223);
let backendPort = BACKEND_PORT;
let UI_URL = `http://127.0.0.1:${backendPort}`;
// 打包后用户数据放到 %APPDATA%\\DataLoom（安装目录只读，数据库/登录态/日志都写这里）
// 兼容旧版本数据目录：新目录尚不存在而旧目录存在时沿用旧目录，升级不丢任务与登录态
// WB_USER_DATA 可覆盖用户数据目录（便携/测试用）；若目标位置不可写（权限/只读/磁盘），回退到系统临时目录保证能启动
const APP_NAME = 'DataLoom';
const LEGACY_USER_DATA = 'VisualCrawlerDesktop';
function defaultPackagedUserData() {
  const base = app.getPath('appData');
  const next = path.join(base, APP_NAME);
  const legacy = path.join(base, LEGACY_USER_DATA);
  try {
    if (!fs.existsSync(next) && fs.existsSync(legacy)) return legacy;
  } catch (e) { /* ignore */ }
  return next;
}
let USER_DATA_DIR = process.env.WB_USER_DATA || (IS_PACKAGED
  ? defaultPackagedUserData()
  : path.join(__dirname, '.user-data'));
try { fs.mkdirSync(USER_DATA_DIR, { recursive: true }); } catch (e) { /* 下面检查可写性 */ }
if (!fs.existsSync(USER_DATA_DIR)) {
  try {
    const fallback = path.join(os.tmpdir(), APP_NAME);
    fs.mkdirSync(fallback, { recursive: true });
    console.error('[shell] 用户数据目录不可写：' + USER_DATA_DIR + '，改用：' + fallback);
    USER_DATA_DIR = fallback;
  } catch (e) {
    console.error('[shell] 无法创建用户数据目录：' + USER_DATA_DIR + '（' + e.message + '）');
  }
}
const DATA_DIR = IS_PACKAGED || process.env.WB_USER_DATA ? path.join(USER_DATA_DIR, 'data') : path.join(ROOT, 'data');
const BACKEND_LOG = IS_PACKAGED || process.env.WB_USER_DATA ? path.join(USER_DATA_DIR, 'backend.log') : path.join(__dirname, '.backend.log');
const PREFS_FILE = path.join(USER_DATA_DIR, 'desktop-prefs.json');
const TARGET_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const TARGET_PLACEHOLDER = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><title>新标签页</title>'
  + '<body style="margin:0;background:#0c1310;color:#7f988b;font:13px/1.6 system-ui,sans-serif;'
  + 'display:flex;align-items:center;justify-content:center;text-align:center">'
  + '<div>内嵌 Chromium 已就绪<br><span style="opacity:.7">在左侧地址栏输入网址，或从流程「运行到选中」开始浏览</span></div></body>'
);

// 必须在 singleInstanceLock / Chromium 初始化前指定用户数据目录（首次运行打包版时目录尚未存在）
app.setPath('userData', USER_DATA_DIR);
app.commandLine.appendSwitch('remote-debugging-port', String(CDP_PORT));
app.commandLine.appendSwitch('remote-allow-origins', '*');

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

let mainWin = null;
let backendChild = null;
let tray = null;
let prefs = { minimizeToTray: true, notify: true, notifySilent: false };
try {
  const raw = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
  if (raw && typeof raw === 'object') {
    if (typeof raw.minimizeToTray === 'boolean') prefs.minimizeToTray = raw.minimizeToTray;
    if (typeof raw.notify === 'boolean') prefs.notify = raw.notify;
    if (typeof raw.notifySilent === 'boolean') prefs.notifySilent = raw.notifySilent;
  }
} catch (e) { /* 首次运行无偏好文件 */ }
function savePrefs() {
  try { fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2), 'utf8'); } catch (e) { /* ignore */ }
}
function appIconPath() {
  const cands = [
    path.join(__dirname, 'build', 'icon.png'),
    path.join(process.resourcesPath || '', 'icon.png'),
    path.join(__dirname, 'icon.png'),
  ];
  for (const p of cands) {
    try { if (p && fs.existsSync(p)) return p; } catch (e) { /* ignore */ }
  }
  return '';
}
function showMainWindow() {
  if (!mainWin || mainWin.isDestroyed()) return;
  try {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
  } catch (e) { /* ignore */ }
}
function createTray() {
  if (tray) return;
  const iconPath = appIconPath();
  if (!iconPath) return;
  try {
    let img = nativeImage.createFromPath(iconPath);
    if (img.isEmpty()) return;
    img = img.resize({ width: 16, height: 16 });
    tray = new Tray(img);
    tray.setToolTip('织数 DataLoom');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: showMainWindow },
      { type: 'separator' },
      { label: '退出', click: () => { app.isQuitting = true; app.quit(); } },
    ]));
    tray.on('click', showMainWindow);
    tray.on('double-click', showMainWindow);
  } catch (e) { tray = null; }
}

// ---------------- 多标签状态 ----------------
const tabs = []; // { id, key, view, wc, title, url, loading }
let tabSeq = 0;
let activeTabId = null;
let viewVisible = false;
let lastBounds = null;
let attachedTabId = null;
let pickKeyCapture = false;
let viewHold = 0;          // >0 时临时隐藏原生视图（弹窗/遮罩打开期间）
let fitApplyTimer = null;

const KEY_ALIAS = { Up: 'ArrowUp', Down: 'ArrowDown', Left: 'ArrowLeft', Right: 'ArrowRight', Return: 'Enter', Esc: 'Escape' };
const PICK_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape']);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const net = require('net');

function fetchHealthData(timeoutMs = 1000, url = UI_URL) {
  return new Promise((resolve) => {
    const req = http.get(url + '/api/health', { timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try {
          const obj = JSON.parse(data);
          resolve(res.statusCode === 200 && obj && obj.ok === true ? obj : null);
        } catch (e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

function fetchHealth(timeoutMs = 1000, url = UI_URL) {
  return fetchHealthData(timeoutMs, url).then((d) => !!d);
}

/** 检查本机端口是否可监听（用于 8000 被其他程序占用时自动顺延端口） */
function canListen(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => { try { srv.close(() => resolve(true)); } catch (e) { resolve(true); } });
    srv.listen(port, '127.0.0.1');
  });
}

async function chooseBackendPort() {
  for (let p = BACKEND_PORT; p <= BACKEND_PORT + 10; p++) {
    if (await canListen(p)) {
      backendPort = p;
      UI_URL = `http://127.0.0.1:${p}`;
      return p;
    }
  }
  throw new Error(`端口 ${BACKEND_PORT}-${BACKEND_PORT + 10} 均被占用，无法启动本地服务。`);
}

/** 后端启动候选：打包环境优先内置 PyInstaller 可执行文件，其次自动探测 Python + 源码回退 */
function backendCandidates() {
  const list = [];
  if (IS_PACKAGED || process.env.WB_USE_BUNDLED_BACKEND === '1') {
    const exe = path.join(ROOT, 'backend', 'wb-backend.exe');
    if (fs.existsSync(exe)) {
      list.push({ label: '内置后端 wb-backend.exe', exe, args: [], cwd: path.dirname(exe) });
    }
  }
  const srcRoot = IS_PACKAGED ? path.join(ROOT, 'backend-src') : ROOT;
  const runPy = path.join(srcRoot, 'run.py');
  if (fs.existsSync(runPy)) {
    const pys = [];
    if (process.env.WB_PYTHON) pys.push(process.env.WB_PYTHON);
    // 打包后的源码回退：允许在 backend-src 下放置 .venv；开发环境用项目 .venv
    const venvPy = path.join(srcRoot, '.venv', 'Scripts', 'python.exe');
    if (fs.existsSync(venvPy) && !pys.includes(venvPy)) pys.push(venvPy);
    if (!IS_PACKAGED) {
      const devVenv = path.join(ROOT, '.venv', 'Scripts', 'python.exe');
      if (fs.existsSync(devVenv) && !pys.includes(devVenv)) pys.push(devVenv);
    }
    for (const py of pys) list.push({ label: 'Python: ' + py, exe: py, args: [runPy], cwd: srcRoot });
    // 系统 PATH 中的 Python（python / py -3 启动器）
    list.push({ label: 'python（PATH）', exe: 'python', args: [runPy], cwd: srcRoot });
    if (process.platform === 'win32') list.push({ label: 'py -3（PATH）', exe: 'py', args: ['-3', runPy], cwd: srcRoot });
  }
  return list;
}

async function ensureBackend() {
  const info = await fetchHealthData(800);
  if (info) {
    if (!IS_PACKAGED) return; // 开发环境直接复用已在运行的后端
    // 打包版：只有 8000 上运行的就是打包版的数据库才复用（残留实例）；若被开发版/其他服务占用则换端口启动自己的后端
    try {
      const want = path.resolve(DATA_DIR, 'app.db').toLowerCase();
      const got = path.resolve(String(info.db || '')).toLowerCase();
      if (want === got) return;
    } catch (e) { /* ignore */ }
  }
  await chooseBackendPort();
  const candidates = backendCandidates();
  if (!candidates.length) {
    throw new Error('未找到后端程序：缺少内置 wb-backend.exe，也未找到 backend-src/run.py 或可用的 Python 环境。');
  }
  let logStream = null;
  try {
    fs.mkdirSync(path.dirname(BACKEND_LOG), { recursive: true });
    logStream = fs.createWriteStream(BACKEND_LOG, { flags: 'w' });
  } catch (e) { logStream = null; }
  const writeLog = (line) => { try { if (logStream) logStream.write(line); } catch (e) { /* ignore */ } };

  const baseEnv = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' };
  if (IS_PACKAGED) {
    // 打包版：数据库/截图/临时目录统一指向用户可写目录，避免写入只读的安装目录
    baseEnv.APP_DATA_DIR = DATA_DIR;
    baseEnv.APP_DB_PATH = path.join(DATA_DIR, 'app.db');
    baseEnv.APP_TMP_DIR = path.join(DATA_DIR, 'tmp');
  }

  let lastErr = '';
  for (const cand of candidates) {
    writeLog('\n===== 尝试启动后端：' + cand.label + ' =====\n');
    let child;
    try {
      child = spawn(cand.exe, cand.args.concat(['--port', String(backendPort)]), {
        cwd: cand.cwd,
        env: baseEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      lastErr = `${cand.label} 启动失败：${e.message}`;
      writeLog(lastErr + '\n');
      continue;
    }
    backendChild = child;
    let exited = false;
    child.on('error', (err) => {
      exited = true;
      lastErr = `${cand.label} 无法执行：${err.message}`;
      writeLog(lastErr + '\n');
      if (backendChild === child) backendChild = null;
    });
    child.stdout.on('data', (d) => writeLog(d));
    child.stderr.on('data', (d) => writeLog(d));
    child.on('exit', (code, signal) => {
      exited = true;
      try { if (backendChild === child) backendChild = null; } catch (e) { /* ignore */ }
      writeLog(`\n[backend exit] code=${code} signal=${signal || ''}\n`);
    });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (await fetchHealth(500)) {
        writeLog(`[backend] ${cand.label} 启动成功，端口 ${backendPort}\n`);
        try { if (logStream) logStream.end(); } catch (e) { /* ignore */ }
        return;
      }
      if (exited) break;
      await sleep(300);
    }
    if (!exited) {
      lastErr = `${cand.label} 启动超时（30 秒）`;
      try { child.kill(); } catch (e) { /* ignore */ }
    } else if (!lastErr || !lastErr.startsWith(cand.label)) {
      lastErr = `${cand.label} 启动失败（退出码 ${child.exitCode}，可能缺少 Python 依赖或端口被占用）`;
    }
    try { if (backendChild === child) backendChild = null; } catch (e) { /* ignore */ }
  }
  try { if (logStream) logStream.end(); } catch (e) { /* ignore */ }
  throw new Error((lastErr || '后端服务启动失败') + '\n\n启动日志：' + BACKEND_LOG);
}

// ---------------- 标签管理 ----------------
function activeTab() {
  return tabs.find((t) => t.id === activeTabId) || null;
}

function snapshotTabs() {
  const act = activeTab();
  return {
    tabs: tabs.map((t) => ({
      id: t.id, key: t.key, title: t.title || '', url: t.url || '', loading: !!t.loading, active: t.id === activeTabId,
    })),
    activeId: activeTabId || '',
    activeKey: act ? act.key : '',
  };
}

function broadcastTabs() {
  if (!mainWin || mainWin.isDestroyed()) return;
  try { mainWin.webContents.send('wb:tabs', snapshotTabs()); } catch (e) { /* ignore */ }
}

function sendNav() {
  if (!mainWin || mainWin.isDestroyed()) return;
  const t = activeTab();
  if (!t) return;
  let url = '';
  let title = '';
  let loading = false;
  try {
    url = t.wc.getURL();
    title = t.wc.getTitle();
    loading = t.wc.isLoading();
  } catch (e) { /* ignore */ }
  try { mainWin.webContents.send('wb:nav', { url, title, loading, tabId: t.id }); } catch (e) { /* ignore */ }
}

function updateTabInfo(tab) {
  try {
    tab.url = tab.wc.getURL();
    tab.title = tab.wc.getTitle();
    tab.loading = tab.wc.isLoading();
  } catch (e) { /* ignore */ }
}

function applyBounds(force = false) {
  const t = activeTab();
  if (!t || !lastBounds || !mainWin || mainWin.isDestroyed()) return;
  const [cw, ch] = mainWin.getContentSize();
  const x = Math.max(0, Math.min(cw, Math.round(lastBounds.x || 0)));
  const y = Math.max(0, Math.min(ch, Math.round(lastBounds.y || 0)));
  const width = Math.max(1, Math.min(cw - x, Math.round(lastBounds.width || 1)));
  const height = Math.max(1, Math.min(ch - y, Math.round(lastBounds.height || 1)));
  const key = x + ',' + y + ',' + width + ',' + height;
  if (!force && t._lastBoundsKey === key) return;
  t._lastBoundsKey = key;
  try { t.view.setBounds({ x, y, width, height }); } catch (e) { /* ignore */ }
  if (t.lastFitWidth !== width) {
    t.lastFitWidth = width;
    scheduleFitApply(40);
  }
}

// ---------------- 页面自适应缩放：固定宽度的桌面站点缩小到当前视图宽度内，尽量显示完整页面 ----------------
function fitZoomFor(tab) {
  if (!tab || tab.fitOff) return 1;
  const width = tab.lastFitWidth || 0;
  if (!tab.layoutWidth || !width || width >= tab.layoutWidth) return 1;
  return Math.max(0.35, Math.round((width / tab.layoutWidth) * 1000) / 1000);
}

function applyFitZoom(tab) {
  if (!tab || !tab.wc || tab.wc.isDestroyed()) return;
  const z = fitZoomFor(tab);
  if (Math.abs((tab.zoom || 1) - z) < 0.006) return;
  tab.zoom = z;
  try { tab.wc.setZoomFactor(z); } catch (e) { /* ignore */ }
}

function scheduleFitApply(delay = 40) {
  if (fitApplyTimer) clearTimeout(fitApplyTimer);
  fitApplyTimer = setTimeout(() => {
    fitApplyTimer = null;
    applyFitZoom(activeTab());
  }, delay);
}

// 先以 100% 缩放测量页面自然布局宽度：超出视口（固定宽度站点）时记录 layoutWidth，供缩放适配使用；响应式页面保持 100%
function measureFit(tab, delay = 420) {
  if (!tab || !tab.wc || tab.wc.isDestroyed()) return;
  if (tab._fitTimer) clearTimeout(tab._fitTimer);
  tab._fitTimer = setTimeout(async () => {
    tab._fitTimer = null;
    if (!tab.wc || tab.wc.isDestroyed()) return;
    try {
      tab.zoom = 1;
      tab.wc.setZoomFactor(1);
      await new Promise((r) => setTimeout(r, 60));
      if (tab.wc.isDestroyed()) return;
      const res = await tab.wc.executeJavaScript(
        '(() => { const d = document.documentElement; const b = document.body;'
        + ' const sw = Math.max(d ? d.scrollWidth : 0, b ? b.scrollWidth : 0, d ? d.clientWidth : 0);'
        + ' return { sw: sw || 0, iw: window.innerWidth || 0 }; })()'
      );
      tab.layoutWidth = (res && res.sw > res.iw + 4) ? Math.min(res.sw, 4000) : 0;
    } catch (e) { /* 页面不可执行脚本（错误页/跳转中）时忽略 */ }
    applyFitZoom(tab);
  }, delay);
}

function hideAttachedView() {
  // 只隐藏不卸载：再次显示时无需重新 addChildView，避免原生视图重新挂载造成的黑闪
  for (const t of tabs) {
    try { t.view.setVisible(false); } catch (e) { /* ignore */ }
  }
}

function detachAllViews() {
  if (!mainWin || mainWin.isDestroyed()) return;
  attachedTabId = null;
  for (const t of tabs) {
    try { t.view.setVisible(false); } catch (e) { /* ignore */ }
    try { mainWin.contentView.removeChildView(t.view); } catch (e) { /* ignore */ }
  }
}

function showActiveView() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (viewHold > 0) { hideAttachedView(); return; }
  const t = activeTab();
  if (!t) return;
  if (attachedTabId === t.id) {
    // 同一标签：仅恢复可见与边界，不重排 DOM，不触发闪屏
    try { t.view.setVisible(true); } catch (e) { /* ignore */ }
    applyBounds();
    return;
  }
  const prevTab = tabs.find((x) => x.id === attachedTabId) || null;
  if (prevTab) { try { prevTab.view.setVisible(false); } catch (e) { /* ignore */ } }
  // 先显示新视图并挂到最上层，再移除旧视图：整个过程没有空白帧
  t._lastBoundsKey = '';
  try { t.view.setVisible(true); } catch (e) { /* ignore */ }
  try { mainWin.contentView.addChildView(t.view); } catch (e) { /* ignore */ }
  attachedTabId = t.id;
  applyBounds();
  if (prevTab && prevTab !== t) {
    try { mainWin.contentView.removeChildView(prevTab.view); } catch (e) { /* ignore */ }
  }
}

function createTab(rawUrl, opts = {}) {
  if (!mainWin || mainWin.isDestroyed()) return null;
  const id = 't' + (++tabSeq);
  const key = '__wb_tab_' + id + '_' + Math.random().toString(36).slice(2, 8);
  const view = new WebContentsView({ webPreferences: { backgroundThrottling: false } });
  const wc = view.webContents;
  const tab = { id, key, view, wc, title: '', url: '', loading: false, layoutWidth: 0, lastFitWidth: 0, zoom: 1, fitOff: false, _fitTimer: null };
  wc.setUserAgent(TARGET_UA);
  // 新窗口 / target=_blank：在桌面外壳内开新标签，而不是弹独立窗口
  wc.setWindowOpenHandler(({ url }) => {
    if (/^(https?:|about:|data:)/i.test(url)) {
      createTab(url, { activate: true });
    }
    return { action: 'deny' };
  });
  // 标签身份标记：window.name 跨导航保持；__wbTabKey 在每次 dom-ready 重新注入
  const mark = () => {
    const js = 'try { if (!window.name || String(window.name).indexOf("__wb_tab_") === 0) window.name = '
      + JSON.stringify(key) + '; window.__wbTabKey = ' + JSON.stringify(key) + '; } catch (e) {}';
    wc.executeJavaScript(js).catch(() => {});
  };
  ['did-start-loading', 'did-stop-loading', 'did-finish-load', 'did-navigate', 'did-navigate-in-page', 'page-title-updated', 'dom-ready']
    .forEach((ev) => {
      wc.on(ev, () => {
        if (ev === 'dom-ready' || ev === 'did-finish-load') mark();
        updateTabInfo(tab);
        if (ev === 'did-finish-load') measureFit(tab, 420);
        if (ev === 'did-navigate') measureFit(tab, 620);
        broadcastTabs();
        if (tab.id === activeTabId) sendNav();
      });
    });
  wc.on('before-input-event', (event, input) => onTargetKey(event, input));
  tabs.push(tab);
  const targetUrl = String(rawUrl || '').trim() || TARGET_PLACEHOLDER;
  wc.loadURL(targetUrl).catch(() => {});
  if (opts.activate !== false) activateTab(id);
  broadcastTabs();
  return tab;
}

function activateTab(id) {
  const t = tabs.find((x) => x.id === id);
  if (!t) return false;
  if (activeTabId !== id) {
    activeTabId = id;
    if (viewVisible) showActiveView();
    broadcastTabs();
    sendNav();
  }
  return true;
}

function closeTab(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return false;
  const [tab] = tabs.splice(idx, 1);
  if (tab._fitTimer) { clearTimeout(tab._fitTimer); tab._fitTimer = null; }
  if (mainWin && !mainWin.isDestroyed()) {
    try { tab.view.setVisible(false); } catch (e) { /* ignore */ }
    try { mainWin.contentView.removeChildView(tab.view); } catch (e) { /* ignore */ }
  }
  if (attachedTabId === id) attachedTabId = null;
  try { tab.wc.close(); } catch (e) { /* ignore */ }
  if (activeTabId === id) {
    activeTabId = null;
    if (tabs.length) {
      const next = tabs[Math.max(0, Math.min(idx, tabs.length - 1))];
      activeTabId = next.id;
      if (viewVisible) showActiveView();
    } else {
      createTab('', { activate: true });
    }
  }
  broadcastTabs();
  sendNav();
  return true;
}

function ensureAnyTab() {
  let t = activeTab();
  if (!t) {
    t = createTab('', { activate: true });
  }
  return t;
}

function onTargetKey(event, input) {
  if (!pickKeyCapture) return;
  if (input.type !== 'keyDown') return;
  const key = KEY_ALIAS[input.key] || input.key;
  if (!PICK_KEYS.has(key)) return;
  event.preventDefault();
  if (mainWin && !mainWin.isDestroyed()) {
    try { mainWin.webContents.send('wb:pick-key', key); } catch (e) { /* ignore */ }
  }
}

// ---------------- 外壳窗口 ----------------
function createWindow() {
  mainWin = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1180,
    minHeight: 760,
    title: '织数 DataLoom',
    backgroundColor: '#F4F1EA',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [
        `--wb-backend-url=${UI_URL}`,
        `--wb-cdp-url=http://127.0.0.1:${CDP_PORT}`,
      ],
    },
  });
  // 外壳 UI 页打标：后端接入内嵌页面时据此排除 UI 页面（同源地址也不会误判）
  const markShell = () => {
    mainWin.webContents.executeJavaScript('try { window.__wbShell = true; } catch (e) {}').catch(() => {});
  };
  // 每次加载外壳页面都恢复 100% 缩放（页面适配缩放按站点主机名记忆，避免本地调试把外壳 UI 也缩小）
  mainWin.webContents.on('did-finish-load', () => {
    try { mainWin.webContents.setZoomFactor(1); } catch (e) { /* ignore */ }
    markShell();
  });
  // 外壳页面整页导航/刷新（非 hash 路由）时先收起原生视图，避免遮住新页面；
  // 同时重置弹窗挂起计数（旧页面的 modal 不会再有 close 回调，避免视图永久不可见）
  mainWin.webContents.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      viewHold = 0;
      if (viewVisible) {
        hideAttachedView();
        viewVisible = false;
      }
    }
  });
  mainWin.loadURL(UI_URL + '/#/tasks');
  // 最小化到托盘：默认开启；可从渲染层通过 wb:set-pref 调整
  mainWin.on('minimize', () => {
    if (prefs.minimizeToTray !== false && tray) {
      setTimeout(() => { try { if (mainWin && !mainWin.isDestroyed()) mainWin.hide(); } catch (e) { /* ignore */ } }, 0);
    }
  });
  mainWin.on('closed', () => {
    mainWin = null;
    viewVisible = false;
    viewHold = 0;
    if (fitApplyTimer) { clearTimeout(fitApplyTimer); fitApplyTimer = null; }
    for (const t of tabs.splice(0, tabs.length)) {
      try { t.wc.close(); } catch (e) { /* ignore */ }
    }
    activeTabId = null;
  });
}

function registerIpc() {
  ipcMain.handle('wb:ensure-view', () => {
    const t = ensureAnyTab();
    if (viewVisible) showActiveView();
    broadcastTabs();
    return { ok: true, cdpUrl: `http://127.0.0.1:${CDP_PORT}`, activeId: activeTabId || '', activeKey: t ? t.key : '' };
  });

  ipcMain.handle('wb:tabs-list', () => snapshotTabs());

  // 诊断/测试：当前内嵌视图是否显示、占用的窗口区域与对应标签
  ipcMain.handle('wb:view-state', () => {
    const t = tabs.find((x) => x.id === attachedTabId) || null;
    return {
      visible: !!viewVisible && viewHold === 0 && !!attachedTabId,
      hold: viewHold,
      bounds: lastBounds,
      activeId: activeTabId || '',
      activeKey: t ? t.key : '',
      tabId: attachedTabId || '',
    };
  });

  ipcMain.handle('wb:tab-new', (_e, rawUrl) => {
    const t = createTab(typeof rawUrl === 'string' ? rawUrl : '', { activate: true });
    if (!t) return { ok: false };
    return { ok: true, tabId: t.id, key: t.key, ...snapshotTabs() };
  });

  ipcMain.handle('wb:tab-activate', (_e, id) => {
    const ok = activateTab(String(id || ''));
    return { ok, ...snapshotTabs() };
  });

  ipcMain.handle('wb:tab-close', (_e, id) => {
    const ok = closeTab(String(id || ''));
    return { ok, ...snapshotTabs() };
  });

  ipcMain.on('wb:set-bounds', (_e, rect) => {
    if (!rect) return;
    const nx = Math.round(rect.x || 0), ny = Math.round(rect.y || 0);
    const nw = Math.round(rect.width || 1), nh = Math.round(rect.height || 1);
    if (lastBounds && lastBounds.x === nx && lastBounds.y === ny && lastBounds.width === nw && lastBounds.height === nh) return;
    lastBounds = { x: nx, y: ny, width: nw, height: nh };
    if (viewVisible) applyBounds();
  });

  ipcMain.on('wb:show-view', () => {
    if (!mainWin || !lastBounds) return;
    ensureAnyTab();
    viewVisible = true;
    showActiveView();
  });

  ipcMain.on('wb:hide-view', () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    hideAttachedView();
    viewVisible = false;
  });

  // 弹窗/遮罩打开期间临时收起原生视图（可嵌套多个弹窗），全部关闭后恢复
  ipcMain.on('wb:hold-view', (_e, on) => {
    viewHold = Math.max(0, viewHold + (on ? 1 : -1));
    if (!mainWin || mainWin.isDestroyed()) return;
    if (viewHold > 0) {
      hideAttachedView();
    } else if (viewVisible) {
      showActiveView();
    }
  });

  ipcMain.on('wb:set-pick-keys', (_e, on) => {
    pickKeyCapture = !!on;
  });

  ipcMain.handle('wb:goto', async (_e, rawUrl) => {
    if (!mainWin) return { ok: false, error: '窗口未就绪' };
    const t = ensureAnyTab();
    if (!t) return { ok: false, error: '标签页未就绪' };
    let url = String(rawUrl || '').trim();
    if (!url) return { ok: false, error: '网址为空' };
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url;
    if (!/^(https?:|about:|data:)/i.test(url)) return { ok: false, error: '仅支持 http(s) 网址' };
    try {
      await t.wc.loadURL(url);
      return { ok: true, url: t.wc.getURL(), tabId: t.id };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 200) };
    }
  });

  ipcMain.handle('wb:back', () => {
    const t = activeTab();
    if (!t) return { ok: false };
    try {
      if (t.wc.navigationHistory.canGoBack()) {
        t.wc.navigationHistory.goBack();
        return { ok: true };
      }
    } catch (e) { /* ignore */ }
    return { ok: false };
  });

  ipcMain.handle('wb:reload', () => {
    const t = activeTab();
    if (!t) return { ok: false };
    try { t.wc.reload(); return { ok: true }; } catch (e) { return { ok: false }; }
  });

  ipcMain.handle('wb:get-prefs', () => ({ ...prefs }));
  ipcMain.handle('wb:set-pref', (_e, patch) => {
    if (patch && typeof patch === 'object') {
      if (typeof patch.minimizeToTray === 'boolean') prefs.minimizeToTray = patch.minimizeToTray;
      if (typeof patch.notify === 'boolean') prefs.notify = patch.notify;
      if (typeof patch.notifySilent === 'boolean') prefs.notifySilent = patch.notifySilent;
      savePrefs();
    }
    return { ...prefs };
  });
  ipcMain.handle('wb:notify', (_e, payload) => {
    if (!Notification || !Notification.isSupported()) return { ok: false };
    if (prefs.notify === false) return { ok: false, muted: true };
    const p = (payload && typeof payload === 'object') ? payload : {};
    try {
      const n = new Notification({
        title: String(p.title || '织数 DataLoom'),
        body: String(p.body || ''),
        silent: !!(prefs.notifySilent || p.silent),
        icon: appIconPath() || undefined,
      });
      n.on('click', () => showMainWindow());
      n.show();
      return { ok: true };
    } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });
}

app.on('second-instance', () => {
  if (mainWin) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.focus();
  }
});

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) return; // 已有实例在运行：已请求退出，不再启动后端/窗口
  registerIpc();
  try {
    await ensureBackend();
  } catch (e) {
    console.error(e);
    try { dialog.showErrorBox('织数 DataLoom 启动失败', String((e && e.message) || e)); } catch (err) { /* ignore */ }
    app.quit();
    return;
  }
  createWindow();
  createTray();
});

app.on('before-quit', () => {
  app.isQuitting = true;
  try { if (tray) { tray.destroy(); tray = null; } } catch (e) { /* ignore */ }
});

app.on('window-all-closed', () => {
  try { if (backendChild) backendChild.kill(); } catch (e) { /* ignore */ }
  app.quit();
});

app.on('before-quit', () => {
  try { if (backendChild) backendChild.kill(); } catch (e) { /* ignore */ }
});

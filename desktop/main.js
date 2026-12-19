// Electron 桌面外壳：
// - 启动/复用本地 FastAPI 后端，主窗口加载现有采集器 Web UI
// - 用多个 WebContentsView 实现多标签内嵌浏览器（原生 Chromium 渲染，不走投屏）
// - 每个标签写入唯一标记（window.name / window.__wbTabKey），Python 后端 Playwright 经 CDP 按标记接入当前标签
// - 选点模式下截获方向键 / Enter / Esc 转交 UI，实现桌面模式的键盘导航
const { app, BrowserWindow, WebContentsView, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BACKEND_PORT = Number(process.env.WB_BACKEND_PORT || 8000);
const CDP_PORT = Number(process.env.WB_CDP_PORT || 9223);
const UI_URL = `http://127.0.0.1:${BACKEND_PORT}`;
const TARGET_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36';
const TARGET_PLACEHOLDER = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><title>新标签页</title>'
  + '<body style="margin:0;background:#0c1310;color:#7f988b;font:13px/1.6 system-ui,sans-serif;'
  + 'display:flex;align-items:center;justify-content:center;text-align:center">'
  + '<div>内嵌 Chromium 已就绪<br><span style="opacity:.7">在左侧地址栏输入网址，或从流程「运行到选中」开始浏览</span></div></body>'
);

app.setPath('userData', path.join(__dirname, '.user-data'));
app.commandLine.appendSwitch('remote-debugging-port', String(CDP_PORT));
app.commandLine.appendSwitch('remote-allow-origins', '*');

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let mainWin = null;
let backendChild = null;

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

function fetchHealth(timeoutMs = 1000) {
  return new Promise((resolve) => {
    const req = http.get(UI_URL + '/api/health', { timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data).ok === true); } catch (e) { resolve(false); }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function ensureBackend() {
  if (await fetchHealth(800)) return;
  const venvPy = path.join(ROOT, '.venv', 'Scripts', 'python.exe');
  const py = process.env.WB_PYTHON || (fs.existsSync(venvPy) ? venvPy : 'python');
  let logStream = null;
  try { logStream = fs.createWriteStream(path.join(__dirname, '.backend.log'), { flags: 'a' }); } catch (e) { /* ignore */ }
  backendChild = spawn(py, ['run.py', '--port', String(BACKEND_PORT)], {
    cwd: ROOT,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (logStream) {
    backendChild.stdout.on('data', (d) => logStream.write(d));
    backendChild.stderr.on('data', (d) => logStream.write(d));
  }
  backendChild.on('exit', () => { backendChild = null; });
  for (let i = 0; i < 90; i++) {
    if (await fetchHealth(500)) return;
    await sleep(500);
  }
  throw new Error('后端服务启动超时：' + UI_URL);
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

function applyBounds() {
  const t = activeTab();
  if (!t || !lastBounds || !mainWin || mainWin.isDestroyed()) return;
  const [cw, ch] = mainWin.getContentSize();
  const x = Math.max(0, Math.min(cw, Math.round(lastBounds.x || 0)));
  const y = Math.max(0, Math.min(ch, Math.round(lastBounds.y || 0)));
  const width = Math.max(1, Math.min(cw - x, Math.round(lastBounds.width || 1)));
  const height = Math.max(1, Math.min(ch - y, Math.round(lastBounds.height || 1)));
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

function detachAllViews() {
  if (!mainWin || mainWin.isDestroyed()) return;
  attachedTabId = null;
  for (const t of tabs) {
    try { mainWin.contentView.removeChildView(t.view); } catch (e) { /* ignore */ }
  }
}

function showActiveView() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (viewHold > 0) { detachAllViews(); return; }
  const t = activeTab();
  if (!t) return;
  // 先全部移除再挂当前标签，保证原生视图始终在最上层
  detachAllViews();
  try { mainWin.contentView.addChildView(t.view); } catch (e) { /* ignore */ }
  attachedTabId = t.id;
  applyBounds();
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
    try { mainWin.contentView.removeChildView(tab.view); } catch (e) { /* ignore */ }
  }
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
    title: '网店数据采集器 · 桌面原型（内嵌 Chromium）',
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
  // 外壳页面整页导航/刷新（非 hash 路由）时先收起原生视图，避免遮住新页面
  mainWin.webContents.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace && viewVisible) {
      detachAllViews();
      viewVisible = false;
    }
  });
  mainWin.loadURL(UI_URL + '/#/tasks');
  mainWin.on('closed', () => {
    mainWin = null;
    viewVisible = false;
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
    lastBounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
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
    detachAllViews();
    viewVisible = false;
  });

  // 弹窗/遮罩打开期间临时收起原生视图（可嵌套多个弹窗），全部关闭后恢复
  ipcMain.on('wb:hold-view', (_e, on) => {
    viewHold = Math.max(0, viewHold + (on ? 1 : -1));
    if (!mainWin || mainWin.isDestroyed()) return;
    if (viewHold > 0) {
      detachAllViews();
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
}

app.on('second-instance', () => {
  if (mainWin) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.focus();
  }
});

app.whenReady().then(async () => {
  registerIpc();
  try {
    await ensureBackend();
  } catch (e) {
    console.error(e);
    app.quit();
    return;
  }
  createWindow();
});

app.on('window-all-closed', () => {
  try { if (backendChild) backendChild.kill(); } catch (e) { /* ignore */ }
  app.quit();
});

app.on('before-quit', () => {
  try { if (backendChild) backendChild.kill(); } catch (e) { /* ignore */ }
});

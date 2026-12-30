// 桌面外壳桥接：仅暴露有限能力给编辑器页面
const { contextBridge, ipcRenderer } = require('electron');

function argValue(name, fallback) {
  const prefix = '--' + name + '=';
  const hit = (process.argv || []).find((a) => String(a).startsWith(prefix));
  return hit ? String(hit).slice(prefix.length) : fallback;
}

function sub(channel, cb) {
  const fn = (_e, data) => { try { cb(data); } catch (err) { /* ignore */ } };
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

const desktop = {
  enabled: true,
  backendUrl: argValue('wb-backend-url', 'http://127.0.0.1:8000'),
  cdpUrl: argValue('wb-cdp-url', 'http://127.0.0.1:9223'),
  ensureView: () => ipcRenderer.invoke('wb:ensure-view'),
  setBounds: (rect) => ipcRenderer.send('wb:set-bounds', rect),
  showView: () => ipcRenderer.send('wb:show-view'),
  hideView: () => ipcRenderer.send('wb:hide-view'),
  // 弹窗/遮罩打开期间临时盖住原生视图（原生视图总是悬浮在 DOM 之上，不处理会遮挡弹窗）
  holdView: (on) => ipcRenderer.send('wb:hold-view', !!on),
  goto: (url) => ipcRenderer.invoke('wb:goto', url),
  back: () => ipcRenderer.invoke('wb:back'),
  reload: () => ipcRenderer.invoke('wb:reload'),
  onNav: (cb) => sub('wb:nav', cb),
  // ---- 多标签内嵌视图 ----
  tabs: () => ipcRenderer.invoke('wb:tabs-list'),
  viewState: () => ipcRenderer.invoke('wb:view-state'),
  newTab: (url) => ipcRenderer.invoke('wb:tab-new', url || ''),
  activateTab: (id) => ipcRenderer.invoke('wb:tab-activate', id),
  closeTab: (id) => ipcRenderer.invoke('wb:tab-close', id),
  onTabs: (cb) => sub('wb:tabs', cb),
  // ---- 选点模式键盘导航（页面内截获方向键 / Enter / Esc 转交 UI）----
  setPickKeys: (on) => ipcRenderer.send('wb:set-pick-keys', !!on),
  onPickKey: (cb) => sub('wb:pick-key', cb),
  // ---- 桌面偏好 / 系统通知 ----
  getPrefs: () => ipcRenderer.invoke('wb:get-prefs'),
  setPref: (patch) => ipcRenderer.invoke('wb:set-pref', patch || {}),
  notify: (payload) => ipcRenderer.invoke('wb:notify', payload || {}),
};

contextBridge.exposeInMainWorld('wbDesktop', desktop);

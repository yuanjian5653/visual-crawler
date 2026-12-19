// 流程编辑器：嵌套块画布 + 属性面板 + 实时投屏选点 + 启发式自动识别 + 调试
import { api, el, ic, toast, openModal, uid } from '../lib/ui.js?v=20261219i';
import { Screencast } from '../components/screencast.js?v=20261219i';
import { DesktopPreview } from '../components/desktop_preview.js?v=20261219i';
import { NODE_META, NODE_ORDER, LOOP_TYPES, renderFlow, nodeSummary } from '../components/flow_canvas.js?v=20261219i';

export const fullscreen = true;

const FORMAT_LABELS = {
  trim: '去首尾空白', collapse_space: '合并空白', replace: '文本替换', regex: '正则替换',
  prefix: '加前缀', suffix: '加后缀', html_decode: 'HTML 解码',
};
const SELECTOR_TYPES = [['css', 'CSS'], ['xpath', 'XPath']];
function isDesktopMode() { return !!(typeof window !== 'undefined' && window.wbDesktop && window.wbDesktop.enabled); }
const LOOP_WITHIN_OPTIONS = [
  ['loop_item', '循环项内（loop_item）'],
  ['loop_outer', '外层循环项内（loop_outer）'],
  ['loop_outer2', '更外层循环项内（loop_outer2）'],
];

export async function render(app, { taskId }) {
  // ---------------- 状态 ----------------
  let task = null;
  let sessionId = null;
  let sc = null;
  let selectedId = null;
  let runningId = null;
  let failedId = null;
  let dirty = false;
  let debugRunning = false;
  let pickReq = null;
  let mode = 'browse';
  let dbgTab = 'logs';
  let dbgTable = 'main';
  let logs = [];
  let previewRows = [];
  let previewSubs = {};
  let loginActive = false;
  let loginNodeId = null;
  let navUrl = '';
  let pickMenuEl = null;
  let hoverInfo = null;
  let previewReqSeq = 0;
  let previewTimer = null;
  let destroyed = false;
  let sessionOpening = false;
  let wsLost = false;
  let recoverTimer = null;
  let recoverAttempts = 0;
  let lastConnToastAt = 0;
  let lastPreviewBody = null;
  let lastPreviewInPage = false;
  let scrollPreviewTimer = null;
  let lastWheelAt = 0;
  let desktopNavUnsub = null;
  let desktopTabsUnsub = null;
  let desktopKeyUnsub = null;
  let desktopTabs = { tabs: [], activeId: '', activeKey: '' };
  let activeTabId = '';
  let activeTabKey = '';
  // 撤销 / 重做：保存 flow + settings 的 JSON 快照栈（最多 100 步）
  let histStack = [];
  let histIndex = -1;
  let histLastKey = '';
  let histLastAt = 0;
  let histSeq = 0;

  try {
    task = await api('GET', '/api/tasks/' + taskId);
  } catch (e) {
    app.appendChild(el('div', { class: 'page' }, el('div', { class: 'card card-pad' }, '任务不存在或加载失败：' + e.message)));
    return { destroy() {} };
  }

  // ---------------- 骨架 ----------------
  function flow() { return task.flow; }
  function settings() { return task.settings; }
  function isHeaded() { return isDesktopMode() ? true : !(task.settings && task.settings.headless); }

  const nameInput = el('input', { class: 'task-name', value: task.name, title: '任务名称（点击修改）', 'aria-label': '任务名称' });
  nameInput.addEventListener('input', () => { task.name = nameInput.value; markDirty(); });
  const dirtyTag = el('span', { class: 'ed-dirty hidden' }, '未保存');
  const btnUndo = el('button', { class: 'btn small ghost icon-btn', title: '撤销（Ctrl+Z）', 'aria-label': '撤销', disabled: true, onclick: () => doUndo() }, ic('undo'));
  const btnRedo = el('button', { class: 'btn small ghost icon-btn', title: '重做（Ctrl+Shift+Z / Ctrl+Y）', 'aria-label': '重做', disabled: true, onclick: () => doRedo() }, ic('redo'));
  const btnSave = el('button', { class: 'btn small primary', onclick: save, title: '保存任务（Ctrl+S）' }, ic('save'), '保存');
  const btnAuto = el('button', { class: 'btn small', onclick: autodetect, title: '启发式识别页面列表 / 翻页 / 字段并生成流程' }, ic('sparkles'), '自动识别');
  const btnTest = el('button', { class: 'btn small', onclick: () => debugRun('node'), title: '只执行当前选中的节点（基于当前页面状态）' }, ic('playCircle'), '测试选中');
  const btnRunTo = el('button', { class: 'btn small', onclick: () => debugRun('to_node'), title: '从流程开头执行，直到当前选中节点结束' }, ic('step'), '运行到选中');
  const btnRun = el('button', { class: 'btn small live', onclick: runTask, title: '保存并正式运行任务', 'aria-label': '运行任务' }, ic('play'), '运行');
  const btnDom = el('button', { class: 'btn small ghost', onclick: showDom, title: '查看当前页面 HTML 快照' }, ic('code'), 'DOM');
  const btnSettings = el('button', { class: 'btn small ghost', onclick: openSettings, title: '运行设置：请求间隔 / 节点重试 / 跨运行去重', 'aria-label': '运行设置' }, ic('edit'), '设置');
  const headedChk = el('input', { type: 'checkbox' });
  headedChk.checked = isDesktopMode() || !settings().headless;
  if (isDesktopMode()) headedChk.disabled = true;
  headedChk.addEventListener('change', () => toggleHeaded(headedChk.checked));
  const sessionTag = el('span', { class: 'badge small' });
  const toolbar = el('div', { class: 'ed-toolbar' },
    el('a', { class: 'btn small ghost icon-btn', href: '#/tasks', title: '返回任务列表', 'aria-label': '返回任务列表' }, ic('arrowLeft')),
    el('div', { class: 'ed-title' }, nameInput, dirtyTag),
    el('span', { class: 'spacer' }),
    el('span', { class: 'ed-toolgroup hist-group', role: 'group', 'aria-label': '撤销重做' }, btnUndo, btnRedo),
    btnSave, btnAuto,
    el('span', { class: 'ed-toolgroup' }, btnTest, btnRunTo),
    btnRun, btnSettings, btnDom,
    el('label', {
      class: 'switch',
      title: isDesktopMode()
        ? '桌面原型：内嵌 Chromium 视图直接渲染页面，无需切换有头/无头'
        : '有头：打开真实浏览器窗口（默认关闭，所有操作可在页面内投屏中完成）',
    }, headedChk, el('span', { class: 'switch-track' }), el('span', { class: 'switch-label' }, isDesktopMode() ? '内嵌' : '有头')),
    sessionTag,
  );
  const onKeySave = (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); save(); }
  };
  // 选点键盘导航：↑父级 ↓子级 ←→兄弟 Enter确认 Esc取消
  // 桌面模式内嵌页面持有焦点时由 Electron 截获按键后转到同一处理函数；
  // 页内选点脚本也会把方向键/Enter 作为 inpage_key 事件回传（两条路径用时间去重）
  let lastPickKeyAt = 0;
  let lastPickKeyName = '';
  function handlePickKey(key) {
    if (mode !== 'pick' || !sc) return;
    const now = Date.now();
    if (key === lastPickKeyName && now - lastPickKeyAt < 150) return;
    lastPickKeyAt = now;
    lastPickKeyName = key;
    if (key === 'Escape') { exitPick(); return; }
    if (key === 'Enter') { confirmPick(); return; }
    const dir = { ArrowUp: 'parent', ArrowDown: 'child', ArrowLeft: 'prev', ArrowRight: 'next' }[key];
    if (dir) navPick(dir);
  }
  const onKeyPick = (e) => {
    if (mode !== 'pick' || !sc) return;
    const tg = e.target && e.target.tagName ? e.target.tagName : '';
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tg) || (e.target && e.target.isContentEditable)) return;
    if (!['Escape', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    handlePickKey(e.key);
  };
  document.addEventListener('keydown', onKeySave);
  document.addEventListener('keydown', onKeyPick);
  // Ctrl+Z 撤销 / Ctrl+Shift+Z 或 Ctrl+Y 重做；焦点在文本输入框时保留浏览器原生文本撤销
  const onKeyHistory = (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const key = String(e.key || '').toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    const t = e.target;
    const tag = t && t.tagName ? t.tagName : '';
    const type = (t && t.type ? String(t.type) : '').toLowerCase();
    const typing = tag === 'TEXTAREA' || (tag === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color'].includes(type)) || !!(t && t.isContentEditable);
    if (typing) return;
    e.preventDefault();
    if (key === 'y' || e.shiftKey) doRedo(); else doUndo();
  };
  document.addEventListener('keydown', onKeyHistory);

  // 工具箱
  const toolbox = el('div', { class: 'toolbox' });
  for (const t of NODE_ORDER) {
    const meta = NODE_META[t];
    toolbox.appendChild(el('button', { class: 'tool-btn', title: '添加「' + meta.label + '」（若选中循环节点则加为其子步骤）', onclick: () => addToolNode(t) },
      ic(meta.icon, 'tool-ic tint-' + meta.tint), el('span', null, meta.label)));
  }
  const flowHost = el('div');
  const flowWrap = el('div', { class: 'flow-wrap' }, flowHost);
  const leftCol = el('div', { class: 'ed-col left' },
    el('div', { class: 'panel-head' }, el('span', null, '步骤工具箱'), el('span', { class: 'panel-note' }, '点击添加')),
    toolbox,
    el('div', { class: 'panel-head flow-head' }, el('span', null, '流程'), el('span', { class: 'panel-note' }, '选中 · 拖拽排序')),
    flowWrap,
  );

  // 投屏
  const urlInput = el('input', { class: 'url', placeholder: 'https://...', value: '', spellcheck: 'false', 'aria-label': '当前网址' });
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doGoto(); });
  const btnBack = el('button', { class: 'sc-ibtn', title: '后退', 'aria-label': '后退', onclick: () => doBack() }, ic('arrowLeft'));
  const btnReload = el('button', { class: 'sc-ibtn', title: '刷新页面', 'aria-label': '刷新页面', onclick: () => doReload() }, ic('refresh'));
  const btnGo = el('button', { class: 'sc-go', onclick: doGoto }, '前往');
  const btnModeBrowse = el('button', { class: 'sc-seg-btn', onclick: () => manualMode('browse'), title: '浏览模式：直接操作画面' }, ic('cursor'), '浏览');
  const btnModePick = el('button', { class: 'sc-seg-btn pick', onclick: () => manualMode('pick'), title: '选点模式：点击画面元素并选择操作' }, ic('target'), '选点');
  const btnPreviewFocus = el('button', {
    class: 'sc-ibtn sc-focus-btn', type: 'button', title: '放大浏览界面（隐藏左右侧栏与调试面板，再点还原）',
    'aria-label': '放大浏览界面', 'aria-pressed': 'false', onclick: () => togglePreviewFocus(),
  }, ic('maximize'));
  const scBar = el('div', { class: 'sc-bar' }, btnBack, btnReload, urlInput, btnGo, el('span', { class: 'sc-seg' }, btnModeBrowse, btnModePick), btnPreviewFocus);

  const loginText = el('span', { class: 'login-text' }, '');
  const btnLoginDone = el('button', { class: 'btn small primary', onclick: saveLogin }, '已完成登录');
  const loginBanner = el('div', { class: 'sc-banner hidden' }, ic('key'), loginText, btnLoginDone);

  // 桌面模式：内嵌浏览器标签栏（仅 Electron 外壳显示）
  const tabBar = el('div', { class: 'dtabs hidden', role: 'tablist', 'aria-label': '内嵌浏览器标签页' });

  const scHost = el('div', { class: 'sc-stage-wrap' }, el('div', { class: 'sc-placeholder' }, el('div', { class: 'ph-title' }, '正在启动浏览器会话…')));
  const scTip = el('div', { class: 'sc-tip' }, el('span', { class: 'mode-dot' }), el('span', { class: 'tip-text' }, ''));
  const scTipText = scTip.querySelector('.tip-text');
  const scCol = el('div', { class: 'ed-col sc-col' }, tabBar, scBar, loginBanner, scHost, scTip);

  // 属性面板
  const propsHost = el('div', { class: 'props' });
  const propNodeTag = el('span', { class: 'panel-note' });
  const rightCol = el('div', { class: 'ed-col right' },
    el('div', { class: 'panel-head' }, el('span', null, '属性'), propNodeTag),
    propsHost,
  );

  const edBody = el('div', { class: 'ed-body' }, leftCol, scCol, rightCol);

  // 调试抽屉
  const dbgLogsBtn = el('button', { class: 'active', onclick: () => { dbgTab = 'logs'; renderDbg(); } }, ic('terminal'), '日志');
  const dbgDataBtn = el('button', { onclick: () => { dbgTab = 'data'; renderDbg(); } }, ic('table'), '数据预览');
  const dbgStats = el('span', { class: 'dbg-stats muted small' });
  const dbgToggle = el('button', { class: 'btn tiny ghost icon-btn dbg-collapse', title: '收起 / 展开调试面板', 'aria-label': '收起或展开调试面板', onclick: () => { debugDrawer.classList.toggle('collapsed'); } }, ic('chevronDown'));
  const dbgBody = el('div', { class: 'dbg-body' });
  const debugDrawer = el('div', { class: 'ed-debug' },
    el('div', { class: 'dbg-head' },
      el('div', { class: 'dbg-tabs' }, dbgLogsBtn, dbgDataBtn), dbgStats, dbgToggle),
    dbgBody,
  );

  const root = el('div', { class: 'editor' }, toolbar, edBody, debugDrawer);
  app.appendChild(root);

  // ---------------- 初始化 ----------------
  resetHistory();
  renderFlowOnly();
  renderProps();
  renderDbg();
  updateSessionTag();
  ensureSession();

  return { destroy() {
    destroyed = true;
    clearTimeout(recoverTimer);
    document.removeEventListener('keydown', onKeySave);
    document.removeEventListener('keydown', onKeyPick);
    document.removeEventListener('keydown', onKeyHistory);
    clearTimeout(previewTimer);
    clearTimeout(scrollPreviewTimer);
    if (desktopNavUnsub) { try { desktopNavUnsub(); } catch (e) { /* ignore */ } desktopNavUnsub = null; }
    if (desktopTabsUnsub) { try { desktopTabsUnsub(); } catch (e) { /* ignore */ } desktopTabsUnsub = null; }
    if (desktopKeyUnsub) { try { desktopKeyUnsub(); } catch (e) { /* ignore */ } desktopKeyUnsub = null; }
    if (isDesktopMode()) { try { if (window.wbDesktop.setPickKeys) window.wbDesktop.setPickKeys(false); } catch (e) { /* ignore */ } }
    if (sc) sc.destroy();
    if (sessionId) { try { fetch(`/api/editor/${sessionId}/close`, { method: 'POST', keepalive: true }); } catch (e) { /* ignore */ } }
  } };

  // ================= 基础 =================
  function flowNode(id) {
    let found = null;
    (function walk(list) {
      for (const n of list || []) { if (n.id === id) { found = n; return true; } if (n.children && walk(n.children)) return true; }
      return false;
    })(flow().flow);
    return found;
  }
  function locate(id) {
    let res = null;
    (function walk(list, parent) {
      for (let i = 0; i < (list || []).length; i++) {
        const n = list[i];
        if (n.id === id) { res = { node: n, list, index: i, parent }; return true; }
        if (n.children && walk(n.children, n)) return true;
      }
      return false;
    })(flow().flow, null);
    return res;
  }
  function enclosingLoop(id) {
    let res = null;
    (function walk(list, loop) {
      for (const n of list || []) {
        if (n.id === id) { res = loop; return true; }
        if (n.children && walk(n.children, LOOP_TYPES.includes(n.type) ? n : loop)) return true;
      }
      return false;
    })(flow().flow, null);
    return res;
  }
  // 返回包含 id 的所有循环祖先，由内到外：[最内层, 外层, 更外层…]
  function outerLoops(id) {
    const chain = [];
    (function walk(list, loops) {
      for (const n of list || []) {
        if (n.id === id) { chain.push(...loops); return true; }
        if (n.children && walk(n.children, LOOP_TYPES.includes(n.type) ? [...loops, n] : loops)) return true;
      }
      return false;
    })(flow().flow, []);
    return chain.reverse();
  }
  // 给定节点与查找范围，返回该范围对应的循环项选择器（用于选点相对选择器与选择器预览）
  function loopRootFor(nodeId, within) {
    const idx = within === 'loop_item' ? 0 : within === 'loop_outer' ? 1 : within === 'loop_outer2' ? 2 : -1;
    if (idx < 0) return '';
    const loop = outerLoops(nodeId)[idx];
    return loop && loop.items ? loop.items.selector || '' : '';
  }
  function loopNodeFor(nodeId, within) {
    const idx = within === 'loop_item' ? 0 : within === 'loop_outer' ? 1 : within === 'loop_outer2' ? 2 : -1;
    if (idx < 0) return null;
    return outerLoops(nodeId)[idx] || null;
  }
  // iframe 路径：目标自身有 frames 用它；在循环项/重复项内取值的字段，继承所在循环 items / repeat 的 frames
  function parseFramesInput(v) {
    return String(v || '').split(/[;；]/).map(x => x.trim()).filter(Boolean);
  }
  function resolveTargetFrames(ownerId, target, ownerNode) {
    if (!target) return [];
    if (Array.isArray(target.frames) && target.frames.length) return target.frames.slice();
    const w = target.within || 'page';
    if (w === 'page') return [];
    if (w === 'repeat_item') return (ownerNode && ownerNode.repeat && Array.isArray(ownerNode.repeat.frames)) ? ownerNode.repeat.frames.slice() : [];
    const loop = ownerId ? loopNodeFor(ownerId, w) : null;
    return (loop && loop.items && Array.isArray(loop.items.frames)) ? loop.items.frames.slice() : [];
  }
  // ================= 撤销 / 重做 =================
  function histSnap() {
    try { return JSON.stringify({ flow: task.flow, settings: task.settings }); } catch (e) { return ''; }
  }
  function resetHistory() {
    histStack = [histSnap()];
    histIndex = 0; histLastKey = ''; histLastAt = 0;
    updateHistoryUi();
  }
  function updateHistoryUi() {
    if (!btnUndo || !btnRedo) return;
    btnUndo.disabled = histIndex <= 0;
    btnRedo.disabled = histIndex >= histStack.length - 1;
    btnUndo.title = histIndex > 0 ? '撤销上一步流程修改（Ctrl+Z）' : '没有可撤销的操作（Ctrl+Z）';
    btnRedo.title = histIndex < histStack.length - 1 ? '重做被撤销的修改（Ctrl+Shift+Z / Ctrl+Y）' : '没有可重做的操作（Ctrl+Shift+Z）';
  }
  /** 修改完成后记录历史；同一输入框连续输入（key 相同且未超时）合并为一步撤销 */
  function commitHistory(key = '', coalesceMs = 0) {
    if (!histStack.length) return;
    const snap = histSnap();
    if (!snap || snap === histStack[histIndex]) return;
    const now = Date.now();
    const merge = !!key && coalesceMs > 0 && key === histLastKey && (now - histLastAt) < coalesceMs && histIndex >= 0;
    if (merge) {
      // 连续输入合并到当前步；若输入框原生撤销把内容改回上一步（例如 Ctrl+Z），直接退回上一步而不是留下重复快照
      if (histIndex > 0 && histStack[histIndex - 1] === snap) {
        histStack.pop();
        histIndex -= 1;
        histLastKey = '';
        updateHistoryUi();
        return;
      }
      histStack[histIndex] = snap;
    } else {
      histStack = histStack.slice(0, histIndex + 1);
      histStack.push(snap);
      if (histStack.length > 100) histStack.shift();
      histIndex = histStack.length - 1;
    }
    histLastKey = key; histLastAt = now;
    updateHistoryUi();
  }
  function restoreHistory(idx) {
    const snap = histStack[idx];
    if (!snap) return;
    let obj;
    try { obj = JSON.parse(snap); } catch (e) { return; }
    task.flow = obj.flow || { version: 1, flow: [] };
    task.settings = obj.settings || {};
    histIndex = idx; histLastKey = ''; histLastAt = 0;
    if (selectedId && !flowNode(selectedId)) selectedId = null;
    dirty = true; dirtyTag.classList.remove('hidden');
    renderFlowOnly(); renderProps(); updateHistoryUi();
    clearPreviewOverlay();
    autoPreviewNode();
  }
  function doUndo() {
    if (histIndex <= 0) { toast('没有可撤销的操作'); return; }
    restoreHistory(histIndex - 1);
    toast('已撤销', 'ok', 1100);
  }
  function doRedo() {
    if (histIndex >= histStack.length - 1) { toast('没有可重做的操作'); return; }
    restoreHistory(histIndex + 1);
    toast('已重做', 'ok', 1100);
  }

  function markDirty() { dirty = true; dirtyTag.classList.remove('hidden'); }
  function clearDirty() { dirty = false; dirtyTag.classList.add('hidden'); }
  function updateSessionTag() {
    const s = task.session;
    sessionTag.innerHTML = '';
    sessionTag.appendChild(ic('key'));
    sessionTag.appendChild(document.createTextNode(s ? `会话：${s.summary || '已保存'}` : '未保存登录会话'));
    sessionTag.className = 'badge small' + (s ? ' ok' : '');
    sessionTag.title = s ? '已保存登录会话，正式运行时自动携带' : '还没有保存登录会话';
  }
  function setTip(text, isPick) {
    scTipText.textContent = text;
    scTip.classList.toggle('pick', !!isPick);
  }
  function updateModeUi() {
    btnModeBrowse.classList.toggle('active', mode === 'browse');
    btnModePick.classList.toggle('active', mode === 'pick');
    if (sc) sc.setMode(mode);
    if (mode === 'browse' && !pickReq) {
      setTip('浏览模式：可以直接在画面上点击 / 输入 / 滚动；切到「选点」可点选页面元素并配置提取', false);
    }
  }

  // 放大浏览界面：隐藏左右侧栏与调试抽屉，让内嵌浏览器占满窗口，再点还原
  function togglePreviewFocus(force) {
    const on = typeof force === 'boolean' ? force : !root.classList.contains('preview-focus');
    root.classList.toggle('preview-focus', on);
    btnPreviewFocus.innerHTML = '';
    btnPreviewFocus.appendChild(ic(on ? 'minimize' : 'maximize'));
    btnPreviewFocus.title = on ? '还原布局（显示左右侧栏与调试面板）' : '放大浏览界面（隐藏左右侧栏与调试面板，再点还原）';
    btnPreviewFocus.setAttribute('aria-pressed', on ? 'true' : 'false');
    btnPreviewFocus.classList.toggle('active', on);
    const refresh = () => { if (sc && typeof sc.syncBounds === 'function') sc.syncBounds(); };
    requestAnimationFrame(refresh);
    setTimeout(refresh, 240);
  }

  // ================= 会话 =================
  function apiTimeout(method, path, body, ms = 45000) {
    return Promise.race([
      api(method, path, body),
      new Promise((_, reject) => setTimeout(() => reject(new Error('请求超时（' + Math.round(ms / 1000) + ' 秒）')), ms)),
    ]);
  }

  async function ensureSession() {
    if (destroyed || sessionOpening) return;
    sessionOpening = true;
    clearTimeout(recoverTimer); recoverTimer = null;
    try {
      if (isDesktopMode()) {
        scHost.innerHTML = '';
        scHost.appendChild(el('div', { class: 'sc-placeholder' },
          el('span', { class: 'dm-spinner' }), el('span', null, '正在准备内嵌 Chromium 视图…')));
        const info = await window.wbDesktop.ensureView();
        let snap = null;
        try { snap = await window.wbDesktop.tabs(); } catch (e) { snap = null; }
        const activeKey = (info && info.activeKey) || (snap && snap.activeKey) || '';
        const res = await apiTimeout('POST', '/api/editor/open', {
          task_id: taskId,
          attach_cdp: (info && info.cdpUrl) || window.wbDesktop.cdpUrl,
          attach_exclude: window.wbDesktop.backendUrl,
          attach_tab: activeKey,
        }, 30000);
        if (destroyed) return;
        sessionId = res.session_id;
        if (sc) { try { sc.destroy(); } catch (e) { /* ignore */ } sc = null; }
        scHost.innerHTML = '';
        wsLost = false; recoverAttempts = 0;
        sc = new DesktopPreview(scHost, {
          onPreview: (r) => {
            if (r && r.ok === false && r.error) setTip(r.error, true);
          },
        });
        sc.connectEditorWs(sessionId, onWsEvent);
        activeTabId = (snap && snap.activeId) || (info && info.activeId) || '';
        activeTabKey = activeKey;
        if (snap) desktopTabs = snap;
        renderTabs();
        if (desktopNavUnsub) { try { desktopNavUnsub(); } catch (e) { /* ignore */ } desktopNavUnsub = null; }
        desktopNavUnsub = window.wbDesktop.onNav((nav) => onDesktopNav(nav));
        if (desktopTabsUnsub) { try { desktopTabsUnsub(); } catch (e) { /* ignore */ } desktopTabsUnsub = null; }
        desktopTabsUnsub = window.wbDesktop.onTabs((s) => onDesktopTabs(s));
        if (desktopKeyUnsub) { try { desktopKeyUnsub(); } catch (e) { /* ignore */ } desktopKeyUnsub = null; }
        desktopKeyUnsub = window.wbDesktop.onPickKey((key) => handlePickKey(key));
        // 订阅后主动拉一次最新标签状态，避免打开会话期间错过的标题/URL 更新
        window.wbDesktop.tabs().then((s) => { if (!destroyed && s) onDesktopTabs(s); }).catch(() => {});
        mode = 'browse';
        updateModeUi();
        const u0 = (res && res.url) || '';
        if (u0 && !u0.startsWith('data:')) { navUrl = u0; if (document.activeElement !== urlInput) urlInput.value = u0; }
        return;
      }
      scHost.innerHTML = '';
      scHost.appendChild(el('div', { class: 'sc-placeholder' },
        el('span', { class: 'dm-spinner' }), el('span', null, '正在启动浏览器预览…')));
      const res = await apiTimeout('POST', '/api/editor/open', { task_id: taskId }, 45000);
      if (destroyed) return;
      sessionId = res.session_id;
      if (sc) { try { sc.destroy(); } catch (e) { /* ignore */ } sc = null; }
      scHost.innerHTML = '';
      wsLost = false; recoverAttempts = 0;
      sc = new Screencast(scHost, {
        wsUrl: `ws://${location.host}/ws/editor/${sessionId}`,
        w: res.viewport.w, h: res.viewport.h, interactive: true,
        onEvent: onWsEvent,
        onHover: (info) => {
          hoverInfo = info || null;
          if (info) pickTip(info);
        },
        onOpen: onPreviewOpen,
        onClose: onPreviewLost,
        onScroll: () => handleCanvasScroll(),
      });
      sc.canvas.addEventListener('click', onCanvasClick);
      await Promise.race([
        sc.ready,
        new Promise((_, rej) => setTimeout(() => rej(new Error('投屏连接超时')), 15000)),
      ]);
      if (destroyed) return;
      mode = 'browse';
      updateModeUi();
    } catch (e) {
      if (destroyed) return;
      scHost.innerHTML = '';
      scHost.appendChild(el('div', { class: 'sc-placeholder' },
        ic('alert', 'pe-ic'),
        el('div', null, '浏览器预览启动失败：' + e.message),
        el('button', { class: 'btn small', style: { marginTop: '10px' }, onclick: () => { if (!sessionOpening) ensureSession(); } }, '重试连接')));
      toast('浏览器预览启动失败：' + e.message, 'err', 5000);
    } finally {
      sessionOpening = false;
    }
  }

  function onPreviewOpen() {
    wsLost = false; recoverAttempts = 0;
    if (sc) sc.hideConn();
    if (mode === 'pick' && sessionId) {
      api('POST', `/api/editor/${sessionId}/mode`, { mode: 'pick' }).catch(() => {});
      if (isHeaded()) setInpagePick(true, (pickReq && pickReq.rootSelector) || '');
    }
  }

  function onPreviewLost() {
    if (destroyed) return;
    wsLost = true;
    if (sc) sc.showConn('预览连接已断开，正在重连…');
    const now = Date.now();
    if (now - lastConnToastAt > 4000) {
      lastConnToastAt = now;
      toast('浏览器预览连接已断开，正在自动重连…', 'err', 4000);
    }
    scheduleRecover(900);
  }

  function scheduleRecover(delay) {
    if (destroyed) return;
    clearTimeout(recoverTimer);
    recoverTimer = setTimeout(recoverNow, delay == null ? Math.min(4000, 1000 + recoverAttempts * 600) : delay);
  }

  async function recoverNow() {
    if (destroyed || sessionOpening) return;
    recoverAttempts++;
    if (!wsLost && sc && sc.connected) return;
    if (sessionId) {
      try {
        const info = await apiTimeout('GET', `/api/editor/${sessionId}/alive`, undefined, 6000);
        if (destroyed) return;
        if (info && info.exists) {
          if (sc) { sc.showConn('正在重新连接预览…'); sc.reconnect(); scheduleRecover(2500); }
          return;
        }
        // 会话已不存在（服务重启/被清理）：重建会话
        sessionId = '';
        await ensureSession();
        return;
      } catch (e) {
        // 网络暂时不通：稍后继续重试
      }
    } else {
      await ensureSession();
      return;
    }
    if (sc) sc.showConn(recoverAttempts > 3 ? `无法连接服务，正在重试（第 ${recoverAttempts} 次）…` : '预览连接已断开，正在重连…');
    scheduleRecover();
  }

  function onWsEvent(msg) {
    if (!msg || !msg.t) return;
    switch (msg.t) {
      case 'hello':
        if (msg.url && !navUrl) { navUrl = msg.url; urlInput.value = navUrl; }
        if (msg.headed !== undefined) {
          headedChk.checked = !!msg.headed;
          if (task && task.settings) task.settings.headless = !msg.headed;
        }
        if (msg.mode && msg.mode !== mode) { mode = msg.mode; updateModeUi(); }
        break;
      case 'nav': {
        const prevUrl = navUrl;
        navUrl = msg.url || '';
        if (document.activeElement !== urlInput) urlInput.value = navUrl;
        if (msg.headed !== undefined) {
          headedChk.checked = !!msg.headed;
          if (task && task.settings) task.settings.headless = !msg.headed;
        }
        // 注意：不从周期性 nav 事件同步 mode，避免旧 nav 把刚切到的选点模式冲掉（模式以显式 mode 事件为准）
        // 页面跳转后旧的选择器预览/悬停元素已失效
        if (navUrl && prevUrl !== navUrl) {
          clearPreviewOverlay();
          hoverInfo = null;
          if (sc && mode === 'pick') sc.clearHighlight();
        }
        break;
      }
      case 'mode':
        mode = msg.mode; updateModeUi();
        break;
      case 'node': onNodeEvent(msg); break;
      case 'inpage_pick':
        if (msg.info) handlePickedInfo(msg.info);
        break;
      case 'inpage_hover':
        // 桌面内嵌/有头模式：页面里悬停元素变化（后端探测后回传），用于更新提示与键盘导航起点
        if (msg.info && mode === 'pick' && sc) { hoverInfo = msg.info; pickTip(msg.info); }
        break;
      case 'inpage_key':
        handlePickKey(msg.key || '');
        break;
      case 'inpage_cancel':
        if (mode === 'pick') exitPick();
        break;
      case 'log':
        logs.push({ level: msg.level || 'info', message: msg.message || '', node_id: msg.node_id || '' });
        if (logs.length > 500) logs.splice(0, logs.length - 500);
        if (dbgTab === 'logs') renderDbg();
        break;
      case 'data':
        if (msg.data) {
          previewRows.push({ seq: msg.seq, data: msg.data, subtables: msg.subtables || {} });
          for (const [k, rows] of Object.entries(msg.subtables || {})) (previewSubs[k] ||= []).push(...rows);
        }
        dbgStats.textContent = statsText(msg.stats);
        if (dbgTab === 'data') renderDbg();
        break;
      case 'shot':
        logs.push({ level: 'error', message: '失败截图', node_id: msg.node_id || '', shot: msg.data });
        if (dbgTab === 'logs') renderDbg();
        break;
      case 'login_prompt':
        loginActive = !!msg.active; loginNodeId = msg.node_id || null;
        loginBanner.classList.toggle('hidden', !loginActive);
        if (loginActive) loginText.textContent = '请在画面中完成登录（扫码/账号密码），登录成功后点击右侧按钮：';
        break;
      case 'login_saved':
        toast('登录会话已保存：' + (msg.summary || ''), 'ok');
        refreshTaskSession();
        break;
      case 'done': onDebugDone(msg); break;
      default: break;
    }
  }

  async function refreshTaskSession() {
    try {
      const t = await api('GET', '/api/tasks/' + taskId);
      task.session = t.session;
      updateSessionTag();
      if (sessionId) renderProps();
    } catch (e) { /* ignore */ }
  }

  function statsText(stats) {
    if (!stats) return '';
    const subs = Object.entries(stats.subtables || {}).map(([k, v]) => `${k} ${v} 行`).join('、');
    return `主表 ${stats.rows || 0} 行` + (subs ? ` · 子表 ${subs}` : '') + (stats.pages ? ` · 页数 ${stats.pages}` : '');
  }

  // ================= 工具栏动作 =================
  async function doBack() {
    if (isDesktopMode()) {
      try { await window.wbDesktop.back(); } catch (e) { toast(e.message || '后退失败', 'err'); }
      return;
    }
    if (!sessionId) return;
    api('POST', `/api/editor/${sessionId}/back`).catch(e => toast(e.message, 'err'));
  }

  async function doReload() {
    if (isDesktopMode()) {
      try { await window.wbDesktop.reload(); } catch (e) { toast(e.message || '刷新失败', 'err'); }
      return;
    }
    if (!sessionId) return;
    api('POST', `/api/editor/${sessionId}/reload`).catch(e => toast(e.message, 'err'));
  }

  async function doGoto() {
    const u = urlInput.value.trim();
    if (!u) return;
    if (isDesktopMode()) {
      try {
        const r = await window.wbDesktop.goto(u);
        if (r && r.error) toast(r.error, 'err');
      } catch (e) { toast(e.message || '打开网址失败', 'err'); }
      return;
    }
    if (!sessionId) return;
    try { await api('POST', `/api/editor/${sessionId}/goto`, { url: u }); } catch (e) { toast(e.message, 'err'); }
  }

  // Electron 内嵌视图导航事件：即时同步地址栏，页面跳转后清除旧选择器高亮
  function onDesktopNav(nav) {
    if (!nav) return;
    const u = String(nav.url || '');
    const prev = navUrl;
    if (u && !u.startsWith('data:') && !u.startsWith('devtools:')) {
      navUrl = u;
      if (document.activeElement !== urlInput) urlInput.value = u;
    }
    if (prev && navUrl && prev !== navUrl) {
      clearPreviewOverlay();
      hoverInfo = null;
      if (sc && sc.clearHighlight) sc.clearHighlight();
    }
  }

  // ================= 桌面多标签（内嵌浏览器页签） =================
  function tabLabel(t) {
    const title = String(t.title || '').trim();
    if (title) return title.length > 22 ? title.slice(0, 22) + '…' : title;
    const u = String(t.url || '');
    if (!u || u.startsWith('data:')) return '空白标签页';
    try {
      const x = new URL(u);
      return x.host + (x.pathname && x.pathname !== '/' ? x.pathname.slice(0, 14) : '');
    } catch (e) { return u.slice(0, 24); }
  }

  function renderTabs() {
    if (!isDesktopMode()) { tabBar.classList.add('hidden'); return; }
    tabBar.classList.remove('hidden');
    tabBar.innerHTML = '';
    const list = (desktopTabs && desktopTabs.tabs) || [];
    for (const t of list) {
      const active = t.active || t.id === desktopTabs.activeId;
      const item = el('div', {
        class: 'dtab' + (active ? ' active' : ''),
        role: 'tab', 'aria-selected': active ? 'true' : 'false',
        title: t.url || '新标签页',
        onclick: () => { if (!active) window.wbDesktop.activateTab(t.id).catch(() => {}); },
      },
        t.loading ? el('span', { class: 'dtab-spin' }) : null,
        el('span', { class: 'dtab-title' }, tabLabel(t)),
        el('button', {
          class: 'dtab-x', type: 'button', title: '关闭标签页', 'aria-label': '关闭标签页',
          onclick: (e) => { e.stopPropagation(); window.wbDesktop.closeTab(t.id).catch(() => {}); },
        }, '×'),
      );
      tabBar.appendChild(item);
    }
    tabBar.appendChild(el('button', {
      class: 'dtab-add', type: 'button', title: '新建标签页', 'aria-label': '新建标签页',
      onclick: () => { window.wbDesktop.newTab('').catch(() => {}); },
    }, '+'));
  }

  function onDesktopTabs(snap) {
    if (!snap || destroyed) return;
    const prevActive = activeTabId;
    desktopTabs = snap;
    const nextKey = snap.activeKey || '';
    renderTabs();
    if (!snap.activeId) return;
    if (snap.activeId !== prevActive) {
      activeTabId = snap.activeId;
      if (nextKey && nextKey === activeTabKey) return; // 同一标签，仅标题/URL 更新
      activeTabKey = nextKey;
      if (mode === 'pick') exitPick();
      reattachActiveTab();
    } else {
      activeTabId = snap.activeId;
      if (nextKey) activeTabKey = nextKey;
    }
  }

  /** 切到另一个内嵌标签页后，让后端编辑器会话重新接入该页面（选点/预览/调试跟随当前标签） */
  async function reattachActiveTab() {
    if (destroyed || !sessionId || !isDesktopMode()) return;
    const key = activeTabKey || '';
    if (!key) return;
    const sid = sessionId;
    try {
      const r = await api('POST', `/api/editor/${sid}/attach_tab`, {
        cdp_url: window.wbDesktop.cdpUrl, exclude: window.wbDesktop.backendUrl, tab_key: key,
      });
      if (destroyed || sid !== sessionId) return;
      if (activeTabKey && activeTabKey !== key) { reattachActiveTab(); return; } // 切换过快：以最新激活标签为准
      navUrl = (r && r.url && !r.url.startsWith('data:')) ? r.url : '';
      if (document.activeElement !== urlInput) urlInput.value = navUrl;
      hoverInfo = null;
      pickReq = null;
      clearPreviewOverlay();
    } catch (e) {
      if (destroyed || sid !== sessionId) return;
      try {
        const alive = await api('GET', `/api/editor/${sid}/alive`);
        if (!alive || !alive.exists) { sessionId = ''; await ensureSession(); }
      } catch (err) { /* ignore */ }
    }
  }

  async function toggleHeaded(value) {
    if (isDesktopMode()) {
      headedChk.checked = true;
      toast('桌面原型使用内嵌 Chromium 视图，无需切换有头模式', 'ok');
      return;
    }
    if (!sessionId) return;
    try {
      await api('POST', `/api/editor/${sessionId}/headed`, { value });
      task.settings.headless = !value;
      markDirty(); commitHistory('headed', 0);
      toast(value ? '已切换为有头模式' : '已切换为无头模式', 'ok');
    } catch (e) { toast(e.message, 'err'); headedChk.checked = !value; }
  }

  async function showDom() {
    if (!sessionId) return;
    try {
      const d = await api('GET', `/api/editor/${sessionId}/dom`);
      const pre = el('pre', { class: 'dom-pre mono' }, d.html || '');
      const body = el('div', null,
        el('div', { class: 'muted small', style: { marginBottom: '8px' } }, `URL：${d.url} · 标题：${d.title} · 共 ${d.length} 字符（最多展示 200000）`),
        pre,
      );
      openModal('当前页面 DOM 快照', body, [
        { label: '复制 HTML', onClick: () => { navigator.clipboard.writeText(d.html || '').then(() => toast('已复制', 'ok')).catch(() => toast('复制失败', 'err')); } },
        { label: '关闭' },
      ]);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function save() {
    try {
      const saved = await api('PUT', '/api/tasks/' + taskId, { name: task.name.trim() || '未命名任务', description: task.description || '', flow: task.flow, settings: task.settings });
      task = Object.assign(saved, { session: task.session });
      nameInput.value = task.name;
      clearDirty();
      renderFlowOnly();
      renderProps();
      toast('已保存', 'ok');
      return true;
    } catch (e) { toast(e.message, 'err', 4500); return false; }
  }

  // 运行设置：请求间隔 / 随机抖动 / 节点重试 / 跨运行去重（保存在 task.settings，点工具栏「保存」后生效）
  function openSettings() {
    const s = task.settings || (task.settings = {});
    s.dedup = Object.assign({ main: [], across_runs: false }, s.dedup || {});
    if (!Array.isArray(s.dedup.main)) s.dedup.main = [];
    const mkNum = (label, key, min, max, hint) => {
      const inp = el('input', { class: 'input', type: 'number', value: s[key] ?? 0, min: String(min), max: String(max) });
      return { inp, node: el('label', { class: 'field' }, el('span', { class: 'lbl' }, label), inp, hint ? el('div', { class: 'muted small' }, hint) : null) };
    };
    const fDelay = mkNum('请求间隔（毫秒）', 'action_delay_ms', 0, 60000, '每个节点执行前的等待时间，过快容易触发站点风控');
    const fJitter = mkNum('随机抖动（毫秒）', 'action_delay_jitter_ms', 0, 30000, '在请求间隔上额外加 0～该值的随机等待，避免固定节拍');
    const fRetry = mkNum('节点失败重试次数', 'retry_times', 0, 5, '节点超时 / 元素未找到 / 点击失败时自动重试（0 = 不重试）');
    const fRetryDelay = mkNum('重试间隔（毫秒）', 'retry_delay_ms', 0, 30000);
    const fTimeout = mkNum('默认超时（毫秒）', 'default_timeout_ms', 1000, 120000, '节点未单独设置超时时的默认等待上限');
    const dedupInp = el('input', { class: 'input', value: (s.dedup.main || []).join(', '), placeholder: '例如：link 或 link, title' });
    const acrossChk = el('input', { type: 'checkbox' });
    acrossChk.checked = !!s.dedup.across_runs;
    const body = el('div', { class: 'settings-modal' },
      el('div', { class: 'sect-title' }, '请求节奏'),
      fDelay.node, fJitter.node,
      el('div', { class: 'sect-title' }, '失败重试'),
      fRetry.node, fRetryDelay.node, fTimeout.node,
      el('div', { class: 'sect-title' }, '去重'),
      el('label', { class: 'field' }, el('span', { class: 'lbl' }, '主表去重字段（逗号分隔，留空不去重）'), dedupInp,
        el('div', { class: 'muted small' }, '字段 key 相同的行只保留一条；在循环详情页时通常填 link')),
      el('label', { class: 'row small', style: { gap: '8px', marginTop: '6px' } }, acrossChk,
        el('span', null, '跨运行去重：同一任务历史运行已采过的行直接跳过（适合每天增量采集）')),
    );
    openModal('运行设置', body, [
      { label: '取消' },
      { label: '保存设置', class: 'primary', onClick: (close) => {
        const iv = (x, def) => { const n = Number(x.inp.value); return Number.isFinite(n) ? Math.round(n) : def; };
        s.action_delay_ms = Math.max(0, Math.min(60000, iv(fDelay, 300)));
        s.action_delay_jitter_ms = Math.max(0, Math.min(30000, iv(fJitter, 0)));
        s.retry_times = Math.max(0, Math.min(5, iv(fRetry, 1)));
        s.retry_delay_ms = Math.max(0, Math.min(30000, iv(fRetryDelay, 1000)));
        s.default_timeout_ms = Math.max(1000, Math.min(120000, iv(fTimeout, 15000)));
        s.dedup.main = String(dedupInp.value || '').split(/[,，\s]+/).map(x => x.trim()).filter(Boolean);
        s.dedup.across_runs = !!acrossChk.checked;
        markDirty(); commitHistory('settings', 0);
        close();
        toast('运行设置已更新，记得点「保存」', 'ok');
      } },
    ]);
  }

  async function runTask() {
    if (dirty && !(await save())) return;
    try {
      let body;
      if (isDesktopMode()) {
        // 桌面模式：新建一个内嵌标签页，正式运行复用该页面（无需另起浏览器，可实时看到页面操作）
        const tab = await window.wbDesktop.newTab('');
        body = {
          attach_cdp: window.wbDesktop.cdpUrl,
          attach_exclude: window.wbDesktop.backendUrl,
          attach_tab: (tab && tab.key) || '',
        };
      }
      const r = await api('POST', '/api/tasks/' + taskId + '/runs', body);
      location.hash = '#/run/' + r.id;
    } catch (e) { toast(e.message, 'err', 4500); }
  }

  async function debugRun(kind) {
    if (debugRunning) { toast('正在调试中…'); return; }
    if (!sessionId) { toast('浏览器会话尚未就绪', 'err'); return; }
    if (!selectedId) { toast('请先在流程中选中一个节点', 'err'); return; }
    if (dirty && !(await save())) return;
    try {
      logs.push({ level: 'info', message: `—— ${kind === 'node' ? '测试选中节点' : '运行到选中节点'}：${(flowNode(selectedId) || {}).title || selectedId} ——` });
      previewRows = []; previewSubs = {};
      Object.keys(previewSubs).forEach(k => delete previewSubs[k]);
      dbgStats.textContent = '';
      runningId = null; failedId = null;
      debugRunning = true;
      renderFlowOnly(); renderDbg();
      await api('POST', `/api/editor/${sessionId}/debug`, { task_id: taskId, node_id: selectedId, mode: kind });
    } catch (e) { debugRunning = false; toast(e.message, 'err', 4500); renderFlowOnly(); }
  }

  function onNodeEvent(msg) {
    if (msg.phase === 'start') {
      runningId = msg.node_id; failedId = null;
      renderFlowOnly();
    } else if (msg.phase === 'end') {
      if (runningId === msg.node_id) runningId = null;
      if (!msg.ok) failedId = msg.node_id;
      logs.push({ level: msg.ok ? 'success' : 'error', message: `${msg.ok ? '完成' : '失败'} · ${msg.title || msg.node_id}${msg.error ? ' — ' + msg.error : ''}（${msg.elapsed_ms ?? 0}ms）`, node_id: msg.node_id || '' });
      renderFlowOnly();
      if (dbgTab === 'logs') renderDbg();
    }
  }

  function onDebugDone(msg) {
    debugRunning = false; runningId = null;
    logs.push({ level: msg.status === 'success' ? 'success' : msg.status === 'stopped' ? 'warn' : 'error', message: `—— 调试${msg.status === 'success' ? '完成' : msg.status === 'stopped' ? '已停止' : '失败'}${msg.error ? '：' + msg.error : ''}（${msg.elapsed_ms ?? 0}ms）——` });
    if (msg.stats) dbgStats.textContent = statsText(msg.stats);
    if (msg.error && msg.status === 'failed') toast('调试失败：' + msg.error, 'err', 4500);
    renderFlowOnly(); renderDbg();
  }

  // ================= 选择器预览（点击/聚焦选择器时在画面中高亮匹配元素） =================
  function clearPreviewOverlay() {
    previewReqSeq++;
    clearTimeout(previewTimer);
    clearTimeout(scrollPreviewTimer);
    scrollPreviewTimer = null;
    lastPreviewBody = null;
    lastPreviewInPage = false;
    if (sc) sc.clearPreview();
    if (sessionId && isHeaded()) {
      api('POST', `/api/editor/${sessionId}/preview`, { clear: true, selector: '' }).catch(() => {});
    }
  }

  function setInpagePick(active, root = '') {
    if (!sessionId) return;
    api('POST', `/api/editor/${sessionId}/inpage_pick`, { active, root }).catch(() => {});
  }

  /** 预览一个 target/selector：root 为作用范围根选择器（循环项/重复项内取值时） */
  async function previewRequest(target, opts = {}) {
    clearTimeout(previewTimer);
    if (!sessionId || !sc || !target) return null;
    const selector = String(target.selector || '').trim();
    if (!selector) { clearPreviewOverlay(); return null; }
    let root = opts.root;
    if (root === undefined) {
      const w = target.within || 'page';
      root = (w !== 'page' && opts.rootSelectorFor) ? (opts.rootSelectorFor(w) || '') : '';
    }
    const seq = ++previewReqSeq;
    const frames = Array.isArray(opts.frames) ? opts.frames.filter(Boolean)
      : (Array.isArray(target.frames) ? target.frames.filter(Boolean) : []);
    const body = {
      selector,
      selector_type: target.selector_type || 'css',
      nth: Math.max(0, Number(target.nth) || 0),
      root: root || '',
      scroll: !!opts.scroll,
      frames,
    };
    lastPreviewBody = body;
    try {
      const res = await api('POST', `/api/editor/${sessionId}/preview`, body);
      if (seq !== previewReqSeq) return null;
      lastPreviewInPage = !!(res && res.inPage);
      sc.showPreview(res || { ok: false, error: '预览失败' });
      if (seq === previewReqSeq && isDesktopMode() && res) {
        const total = res.total || 0;
        if (res.ok === false) setTip(res.error || '选择器预览失败', true);
        else if (!total) setTip('未在当前页面匹配到元素：' + selector.slice(0, 80), true);
        else {
          const idx = Math.min(Math.max(0, Number(body.nth) || 0), total - 1) + 1;
          const frTxt = frames.length ? `iframe（${frames.join(' > ').slice(0, 48)}）内` : '内嵌浏览器中';
          setTip(`已在${frTxt}高亮 ${total} 个匹配 · 第 ${idx} 个 · 滚轮滚动时高亮会跟随元素`, true);
        }
      }
      if (opts.onResult) opts.onResult(res);
      return res;
    } catch (e) {
      if (seq === previewReqSeq && isDesktopMode()) setTip('预览失败：' + (e.message || e), true);
      if (seq === previewReqSeq && opts.onResult) opts.onResult({ ok: false, error: e.message });
      return null;
    }
  }

  // 投屏滚轮滚动后：让选择器预览高亮框跟随页面元素移动（无头模式重新请求坐标；有头模式由页面内浮层自行跟随）
  function handleCanvasScroll() {
    if (mode !== 'browse' || !lastPreviewBody || lastPreviewInPage || !sessionId || !sc) return;
    lastWheelAt = Date.now();
    scheduleScrollPreview(0);
  }

  function scheduleScrollPreview(delay) {
    if (scrollPreviewTimer) return;
    scrollPreviewTimer = setTimeout(async () => {
      scrollPreviewTimer = null;
      if (mode !== 'browse' || !lastPreviewBody || !sessionId || !sc) return;
      const body = Object.assign({}, lastPreviewBody, { scroll: false });
      const seq = ++previewReqSeq;
      try {
        const res = await api('POST', `/api/editor/${sessionId}/preview`, body);
        if (seq !== previewReqSeq || mode !== 'browse' || !sc) return;
        lastPreviewInPage = !!(res && res.inPage);
        sc.showPreview(res || { ok: false, error: '预览失败' });
      } catch (e) { /* ignore transient network errors while scrolling */ }
      if (Date.now() - lastWheelAt < 150) scheduleScrollPreview(26);
    }, delay || 0);
  }

  function rootForNodeTarget(node, target) {
    if (!node || !target) return '';
    const w = target.within || 'page';
    if (w === 'page') return '';
    if (w === 'repeat_item') return (node.repeat && node.repeat.selector) || '';
    return loopRootFor(node.id, w) || '';
  }

  /** 选中流程节点时自动预览该节点的代表性元素选择器 */
  function autoPreviewNode() {
    const node = selectedId ? flowNode(selectedId) : null;
    if (!node || !sc) { clearPreviewOverlay(); return; }
    let target = null;
    if (node.type === 'loop_list') target = node.items;
    else if (node.type === 'loop_page') target = node.mode === 'click_next' ? node.next : null;
    else if (node.type === 'click' || node.type === 'input') target = node.target;
    else if (node.type === 'wait') target = node.mode === 'element' ? node.target : null;
    else if (node.type === 'scroll') target = node.scope === 'container' ? node.container : null;
    else if (node.type === 'extract') {
      if (node.repeat && node.repeat.selector) target = node.repeat;
      else {
        const f = (node.fields || []).find(x => x.mode !== 'var' && x.target && String(x.target.selector || '').trim());
        target = f ? f.target : null;
      }
    }
    if (!target || !String(target.selector || '').trim()) { clearPreviewOverlay(); return; }
    const frames = resolveTargetFrames(node.id, target, node);
    previewRequest(target, { root: rootForNodeTarget(node, target), frames, scroll: false });
  }

  // ================= 选点 =================
  function pickTip(info) {
    if (!info) return;
    const idPart = info.attrs && info.attrs.id ? '#' + info.attrs.id : '';
    const clsPart = info.attrs && info.attrs.class ? '.' + String(info.attrs.class).trim().split(/\s+/).slice(0, 2).join('.') : '';
    const sim = info.similar && info.similar.count >= 2 ? ` · 相似元素 ${info.similar.count} 个` : '';
    const fr = (info.frames && info.frames.length) ? ` · iframe: ${info.frames.join(' > ').slice(0, 48)}` : '';
    const desc = `<${info.tag}${idPart}${clsPart}> ${info.text ? '“' + info.text.slice(0, 28) + '”' : ''}`;
    setTip(`${desc}${fr}${sim} · ↑父级 ↓子级 ←→兄弟 · Enter 确认 · Esc 取消 · 滚轮可滚动页面`, true);
  }

  async function navPick(dir) {
    if (!sessionId || !hoverInfo || !sc) return;
    try {
      const res = await api('POST', `/api/editor/${sessionId}/nav`, { selector: hoverInfo.selector, dir, frames: hoverInfo.frames || [] });
      if (res && res.ok && res.info) {
        hoverInfo = res.info;
        sc.setHighlight(res.info.rect, `<${res.info.tag}>` + (res.info.text ? ' · ' + res.info.text.slice(0, 32) : ''));
        pickTip(res.info);
      }
    } catch (e) { /* ignore navigation boundary errors */ }
  }

  function confirmPick() {
    if (!hoverInfo || !sc) return;
    if (pickReq) {
      const req = pickReq;
      const info = hoverInfo;
      exitPick();
      if (req.onDone) req.onDone(info);
      return;
    }
    // 自由选点：在当前元素位置打开操作菜单（桌面模式菜单固定在右侧属性栏，不依赖画布坐标）
    if (isDesktopMode()) { showPickMenu(hoverInfo, { clientX: 0, clientY: 0 }); return; }
    const cr = sc.canvas.getBoundingClientRect();
    const cx = cr.left + ((hoverInfo.rect.x + hoverInfo.rect.w / 2) / sc.w) * cr.width;
    const cy = cr.top + ((hoverInfo.rect.y + hoverInfo.rect.h / 2) / sc.h) * cr.height;
    showPickMenu(hoverInfo, { clientX: cx, clientY: cy });
  }

  function enterPick(req) {
    if (!sc) { toast('浏览器预览尚未就绪，请稍候（正在启动浏览器）…', 'err'); return; }
    clearPreviewOverlay();
    pickReq = req;
    hoverInfo = null;
    sc.setRoot(req.rootSelector || '');
    sc.setMode('pick');
    mode = 'pick';
    updateModeUi();
    api('POST', `/api/editor/${sessionId}/mode`, { mode: 'pick' }).catch(() => {});
    setInpagePick(true, req.rootSelector || '');
    if (isDesktopMode()) { try { window.wbDesktop.setPickKeys(true); } catch (e) { /* ignore */ } }
    if (wsLost) { toast('预览连接已断开，正在重连…', 'err'); scheduleRecover(0); }
    try { scHost.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) { /* ignore */ }
    if (isHeaded()) {
      setTip('有头模式选点：在真实浏览器窗口里悬停并点击元素 · 方向键 ↑父级 ↓子级 ←→兄弟 · Enter 确认 · Esc 取消', true);
    } else {
      setTip('选点模式：在画面上点击要选择的元素' + (req.hint ? '（' + req.hint + '）' : '') + ' · ↑父级 ↓子级 ←→兄弟 · Enter 确认 · Esc 取消', true);
    }
  }

  function exitPick() {
    pickReq = null;
    hoverInfo = null;
    pickMenuEl && pickMenuEl.remove(); pickMenuEl = null;
    mode = 'browse';
    if (sc) { sc.setRoot(''); sc.clearHighlight(); sc.setMode('browse'); }
    updateModeUi();
    api('POST', `/api/editor/${sessionId}/mode`, { mode: 'browse' }).catch(() => {});
    setInpagePick(false);
    if (isDesktopMode()) { try { window.wbDesktop.setPickKeys(false); } catch (e) { /* ignore */ } }
  }

  function manualMode(m) {
    if (m === 'browse') { exitPick(); return; }
    if (!sc) { toast('浏览器预览尚未就绪，请稍候（正在启动浏览器）…', 'err'); return; }
    clearPreviewOverlay();
    pickReq = null;
    hoverInfo = null;
    mode = 'pick';
    sc.setRoot(''); sc.clearHighlight(); sc.setMode('pick');
    updateModeUi();
    api('POST', `/api/editor/${sessionId}/mode`, { mode: 'pick' }).catch(() => {});
    setInpagePick(true, '');
    if (isDesktopMode()) { try { window.wbDesktop.setPickKeys(true); } catch (e) { /* ignore */ } }
    if (wsLost) { toast('预览连接已断开，正在重连…', 'err'); scheduleRecover(0); }
    if (isHeaded()) {
      setTip('有头模式选点：在真实浏览器窗口里悬停并点击元素 · 方向键 ↑父级 ↓子级 ←→兄弟 · Enter 确认 · Esc 取消', true);
    } else {
      setTip('选点模式：点击画面中的元素，会弹出操作菜单（提取数据 / 点击 / 循环列表 / 循环点击）· ↑父级 ↓子级 ←→兄弟 · Enter 确认 · Esc 取消', true);
    }
  }

  function handlePickedInfo(info) {
    if (!sc || mode !== 'pick' || !info) return;
    if (pickReq) {
      const req = pickReq;
      exitPick();
      if (req.onDone) req.onDone(info);
      return;
    }
    hoverInfo = info;
    sc.setHighlight(info.rect, `<${info.tag}>` + (info.text ? ' · ' + info.text.slice(0, 32) : ''));
    if (isDesktopMode()) { showPickMenu(info, { clientX: 0, clientY: 0 }); return; }
    const cr = sc.canvas.getBoundingClientRect();
    const cx = cr.left + ((info.rect.x + info.rect.w / 2) / sc.w) * cr.width;
    const cy = cr.top + ((info.rect.y + info.rect.h / 2) / sc.h) * cr.height;
    showPickMenu(info, { clientX: cx, clientY: cy });
  }

  async function onCanvasClick(e) {
    if (!sc || mode !== 'pick') return;
    const { x, y } = sc._coords(e);
    const root = pickReq ? (pickReq.rootSelector || '') : '';
    const info = await sc.pick(x, y, root);
    if (!info) { if (pickReq) toast('未取到元素，请重试', 'err'); return; }
    handlePickedInfo(info);
  }

  function showPickMenu(info, e) {
    if (pickMenuEl) pickMenuEl.remove();
    const wrap = scHost.getBoundingClientRect();
    const menu = el('div', { class: 'pick-menu', role: 'menu' });
    const simN = info.similar && info.similar.count >= 2 ? info.similar.count : 0;
    const frLabel = (info.frames && info.frames.length) ? '（iframe 内）' : '';
    menu.appendChild(el('div', { class: 'pm-title' }, `已选${frLabel} <${info.tag}> ${info.text ? '“' + info.text.slice(0, 24) + '”' : ''}`));
    const mk = (label, ico, fn) => el('button', { class: 'pm-item', type: 'button', onclick: () => { if (pickMenuEl) pickMenuEl.remove(); pickMenuEl = null; exitPick(); fn(); } }, ic(ico), label);
    menu.appendChild(mk('提取数据 · 文本内容', 'type', () => quickExtract(info, 'text')));
    menu.appendChild(mk('提取数据 · 链接地址', 'external', () => quickExtract(info, 'href')));
    menu.appendChild(mk('提取数据 · 文本 + 链接', 'layers', () => quickExtract(info, 'both')));
    menu.appendChild(el('div', { class: 'pm-sep' }));
    menu.appendChild(mk('点击元素', 'cursor', () => quickClick(info)));
    if (simN) menu.appendChild(mk(`循环列表 · 全部相似 ${simN} 个`, 'repeat', () => quickLoop(info)));
    if (simN) menu.appendChild(mk(`循环点击 · ${simN} 个相似元素`, 'playCircle', () => quickLoopClick(info)));
    menu.appendChild(el('div', { class: 'pm-sep' }));
    menu.appendChild(mk('取消', 'x', () => {}));
    if (isDesktopMode()) {
      // 原生内嵌视图永远悬浮在 DOM 之上：操作菜单放到右侧属性栏区域，避免被视图遮挡
      menu.style.position = 'fixed';
      menu.style.right = '18px';
      menu.style.top = '104px';
      menu.style.left = 'auto';
      menu.style.zIndex = '9999';
      document.body.appendChild(menu);
    } else {
      const left = Math.min(Math.max(8, e.clientX - wrap.left + 10), Math.max(8, wrap.width - 240));
      const top = Math.min(Math.max(8, e.clientY - wrap.top + 10), Math.max(8, wrap.height - 260));
      menu.style.left = left + 'px';
      menu.style.top = top + 'px';
      scHost.appendChild(menu);
    }
    pickMenuEl = menu;
  }

  function insertAfterSelected(node) {
    const loc = selectedId ? locate(selectedId) : null;
    if (loc) loc.list.splice(loc.index + 1, 0, node);
    else flow().flow.push(node);
  }

  function uniqueKey(base) {
    const used = new Set();
    (function walk(list) { for (const n of list || []) { if (n.type === 'extract') (n.fields || []).forEach(f => used.add(f.key)); if (n.children) walk(n.children); } })(flow().flow);
    if (!used.has(base)) return base;
    let i = 2; while (used.has(base + '_' + i)) i++;
    return base + '_' + i;
  }

  function targetForInfo(info, preferLoop) {
    const loop = preferLoop ? (info.similar && info.similar.row_selector ? findLoopByRow(info.similar.row_selector, info.frames) : null) : null;
    if (loop && info.in_row) {
      // 循环项内：相对循环项的路径（iframe 由循环的 items 继承，字段自身不再重复填 frames）
      return { selector_type: 'css', selector: info.in_row, nth: 0, within: 'loop_item' };
    }
    const t = { selector_type: 'css', selector: info.selector, nth: 0, within: 'page' };
    if (Array.isArray(info.frames) && info.frames.length) t.frames = info.frames.slice();
    return t;
  }
  function itemsTargetForInfo(info, rowSel) {
    const t = { selector_type: 'css', selector: rowSel, nth: 0, within: 'page' };
    if (Array.isArray(info.frames) && info.frames.length) t.frames = info.frames.slice();
    return t;
  }
  function findLoopByRow(rowSel, frames) {
    const want = JSON.stringify(Array.isArray(frames) ? frames : []);
    let found = null;
    (function walk(list) {
      for (const n of list || []) {
        if (n.type === 'loop_list' && n.items && n.items.selector === rowSel
            && JSON.stringify(Array.isArray(n.items.frames) ? n.items.frames : []) === want) { found = n; return true; }
        if (n.children && walk(n.children)) return true;
      }
      return false;
    })(flow().flow);
    return found;
  }

  function quickExtract(info, kind) {
    const fields = [];
    const tgt = targetForInfo(info, true);
    if (kind === 'text' || kind === 'both') {
      const key = uniqueKey(/^(a|h1|h2|h3|h4)$/i.test(info.tag) ? 'title' : 'text');
      fields.push({ key, name: key === 'title' ? '标题' : '文本', mode: 'text', target: Object.assign({}, tgt) });
    }
    if (kind === 'href' || kind === 'both') {
      const key = uniqueKey('link');
      const t2 = Object.assign({}, tgt);
      if (t2.within === 'loop_item' && info.in_row) t2.selector = info.in_row;
      fields.push({ key, name: '链接', mode: 'href', target: t2 });
    }
    const node = { id: uid('n'), type: 'extract', title: '提取数据', table: 'main', fields };
    insertAfterSelected(node);
    selectedId = node.id; markDirty(); commitHistory(); renderFlowOnly(); renderProps();
    toast('已添加「提取数据」节点', 'ok');
  }

  function quickClick(info) {
    const node = { id: uid('n'), type: 'click', title: '点击元素', target: targetForInfo(info, false) };
    insertAfterSelected(node);
    selectedId = node.id; markDirty(); commitHistory(); renderFlowOnly(); renderProps();
    toast('已添加「点击」节点', 'ok');
  }

  function quickLoop(info) {
    const rowSel = (info.similar && info.similar.row_selector) || info.selector;
    const node = { id: uid('n'), type: 'loop_list', title: '循环列表', items: itemsTargetForInfo(info, rowSel), max_loops: 0, children: [] };
    insertAfterSelected(node);
    selectedId = node.id; markDirty(); commitHistory(); renderFlowOnly(); renderProps();
    toast(`已添加「列表循环」（${(info.similar && info.similar.count) || '?'} 项）`, 'ok');
  }

  function quickLoopClick(info) {
    const rowSel = (info.similar && info.similar.row_selector) || info.selector;
    const clickNode = { id: uid('n'), type: 'click', title: '点击列表项', target: { selector_type: 'css', selector: info.in_row || 'a', nth: 0, within: 'loop_item' } };
    const node = { id: uid('n'), type: 'loop_list', title: '循环点击', items: itemsTargetForInfo(info, rowSel), max_loops: 0, children: [clickNode] };
    insertAfterSelected(node);
    selectedId = node.id; markDirty(); commitHistory(); renderFlowOnly(); renderProps();
    toast(`已添加「循环点击」（${info.similar.count} 项）`, 'ok');
  }

  // ================= 自动识别 =================
  async function autodetect() {
    if (!sessionId) { toast('浏览器会话尚未就绪', 'err'); return; }
    try {
      toast('正在识别页面结构…');
      const res = await api('POST', `/api/editor/${sessionId}/autodetect`);
      showAutodetectModal(res);
    } catch (e) { toast(e.message, 'err', 4500); }
  }

  function showAutodetectModal(res) {
    const lists = res.lists || [];
    if (!lists.length) {
      const body = el('div', null,
        el('p', null, `页面：${res.title || ''}（${res.url || ''}）`),
        el('p', { class: 'muted' }, '没有识别到列表数据。可以直接在画面上点选元素进行配置，或切换到有列表的页面再试。'),
        res.next_page ? el('div', { class: 'badge primary' }, `识别到翻页按钮：${res.next_page.selector}（文本：${res.next_page.text}）`) : null,
      );
      openModal('自动识别结果', body);
      return;
    }
    let cur = 0;
    const checkedKeys = new Set(lists[0].fields.map(f => f.key));
    const body = el('div');
    const candWrap = el('div', { class: 'cand-list' });
    const fieldWrap = el('div', { class: 'chk-list' });
    const nextWrap = el('div', { class: 'auto-next' });
    const pageInfo = el('div', { class: 'auto-page' },
      ic('globe'),
      el('span', { class: 'auto-page-title' }, res.title || '（无标题）'),
      el('span', { class: 'mono auto-page-url', title: res.url || '' }, res.url || ''),
    );
    body.appendChild(pageInfo);
    body.appendChild(el('div', { class: 'auto-label' }, `识别到 ${lists.length} 个列表候选 · 选择一个作为循环列表`));
    body.appendChild(candWrap);
    body.appendChild(el('div', { class: 'auto-label' }, '选择要提取的字段'));
    body.appendChild(fieldWrap);
    body.appendChild(nextWrap);

    function renderCands() {
      candWrap.innerHTML = '';
      lists.forEach((L, i) => {
        const item = el('div', { class: 'cand-item' + (i === cur ? ' active' : ''), tabindex: '0', role: 'button',
          onclick: () => { cur = i; checkedKeys.clear(); L.fields.forEach(f => checkedKeys.add(f.key)); renderCands(); renderFields(); renderNext(); },
          onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); cur = i; checkedKeys.clear(); L.fields.forEach(f => checkedKeys.add(f.key)); renderCands(); renderFields(); renderNext(); } } },
          el('div', { class: 'cand-head' },
            el('span', { class: 'cand-idx' }, '#' + (i + 1)),
            el('span', { class: 'cand-title' }, `${L.count} 条数据 · ${L.fields.length} 个字段`),
            el('span', { class: 'cand-score' }, '得分 ' + L.score),
          ),
          el('div', { class: 'cand-sample' }, '示例：' + (L.samples || []).slice(0, 2).join(' / ')),
          el('div', { class: 'mono cand-sel' }, L.row_selector),
        );
        candWrap.appendChild(item);
      });
    }
    function renderFields() {
      fieldWrap.innerHTML = '';
      const L = lists[cur];
      for (const f of L.fields) {
        const chk = el('input', { type: 'checkbox' });
        chk.checked = checkedKeys.has(f.key);
        chk.addEventListener('change', () => { chk.checked ? checkedKeys.add(f.key) : checkedKeys.delete(f.key); });
        fieldWrap.appendChild(el('label', { class: 'chk-row' },
          chk,
          el('span', { class: 'chk-name' }, f.name),
          el('span', { class: 'badge small' }, f.mode + (f.attr ? ':' + f.attr : '')),
          el('span', { class: 'sample mono' }, `${f.selector} → ${f.sample || ''}`),
        ));
      }
    }
    function renderNext() {
      const np = res.next_page;
      nextWrap.innerHTML = '';
      nextWrap.appendChild(ic(np ? 'pages' : 'info'));
      nextWrap.appendChild(el('span', null, np
        ? `已识别翻页按钮：${np.selector}（文本：${np.text}，置信度 ${np.confidence}）`
        : '未识别到翻页按钮：只生成「打开网页 → 循环列表 → 提取字段」流程'));
    }
    renderCands(); renderFields(); renderNext();

    openModal('自动识别结果', body, [
      { label: '取消' },
      { label: '生成采集流程', class: 'primary', onClick: (close) => {
          const L = lists[cur];
          const flowNodes = JSON.parse(JSON.stringify(L.suggested_flow || []));
          // 按勾选过滤字段
          (function walk(list) {
            for (const n of list || []) {
              if (n.type === 'extract') n.fields = (n.fields || []).filter(f => checkedKeys.has(f.key));
              if (n.children) walk(n.children);
            }
          })(flowNodes);
          // 移除字段为空的 extract 节点
          (function prune(list) {
            for (let i = (list || []).length - 1; i >= 0; i--) {
              const n = list[i];
              if (n.children) prune(n.children);
              if (n.type === 'extract' && (!n.fields || !n.fields.length)) list.splice(i, 1);
            }
          })(flowNodes);
          if (flow().flow.length && !confirm('生成将替换当前的流程，继续吗？')) return;
          task.flow = { version: 1, flow: flowNodes };
          selectedId = flowNodes.length ? flowNodes[0].id : null;
          markDirty(); commitHistory(); renderFlowOnly(); renderProps();
          close();
          toast('已生成流程骨架，请检查选择器并点击「保存」', 'ok', 4000);
        } },
    ]);
  }

  async function saveLogin() {
    if (!sessionId) return;
    try {
      const res = await api('POST', `/api/editor/${sessionId}/login/save`, { task_id: taskId, node_id: loginNodeId });
      toast('登录会话已保存：' + (res.summary || ''), 'ok');
      refreshTaskSession();
    } catch (e) { toast(e.message, 'err'); }
  }

  // ================= 流程增删改拖 =================
  function defaultNode(type) {
    const base = { id: uid('n'), type, title: NODE_META[type].label };
    switch (type) {
      case 'open': return Object.assign(base, { url: 'https://', wait_until: 'domcontentloaded', timeout_ms: 15000, wait_after_ms: 500 });
      case 'wait': return Object.assign(base, { mode: 'delay', ms: 1000 });
      case 'click': return Object.assign(base, { target: { selector_type: 'css', selector: '', nth: 0, within: 'page' } });
      case 'input': return Object.assign(base, { target: { selector_type: 'css', selector: '', nth: 0, within: 'page' }, text: '', clear_first: true, press_enter: false });
      case 'scroll': return Object.assign(base, { scope: 'page', mode: 'screen', times: 3, interval_ms: 600 });
      case 'login': return Object.assign(base, { timeout_ms: 300000 });
      case 'loop_list': return Object.assign(base, { items: { selector_type: 'css', selector: '', nth: 0, within: 'page' }, max_loops: 0, children: [] });
      case 'loop_page': return Object.assign(base, { mode: 'click_next', next: { selector_type: 'css', selector: '', nth: 0, within: 'page' }, max_pages: 20, stop_if_repeat: true, wait_after_click_ms: 700, children: [] });
      case 'extract': return Object.assign(base, { table: 'main', fields: [] });
      case 'back': return base;
    }
    return base;
  }

  function addToolNode(type) {
    const node = defaultNode(type);
    const sel = selectedId ? locate(selectedId) : null;
    if (sel && LOOP_TYPES.includes(sel.node.type)) {
      (sel.node.children ||= []).push(node);
      toast('已添加到循环「' + (sel.node.title || sel.node.id) + '」的子步骤', 'ok');
    } else {
      flow().flow.push(node);
    }
    selectedId = node.id;
    markDirty(); commitHistory(); renderFlowOnly(); renderProps();
  }

  function selectNode(id) {
    selectedId = id;
    renderFlowOnly(); renderProps();
    autoPreviewNode();
  }

  function deleteNode(id) {
    const loc = locate(id);
    if (!loc) return;
    if (!confirm('确定删除步骤「' + (loc.node.title || loc.node.id) + '」？')) return;
    loc.list.splice(loc.index, 1);
    if (selectedId === id) selectedId = null;
    markDirty(); commitHistory(); renderFlowOnly(); renderProps();
  }

  function addChildToLoop(loopId) {
    selectNode(loopId);
    toast('已选中循环；点击左侧工具箱的步骤即可添加到它的子步骤', 'ok', 3500);
  }

  function isDescendant(node, id) {
    if (!node.children) return false;
    for (const c of node.children) { if (c.id === id || isDescendant(c, id)) return true; }
    return false;
  }

  function dropNode(dragId, targetId, pos) {
    if (dragId === targetId) return;
    const dragLoc = locate(dragId);
    if (!dragLoc) return;
    const dragNode = dragLoc.node;
    if (targetId && isDescendant(dragNode, targetId)) return;
    dragLoc.list.splice(dragLoc.index, 1);
    if (pos === 'end' || !targetId) { flow().flow.push(dragNode); }
    else {
      const tLoc = locate(targetId);
      if (!tLoc) { flow().flow.push(dragNode); }
      else if (pos === 'inside' && LOOP_TYPES.includes(tLoc.node.type)) { (tLoc.node.children ||= []).push(dragNode); }
      else tLoc.list.splice(tLoc.index + (pos === 'after' ? 1 : 0), 0, dragNode);
    }
    markDirty(); commitHistory(); renderFlowOnly(); renderProps();
  }

  function renderFlowOnly() {
    renderFlow(flowHost, flow().flow, {
      selectedId, runningId, failedId,
      onSelect: selectNode,
      onDelete: deleteNode,
      onAddChild: addChildToLoop,
      onDrop: dropNode,
    });
    if (selectedId && !locate(selectedId)) selectedId = null;
    propNodeTag.textContent = selectedId && flowNode(selectedId) ? flowNode(selectedId).title || selectedId : '';
  }

  // ================= 属性面板 =================
  function renderProps() {
    propsHost.innerHTML = '';
    const loc = selectedId ? locate(selectedId) : null;
    if (!loc) {
      propsHost.appendChild(el('div', { class: 'props-empty' },
        ic('target', 'empty-ic'),
        el('p', { class: 'pe-title' }, '未选中步骤'),
        el('p', { class: 'pe-desc' }, '在左侧流程里点选一个步骤，这里会显示它的配置。'),
        el('ul', { class: 'empty-tips' },
          el('li', null, '从工具箱添加步骤；选中循环节点后再添加，会放进循环内部'),
          el('li', null, '拖拽步骤可调整顺序，或拖进循环'),
          el('li', null, '属性里的「选取」按钮：在画面中点选页面元素'),
          el('li', null, '「自动识别」可一键生成流程骨架'),
        )));
      return;
    }
    const node = loc.node;
    const meta = NODE_META[node.type] || { label: node.type, icon: 'dot', tint: 'nav' };
    propsHost.appendChild(el('div', { class: 'props-node-head' },
      el('span', { class: 'badge primary' }, ic(meta.icon), meta.label),
      el('span', { class: 'mono small muted node-id' }, node.id),
      el('span', { class: 'grow' }),
      el('button', { class: 'btn tiny ghost icon-btn', title: '删除节点', 'aria-label': '删除节点', onclick: () => deleteNode(node.id) }, ic('trash')),
    ));
    const titleIn = el('input', { class: 'input', value: node.title || '', placeholder: '步骤标题' });
    titleIn.addEventListener('input', () => { node.title = titleIn.value; markDirty(); commitHistory('title:' + node.id, 1200); renderFlowOnly(); });
    propsHost.appendChild(el('label', { class: 'field' }, el('span', { class: 'lbl' }, '步骤标题'), titleIn));

    const body = el('div');
    propsHost.appendChild(body);

    const rerender = () => { markDirty(); commitHistory('rerender', 0); renderFlowOnly(); renderProps(); };

    // 通用输入辅助
    let ctrlSeq = 0;
    const field = (label, inputEl, hint) => el('label', { class: 'field' }, el('span', { class: 'lbl' }, label), inputEl, hint ? el('div', { class: 'muted small' }, hint) : null);
    const textInput = (obj, key, placeholder, onInput) => {
      const hk = 'ti:' + (++ctrlSeq);
      const inp = el('input', { class: 'input', value: obj[key] ?? '', placeholder: placeholder || '' });
      inp.addEventListener('input', () => { obj[key] = inp.value; markDirty(); if (onInput) onInput(); commitHistory(hk, 1200); });
      return inp;
    };
    const numInput = (obj, key, min, max, onInput) => {
      const hk = 'ni:' + (++ctrlSeq);
      const inp = el('input', { class: 'input', type: 'number', value: obj[key] ?? 0, min: min ?? 0, max: max ?? undefined });
      inp.addEventListener('input', () => { obj[key] = inp.value === '' ? 0 : Number(inp.value); markDirty(); if (onInput) onInput(); commitHistory(hk, 900); });
      return inp;
    };
    const selectInput = (obj, key, options, onChange) => {
      const hk = 'se:' + (++ctrlSeq);
      const sel = el('select', { class: 'select' });
      for (const [v, label] of options) sel.appendChild(el('option', { value: v }, label));
      sel.value = obj[key] ?? (options[0] && options[0][0]);
      sel.addEventListener('change', () => { obj[key] = sel.value; markDirty(); if (onChange) onChange(sel.value); commitHistory(hk, 0); });
      return sel;
    };
    const checkbox = (obj, key, label, onChange, def) => {
      const hk = 'ck:' + (++ctrlSeq);
      const chk = el('input', { type: 'checkbox' });
      chk.checked = obj[key] !== undefined ? !!obj[key] : !!def;
      chk.addEventListener('change', () => { obj[key] = chk.checked; markDirty(); if (onChange) onChange(chk.checked); commitHistory(hk, 0); });
      return el('label', { class: 'row small', style: { gap: '6px', marginBottom: '8px' } }, chk, label);
    };

    // 选择器编辑器
    function targetEditor(t, opts = {}) {
      if (!t) t = { selector_type: 'css', selector: '', nth: 0, within: 'page' };
      const tk = 'tg:' + (++ctrlSeq);
      const ownerId = opts.ownerId || node.id;
      const ownerNode = opts.ownerNode || node;
      const framesFor = () => resolveTargetFrames(ownerId, t, ownerNode);
      t.selector_type ||= 'css'; t.selector ||= ''; t.nth = t.nth || 0; t.within ||= 'page';
      const withinOptions = opts.withinOptions || [['page', '整页（page）']];
      const { selector: selector_of } = opts;
      const box = el('div', { class: 'target-box' });
      const row1 = el('div', { class: 'row' });
      if (withinOptions.length > 1) {
        const ws = selectInput(t, 'within', withinOptions, () => { if (opts.onWithinChange) opts.onWithinChange(); });
        ws.style.flex = '1.2';
        row1.appendChild(ws);
      }
      const ts = selectInput(t, 'selector_type', SELECTOR_TYPES);
      ts.style.flex = '0.8';
      row1.appendChild(ts);
      box.appendChild(row1);
      const selIn = el('input', { class: 'input', value: t.selector, placeholder: 'CSS 选择器 或 XPath' });
      const runPreview = (scroll) => previewRequest(t, {
        rootSelectorFor: opts.rootSelectorFor,
        frames: framesFor(),
        scroll,
        onResult: (r) => selIn.classList.toggle('sel-invalid', !!(r && r.ok === false && !r.rootMissing)),
      });
      const schedulePreview = (delay, scroll) => {
        clearTimeout(previewTimer);
        previewTimer = setTimeout(() => {
          if (!String(t.selector || '').trim()) { selIn.classList.remove('sel-invalid'); clearPreviewOverlay(); return; }
          runPreview(scroll);
        }, delay);
      };
      selIn.addEventListener('input', () => { t.selector = selIn.value; markDirty(); commitHistory(tk + ':sel', 1200); schedulePreview(320, false); });
      selIn.addEventListener('focus', () => schedulePreview(240, false));
      selIn.addEventListener('click', () => {
        if (!String(t.selector || '').trim()) return;
        clearTimeout(previewTimer);
        runPreview(true);
      });
      selIn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (String(t.selector || '').trim()) { clearTimeout(previewTimer); runPreview(true); }
        }
      });
      const pickBtn = el('button', { class: 'btn small pick-btn', type: 'button', title: '在画面中点选元素（支持 ↑父级 ↓子级 ←→兄弟 Enter确认 Esc取消，滚轮可滚动）' }, ic('target'), '选取');
      pickBtn.addEventListener('click', () => {
        const root = opts.rootSelectorFor ? (opts.rootSelectorFor(t.within || 'page') || '') : '';
        enterPick({
          kind: 'target', rootSelector: root, hint: opts.hint || '点击页面上的目标元素',
          onDone: (info) => {
            t.selector_type = 'css';
            t.selector = (root && info.in_root) ? info.in_root : info.selector;
            t.nth = 0;
            // 整页范围内选取：把元素所在的 iframe 链一并写入；循环项/重复项内继承外层 frames（不重复写）
            if ((t.within || 'page') === 'page') {
              if (Array.isArray(info.frames) && info.frames.length) t.frames = info.frames.slice();
              else delete t.frames;
            }
            markDirty(); commitHistory(tk + ':pick', 0); renderProps(); renderFlowOnly();
            const frTxt = (Array.isArray(info.frames) && info.frames.length) ? '[iframe] ' : '';
            toast('已选取：' + frTxt + t.selector.slice(0, 90), 'ok');
            runPreview(false);
          },
        });
      });
      const pvBtn = el('button', { class: 'btn small icon-btn pv-btn', type: 'button', title: '在画面中高亮该选择器匹配的元素（点击选择器输入框也会预览）', 'aria-label': '高亮匹配的元素' }, ic('search'));
      pvBtn.addEventListener('click', () => {
        if (!String(t.selector || '').trim()) { toast('请先填写选择器', 'err'); return; }
        clearTimeout(previewTimer);
        runPreview(true);
      });
      box.appendChild(el('div', { class: 'row', style: { marginTop: '4px' } }, selIn, pickBtn, pvBtn));
      // iframe 路径：元素在 iframe 内时使用（选取到 iframe 内元素会自动填入）
      const framesInp = el('input', {
        class: 'input frame-in' + ((Array.isArray(t.frames) && t.frames.length) ? ' has-frame' : ''),
        value: (Array.isArray(t.frames) ? t.frames : []).join('; '),
        placeholder: '所在 iframe 选择器（可选，多层用 ; 分隔，如 iframe#loginFrame）',
        title: '元素在 iframe 内时填写：从外层到内层的 iframe 选择器，多层用分号分隔；点「选取」到 iframe 内元素会自动填入',
      });
      let frameTimer = null;
      framesInp.addEventListener('input', () => {
        const arr = parseFramesInput(framesInp.value);
        if (arr.length) t.frames = arr; else delete t.frames;
        framesInp.classList.toggle('has-frame', arr.length > 0);
        markDirty(); commitHistory(tk + ':frames', 1200);
        clearTimeout(frameTimer);
        frameTimer = setTimeout(() => {
          if (destroyed) return;
          if (String(t.selector || '').trim()) runPreview(false);
        }, 380);
      });
      box.appendChild(el('div', { class: 'row', style: { marginTop: '4px' } },
        el('span', { class: 'muted small', style: { flex: 'none' } }, 'iframe'), framesInp));
      const nthIn = el('input', { class: 'input', type: 'number', min: 0, value: t.nth, style: { width: '84px' }, title: '第 N 个匹配元素（0 = 第一个）' });
      nthIn.addEventListener('input', () => { t.nth = Math.max(0, Number(nthIn.value || 0)); markDirty(); commitHistory(tk + ':nth', 1200); });
      box.appendChild(el('div', { class: 'row', style: { marginTop: '4px' } },
        el('span', { class: 'muted small' }, '第 N 个'), nthIn,
        el('span', { class: 'muted small', style: { marginLeft: '6px' } }, '0 = 第一个'),
      ));
      return box;
    }

    // ---------- 各类节点 ----------
    if (node.type === 'open') {
      body.appendChild(field('网址 URL（支持 {page} 占位）', textInput(node, 'url', 'https://...')));
      body.appendChild(field('等待条件', selectInput(node, 'wait_until', [['domcontentloaded', 'DOM 加载完成（推荐）'], ['load', '页面完全加载'], ['networkidle', '网络空闲']])));
      body.appendChild(field('超时（毫秒）', numInput(node, 'timeout_ms', 1000)));
      body.appendChild(field('打开后等待（毫秒）', numInput(node, 'wait_after_ms', 0)));
    } else if (node.type === 'wait') {
      body.appendChild(field('等待方式', selectInput(node, 'mode', [['delay', '固定延时'], ['element', '等待指定元素出现']], rerender)));
      if (node.mode === 'element') {
        body.appendChild(el('div', { class: 'sect-title' }, '目标元素'));
        body.appendChild(targetEditor(node.target ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' }, { withinOptions: [['page', '整页（page）']], hint: '点击页面上要等待出现的元素' }));
        body.appendChild(el('div', { class: 'muted small', style: { marginBottom: '6px' } }, '超时时间使用任务默认超时（settings.default_timeout_ms）或节点 timeout_ms：'));
        body.appendChild(field('超时（毫秒，可选）', numInput(node, 'timeout_ms', 500)));
        body.appendChild(checkbox(node, 'optional', '可选：超时也继续执行（不报错；元素可能不存在时用）', null, false));
      } else {
        body.appendChild(field('延时（毫秒）', numInput(node, 'ms', 0)));
      }
    } else if (node.type === 'click') {
      node.target ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' };
      body.appendChild(el('div', { class: 'sect-title' }, '点击目标'));
      body.appendChild(targetEditor(node.target, {
        withinOptions: [['page', '整页（page）'], ...LOOP_WITHIN_OPTIONS],
        rootSelectorFor: (w) => loopRootFor(node.id, w),
        hint: '点击页面上要点击的元素（若在循环内，循环项内元素推荐 within=循环项内）',
      }));
      body.appendChild(el('div', { class: 'muted small' }, '提示：点击后若打开新标签页会自动切换过去；「返回上一页」可回到之前的页面。'));
    } else if (node.type === 'input') {
      node.target ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' };
      body.appendChild(el('div', { class: 'sect-title' }, '输入框目标'));
      body.appendChild(targetEditor(node.target, {
        withinOptions: [['page', '整页（page）'], ...LOOP_WITHIN_OPTIONS],
        rootSelectorFor: (w) => loopRootFor(node.id, w),
        hint: '点击页面上的输入框',
      }));
      body.appendChild(field('输入文本（支持 {page} / {loop_index}）', textInput(node, 'text', '要输入的文字')));
      body.appendChild(checkbox(node, 'clear_first', '输入前清空原有内容', null, true));
      body.appendChild(checkbox(node, 'press_enter', '输入后按回车', null, false));
    } else if (node.type === 'scroll') {
      body.appendChild(field('滚动范围', selectInput(node, 'scope', [['page', '整页滚动'], ['container', '局部容器滚动']], rerender)));
      if (node.scope === 'container') {
        body.appendChild(el('div', { class: 'sect-title' }, '滚动容器'));
        body.appendChild(targetEditor(node.container ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' }, { hint: '点击页面中可滚动的容器' }));
      }
      body.appendChild(field('滚动方式', selectInput(node, 'mode', [['screen', '向下滚动一屏'], ['bottom', '直接滚动到底部'], ['times', '多次滚动']], rerender)));
      if (node.mode === 'times') {
        body.appendChild(field('滚动次数', numInput(node, 'times', 1)));
        body.appendChild(field('每次间隔（毫秒）', numInput(node, 'interval_ms', 0)));
      }
    } else if (node.type === 'login') {
      body.appendChild(el('div', { class: 'muted small', style: { lineHeight: 1.8 } },
        '• 在编辑器里调试运行到本节点时，会切换到「浏览模式」，请在画面中手动完成登录，然后点击提示条的【已完成登录】。',
        el('br'), '• 登录后的 Cookie / localStorage 会保存到任务（登录会话）；正式运行任务时自动携带。',
        el('br'), '• 八爪鱼同样不保存账号密码，只保存登录凭证。',
      ));
      if (task.session) body.appendChild(el('div', { class: 'badge ok', style: { marginTop: '8px' } }, '已保存会话：' + task.session.summary));
      else body.appendChild(el('div', { class: 'badge warn', style: { marginTop: '8px' } }, '尚未保存登录会话'));
    } else if (node.type === 'loop_list') {
      node.items ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' };
      node.children ||= [];
      body.appendChild(el('div', { class: 'sect-title' }, '列表项选择器（每个匹配元素循环一次）'));
      body.appendChild(targetEditor(node.items, {
        withinOptions: [['page', '整页（page）'], ...LOOP_WITHIN_OPTIONS],
        rootSelectorFor: (w) => loopRootFor(node.id, w),
        hint: '点击列表中的任意一行/一个商品卡；也可以用「自动识别」或选点菜单的「循环列表」',
      }));
      body.appendChild(field('最多循环次数（0 = 不限，默认上限 500）', numInput(node, 'max_loops', 0)));
      body.appendChild(field('等待列表出现的最长时间（毫秒，0 = 不等待，超时不报错按 0 项跳过）', numInput(node, 'wait_ms', 0)));
      body.appendChild(el('div', { class: 'muted small' }, `当前循环内有 ${(node.children || []).length} 个子步骤。选中本循环后点击左侧工具箱即可添加子步骤；提取字段的 within 选「loop_item」表示相对当前循环项取值。`));
    } else if (node.type === 'loop_page') {
      node.children ||= [];
      body.appendChild(field('翻页方式', selectInput(node, 'mode', [['click_next', '点击「下一页」按钮'], ['scroll', '滚动加载更多'], ['url_template', 'URL 模板（{page}）']], rerender)));
      if (node.mode === 'url_template') {
        body.appendChild(field('URL 模板（用 {page} 表示页码）', textInput(node, 'url_template', 'https://example.com/list?page={page}')));
        body.appendChild(field('起始页码', numInput(node, 'start_page', 1)));
      } else if (node.mode === 'click_next') {
        node.next ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' };
        body.appendChild(el('div', { class: 'sect-title' }, '「下一页」按钮选择器'));
        body.appendChild(targetEditor(node.next, { withinOptions: [['page', '整页（page）']], hint: '点击页面底部的下一页按钮' }));
      } else {
        body.appendChild(field('每次滚动后等待（毫秒）', numInput(node, 'scroll_interval_ms', 800)));
      }
      body.appendChild(field('最大页数 / 次数', numInput(node, 'max_pages', 1)));
      body.appendChild(checkbox(node, 'stop_if_repeat', '翻页后内容与上一页相同则停止（防死循环）', null, true));
      if (node.mode !== 'scroll') body.appendChild(field('翻页后等待（毫秒）', numInput(node, 'wait_after_click_ms', 600)));
      body.appendChild(el('div', { class: 'muted small' }, `循环内有 ${(node.children || []).length} 个子步骤（通常放「列表循环」等）。`));
    } else if (node.type === 'extract') {
      renderExtractProps(node, { field, targetEditor, loopRootFor, rerender, checkbox, textInput, numInput, selectInput });
    } else if (node.type === 'back') {
      body.appendChild(el('div', { class: 'muted small' }, '返回上一页：若通过点击打开了新标签页，会关闭新标签并切回原页面；否则执行浏览器的后退。'));
    }
  }

  function renderExtractProps(node, h) {
    const { field, targetEditor, loopRootFor } = h;
    const propsHostBody = propsHost.lastChild; // body div
    node.fields ||= [];
    const box = propsHostBody;

    // 子表选择
    const subNames = Object.keys(settings().subtables || {});
    const sel = el('select', { class: 'select' });
    sel.appendChild(el('option', { value: 'main' }, '主表（main）'));
    sel.appendChild(el('option', { value: 'loop_vars' }, '循环变量（loop_vars · 不输出，供内层字段 mode=var 引用）'));
    for (const n of subNames) sel.appendChild(el('option', { value: n }, `子表：${n}` + (settings().subtables[n].name && settings().subtables[n].name !== n ? `（${settings().subtables[n].name}）` : '')));
    sel.appendChild(el('option', { value: '__new__' }, '＋ 新建子表…'));
    sel.value = node.table || 'main';
    sel.addEventListener('change', () => {
      if (sel.value === '__new__') {
        const name = (prompt('新子表名（英文/数字，建议如 comments、detail_rows）') || '').trim();
        if (!name) { renderProps(); return; }
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) { toast('子表名只能包含字母/数字/下划线，且以字母或下划线开头', 'err'); renderProps(); return; }
        if (name === 'main') { toast('main 是主表保留名', 'err'); renderProps(); return; }
        settings().subtables ||= {};
        settings().subtables[name] ||= { name: name, columns: [] };
        node.table = name;
      } else node.table = sel.value;
      markDirty(); commitHistory('table', 0); renderProps();
    });
    box.appendChild(field('提取到哪个表', sel, '主表：一行一个循环项并合并所有主表字段；子表：一对多的多条数据（如评论、参数列表），需要开启「重复块」或由循环项产生多行'));
    if ((node.table || 'main') === 'loop_vars') {
      box.appendChild(el('div', { class: 'muted small', style: { marginTop: '6px', lineHeight: 1.7 } },
        '循环变量：只把值存到「当前所在循环层」，不会产生数据行。放在外层循环里（如系列循环），内层循环（商品循环）的提取字段把取值方式选为「循环变量 var」并填同名变量，就能把外层的大类名/系列名带进每条数据。'));
    }

    if (!['main', 'loop_vars'].includes(node.table || 'main')) {
      settings().subtables ||= {};
      const st = settings().subtables[node.table] ||= { name: node.table, columns: [] };
      box.appendChild(field('子表显示名/Sheet 名', (() => {
        const i = el('input', { class: 'input', value: st.name || node.table });
        i.addEventListener('input', () => { st.name = i.value; markDirty(); commitHistory('stname:' + node.table, 1200); });
        return i;
      })()));
    }

    // 重复块（循环变量不输出数据行，不需要）
    const isLoopVars = (node.table || 'main') === 'loop_vars';
    const hasRepeat = !isLoopVars && !!node.repeat;
    const repChk = el('input', { type: 'checkbox' });
    repChk.checked = hasRepeat;
    repChk.addEventListener('change', () => {
      if (repChk.checked) node.repeat = { selector_type: 'css', selector: '', nth: 0, within: 'page', max_items: 50 };
      else delete node.repeat;
      markDirty(); commitHistory('repeat', 0); renderProps();
    });
    if (!isLoopVars) box.appendChild(el('label', { class: 'row small', style: { gap: '6px', marginBottom: '8px' } }, repChk, '重复块：对每个匹配元素生成一条子表记录（评论/参数行等）'));
    if (hasRepeat) {
      node.repeat.max_items = node.repeat.max_items || 50;
      box.appendChild(el('div', { class: 'sect-title' }, '重复块元素选择器（每行）'));
      box.appendChild(targetEditor(node.repeat, { withinOptions: [['page', '整页（page）']], hint: '点击重复的每一行，例如每条评论、表格的行' }));
      box.appendChild(field('最多条数（每个父项）', h.numInput(node.repeat, 'max_items', 1)));
    }

    // 字段列表
    box.appendChild(el('div', { class: 'sect-title', style: { marginTop: '10px' } }, `字段（${node.fields.length}）`));
    node.fields.forEach((f, idx) => box.appendChild(fieldCard(node, f, idx)));

    const addBtn = el('button', { class: 'btn small add-field', onclick: () => {
      const k = uniqueKey('field_' + (node.fields.length + 1));
      const within = enclosingLoop(node.id) ? 'loop_item' : 'page';
      node.fields.push({ key: k, name: '字段' + (node.fields.length + 1), mode: 'text', target: { selector_type: 'css', selector: '', nth: 0, within } });
      markDirty(); commitHistory(); renderProps();
    } }, ic('plus'), '添加字段');
    box.appendChild(addBtn);

    function fieldCard(node, f, idx) {
      const card = el('div', { class: 'field-card' });
      const nameIn = el('input', { class: 'input', value: f.name || f.key || '', placeholder: '字段名', title: '显示的列名' });
      nameIn.addEventListener('input', () => { f.name = nameIn.value; markDirty(); commitHistory('fname:' + idx, 1200); });
      const keyIn = el('input', { class: 'input mono', value: f.key || '', placeholder: 'key（英文唯一）', title: '字段 key，任务内唯一，用作导出列的内部名' });
      keyIn.addEventListener('input', () => { f.key = keyIn.value.trim(); markDirty(); commitHistory('fkey:' + idx, 1200); });
      card.appendChild(el('div', { class: 'fc-head' },
        el('span', { class: 'badge small' }, '#' + (idx + 1)),
        nameIn, keyIn,
        el('button', { class: 'btn tiny ghost icon-btn danger', title: '删除字段', 'aria-label': '删除字段', onclick: () => { node.fields.splice(idx, 1); markDirty(); commitHistory(); renderProps(); } }, ic('x')),
      ));
      // 取值方式
      const modeSel = el('select', { class: 'select' });
      for (const [v, lab] of [['text', '元素文本 text'], ['href', '链接 href'], ['attr', '属性 attr'], ['html', 'HTML innerHTML'], ['var', '循环变量 var']]) modeSel.appendChild(el('option', { value: v }, lab));
      modeSel.value = f.mode || 'text';
      modeSel.addEventListener('change', () => { f.mode = modeSel.value; if (f.mode === 'attr' && !f.attr) f.attr = 'src'; markDirty(); commitHistory('fmode:' + idx, 0); renderProps(); });
      card.appendChild(el('div', { class: 'row', style: { marginBottom: '5px' } }, el('span', { class: 'muted small', style: { width: '62px' } }, '取值方式'), modeSel));
      if (f.mode === 'var') {
        // 循环变量取值：只填变量名，不需要选择器（配合 table=loop_vars 的提取节点使用）
        const varIn = el('input', { class: 'input mono', value: f.var || '', placeholder: '循环变量名，如 category / series' });
        varIn.addEventListener('input', () => { f.var = varIn.value.trim(); markDirty(); commitHistory('fvar:' + idx, 1200); });
        card.appendChild(el('div', { class: 'row', style: { marginBottom: '5px' } }, el('span', { class: 'muted small', style: { width: '62px' } }, '变量名'), varIn));
      } else {
        if (f.mode === 'attr') {
          const attrIn = el('input', { class: 'input', value: f.attr || '', placeholder: '属性名，如 src / data-id / class' });
          attrIn.addEventListener('input', () => { f.attr = attrIn.value.trim(); markDirty(); commitHistory('fattr:' + idx, 1200); });
          card.appendChild(el('div', { class: 'row', style: { marginBottom: '5px' } }, el('span', { class: 'muted small', style: { width: '62px' } }, '属性名'), attrIn));
        }
        f.target ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' };
        const withinOpts = [['page', '整页（page）'], ...LOOP_WITHIN_OPTIONS];
        if (node.repeat) withinOpts.push(['repeat_item', '重复项内（repeat_item）']);
        if (!withinOpts.some(o => o[0] === (f.target.within || 'page'))) f.target.within = 'page';
        card.appendChild(targetEditor(f.target, {
          withinOptions: withinOpts,
          rootSelectorFor: (w) => {
            if (w === 'repeat_item') return node.repeat ? (node.repeat.selector || '') : '';
            return loopRootFor(node.id, w);
          },
          hint: '点击页面上要提取的元素（文本/链接/属性）',
        }));
      }
      // 格式化步骤
      const fmtWrap = el('div');
      fmtWrap.style.marginTop = '6px';
      (f.format ||= []);
      fmtWrap.appendChild(el('div', { class: 'muted small', style: { marginBottom: '2px' } }, '格式化步骤（按顺序执行）'));
      f.format.forEach((op, i) => fmtWrap.appendChild(fmtRow(op, f.format, i)));
      fmtWrap.appendChild(el('button', { class: 'btn tiny', onclick: () => { f.format.push({ op: 'trim' }); markDirty(); commitHistory(); renderProps(); } }, '＋ 格式化步骤'));
      card.appendChild(fmtWrap);
      return card;
    }

    function fmtRow(op, list, i) {
      const row = el('div', { class: 'fmt-row' });
      const sel = el('select', { class: 'select' });
      for (const [k, v] of Object.entries(FORMAT_LABELS)) sel.appendChild(el('option', { value: k }, v));
      sel.value = op.op || 'trim';
      sel.addEventListener('change', () => { list[i] = { op: sel.value }; markDirty(); commitHistory('fmt:' + i, 0); renderProps(); });
      row.appendChild(sel);
      const mk = (key, ph) => {
        const inp = el('input', { class: 'input grow', placeholder: ph, value: op[key] ?? '' });
        inp.addEventListener('input', () => { op[key] = inp.value; markDirty(); commitHistory('fmtf:' + i + ':' + key, 1200); });
        return inp;
      };
      if (op.op === 'replace') { row.appendChild(mk('find', '查找')); row.appendChild(mk('replace', '替换为')); }
      else if (op.op === 'regex') { row.appendChild(mk('pattern', '正则')); row.appendChild(mk('replacement', '替换为')); }
      else if (op.op === 'prefix' || op.op === 'suffix') row.appendChild(mk('text', '文本'));
      row.appendChild(el('button', { class: 'btn tiny ghost icon-btn danger', title: '移除格式化步骤', 'aria-label': '移除格式化步骤', onclick: () => { list.splice(i, 1); markDirty(); commitHistory(); renderProps(); } }, ic('x')));
      return row;
    }
  }

  // ================= 调试抽屉 =================
  function renderDbg() {
    dbgLogsBtn.classList.toggle('active', dbgTab === 'logs');
    dbgDataBtn.classList.toggle('active', dbgTab === 'data');
    dbgBody.innerHTML = '';
    if (dbgTab === 'logs') {
      if (!logs.length) {
        dbgBody.appendChild(el('div', { class: 'panel-empty' }, ic('terminal', 'pe-ic'),
          el('div', null, '还没有日志'),
          el('div', { class: 'pe-sub' }, '点击「测试选中」或「运行到选中」后，这里显示每个步骤的执行日志')));
        return;
      }
      const list = el('div', { class: 'log-list' });
      for (const l of logs.slice(-300)) {
        const lv = { info: 'INFO', warn: 'WARN', error: 'ERROR', success: 'OK' }[l.level] || l.level;
        const line = el('div', { class: 'log-line ' + (l.level || 'info') },
          el('span', { class: 'lv' }, lv),
          l.node_id ? el('span', { class: 'nid' }, `[${l.node_id}]`) : null,
          el('span', { class: 'msg' }, l.message || ''));
        list.appendChild(line);
        if (l.shot) list.appendChild(el('img', { class: 'dbg-shot', src: l.shot, alt: '失败截图' }));
      }
      dbgBody.appendChild(list);
      dbgBody.scrollTop = dbgBody.scrollHeight;
    } else {
      const subNames = Object.keys(previewSubs).filter(k => (previewSubs[k] || []).length);
      const hasMain = previewRows.length > 0;
      if (!hasMain && !subNames.length) {
        dbgBody.appendChild(el('div', { class: 'panel-empty' }, ic('table', 'pe-ic'),
          el('div', null, '还没有提取到数据'),
          el('div', { class: 'pe-sub' }, '调试运行后这里显示提取结果预览')));
        return;
      }
      const ids = [...(hasMain ? ['main'] : []), ...subNames.map(n => 'sub:' + n)];
      if (!ids.includes(dbgTable)) dbgTable = ids[0];
      const chips = el('div', { class: 'dbg-tables' });
      if (hasMain) {
        chips.appendChild(el('button', { class: 'dbg-tab' + (dbgTable === 'main' ? ' active' : ''), type: 'button', onclick: () => { dbgTable = 'main'; renderDbg(); } },
          ic('table'), '主表', el('span', { class: 'dbg-tab-n' }, String(previewRows.length))));
      }
      for (const n of subNames) {
        chips.appendChild(el('button', { class: 'dbg-tab' + (dbgTable === 'sub:' + n ? ' active' : ''), type: 'button', onclick: () => { dbgTable = 'sub:' + n; renderDbg(); } },
          ic('pages'), '子表 ' + n, el('span', { class: 'dbg-tab-n' }, String(previewSubs[n].length))));
      }
      dbgBody.appendChild(chips);
      const host = el('div');
      dbgBody.appendChild(host);
      if (dbgTable === 'main') {
        const cols = [];
        for (const r of previewRows) for (const k of Object.keys(r.data || {})) if (!cols.includes(k)) cols.push(k);
        const tb = el('tbody');
        for (const r of previewRows) tb.appendChild(el('tr', null, el('td', { class: 'mono' }, String(r.seq)), ...cols.map(k => el('td', { class: 'wrap' }, String(r.data[k] ?? '')))));
        host.appendChild(el('div', { class: 'table-scroll' }, el('table', { class: 'table table-compact' }, el('thead', null, el('tr', null, el('th', null, '#'), ...cols.map(c => el('th', null, c)))), tb)));
      } else {
        const rows = previewSubs[dbgTable.slice(4)] || [];
        const scols = [];
        for (const r of rows) for (const k of Object.keys(r)) if (!scols.includes(k)) scols.push(k);
        const tb = el('tbody');
        for (const r of rows) tb.appendChild(el('tr', null, ...scols.map(k => el('td', { class: 'wrap' }, String(r[k] ?? '')))));
        host.appendChild(el('div', { class: 'table-scroll' }, el('table', { class: 'table table-compact' }, el('thead', null, el('tr', null, ...scols.map(c => el('th', null, c)))), tb)));
      }
    }
  }
}

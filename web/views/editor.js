// 流程编辑器：嵌套块画布 + 属性面板 + 实时投屏选点 + 启发式自动识别 + 调试
import { api, el, ic, toast, openModal, uid } from '../lib/ui.js?v=20261230d';
import { Screencast } from '../components/screencast.js?v=20261230d';
import { DesktopPreview } from '../components/desktop_preview.js?v=20261230d';
import { NODE_META, NODE_ORDER, LOOP_TYPES, FILTER_OP_LABELS, renderFlow, nodeSummary } from '../components/flow_canvas.js?v=20261230d';
import { DataModelEditor } from '../components/data_model_editor.js?v=20261230d';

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
  let pageMenuEl = null;
  let pageMenuHeld = false; // 桌面模式：页面跳转菜单打开时临时隐藏原生内嵌视图（否则菜单会被视图挡住）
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
  let editorView = 'flow';      // flow | model
  let modelEditor = null;
  let debugWaiters = [];
  // 编辑器布局偏好：步骤工具箱收起状态 + 流程列宽度（拖动分栏调整，localStorage 记忆）
  let toolboxCollapsed = false;
  try { toolboxCollapsed = localStorage.getItem('wb_editor_toolbox_collapsed') === '1'; } catch (e) { toolboxCollapsed = false; }
  let leftColWidth = 0; // 0 = 使用默认宽度（随窗口响应）
  try {
    const savedW = Number(localStorage.getItem('wb_editor_left_w') || 0);
    if (savedW >= 220 && savedW <= 600) leftColWidth = Math.round(savedW);
  } catch (e) { leftColWidth = 0; }
  // 流程编辑辅助状态：循环收起 / 搜索 / 复制粘贴 / 缩略导航
  const collapsedLoops = new Set();
  try {
    const arr = JSON.parse(localStorage.getItem('wb_editor_collapsed_loops') || '[]');
    if (Array.isArray(arr)) arr.forEach((x) => collapsedLoops.add(String(x)));
  } catch (e) { /* ignore */ }
  let nodeSearch = '';
  let searchCursor = 0;
  let searchTimer = null;
  let clipboardNode = null;
  let miniRaf = 0;
  let flowMiniRo = null;
  // 撤销 / 重做：保存 flow + settings + model 的 JSON 快照栈（最多 100 步）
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
  const btnHelp = el('button', { class: 'btn small ghost icon-btn', onclick: openShortcutHelp, title: '快捷键与操作提示（按 ? 也可打开）', 'aria-label': '快捷键与操作提示' }, ic('help'));
  const btnHealth = el('button', { class: 'btn small ghost', onclick: () => openHealthModal(), title: '巡检当前页面下流程中所有选择器的匹配数量与样例值' }, ic('activity'), '巡检');
  const btnSettings = el('button', { class: 'btn small ghost', onclick: openSettings, title: '运行设置：请求间隔 / 节点重试 / 跨运行去重', 'aria-label': '运行设置' }, ic('edit'), '设置');
  const headedChk = el('input', { type: 'checkbox' });
  headedChk.checked = isDesktopMode() || !settings().headless;
  if (isDesktopMode()) headedChk.disabled = true;
  headedChk.addEventListener('change', () => toggleHeaded(headedChk.checked));
  const sessionTag = el('span', { class: 'badge small' });
  const testGroup = el('span', { class: 'ed-toolgroup' }, btnTest, btnRunTo);
  const headedSwitch = el('label', {
    class: 'switch',
    title: isDesktopMode()
      ? '桌面原型：内嵌 Chromium 视图直接渲染页面，无需切换有头/无头'
      : '有头：打开真实浏览器窗口（默认关闭，所有操作可在页面内投屏中完成）',
  }, headedChk, el('span', { class: 'switch-track' }), el('span', { class: 'switch-label' }, isDesktopMode() ? '内嵌' : '有头'));
  const toolbar = el('div', { class: 'ed-toolbar' },
    el('a', { class: 'btn small ghost icon-btn', href: '#/tasks', title: '返回任务列表', 'aria-label': '返回任务列表' }, ic('arrowLeft')),
    el('div', { class: 'ed-title' }, nameInput, dirtyTag),
    el('span', { class: 'spacer' }),
    el('span', { class: 'ed-toolgroup hist-group', role: 'group', 'aria-label': '撤销重做' }, btnUndo, btnRedo),
    btnSave, btnAuto, testGroup,
    btnRun, btnSettings, btnHelp, btnHealth, btnDom, headedSwitch, sessionTag,
  );
  const tabFlowBtn = el('button', { class: 'ed-vtab active', type: 'button', role: 'tab', 'aria-selected': 'true', onclick: () => switchEditorView('flow') }, ic('list'), el('span', null, '流程编辑'));
  const tabModelBtn = el('button', { class: 'ed-vtab', type: 'button', role: 'tab', 'aria-selected': 'false', onclick: () => switchEditorView('model') }, ic('database'), el('span', null, '数据模型'));
  const viewTabs = el('div', { class: 'ed-viewtabs', role: 'tablist', 'aria-label': '编辑器视图' },
    tabFlowBtn, tabModelBtn,
    el('span', { class: 'ed-vtabs-hint' }, '流程节点负责页面动作与取数；数据模型决定字段最终输出到哪些表/列、表连接与宽表导出'),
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
  const isTypingEl = (t) => {
    const tag = t && t.tagName ? t.tagName : '';
    const type = (t && t.type ? String(t.type) : '').toLowerCase();
    return tag === 'TEXTAREA' || tag === 'SELECT'
      || (tag === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'file', 'range', 'color'].includes(type))
      || !!(t && t.isContentEditable);
  };
  const onKeyNodeOps = (e) => {
    if (destroyed || editorView !== 'flow') return;
    if (isTypingEl(e.target)) return;
    if (document.querySelector('.modal-backdrop')) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = String(e.key || '');
    if (mod && !e.shiftKey && !e.altKey && (key === 'c' || key === 'C')) {
      if (!selectedId) return;
      const selTxt = (window.getSelection && String(window.getSelection() || '')) || '';
      if (selTxt.trim()) return; // 用户选中了页面文字：保留浏览器原生复制
      if (copySelectedNode()) e.preventDefault();
    } else if (mod && !e.shiftKey && !e.altKey && (key === 'v' || key === 'V')) {
      if (!clipboardNode) return;
      if (pasteNode()) e.preventDefault();
    } else if (key === 'Delete' && !mod && !e.altKey) {
      if (selectedId && flowNode(selectedId)) { e.preventDefault(); deleteNode(selectedId); }
    } else if (key === '?' && !mod) {
      e.preventDefault(); openShortcutHelp();
    }
  };
  document.addEventListener('keydown', onKeyNodeOps);

  // 工具箱（标题栏可点击收起/展开，收起后流程区占满整列高度）
  const toolbox = el('div', { class: 'toolbox' });
  for (const t of NODE_ORDER) {
    const meta = NODE_META[t];
    toolbox.appendChild(el('button', { class: 'tool-btn', title: '添加「' + meta.label + '」（若选中循环节点则加为其子步骤）', onclick: () => addToolNode(t) },
      ic(meta.icon, 'tool-ic tint-' + meta.tint), el('span', null, meta.label)));
  }
  const tbNote = el('span', { class: 'panel-note' });
  const tbCaret = el('span', { class: 'tb-caret' }, ic('chevronDown'));
  const toolboxHead = el('div', {
    class: 'panel-head tb-head', role: 'button', tabindex: '0',
    'aria-label': '收起或展开步骤工具箱',
  }, el('span', { class: 'tb-title' }, '步骤工具箱'), tbNote, tbCaret);
  const toolboxPanel = el('div', { class: 'ed-tb-panel' }, toolboxHead, toolbox);
  function syncToolboxUi() {
    toolboxPanel.classList.toggle('collapsed', toolboxCollapsed);
    toolboxHead.setAttribute('aria-expanded', String(!toolboxCollapsed));
    tbNote.textContent = toolboxCollapsed ? '已收起 · 点击展开' : '点击添加 · 点击标题收起';
    toolboxHead.title = toolboxCollapsed ? '展开步骤工具箱' : '收起步骤工具箱（让流程区显示更多步骤）';
  }
  function syncPreviewBounds() {
    if (sc && typeof sc.syncBounds === 'function') sc.syncBounds();
  }
  function toggleToolbox(force) {
    toolboxCollapsed = typeof force === 'boolean' ? force : !toolboxCollapsed;
    try { localStorage.setItem('wb_editor_toolbox_collapsed', toolboxCollapsed ? '1' : '0'); } catch (e) { /* ignore */ }
    syncToolboxUi();
    requestAnimationFrame(syncPreviewBounds);
    setTimeout(syncPreviewBounds, 220);
  }
  toolboxHead.addEventListener('click', () => toggleToolbox());
  toolboxHead.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleToolbox(); }
  });
  syncToolboxUi();

  // 流程列右缘拖拽调宽（双击恢复默认宽度）
  const resizeHandle = el('div', {
    class: 'ed-resize', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': '拖动调整流程列宽度',
    title: '拖动调整流程列宽度（双击恢复默认）',
  });
  const flowHost = el('div');
  const flowMini = el('div', { class: 'flow-mini hidden', title: '流程缩略导航：点击或拖动快速滚动' });
  const flowWrap = el('div', { class: 'flow-wrap' }, flowHost);
  const flowArea = el('div', { class: 'flow-area' }, flowWrap, flowMini);
  const btnCopyNode = el('button', { class: 'btn tiny ghost icon-btn fh-btn', type: 'button', title: '复制选中步骤（含子步骤，Ctrl+C）', 'aria-label': '复制选中步骤', disabled: true, onclick: () => copySelectedNode() }, ic('copy'));
  const btnPasteNode = el('button', { class: 'btn tiny ghost icon-btn fh-btn', type: 'button', title: '粘贴步骤（Ctrl+V；选中循环则粘贴为其子步骤，选中普通步骤则插在其后）', 'aria-label': '粘贴步骤', disabled: true, onclick: () => pasteNode() }, ic('clipboard'));
  const searchInput = el('input', { class: 'flow-search-in', type: 'search', placeholder: '搜索步骤（标题/选择器/字段）', 'aria-label': '搜索流程步骤', spellcheck: 'false' });
  const searchCount = el('span', { class: 'flow-search-count' }, '');
  const btnSearchPrev = el('button', { class: 'btn tiny ghost icon-btn fs-btn fs-prev', type: 'button', title: '上一个匹配（Shift+Enter）', 'aria-label': '上一个匹配', onclick: () => cycleSearch(-1) }, ic('chevronDown'));
  const btnSearchNext = el('button', { class: 'btn tiny ghost icon-btn fs-btn fs-next', type: 'button', title: '下一个匹配（Enter）', 'aria-label': '下一个匹配', onclick: () => cycleSearch(1) }, ic('chevronDown'));
  const btnSearchClear = el('button', { class: 'btn tiny ghost icon-btn fs-btn', type: 'button', title: '清除搜索（Esc）', 'aria-label': '清除搜索', onclick: () => { searchInput.value = ''; applySearch(''); searchInput.focus(); } }, ic('x'));
  const flowSearch = el('div', { class: 'flow-search' },
    ic('search', 'fs-ic'), searchInput, searchCount, btnSearchPrev, btnSearchNext, btnSearchClear);
  const leftCol = el('div', { class: 'ed-col left' },
    toolboxPanel,
    el('div', { class: 'panel-head flow-head' },
      el('span', null, '流程'),
      el('span', { class: 'flow-head-actions' }, btnCopyNode, btnPasteNode),
    ),
    flowSearch,
    flowArea,
    resizeHandle,
  );
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { if (!destroyed) applySearch(searchInput.value); }, 160);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(searchTimer);
      if (searchInput.value !== nodeSearch) applySearch(searchInput.value);
      else cycleSearch(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      searchInput.value = '';
      applySearch('');
    }
  });
  let miniDrag = false;
  flowMini.addEventListener('pointerdown', (e) => {
    if (flowMini.classList.contains('hidden')) return;
    e.preventDefault();
    miniDrag = true;
    try { flowMini.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    miniScrollTo(e.clientY);
  });
  flowMini.addEventListener('pointermove', (e) => { if (miniDrag) miniScrollTo(e.clientY); });
  flowMini.addEventListener('pointerup', () => { miniDrag = false; });
  flowMini.addEventListener('pointercancel', () => { miniDrag = false; });
  flowWrap.addEventListener('scroll', () => renderMiniViewport(), { passive: true });

  // 投屏
  const urlInput = el('input', { class: 'url', placeholder: 'https://...', value: '', spellcheck: 'false', 'aria-label': '当前网址' });
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doGoto(); });
  const btnBack = el('button', { class: 'sc-ibtn', title: '后退', 'aria-label': '后退', onclick: () => doBack() }, ic('arrowLeft'));
  const btnReload = el('button', { class: 'sc-ibtn', title: '刷新页面', 'aria-label': '刷新页面', onclick: () => doReload() }, ic('refresh'));
  const btnGo = el('button', { class: 'sc-go', onclick: doGoto }, '前往');
  const btnPages = el('button', { class: 'sc-ibtn sc-pages-btn', type: 'button', title: '跳转到流程里的页面（不用手动输入网址）', 'aria-label': '页面跳转', onclick: (e) => { e.stopPropagation(); openPageMenu(); } }, ic('list'));
  const btnModeBrowse = el('button', { class: 'sc-seg-btn', onclick: () => manualMode('browse'), title: '浏览模式：直接操作画面' }, ic('cursor'), '浏览');
  const btnModePick = el('button', { class: 'sc-seg-btn pick', onclick: () => manualMode('pick'), title: '选点模式：点击画面元素并选择操作' }, ic('target'), '选点');
  const btnPreviewFocus = el('button', {
    class: 'sc-ibtn sc-focus-btn', type: 'button', title: '放大浏览界面（隐藏左右侧栏与调试面板，再点还原）',
    'aria-label': '放大浏览界面', 'aria-pressed': 'false', onclick: () => togglePreviewFocus(),
  }, ic('maximize'));
  const scBar = el('div', { class: 'sc-bar' }, btnBack, btnReload, btnPages, urlInput, btnGo, el('span', { class: 'sc-seg' }, btnModeBrowse, btnModePick), btnPreviewFocus);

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

  const modelPane = el('div', { class: 'ed-model hidden' });
  const root = el('div', { class: 'editor' }, toolbar, viewTabs, edBody, modelPane, debugDrawer);
  app.appendChild(root);

  // ---------------- 布局：流程列宽度（拖拽 / 记忆） ----------------
  function applyLeftWidth(w) {
    leftColWidth = Math.max(0, Math.round(w));
    if (leftColWidth > 0) root.style.setProperty('--ed-left-w', leftColWidth + 'px');
    else root.style.removeProperty('--ed-left-w');
  }
  function maxLeftWidth() { return Math.max(240, Math.min(600, Math.round(window.innerWidth * 0.46))); }
  let resizingDrag = null;
  function onResizeMove(e) {
    if (!resizingDrag) return;
    const x = (e.touches && e.touches[0]) ? e.touches[0].clientX : e.clientX;
    applyLeftWidth(Math.max(220, Math.min(maxLeftWidth(), x - resizingDrag.left)));
    syncPreviewBounds();
  }
  function onResizeEnd() {
    if (!resizingDrag) return;
    resizingDrag = null;
    resizeHandle.classList.remove('dragging');
    document.body.classList.remove('ed-resizing');
    window.removeEventListener('pointermove', onResizeMove);
    window.removeEventListener('pointerup', onResizeEnd);
    window.removeEventListener('pointercancel', onResizeEnd);
    window.removeEventListener('blur', onResizeEnd);
    try { localStorage.setItem('wb_editor_left_w', String(leftColWidth)); } catch (e) { /* ignore */ }
    syncPreviewBounds();
  }
  resizeHandle.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    resizingDrag = { left: leftCol.getBoundingClientRect().left };
    resizeHandle.classList.add('dragging');
    document.body.classList.add('ed-resizing');
    window.addEventListener('pointermove', onResizeMove);
    window.addEventListener('pointerup', onResizeEnd);
    window.addEventListener('pointercancel', onResizeEnd);
    window.addEventListener('blur', onResizeEnd);
  });
  resizeHandle.addEventListener('dblclick', () => {
    applyLeftWidth(0);
    try { localStorage.removeItem('wb_editor_left_w'); } catch (e) { /* ignore */ }
    syncPreviewBounds();
  });
  applyLeftWidth(leftColWidth);

  // ---------------- 初始化 ----------------
  resetHistory();
  if (typeof ResizeObserver !== 'undefined') {
    flowMiniRo = new ResizeObserver(() => scheduleMiniMap());
    flowMiniRo.observe(flowWrap);
  }
  renderFlowOnly();
  renderProps();
  renderDbg();
  updateSessionTag();
  updateEditorViewUi();
  ensureSession();

  return { destroy() {
    destroyed = true;
    onResizeEnd();
    document.body.classList.remove('ed-resizing');
    clearTimeout(recoverTimer);
    document.removeEventListener('keydown', onKeySave);
    document.removeEventListener('keydown', onKeyPick);
    document.removeEventListener('keydown', onKeyHistory);
    document.removeEventListener('keydown', onKeyNodeOps);
    clearTimeout(searchTimer);
    if (miniRaf) { cancelAnimationFrame(miniRaf); miniRaf = 0; }
    if (flowMiniRo) { try { flowMiniRo.disconnect(); } catch (e) { /* ignore */ } flowMiniRo = null; }
    clearTimeout(previewTimer);
    clearTimeout(scrollPreviewTimer);
    if (desktopNavUnsub) { try { desktopNavUnsub(); } catch (e) { /* ignore */ } desktopNavUnsub = null; }
    if (desktopTabsUnsub) { try { desktopTabsUnsub(); } catch (e) { /* ignore */ } desktopTabsUnsub = null; }
    if (desktopKeyUnsub) { try { desktopKeyUnsub(); } catch (e) { /* ignore */ } desktopKeyUnsub = null; }
    if (isDesktopMode()) { try { if (window.wbDesktop.setPickKeys) window.wbDesktop.setPickKeys(false); } catch (e) { /* ignore */ } }
    closePageMenu();
    if (modelEditor) { modelEditor.destroy(); modelEditor = null; }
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
    try { return JSON.stringify({ flow: task.flow, settings: task.settings, model: task.model || null }); } catch (e) { return ''; }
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
    if (obj.model !== undefined) task.model = obj.model;
    histIndex = idx; histLastKey = ''; histLastAt = 0;
    if (selectedId && !flowNode(selectedId)) selectedId = null;
    dirty = true; dirtyTag.classList.remove('hidden');
    renderFlowOnly(); renderProps(); updateHistoryUi();
    if (editorView === 'model') mountModelEditor(); else if (modelEditor) { modelEditor.destroy(); modelEditor = null; }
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

  // ================= 视图切换：流程编辑 / 数据模型 =================
  function updateEditorViewUi() {
    const isModel = editorView === 'model';
    tabFlowBtn.classList.toggle('active', !isModel);
    tabModelBtn.classList.toggle('active', isModel);
    tabFlowBtn.setAttribute('aria-selected', String(!isModel));
    tabModelBtn.setAttribute('aria-selected', String(isModel));
    btnAuto.classList.toggle('hidden', isModel);
    testGroup.classList.toggle('hidden', isModel);
    btnDom.classList.toggle('hidden', isModel);
    btnHealth.classList.toggle('hidden', isModel);
    headedSwitch.classList.toggle('hidden', isModel);
    edBody.classList.toggle('hidden', isModel);
    modelPane.classList.toggle('hidden', !isModel);
    root.classList.toggle('view-model', isModel);
    if (isModel) debugDrawer.classList.add('hidden'); else debugDrawer.classList.remove('hidden');
    // 桌面外壳的内嵌浏览器是原生视图，悬浮在网页之上：切到数据模型时必须隐藏，切回流程编辑后再显示
    if (isDesktopMode() && sc && typeof sc.setVisible === 'function') sc.setVisible(!isModel);
  }

  function mountModelEditor() {
    if (modelEditor) { modelEditor.destroy(); modelEditor = null; }
    modelPane.innerHTML = '';
    modelEditor = new DataModelEditor(modelPane, {
      model: task.model,
      onChange: (key, coalesceMs) => { markDirty(); commitHistory('model:' + key, coalesceMs || 0); },
    });
  }

  async function syncModelWithFlow() {
    try {
      const res = await api('POST', '/api/model/normalize', { flow: task.flow, settings: task.settings, model: task.model });
      const before = JSON.stringify(task.model || null);
      task.model = res.model;
      if (res.base_schema) task.base_schema = res.base_schema;
      if (JSON.stringify(task.model) !== before) { markDirty(); commitHistory('model_sync', 0); }
      return true;
    } catch (e) { toast('同步数据模型失败：' + e.message, 'err', 4500); return false; }
  }

  async function switchEditorView(view) {
    if (view === editorView) return;
    if (view === 'model') {
      if (!(await syncModelWithFlow())) return;
      editorView = 'model';
      updateEditorViewUi();
      mountModelEditor();
      if (sc && mode === 'pick') exitPick();
      clearPreviewOverlay();
    } else {
      editorView = 'flow';
      updateEditorViewUi();
      if (modelEditor) { modelEditor.destroy(); modelEditor = null; }
      modelPane.innerHTML = '';
      autoPreviewNode();
    }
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
          visible: editorView !== 'model',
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
      case 'log': {
        const entry = { level: msg.level || 'info', message: msg.message || '', node_id: msg.node_id || '' };
        logs.push(entry);
        if (logs.length > 500) logs.splice(0, logs.length - 500);
        appendDbgLogs([entry]);
        break;
      }
      case 'data':
        if (msg.data) {
          previewRows.push({ seq: msg.seq, data: msg.data, subtables: msg.subtables || {} });
          for (const [k, rows] of Object.entries(msg.subtables || {})) (previewSubs[k] ||= []).push(...rows);
        }
        dbgStats.textContent = statsText(msg.stats);
        if (dbgTab === 'data') renderDbg();
        break;
      case 'shot': {
        const entry = { level: 'error', message: '失败截图', node_id: msg.node_id || '', shot: msg.data };
        logs.push(entry);
        appendDbgLogs([entry]);
        break;
      }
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

  function flowPageLinks() {
    const out = [];
    const seen = new Set();
    (function walk(list) {
      for (const n of list || []) {
        if (n.type === 'open') {
          const raw = String(n.url || '').trim();
          if (validNavUrl(raw) && !seen.has(raw)) {
            seen.add(raw);
            let host = '';
            try { host = new URL(raw).host; } catch (e) { host = ''; }
            const t = String(n.title || '').trim();
            const label = t ? (t.length > 26 ? t.slice(0, 26) + '…' : t) : (host || raw.slice(0, 40));
            out.push({ nodeId: n.id, label, title: t, host, url: raw });
          }
        }
        if (n.children) walk(n.children);
      }
    })(flow().flow);
    return out;
  }

  /** 可作为跳转/标签页目标的网址：http(s) 且带主机名，不含翻页模板占位符 */
  function validNavUrl(u) {
    const s = String(u || '').trim();
    if (!/^https?:\/\//i.test(s) || s.includes('{page}')) return false;
    try { return !!new URL(s).hostname; } catch (e) { return false; }
  }

  async function jumpToUrl(url, opts = {}) {
    const u = String(url || '').trim();
    if (!u) { if (!opts.silent) toast('网址为空', 'err'); return false; }
    if (u.includes('{page}')) { if (!opts.silent) toast('该网址是翻页模板（含 {page}），请用地址栏输入具体页码地址', 'err', 3200); return false; }
    if (isDesktopMode()) {
      try {
        const r = await window.wbDesktop.goto(u);
        if (r && r.error) { if (!opts.silent) toast(r.error, 'err'); return false; }
      } catch (e) {
        if (!opts.silent) toast(e.message || '打开网址失败', 'err');
        return false;
      }
    } else {
      if (!sessionId) { if (!opts.silent) toast('浏览器会话尚未就绪，请稍候再试', 'err'); return false; }
      try {
        const r = await api('POST', `/api/editor/${sessionId}/goto`, { url: u });
        if (r && r.ok === false) { if (!opts.silent) toast(r.error || '打开网址失败', 'err'); return false; }
      } catch (e) {
        if (!opts.silent) toast(e.message || '打开网址失败', 'err');
        return false;
      }
    }
    return true;
  }

  async function doGoto() {
    const u = urlInput.value.trim();
    if (!u) return;
    await jumpToUrl(u);
  }

  function closePageMenu() {
    if (pageMenuEl) { try { pageMenuEl.remove(); } catch (e) { /* ignore */ } pageMenuEl = null; }
    document.removeEventListener('mousedown', onPageMenuOutside, true);
    document.removeEventListener('keydown', onPageMenuKey, true);
    if (pageMenuHeld) {
      pageMenuHeld = false;
      try { window.wbDesktop.holdView(false); } catch (e) { /* ignore */ }
    }
  }
  function onPageMenuOutside(e) {
    if (pageMenuEl && !pageMenuEl.contains(e.target) && e.target !== btnPages && !btnPages.contains(e.target)) closePageMenu();
  }
  function onPageMenuKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); closePageMenu(); }
  }
  function openPageMenu() {
    if (pageMenuEl) { closePageMenu(); return; }
    const links = flowPageLinks();
    const menu = el('div', { class: 'pick-menu page-jump-menu', role: 'menu', 'aria-label': '流程页面跳转' });
    menu.appendChild(el('div', { class: 'pm-title' }, links.length ? '流程里的页面 · 点击直接跳转' : '流程里还没有可跳转的页面'));
    if (!links.length) {
      menu.appendChild(el('div', { class: 'pj-empty muted small' }, '在流程里添加「打开网页」步骤并填写网址后，这里会出现快捷跳转'));
    }
    for (const p of links) {
      menu.appendChild(el('button', {
        class: 'pm-item pj-item', type: 'button', role: 'menuitem', title: p.url,
        onclick: async () => {
          closePageMenu();
          const ok = await jumpToUrl(p.url);
          if (ok) toast('已跳转：' + p.label, 'ok', 1500);
        },
      },
        ic('globe'),
        el('span', { class: 'pj-text' }, el('span', { class: 'pj-label' }, p.label), el('span', { class: 'pj-url mono' }, p.url)),
      ));
    }
    // 桌面模式：原生内嵌 Chromium 视图永远浮在 DOM 之上，会盖住 fixed 菜单——先临时隐藏视图，关闭菜单时恢复
    if (isDesktopMode() && window.wbDesktop && typeof window.wbDesktop.holdView === 'function' && !pageMenuHeld) {
      try { window.wbDesktop.holdView(true); pageMenuHeld = true; } catch (e) { pageMenuHeld = false; }
    }
    document.body.appendChild(menu);
    const r = btnPages.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.width = 'min(460px, 92vw)';
    const bw = menu.offsetWidth || 320;
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - bw - 8)) + 'px';
    menu.style.top = Math.min(r.bottom + 6, window.innerHeight - 280) + 'px';
    pageMenuEl = menu;
    setTimeout(() => {
      if (!pageMenuEl) return;
      document.addEventListener('mousedown', onPageMenuOutside, true);
      document.addEventListener('keydown', onPageMenuKey, true);
    }, 0);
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
      const saved = await api('PUT', '/api/tasks/' + taskId, { name: task.name.trim() || '未命名任务', description: task.description || '', flow: task.flow, settings: task.settings, model: task.model });
      task = Object.assign(saved, { session: task.session });
      nameInput.value = task.name;
      clearDirty();
      renderFlowOnly();
      renderProps();
      if (editorView === 'model' && modelEditor) modelEditor.setModel(task.model);
      toast('已保存', 'ok');
      return true;
    } catch (e) { toast(e.message, 'err', 4500); return false; }
  }

  function openShortcutHelp() {
    const rows = [
      ['保存任务', 'Ctrl + S'],
      ['撤销 / 重做', 'Ctrl + Z / Ctrl + Shift + Z（或 Ctrl + Y）'],
      ['复制选中步骤（含子步骤）', 'Ctrl + C'],
      ['粘贴步骤（选中循环→作为子步骤；选中普通步骤→插在其后）', 'Ctrl + V'],
      ['删除选中步骤', 'Delete'],
      ['搜索流程步骤（下一个 / 上一个 / 清除）', '流程区搜索框 Enter / Shift+Enter / Esc'],
      ['展开 / 收起循环块', '循环步骤左侧箭头'],
      ['调整流程列宽度（恢复默认）', '拖动流程区右缘（双击恢复）'],
      ['选点：父级 / 子级 / 前一个 / 后一个', '↑ / ↓ / ← / →'],
      ['选点：确认 / 取消', 'Enter / Esc'],
      ['放大 / 还原浏览界面', '投屏工具栏放大按钮'],
      ['打开本面板', '?'],
    ];
    const body = el('div', { class: 'shortcut-help' },
      ...rows.map(([name, key]) => el('div', { class: 'sc-row' },
        el('span', { class: 'sc-name' }, name),
        el('kbd', { class: 'sc-key' }, key),
      )),
      el('div', { class: 'muted small', style: { marginTop: '6px' } }, '提示：焦点在输入框/下拉框里时，Ctrl+C / Ctrl+V / Delete 走浏览器原生文本编辑，不会操作流程节点。'),
    );
    openModal('快捷键与操作提示', body, [{ label: '知道了', class: 'primary' }]);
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
    const notifyChk = el('input', { type: 'checkbox' });
    notifyChk.checked = s.notify_on_done !== false;
    const notifySilentChk = el('input', { type: 'checkbox' });
    notifySilentChk.checked = !!s.notify_silent;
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
      el('div', { class: 'sect-title' }, '桌面通知（桌面版）'),
      el('label', { class: 'row small', style: { gap: '8px', marginTop: '2px' } }, notifyChk,
        el('span', null, '运行完成 / 失败时发送系统通知（窗口最小化到托盘也能看到）')),
      el('label', { class: 'row small', style: { gap: '8px', marginTop: '4px' } }, notifySilentChk,
        el('span', null, '静音通知：不播放提示音（运行中不想被打扰时勾选）')),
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
        s.notify_on_done = !!notifyChk.checked;
        s.notify_silent = !!notifySilentChk.checked;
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

  async function debugRun(kind, opts = {}) {
    if (debugRunning) { if (!opts.silent) toast('正在调试中…'); return null; }
    if (!sessionId) { if (!opts.silent) toast('浏览器会话尚未就绪', 'err'); return null; }
    const nodeId = opts.nodeId || selectedId;
    if (!nodeId) { if (!opts.silent) toast('请先在流程中选中一个节点', 'err'); return null; }
    const node = flowNode(nodeId);
    if (dirty && !(await save())) return null;
    let waiter = null;
    try {
      logs.push({ level: 'info', message: `—— ${kind === 'node' ? '测试选中节点' : '运行到选中节点'}：${(node || {}).title || nodeId} ——` });
      previewRows = []; previewSubs = {};
      Object.keys(previewSubs).forEach(k => delete previewSubs[k]);
      dbgStats.textContent = '';
      runningId = null; failedId = null;
      debugRunning = true;
      renderFlowOnly(); renderDbg();
      if (opts.awaitDone) {
        waiter = new Promise((resolve) => {
          const entry = { resolve, timer: null };
          entry.timer = setTimeout(() => {
            debugWaiters = debugWaiters.filter((w) => w !== entry);
            resolve({ status: 'timeout', error: '调试等待超时' });
          }, opts.timeoutMs || 180000);
          debugWaiters.push(entry);
        });
      }
      await api('POST', `/api/editor/${sessionId}/debug`, { task_id: taskId, node_id: nodeId, mode: kind });
      if (opts.awaitDone) return await waiter;
      return true;
    } catch (e) {
      debugRunning = false;
      if (!opts.silent) toast(e.message, 'err', 4500);
      renderFlowOnly();
      return null;
    }
  }

  /** 调试运行中的节点状态变化：只切换 running/failed 类，不重建流程 DOM（避免运行/切换时闪烁、丢失 hover 与滚动位置） */
  function syncFlowRunStates() {
    flowHost.querySelectorAll('.node').forEach((elx) => {
      const id = elx.dataset.id;
      elx.classList.toggle('running', !!runningId && id === runningId);
      elx.classList.toggle('failed', !!failedId && id === failedId);
    });
  }

  function onNodeEvent(msg) {
    if (msg.phase === 'start') {
      runningId = msg.node_id; failedId = null;
      syncFlowRunStates();
    } else if (msg.phase === 'end') {
      if (runningId === msg.node_id) runningId = null;
      if (!msg.ok) failedId = msg.node_id;
      const entry = { level: msg.ok ? 'success' : 'error', message: `${msg.ok ? '完成' : '失败'} · ${msg.title || msg.node_id}${msg.error ? ' — ' + msg.error : ''}（${msg.elapsed_ms ?? 0}ms）`, node_id: msg.node_id || '' };
      logs.push(entry);
      syncFlowRunStates();
      appendDbgLogs([entry]);
    }
  }

  function onDebugDone(msg) {
    debugRunning = false; runningId = null;
    const entry = { level: msg.status === 'success' ? 'success' : msg.status === 'stopped' ? 'warn' : 'error', message: `—— 调试${msg.status === 'success' ? '完成' : msg.status === 'stopped' ? '已停止' : '失败'}${msg.error ? '：' + msg.error : ''}（${msg.elapsed_ms ?? 0}ms）——` };
    logs.push(entry);
    if (msg.stats) dbgStats.textContent = statsText(msg.stats);
    if (msg.error && msg.status === 'failed' && !msg._silent) toast('调试失败：' + msg.error, 'err', 4500);
    syncFlowRunStates();
    if (dbgTab === 'data') renderDbg(); else appendDbgLogs([entry]);
    const waiters = debugWaiters.splice(0);
    for (const w of waiters) { try { clearTimeout(w.timer); w.resolve(msg); } catch (e) { /* ignore */ } }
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
    } else if (node.type === 'filter') {
      const src = node.source || {};
      if (src.mode !== 'var' && src.target && String(src.target.selector || '').trim()) target = src.target;
    }
    if (!target || !String(target.selector || '').trim()) { clearPreviewOverlay(); return; }
    const frames = resolveTargetFrames(node.id, target, node);
    previewRequest(target, { root: rootForNodeTarget(node, target), frames, scroll: false });
  }

  // ================= 页面上下文（按流程导航步骤推断每个节点所在页面） =================
  function delayMs(ms) { return new Promise((r) => setTimeout(r, ms)); }
  function shortPageLabel(txt, max = 26) {
    const t = String(txt || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
  }
  function normalizeUrlKey(u) {
    try {
      const x = new URL(String(u));
      return (x.origin + x.pathname + x.hash).replace(/\/+$/, '');
    } catch (e) { return String(u || '').trim().replace(/\/+$/, ''); }
  }
  function samePage(a, b) {
    const ka = normalizeUrlKey(a), kb = normalizeUrlKey(b);
    return !!ka && !!kb && ka === kb;
  }

  /** 静态推断每个流程节点所在的「页面」：open 产生已知网址页面；带后续 back 的 click 视为跳转到新页面；
   *  back 回到上一个页面；循环内子步骤使用独立状态，不影响循环后的兄弟节点。 */
  function computeFlowPages() {
    const byNode = new Map();
    const contexts = [];
    const seen = new Map();
    const mk = (key, label, url, kind) => {
      if (seen.has(key)) {
        const c = seen.get(key);
        if (url && !c.url) c.url = url;
        if (label && c.auto) c.label = label;
        c.auto = false;
        return c;
      }
      const ctx = { id: key, label: label || (kind === 'initial' ? '起始页面' : '页面'), url: url || null, kind, auto: true };
      seen.set(key, ctx); contexts.push(ctx); return ctx;
    };
    const initial = mk('page:initial', '起始页面', null, 'initial');
    const cloneState = (st) => ({ stack: st.stack.slice(), cur: st.cur });
    const clickNavigates = (list, idx) => {
      for (let j = idx + 1; j < list.length; j++) {
        const t = list[j] && list[j].type;
        if (t === 'back') return true;
        if (t === 'open') break;
      }
      return false;
    };
    function walkList(list, state) {
      for (let idx = 0; idx < list.length; idx++) {
        const n = list[idx]; if (!n) continue;
        if (n.type === 'open') {
          const raw = String(n.url || '').trim();
          const isHttp = /^https?:\/\//i.test(raw);
          let host = '';
          if (isHttp) { try { const u = new URL(raw); host = u.host + (u.pathname && u.pathname !== '/' ? u.pathname.slice(0, 22) : ''); } catch (e) { host = ''; } }
          const url = isHttp && !raw.includes('{page}') ? raw : null;
          const ctx = mk('page:' + n.id, shortPageLabel(n.title || host || '打开网页', 28), url, 'open');
          byNode.set(n.id, ctx);
          state.stack.push(ctx); state.cur = ctx;
        } else if (n.type === 'back') {
          if (state.stack.length > 1) state.stack.pop();
          state.cur = state.stack[state.stack.length - 1] || initial;
          byNode.set(n.id, state.cur);
        } else if (n.type === 'click') {
          byNode.set(n.id, state.cur); // 点击目标位于点击前的当前页面
          if (clickNavigates(list, idx)) {
            const ctx = mk('click:' + n.id, shortPageLabel(n.title || '点击后页面', 28), null, 'click');
            state.stack.push(ctx); state.cur = ctx;
          }
        } else {
          byNode.set(n.id, state.cur);
        }
        if (n.children && n.children.length) walkList(n.children, cloneState(state));
      }
    }
    walkList(flow().flow || [], { stack: [initial], cur: initial });
    return { byNode, contexts };
  }

  function matchCurrentPage(contexts, url) {
    for (const c of contexts) if (c.url && samePage(url, c.url)) return c;
    return null;
  }

  async function waitForPageUrl(url, timeout = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (samePage(navUrl || urlInput.value || '', url)) return true;
      await delayMs(120);
    }
    return samePage(navUrl || urlInput.value || '', url);
  }

  function flowNeedsLoginBefore(nodeId) {
    let need = false, target = false;
    (function walk(list) {
      for (const n of list || []) {
        if (target) return;
        if (n.id === nodeId) { target = true; return; }
        if (n.type === 'login') need = true;
        if (n.children) walk(n.children);
      }
    })(flow().flow);
    return need;
  }

  // ================= 选择器健康检查（字段测试 / 节点检测 / 页面巡检） =================
  function collectNodeChecks(node, pageMap) {
    const checks = [];
    if (!node) return checks;
    const pm = pageMap || computeFlowPages().byNode;
    const page = pm.get(node.id) || null;
    const add = (label, target, extra = {}) => {
      if (!target || typeof target !== 'object') return;
      const sel = String(target.selector || '').trim();
      if (!sel) return;
      const mode = extra.mode || 'text';
      if (mode === 'var') return;
      checks.push({
        nodeId: node.id,
        nodeTitle: node.title || (NODE_META[node.type] && NODE_META[node.type].label) || node.id,
        pageId: page ? page.id : '',
        pageLabel: page ? page.label : '',
        pageUrl: page ? (page.url || '') : '',
        pageKind: page ? page.kind : '',
        label,
        target,
        root: extra.root !== undefined ? extra.root : rootForNodeTarget(node, target),
        frames: resolveTargetFrames(node.id, target, node),
        mode,
        attr: extra.attr || '',
      });
    };
    if (node.type === 'wait') {
      if (node.mode === 'element') add('等待元素', node.target);
    } else if (node.type === 'click') {
      add('点击目标', node.target);
    } else if (node.type === 'input') {
      add('输入框', node.target);
    } else if (node.type === 'scroll') {
      if (node.scope === 'container') add('滚动容器', node.container);
    } else if (node.type === 'loop_list') {
      add('列表项', node.items);
    } else if (node.type === 'loop_page') {
      if ((node.mode || 'click_next') === 'click_next') add('下一页按钮', node.next);
    } else if (node.type === 'filter') {
      const src = node.source || {};
      if ((src.mode || 'text') !== 'var') add('筛选取值元素', src.target, { mode: src.mode || 'text', attr: src.attr || '' });
    } else if (node.type === 'extract') {
      if (node.repeat && String(node.repeat.selector || '').trim()) add('重复块', node.repeat);
      for (const f of node.fields || []) {
        if ((f.mode || 'text') === 'var') continue;
        add('字段「' + (f.name || f.key || '') + '」', f.target, { mode: f.mode || 'text', attr: f.attr || '' });
      }
    }
    return checks;
  }

  function collectFlowChecks(pageMap) {
    const pm = pageMap || computeFlowPages().byNode;
    const out = [];
    (function walk(list) {
      for (const n of list || []) {
        for (const c of collectNodeChecks(n, pm)) out.push(c);
        if (n.children) walk(n.children);
      }
    })(flow().flow);
    return out;
  }

  async function runSelectorChecks(entries) {
    if (!sessionId) throw new Error('浏览器会话尚未就绪，请等待页面加载完成');
    const checks = entries.map((e, i) => ({
      id: String(i),
      selector: String((e.target && e.target.selector) || '').trim(),
      selector_type: (e.target && e.target.selector_type) || 'css',
      nth: Math.max(0, Number(e.target && e.target.nth) || 0),
      root: e.root || '',
      frames: e.frames || [],
      mode: e.mode || 'text',
      attr: e.attr || '',
    }));
    const res = await api('POST', `/api/editor/${sessionId}/selector-check`, { checks });
    const list = (res && res.results) || [];
    const byId = new Map();
    for (const r of list) if (r && r.id !== undefined && r.id !== null) byId.set(String(r.id), r);
    return entries.map((e, i) => ({ entry: e, res: byId.get(String(i)) || list[i] || null }));
  }

  /** 已知网址页面与当前预览页不一致时的提示：说明原因 + 手动「跳转到该页面」按钮（不自动跳转） */
  function pageMismatchNotice(page, curUrl, onJumped) {
    const box = el('div', { class: 'hc-notice' },
      ic('info', 'hc-notice-ic'),
      el('span', { class: 'hc-notice-text', title: '当前预览页：' + (curUrl || '（空）') },
        '该步骤在「' + page.label + '」页面，当前预览页不是该页，无法在本页检测。'),
    );
    if (page && page.url && validNavUrl(page.url)) {
      const btn = el('button', { class: 'btn tiny', type: 'button', title: '在当前预览浏览器中打开该页面：' + page.url }, ic('globe'), '跳转到该页面');
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        btn.innerHTML = '';
        btn.append(el('span', { class: 'dm-spinner' }), '正在跳转…');
        const ok = await jumpToUrl(page.url, { silent: true });
        if (destroyed) return;
        if (!ok) {
          btn.disabled = false; btn.innerHTML = ''; btn.append(ic('globe'), '跳转到该页面');
          toast('无法打开「' + page.label + '」页面：' + page.url, 'err', 3500);
          return;
        }
        await waitForPageUrl(page.url, 8000);
        await delayMs(350);
        if (destroyed) return;
        if (onJumped) onJumped();
      });
      box.appendChild(btn);
    }
    return box;
  }

  /** 点击后才进入的页面（详情页等）：检测结果不理想时提示可显式「运行到选中并检测」 */
  function runToNodeNotice(nodeId, page, onDone) {
    const label = (page && page.label) || '点击后的页面';
    const box = el('div', { class: 'hc-notice' },
      ic('info', 'hc-notice-ic'),
      el('span', { class: 'hc-notice-text' }, '该步骤在「' + label + '」页面（点击后才进入，网址不固定）：若当前不在该页，检测结果可能不准确，可先运行到该步骤进入页面再检测。'),
    );
    const btn = el('button', { class: 'btn tiny', type: 'button', title: '从流程开头执行到该步骤（会执行前面的步骤），进入页面后重新检测' }, ic('step'), '运行到选中并检测');
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      if (debugRunning) { toast('正在调试运行中，请稍候再试', 'info'); return; }
      if (flowNeedsLoginBefore(nodeId) && !task.session) {
        toast('该步骤前有登录节点：请先选中「登录」节点完成登录并保存会话，再点「运行到选中」进入该页面', 'info', 4500);
        return;
      }
      btn.disabled = true;
      btn.innerHTML = '';
      btn.append(el('span', { class: 'dm-spinner' }), '正在运行前序步骤进入页面…');
      const r = await runToNodeForCheck(nodeId);
      if (destroyed) return;
      if (!r.ok) {
        btn.disabled = false; btn.innerHTML = ''; btn.append(ic('step'), '运行到选中并检测');
        toast(r.error || '运行到选中失败', 'err', 4200);
        return;
      }
      if (onDone) onDone();
    });
    box.appendChild(btn);
    return box;
  }

  /** 显式执行「运行到选中」进入点击后的页面（会保存当前修改），成功后同步地址栏 URL */
  async function runToNodeForCheck(nodeId) {
    if (!sessionId) return { ok: false, error: '浏览器会话尚未就绪，请等待页面加载完成' };
    const msg = await debugRun('to_node', { awaitDone: true, nodeId, timeoutMs: 120000, silent: true });
    if (destroyed) return { ok: false, error: '编辑器已关闭' };
    if (!msg) return { ok: false, error: '运行到选中失败' };
    if (msg.status !== 'success' && msg.status !== 'stopped') return { ok: false, error: msg.error || '运行到选中失败' };
    await delayMs(250);
    let cur = navUrl || urlInput.value || '';
    try {
      const info = await api('GET', `/api/editor/${sessionId}`);
      if (info && info.url && !info.url.startsWith('data:')) cur = info.url;
    } catch (e) { /* ignore */ }
    if (cur && !cur.startsWith('data:')) {
      navUrl = cur;
      if (document.activeElement !== urlInput) urlInput.value = cur;
    }
    return { ok: true };
  }

  function healthStatus(entry, res) {
    if (!res) return { kind: 'err', badge: '未检测', detail: '接口未返回结果', sample: '' };
    if (res.skipped) return { kind: 'rootMissing', badge: res.badge || '需进入该页', detail: res.error || '', sample: '' };
    if (res.rootMissing) return { kind: 'rootMissing', badge: '需切页', detail: res.error || '当前页未找到列表项/重复块根元素', sample: '' };
    if (!res.ok) return { kind: 'err', badge: '检测失败', detail: res.error || '选择器语法错误或页面不可用', sample: '' };
    const total = Number(res.total) || 0;
    if (!total) return { kind: 'zero', badge: '0 匹配', detail: '当前页未匹配到任何元素', sample: '' };
    let scope = '整页';
    const within = (entry.target && entry.target.within) || 'page';
    if (res.scoped) {
      if (within === 'repeat_item') scope = '首个重复块内';
      else if (within === 'page') scope = '范围内';
      else scope = '首个列表项内';
    }
    const label = entry.mode === 'href' ? '链接' : entry.mode === 'attr' ? ('属性 ' + (entry.attr || '')) : entry.mode === 'html' ? 'HTML' : entry.mode === 'media' ? '媒体地址' : '文本';
    return {
      kind: 'ok', badge: scope + '匹配 ' + total + ' 个', detail: '',
      sample: res.sample || '', sampleLabel: label, tag: res.tag || '', sampleIndex: res.sampleIndex || 0,
    };
  }

  function renderHealthRow(entry, res, opts = {}) {
    const info = healthStatus(entry, res);
    const row = el('div', { class: 'hc-row hc-' + info.kind });
    row.appendChild(el('div', { class: 'hc-line' },
      el('span', { class: 'hc-ico' }, ic(info.kind === 'ok' ? 'check' : info.kind === 'rootMissing' ? 'info' : 'alert')),
      opts.hideLabel ? null : el('span', { class: 'hc-label', title: entry.label }, entry.label),
      el('span', { class: 'hc-badge' }, info.badge),
    ));
    const parts = [];
    if (info.detail) parts.push(info.detail);
    if (info.kind === 'ok') {
      parts.push(info.sample ? (info.sampleLabel + '：' + info.sample) : '样例内容为空');
      if (info.tag) parts.push('<' + info.tag + '>');
    }
    if (parts.length) row.appendChild(el('div', { class: 'hc-detail', title: parts.join(' · ') }, parts.join(' · ')));
    return row;
  }

  function summarizeHealth(pairs) {
    const s = { total: pairs.length, ok: 0, zero: 0, err: 0, rootMissing: 0 };
    for (const p of pairs) {
      const info = healthStatus(p.entry, p.res);
      if (info.kind === 'ok') s.ok++;
      else if (info.kind === 'zero') s.zero++;
      else if (info.kind === 'rootMissing') s.rootMissing++;
      else s.err++;
    }
    return s;
  }

  /** 全流程巡检（仅由工具栏「巡检」弹窗手动触发）：依次打开已知网址页面检测并恢复原页面；
   *  点击后才进入的页面需手动「运行到选中」进入后单独检测（弹窗中标为「需运行进入」）。 */
  /** 全流程巡检（仅由工具栏「巡检」弹窗手动触发）：依次打开已知网址页面检测并恢复原页面；
   *  点击后才进入的页面需手动「运行到选中」进入后单独检测（弹窗中标为「需运行进入」）。
   *  opts.cancelled：关闭弹窗/编辑器时中断巡检并尽量恢复原页面。 */
  async function runFlowHealthCheck(opts = {}) {
    if (!sessionId || destroyed) return null;
    const cancelled = () => destroyed || (typeof opts.cancelled === 'function' && opts.cancelled());
    const curUrl = navUrl || urlInput.value || '';
    if (debugRunning) {
      return { loading: false, empty: false, pairs: [], summary: null, url: curUrl, at: Date.now(),
        error: '正在调试运行中，请等调试结束后再巡检' };
    }
    const plan = computeFlowPages();
    const entries = collectFlowChecks(plan.byNode);
    if (!entries.length) return { empty: true, pairs: [], summary: null, url: curUrl, at: Date.now() };
    const originalUrl = curUrl;
    let restored = false;
    const restoreOriginal = async () => {
      if (restored) return;
      restored = true;
      if (originalUrl && /^https?:/i.test(originalUrl) && !samePage(navUrl || urlInput.value || '', originalUrl)) {
        const okBack = await jumpToUrl(originalUrl, { silent: true });
        if (okBack) { await waitForPageUrl(originalUrl, 6000); await delayMs(450); }
      }
    };
    try {
      const pairs = [];
      const byPage = new Map();
      for (const e of entries) {
        const k = e.pageId || 'page:initial';
        if (!byPage.has(k)) byPage.set(k, []);
        byPage.get(k).push(e);
      }
      const curCtx = matchCurrentPage(plan.contexts, originalUrl);
      const dynamicEntries = entries.filter((e) => e.pageKind === 'click');
      let dynamicChecked = false;
      if (!curCtx && dynamicEntries.length && /^https?:/i.test(originalUrl)) {
        const dpairs = await runSelectorChecks(dynamicEntries);
        if (cancelled()) { await restoreOriginal(); return null; }
        pairs.push(...dpairs);
        dynamicChecked = true;
      }
      const knownPages = plan.contexts.filter((c) => c.url && byPage.has(c.id));
      for (const c of knownPages) {
        if (cancelled()) { await restoreOriginal(); return null; }
        const pEntries = byPage.get(c.id) || [];
        if (!pEntries.length) continue;
        const nowUrl = navUrl || urlInput.value || '';
        if (!samePage(nowUrl, c.url)) {
          const okJump = await jumpToUrl(c.url, { silent: true });
          if (cancelled()) { await restoreOriginal(); return null; }
          if (!okJump) {
            for (const e of pEntries) pairs.push({ entry: e, res: { skipped: true, badge: '打不开页面', error: '无法跳转到该页面：' + c.url } });
            continue;
          }
          await waitForPageUrl(c.url, 6000);
          if (cancelled()) { await restoreOriginal(); return null; }
          await delayMs(550);
          if (cancelled()) { await restoreOriginal(); return null; }
        }
        const resPairs = await runSelectorChecks(pEntries);
        if (cancelled()) { await restoreOriginal(); return null; }
        pairs.push(...resPairs);
      }
      if (!dynamicChecked) {
        for (const e of dynamicEntries) {
          pairs.push({ entry: e, res: { skipped: true, badge: '需运行进入',
            error: '该选择器在「' + (e.pageLabel || '点击后的页面') + '」（点击后的页面），请选中对应步骤点「运行到选中」进入后再单独检测' } });
        }
      }
      const checkedSet = new Set(pairs.map((p) => p.entry));
      for (const e of entries) {
        if (checkedSet.has(e)) continue;
        pairs.push({ entry: e, res: { skipped: true, badge: '需运行进入',
          error: '该选择器所在页面由运行过程决定，请选中对应步骤点「运行到选中」进入后再单独检测' } });
        checkedSet.add(e);
      }
      pairs.sort((a, b) => entries.indexOf(a.entry) - entries.indexOf(b.entry));
      await restoreOriginal();
      if (cancelled()) return null;
      // 恢复原页面后，把当前选中节点的选择器预览重新画回来
      if (selectedId && editorView === 'flow') {
        setTimeout(() => { if (!destroyed && editorView === 'flow' && selectedId) autoPreviewNode(); }, 350);
      }
      return { loading: false, empty: false, pairs, summary: summarizeHealth(pairs), url: navUrl || urlInput.value || curUrl, at: Date.now() };
    } catch (e) {
      return { loading: false, empty: false, pairs: [], summary: null, error: e.message || String(e), url: navUrl || urlInput.value || curUrl, at: Date.now() };
    }
  }

  function openHealthModal() {
    if (!sessionId) { toast('浏览器会话尚未就绪，请等待页面加载完成', 'err'); return; }
    const body = el('div', { class: 'hc-modal' });
    let loading = false;
    let disposed = false;
    let closeModal = null;
    async function load() {
      if (loading || destroyed || disposed) return;
      loading = true;
      body.innerHTML = '';
      body.appendChild(el('div', { class: 'hc-loading' }, el('span', { class: 'dm-spinner' }), '正在巡检流程各页面（依次打开并检测，结束后回到原页面）…'));
      const st = await runFlowHealthCheck({ cancelled: () => disposed || destroyed });
      loading = false;
      if (destroyed || disposed) return;
      body.innerHTML = '';
      if (!st) { body.appendChild(el('div', { class: 'hc-empty' }, '巡检失败或编辑器已关闭')); return; }
      if (st.error) { body.appendChild(el('div', { class: 'hc-empty' }, '巡检失败：' + st.error)); return; }
      if (st.empty) { body.appendChild(el('div', { class: 'hc-empty' }, '当前流程还没有可巡检的选择器')); return; }
      const s = st.summary || { total: 0, ok: 0, zero: 0, err: 0, rootMissing: 0 };
      body.appendChild(el('div', { class: 'hc-page' },
        ic('globe', 'hc-page-ic'),
        el('span', { class: 'hc-page-url mono', title: st.url || '' }, st.url || '（当前页面）'),
        el('span', { class: 'hc-time' }, '巡检时间 ' + new Date(st.at || Date.now()).toLocaleTimeString()),
      ));
      body.appendChild(el('div', { class: 'hc-summary' },
        el('span', { class: 'hc-pill is-ok' }, s.ok + ' 个匹配'),
        el('span', { class: 'hc-pill' + (s.zero ? ' is-zero' : '') }, s.zero + ' 个 0 匹配'),
        el('span', { class: 'hc-pill' + (s.err ? ' is-err' : '') }, s.err + ' 个错误'),
        el('span', { class: 'hc-pill' + (s.rootMissing ? ' is-skip' : '') }, s.rootMissing + ' 个需运行进入'),
        el('span', { class: 'hc-total' }, '共 ' + s.total + ' 个选择器'),
      ));
      const pages = flowPageLinks();
      if (pages.length) {
        body.appendChild(el('div', { class: 'hc-pages' },
          el('span', { class: 'hc-pages-label' }, '快速跳转页面：'),
          ...pages.map((p) => el('button', {
            class: 'btn tiny hc-page-jump', type: 'button', title: p.url,
            onclick: async () => {
              const ok = await jumpToUrl(p.url);
              if (ok) {
                if (closeModal) closeModal();
                toast('已跳转：' + p.label, 'ok', 1800);
              }
            },
          }, ic('globe'), p.label)),
        ));
      }
      body.appendChild(el('div', { class: 'hc-hint' },
        '「巡检」只在点这里时执行一次：依次打开流程中已知网址的页面并检测（结束后会回到原来的页面）；点击后才进入的页面（如详情页）若当前未在该页会标为「需运行进入」——请选中该步骤点「运行到选中」进入页面后单独点字段/节点的「检测」。'));
      const list = el('div', { class: 'hc-list' });
      const pageGroups = [];
      const byPid = new Map();
      for (const p of st.pairs) {
        const pid = (p.entry && p.entry.pageId) || 'page:initial';
        if (!byPid.has(pid)) {
          const g = { pid, label: (p.entry && p.entry.pageLabel) || '页面', url: (p.entry && p.entry.pageUrl) || '', pairs: [] };
          byPid.set(pid, g); pageGroups.push(g);
        }
        byPid.get(pid).pairs.push(p);
      }
      for (const g of pageGroups) {
        const allSkipped = g.pairs.every((p) => p.res && p.res.skipped);
        list.appendChild(el('div', { class: 'hc-pagegroup-head' },
          ic('globe'),
          el('span', { class: 'hc-pg-label' }, g.label),
          el('span', { class: 'hc-pg-url mono', title: g.url || '' },
            g.url || (allSkipped ? '点击后页面 · 需运行到该步骤进入' : '点击后页面（已在当前页检测）')),
        ));
        let lastNode = '';
        for (const p of g.pairs) {
          if (p.entry.nodeId !== lastNode) {
            lastNode = p.entry.nodeId;
            const nodeId = p.entry.nodeId;
            list.appendChild(el('div', { class: 'hc-node' },
              el('span', { class: 'hc-node-title' }, p.entry.nodeTitle || nodeId),
              el('span', { class: 'hc-node-id mono' }, nodeId),
              el('span', { class: 'grow' }),
              el('button', { class: 'btn tiny ghost', type: 'button', onclick: () => { if (flowNode(nodeId)) { selectNode(nodeId); toast('已定位到节点「' + (p.entry.nodeTitle || nodeId) + '」', 'ok'); } if (closeModal) closeModal(); } }, '定位节点'),
            ));
          }
          list.appendChild(renderHealthRow(p.entry, p.res));
        }
      }
      body.appendChild(list);
    }
    closeModal = openModal('选择器健康检查', body, [
      { label: '重新巡检', onClick: () => { load(); } },
      { label: '关闭', class: 'primary' },
    ], { wide: true, onClose: () => { disposed = true; } });
    load();
  }

  function buildNodeHealthPanel(node) {
    const initPlan = computeFlowPages();
    const initial = collectNodeChecks(node, initPlan.byNode);
    if (!initial.length) return null;
    const initPage = initPlan.byNode.get(node.id);
    const out = el('div', { class: 'node-health-out hidden' });
    const btn = el('button', { class: 'btn tiny', type: 'button', title: '在当前预览页检测本节点所有选择器（不会自动跳转页面）' }, ic('activity'), '检测本节点');
    let busy = false;
    async function detect() {
      // 「运行到选中并检测」会先保存；若保存后属性面板被重建，自动改点新面板上的「检测本节点」
      if (!out.isConnected) {
        const freshBtn = propsHost.querySelector('.node-health-head .btn');
        if (freshBtn) { freshBtn.click(); return; }
      }
      if (busy) return;
      if (!sessionId) { toast('浏览器会话尚未就绪，请等待页面加载完成', 'err'); return; }
      busy = true;
      btn.disabled = true;
      out.classList.remove('hidden');
      out.innerHTML = '';
      out.appendChild(el('div', { class: 'nh-loading' }, el('span', { class: 'dm-spinner' }), '正在检测…'));
      try {
        const plan = computeFlowPages();
        const pageCtx = plan.byNode.get(node.id) || null;
        const curUrl = navUrl || urlInput.value || '';
        // 已知网址页面且当前预览页不是该页：不自动跳转，提示并可手动跳转后重新检测
        if (pageCtx && pageCtx.url && validNavUrl(pageCtx.url) && !samePage(curUrl, pageCtx.url)) {
          out.innerHTML = '';
          out.appendChild(pageMismatchNotice(pageCtx, curUrl, () => detect()));
          return;
        }
        const entries = collectNodeChecks(node, computeFlowPages().byNode);
        if (!entries.length) {
          out.innerHTML = '';
          out.appendChild(el('div', { class: 'muted small' }, '本节点没有可检测的选择器'));
          return;
        }
        const pairs = await runSelectorChecks(entries);
        if (destroyed) return;
        const s = summarizeHealth(pairs);
        out.innerHTML = '';
        const bad = s.zero + s.err;
        const pageTxt = pageCtx ? '（' + pageCtx.label + '）' : '';
        const sumText = bad
          ? `${s.ok}/${s.total} 个匹配 · ${s.zero} 个 0 匹配${s.err ? ' · ' + s.err + ' 个错误' : ''}${s.rootMissing ? ' · ' + s.rootMissing + ' 个需切页' : ''}${pageTxt}`
          : (s.rootMissing ? `${s.ok}/${s.total} 个匹配 · ${s.rootMissing} 个需切到列表/重复块页面${pageTxt}` : `${s.ok}/${s.total} 个选择器匹配正常${pageTxt}`);
        out.appendChild(el('div', { class: 'nh-sum ' + (bad ? 'is-bad' : (s.rootMissing ? 'is-warn' : 'is-ok')) }, sumText));
        for (const p of pairs) out.appendChild(renderHealthRow(p.entry, p.res));
        // 点击后才进入的页面：结果不理想时提示可显式「运行到选中并检测」
        if (pageCtx && pageCtx.kind === 'click' && (bad || s.rootMissing)) {
          out.appendChild(runToNodeNotice(node.id, pageCtx, () => detect()));
        }
      } catch (e) {
        if (destroyed) return;
        out.innerHTML = '';
        out.appendChild(el('div', { class: 'muted small' }, '检测失败：' + (e.message || e)));
      } finally {
        busy = false;
        if (!destroyed) btn.disabled = false;
      }
    }
    btn.addEventListener('click', () => { detect(); });
    return el('div', { class: 'node-health' },
      el('div', { class: 'node-health-head' },
        ic('activity', 'nh-ic'),
        el('span', { class: 'nh-title' }, '选择器健康检查'),
        el('span', { class: 'muted small', title: initPage ? '该步骤所在页面：' + (initPage.url || initPage.label) : '' },
          initial.length + ' 个选择器' + (initPage ? ' · ' + initPage.label : '')),
        el('span', { class: 'grow' }),
        btn,
      ),
      out,
    );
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
    const mediaTag = ['img', 'video', 'audio', 'source'].includes(String(info.tag || '').toLowerCase());
    if (mediaTag || (info.attrs && (info.attrs.src || info.attrs.poster))) {
      menu.appendChild(mk('提取媒体 · 图片/视频（自动下载保存）', 'download', () => quickExtractMedia(info)));
    }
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

  function quickExtractMedia(info) {
    const key = uniqueKey('media');
    const tgt = targetForInfo(info, true);
    const node = {
      id: uid('n'), type: 'extract', title: '提取媒体', table: 'main',
      fields: [{ key, name: '媒体', mode: 'media', media: { kind: 'auto', download: true }, target: tgt }],
    };
    insertAfterSelected(node);
    selectedId = node.id; markDirty(); commitHistory(); renderFlowOnly(); renderProps();
    toast('已添加媒体字段（图片/视频自动解析并下载到 media/）', 'ok', 3000);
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
      case 'filter': return Object.assign(base, {
        source: { mode: 'text', target: { selector_type: 'css', selector: '', nth: 0, within: 'loop_item' }, format: [] },
        match: { op: 'contains_any', values: [] },
        on_mismatch: 'skip_iteration',
      });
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
      if (type === 'filter' && node.source && node.source.target) node.source.target.within = 'page';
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

  function updateFlowHeadButtons() {
    btnCopyNode.disabled = !selectedId || !flowNode(selectedId);
    btnPasteNode.disabled = !clipboardNode;
  }

  function saveCollapsedLoops() {
    try { localStorage.setItem('wb_editor_collapsed_loops', JSON.stringify(Array.from(collapsedLoops))); } catch (e) { /* ignore */ }
  }
  function toggleLoopCollapsed(id) {
    if (collapsedLoops.has(id)) collapsedLoops.delete(id); else collapsedLoops.add(id);
    saveCollapsedLoops();
    renderFlowOnly();
  }

  function toggleNodeDisabled(id, nodeArg) {
    const node = flowNode(id) || nodeArg;
    if (!node) return;
    if (node.disabled) delete node.disabled; else node.disabled = true;
    markDirty(); commitHistory(); renderFlowOnly(); renderProps();
    toast(node.disabled ? '已禁用步骤「' + (node.title || id) + '」，运行时会跳过' : '已启用步骤「' + (node.title || id) + '」', 'ok', 1800);
  }

  // ---------- 复制 / 粘贴节点子树 ----------
  function regenNodeIds(node) {
    node.id = uid('n');
    if (Array.isArray(node.children)) for (const c of node.children) regenNodeIds(c);
    return node;
  }
  function copySelectedNode() {
    const node = selectedId ? flowNode(selectedId) : null;
    if (!node) { toast('请先选中要复制的步骤', 'info'); return false; }
    try { clipboardNode = JSON.parse(JSON.stringify(node)); } catch (e) { clipboardNode = null; }
    updateFlowHeadButtons();
    if (clipboardNode) toast('已复制步骤「' + (node.title || node.id) + '」（含子步骤）', 'ok', 1600);
    return !!clipboardNode;
  }
  function pasteNode() {
    if (!clipboardNode) { toast('还没有复制步骤（先选中步骤按 Ctrl+C）', 'info'); return false; }
    let clone;
    try { clone = regenNodeIds(JSON.parse(JSON.stringify(clipboardNode))); } catch (e) { return false; }
    const selLoc = selectedId ? locate(selectedId) : null;
    if (selLoc && LOOP_TYPES.includes(selLoc.node.type)) {
      (selLoc.node.children ||= []).push(clone); // 选中循环 → 粘贴为其子步骤末尾
    } else if (selLoc) {
      selLoc.list.splice(selLoc.index + 1, 0, clone); // 选中普通步骤 → 插在它后面
    } else {
      flow().flow.push(clone);
    }
    selectedId = clone.id;
    markDirty(); commitHistory(); renderFlowOnly(); renderProps();
    toast('已粘贴步骤「' + (clone.title || clone.id) + '」', 'ok', 1600);
    return true;
  }

  // ---------- 流程搜索 ----------
  function applySearch(q) {
    nodeSearch = String(q || '');
    searchCursor = 0;
    renderFlowOnly();
    scrollToSearchHit(true);
  }
  function updateSearchCount() {
    const hits = flowHost.querySelectorAll('.node.search-hit').length;
    const active = !!nodeSearch.trim();
    btnSearchPrev.disabled = !active || !hits;
    btnSearchNext.disabled = !active || !hits;
    btnSearchClear.disabled = !active && !searchInput.value;
    if (!active) { searchCount.textContent = ''; searchCount.classList.remove('is-zero'); return; }
    searchCount.classList.toggle('is-zero', !hits);
    if (!hits) { searchCount.textContent = '无匹配'; return; }
    if (searchCursor >= hits) searchCursor = 0;
    searchCount.textContent = (searchCursor + 1) + '/' + hits;
  }
  function scrollToSearchHit(center) {
    if (!nodeSearch.trim()) return;
    const hits = Array.from(flowHost.querySelectorAll('.node.search-hit'));
    if (!hits.length) return;
    if (searchCursor >= hits.length) searchCursor = 0;
    hits.forEach((h) => h.classList.remove('search-cur'));
    const cur = hits[searchCursor];
    if (!cur) return;
    cur.classList.add('search-cur');
    if (center !== false) cur.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  function cycleSearch(delta) {
    const hits = Array.from(flowHost.querySelectorAll('.node.search-hit'));
    if (!hits.length) return;
    searchCursor = (searchCursor + delta + hits.length) % hits.length;
    hits.forEach((h) => h.classList.remove('search-cur'));
    hits[searchCursor].classList.add('search-cur');
    hits[searchCursor].scrollIntoView({ block: 'center', behavior: 'smooth' });
    updateSearchCount();
  }

  // ---------- 流程缩略导航（右侧细条：色块=步骤，方框=当前视口，点击/拖动滚动） ----------
  function scheduleMiniMap() {
    if (miniRaf) cancelAnimationFrame(miniRaf);
    miniRaf = requestAnimationFrame(() => { miniRaf = 0; renderMiniMap(); });
  }
  function renderMiniMap() {
    if (destroyed || !flowMini) return;
    const wrapH = flowWrap.clientHeight;
    const contentH = flowWrap.scrollHeight || 0;
    if (!contentH || contentH <= wrapH + 12 || wrapH < 120) { flowMini.classList.add('hidden'); return; }
    flowMini.classList.remove('hidden');
    const pad = 4;
    const usable = wrapH - pad * 2;
    flowMini.innerHTML = '';
    const wrapRect = flowWrap.getBoundingClientRect();
    flowHost.querySelectorAll('.node').forEach((n) => {
      const r = n.getBoundingClientRect();
      const top = r.top - wrapRect.top + flowWrap.scrollTop;
      const bar = el('div', { class: 'fm-bar t-' + (n.dataset.type || '') + (n.classList.contains('selected') ? ' is-selected' : '') + (n.classList.contains('disabled') ? ' is-off' : '') });
      bar.style.top = (pad + Math.max(0, Math.min(1, top / contentH)) * usable) + 'px';
      bar.style.height = Math.max(2, Math.min(usable, (r.height / contentH) * usable - 1)) + 'px';
      flowMini.appendChild(bar);
    });
    flowMini.appendChild(el('div', { class: 'fm-view' }));
    renderMiniViewport();
  }
  function renderMiniViewport() {
    if (!flowMini || flowMini.classList.contains('hidden')) return;
    const view = flowMini.querySelector('.fm-view');
    if (!view) return;
    const wrapH = flowWrap.clientHeight;
    const contentH = flowWrap.scrollHeight || 1;
    const pad = 4;
    const usable = Math.max(1, wrapH - pad * 2);
    const h = Math.max(10, Math.min(usable, (wrapH / contentH) * usable));
    const top = pad + Math.max(0, Math.min(1, flowWrap.scrollTop / Math.max(1, contentH - wrapH))) * Math.max(0, usable - h);
    view.style.top = top + 'px';
    view.style.height = h + 'px';
  }
  function miniScrollTo(clientY) {
    const rect = flowMini.getBoundingClientRect();
    const pad = 4;
    const usable = Math.max(1, rect.height - pad * 2);
    const ratio = Math.max(0, Math.min(1, (clientY - rect.top - pad) / usable));
    flowWrap.scrollTop = Math.round(ratio * Math.max(0, flowWrap.scrollHeight - flowWrap.clientHeight));
    renderMiniViewport();
  }

  function renderEmptyGuide() {
    if ((flow().flow || []).length) return;
    flowHost.appendChild(el('div', { class: 'flow-empty-guide' },
      ic('layers', 'feg-ic'),
      el('div', { class: 'feg-title' }, '流程还是空的'),
      el('div', { class: 'feg-desc' }, '从左侧「步骤工具箱」点「打开网页」开始搭建；也可以先打开目标页面，再点「自动识别」一键生成流程骨架。'),
      el('div', { class: 'feg-actions' },
        el('button', { class: 'btn small primary', type: 'button', onclick: () => addToolNode('open') }, ic('plus'), '添加「打开网页」'),
        el('button', { class: 'btn small', type: 'button', onclick: autodetect }, ic('sparkles'), '自动识别当前页面'),
        el('a', { class: 'btn small ghost', href: '#/templates' }, '浏览模板'),
      ),
    ));
  }

  function renderFlowOnly() {
    renderFlow(flowHost, flow().flow, {
      selectedId, runningId, failedId,
      onSelect: (id) => selectNode(id),
      onDelete: deleteNode,
      onAddChild: addChildToLoop,
      onDrop: dropNode,
      collapsedIds: collapsedLoops,
      searchQuery: nodeSearch,
      onToggleCollapse: toggleLoopCollapsed,
      onToggleDisabled: toggleNodeDisabled,
    });
    if (selectedId && !locate(selectedId)) selectedId = null;
    propNodeTag.textContent = selectedId && flowNode(selectedId) ? flowNode(selectedId).title || selectedId : '';
    updateFlowHeadButtons();
    renderEmptyGuide();
    if (nodeSearch.trim()) scrollToSearchHit(false);
    updateSearchCount();
    scheduleMiniMap();
  }

  // ================= 属性面板 =================
  function renderNodeRunStats(node) {
    const st = (task.node_stats || {})[node.id];
    const wrap = el('div', { class: 'node-run-stats' });
    if (!st || !Number(st.runs)) {
      wrap.appendChild(el('span', { class: 'nrs-muted' }, '最近运行：暂无执行记录'));
      return wrap;
    }
    const runs = Number(st.runs) || 0;
    const fails = Number(st.fails) || 0;
    const avg = runs ? Math.round((Number(st.total_ms) || 0) / runs) : 0;
    const last = Number(st.last_ms) || 0;
    const fmt = (ms) => ms >= 1000 ? (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + ' s' : ms + ' ms';
    wrap.appendChild(el('span', { class: 'nrs-ic' }, ic('activity')));
    wrap.appendChild(el('span', { class: 'nrs-main' }, '最近运行：执行 ' + runs + ' 次 · 平均 ' + fmt(avg) + ' · 最近一次 ' + fmt(last)));
    wrap.appendChild(el('span', { class: 'nrs-fail' + (fails ? ' is-bad' : '') }, fails ? ('失败 ' + fails + ' 次') : '无失败'));
    return wrap;
  }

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
    const enabledChk = el('input', { type: 'checkbox' });
    enabledChk.checked = !node.disabled;
    enabledChk.addEventListener('change', () => {
      if (enabledChk.checked) delete node.disabled; else node.disabled = true;
      markDirty(); commitHistory(); renderFlowOnly(); renderProps();
      toast(enabledChk.checked ? '已启用步骤「' + (node.title || node.id) + '」' : '已禁用步骤「' + (node.title || node.id) + '」，运行时会跳过', 'ok', 1700);
    });
    propsHost.appendChild(el('label', { class: 'row small node-enabled-row', title: '取消勾选后运行时跳过该步骤，但保留全部配置' },
      enabledChk, el('span', null, '启用该步骤（取消勾选：运行时跳过，保留配置）')));
    propsHost.appendChild(renderNodeRunStats(node));
    const nodeHealth = buildNodeHealthPanel(node);
    if (nodeHealth) propsHost.appendChild(nodeHealth);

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
      const testOut = el('div', { class: 'sel-test-out hidden' });
      const clearTest = () => { testOut.classList.add('hidden'); testOut.innerHTML = ''; };
      t.selector_type ||= 'css'; t.selector ||= ''; t.nth = t.nth || 0; t.within ||= 'page';
      const withinOptions = opts.withinOptions || [['page', '整页（page）']];
      const { selector: selector_of } = opts;
      const box = el('div', { class: 'target-box' });
      // multiPick: 'loop'（列表循环 items）/ 'repeat'（重复块）——选点自动使用「同类元素」选择器，遍历全部匹配项
      const multiKind = opts.multiPick || '';
      const row1 = el('div', { class: 'row' });
      if (withinOptions.length > 1) {
        const ws = selectInput(t, 'within', withinOptions, () => { clearTest(); if (opts.onWithinChange) opts.onWithinChange(); });
        ws.style.flex = '1.2';
        row1.appendChild(ws);
      }
      const ts = selectInput(t, 'selector_type', SELECTOR_TYPES, clearTest);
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
      selIn.addEventListener('input', () => { t.selector = selIn.value; markDirty(); commitHistory(tk + ':sel', 1200); clearTest(); schedulePreview(320, false); });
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
            const sim = info.similar || {};
            let pickedBySimilar = false;
            let picked = '';
            if (multiKind && !root && sim.row_selector && Number(sim.count) >= 2) {
              // 循环/重复块：自动使用“同类行”选择器（匹配多个），普通用户不用手写通用选择器
              picked = sim.row_selector;
              pickedBySimilar = true;
            } else {
              picked = (root && info.in_root) ? info.in_root : info.selector;
            }
            t.selector_type = 'css';
            t.selector = picked;
            t.nth = 0;
            // 整页范围内选取：把元素所在的 iframe 链一并写入；循环项/重复项内继承外层 frames（不重复写）
            if ((t.within || 'page') === 'page') {
              if (Array.isArray(info.frames) && info.frames.length) t.frames = info.frames.slice();
              else delete t.frames;
            }
            markDirty(); commitHistory(tk + ':pick', 0); renderProps(); renderFlowOnly();
            const frTxt = (Array.isArray(info.frames) && info.frames.length) ? '[iframe] ' : '';
            if (pickedBySimilar) {
              const unit = multiKind === 'repeat' ? '重复' : '循环';
              toast(`已自动匹配 ${sim.count} 个同类元素（将全部${unit}），无需手写选择器`, 'ok', 3400);
            } else {
              toast('已选取：' + frTxt + t.selector.slice(0, 90), 'ok');
            }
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
      const testBtn = el('button', { class: 'btn small test-btn', type: 'button', title: '在当前预览页检测该选择器的匹配数量与匹配值样例（不会自动跳转页面）' }, ic('check'), '检测');
      testBtn.dataset.testTk = tk;
      let testBusy = false;
      async function runFieldTest() {
        // 「运行到选中并检测」会先保存；若保存后属性面板被重建，自动改点新面板上的同一检测按钮
        if (!testOut.isConnected) {
          const freshBtn = Array.from(propsHost.querySelectorAll('.sel-row .test-btn')).find((b) => b.dataset.testTk === tk);
          if (freshBtn) { freshBtn.click(); return; }
        }
        const sel = String(t.selector || '').trim();
        if (!sel) { toast('请先填写选择器', 'err'); return; }
        if (!sessionId) { toast('浏览器会话尚未就绪，请等待页面加载完成', 'err'); return; }
        if (testBusy) return;
        testBusy = true;
        clearTimeout(previewTimer);
        testBtn.disabled = true;
        testBtn.innerHTML = '';
        testBtn.append(el('span', { class: 'dm-spinner' }), '检测中…');
        try {
          const plan = computeFlowPages();
          const pageCtx = plan.byNode.get(ownerId) || null;
          const curUrl = navUrl || urlInput.value || '';
          testOut.classList.remove('hidden');
          // 已知网址页面且当前预览页不是该页：不自动跳转，提示并可手动跳转后重新检测
          if (pageCtx && pageCtx.url && validNavUrl(pageCtx.url) && !samePage(curUrl, pageCtx.url)) {
            testOut.className = 'sel-test-out hc-rootMissing';
            testOut.innerHTML = '';
            testOut.appendChild(pageMismatchNotice(pageCtx, curUrl, () => runFieldTest()));
            return;
          }
          const entry = {
            nodeId: ownerId, nodeTitle: (ownerNode && ownerNode.title) || opts.testLabel || '',
            pageId: pageCtx ? pageCtx.id : '', pageLabel: pageCtx ? pageCtx.label : '',
            pageUrl: pageCtx ? (pageCtx.url || '') : '', pageKind: pageCtx ? pageCtx.kind : '',
            label: opts.testLabel || '选择器', target: t,
            root: opts.rootSelectorFor ? (opts.rootSelectorFor(t.within || 'page') || '') : (opts.rootSelector || ''),
            frames: framesFor(),
            mode: opts.mode || 'text', attr: opts.attr || '',
          };
          const pairs = await runSelectorChecks([entry]);
          if (destroyed) return;
          const pair = pairs[0] || { entry, res: null };
          const info = healthStatus(pair.entry, pair.res);
          testOut.className = 'sel-test-out hc-' + info.kind;
          testOut.classList.remove('hidden');
          testOut.innerHTML = '';
          const parts = [info.badge];
          if (info.detail) parts.push(info.detail);
          if (info.kind === 'ok') {
            parts.push(info.sample ? (info.sampleLabel + '：' + info.sample) : '样例内容为空');
            if (info.tag) parts.push('<' + info.tag + '>');
          }
          testOut.appendChild(el('div', { class: 'sel-test-line', title: parts.join(' · ') },
            ic(info.kind === 'ok' ? 'check' : info.kind === 'rootMissing' ? 'info' : 'alert'),
            el('span', { class: 'sel-test-text' }, parts.join(' · ')),
          ));
          if (info.kind === 'ok') runPreview(true);
          // 点击后才进入的页面：结果不理想时提示可显式「运行到选中并检测」
          if (pageCtx && pageCtx.kind === 'click' && info.kind !== 'ok') {
            testOut.appendChild(runToNodeNotice(ownerId, pageCtx, () => runFieldTest()));
          }
        } catch (e) {
          if (destroyed) return;
          testOut.className = 'sel-test-out hc-err';
          testOut.classList.remove('hidden');
          testOut.innerHTML = '';
          testOut.appendChild(el('div', { class: 'sel-test-line' }, ic('alert'), el('span', { class: 'sel-test-text' }, '检测失败：' + (e.message || e))));
        } finally {
          testBusy = false;
          if (!destroyed) {
            testBtn.disabled = false;
            testBtn.innerHTML = '';
            testBtn.append(ic('check'), '检测');
          }
        }
      }
      testBtn.addEventListener('click', () => { runFieldTest(); });
      box.appendChild(el('div', { class: 'row sel-row', style: { marginTop: '4px' } }, selIn, pickBtn, pvBtn, testBtn));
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
        clearTest();
        markDirty(); commitHistory(tk + ':frames', 1200);
        clearTimeout(frameTimer);
        frameTimer = setTimeout(() => {
          if (destroyed) return;
          if (String(t.selector || '').trim()) runPreview(false);
        }, 380);
      });
      box.appendChild(el('div', { class: 'row', style: { marginTop: '4px' } },
        el('span', { class: 'muted small', style: { flex: 'none' } }, 'iframe'), framesInp));
      if (multiKind) {
        // 只有「列表循环 items」和「重复块 repeat」需要匹配多个同类元素（集合语义），才提供「匹配全部同类」；
        // 字段提取 / 点击 / 输入 / 等待 / 滚动 / 下一页等是单值目标，只保留「选取 + 第 N 个」，避免误取页面第一个、与循环/重复职责混淆。
        const simBtn = el('button', {
          class: 'btn small sim-btn', type: 'button',
          title: multiKind === 'repeat'
            ? '自动把当前选择器换成匹配全部同类行的选择器（每个同类行生成一条记录）'
            : '自动把当前选择器换成匹配全部同类元素的选择器（每个同类元素循环一次）',
        }, ic('layers'), '匹配全部同类');
        let simBusy = false;
        async function useSimilar() {
          if (simBusy) return;
          if (!sessionId) { toast('浏览器会话尚未就绪，请稍候再试', 'err'); return; }
          const cur = String(t.selector || '').trim();
          if (!cur) { toast('请先点「选取」选列表里任意一项，再点「匹配全部同类」', 'info', 3200); return; }
          simBusy = true;
          simBtn.disabled = true;
          const oldHtml = simBtn.innerHTML;
          simBtn.innerHTML = '';
          simBtn.append(el('span', { class: 'dm-spinner' }), '识别中…');
          try {
            const root = opts.rootSelectorFor ? (opts.rootSelectorFor(t.within || 'page') || '') : '';
            const r = await api('POST', `/api/editor/${sessionId}/similar`, {
              selector: cur, selector_type: t.selector_type || 'css', root, frames: framesFor(),
            });
            if (destroyed) return;
            if (!r || !r.ok) { toast((r && r.error) || '匹配同类失败，请确认页面已加载', 'err', 3600); return; }
            if (!r.row_selector) {
              toast('当前元素没有发现同类（页面里可能只有一个）：请点「选取」后点列表/评论区里同类的一项', 'info', 4400);
              return;
            }
            const unit = multiKind === 'repeat' ? '重复' : '循环';
            t.selector_type = 'css';
            ts.value = 'css';
            t.selector = r.row_selector;
            selIn.value = r.row_selector;
            t.nth = 0;
            selIn.classList.remove('sel-invalid');
            markDirty(); commitHistory(tk + ':similar', 0); renderFlowOnly();
            toast(`已匹配 ${r.count} 个同类元素，运行时全部${unit}（无需手写选择器）`, 'ok', 3600);
            runPreview(false);
            if (!testOut.classList.contains('hidden')) runFieldTest();
          } catch (e) {
            if (!destroyed) toast(e.message || '匹配同类失败', 'err', 3600);
          } finally {
            simBusy = false;
            if (!destroyed && simBtn.isConnected) {
              simBtn.disabled = false;
              simBtn.innerHTML = oldHtml || '';
              if (!simBtn.innerHTML) simBtn.append(ic('layers'), '匹配全部同类');
            }
          }
        }
        simBtn.addEventListener('click', () => { useSimilar(); });
        box.appendChild(el('div', { class: 'row sim-row', style: { marginTop: '4px' } },
          simBtn,
          el('span', { class: 'muted small' }, multiKind === 'repeat'
            ? '自动匹配全部同类行（每个同类行一条记录），无需手写选择器'
            : '自动匹配全部同类元素（每个同类元素循环一次），无需手写选择器'),
        ));
      } else {
        const nthIn = el('input', { class: 'input', type: 'number', min: 0, value: t.nth, style: { width: '84px' }, title: '第 N 个匹配元素（0 = 第一个）' });
        nthIn.addEventListener('input', () => { t.nth = Math.max(0, Number(nthIn.value || 0)); markDirty(); clearTest(); commitHistory(tk + ':nth', 1200); });
        box.appendChild(el('div', { class: 'row', style: { marginTop: '4px' } },
          el('span', { class: 'muted small', style: { flex: 'none' } }, '第 N 个'), nthIn,
          el('span', { class: 'muted small', style: { flex: 'none' } }, '0 = 第一个'),
        ));
      }
      box.appendChild(testOut);
      return box;
    }

    // ---------- 各类节点 ----------
    if (node.type === 'open') {
      body.appendChild(field('网址 URL（支持 {page} 占位）', textInput(node, 'url', 'https://...')));
      body.appendChild(el('div', { class: 'row open-url-row', style: { marginBottom: '10px' } },
        el('button', {
          class: 'btn small', type: 'button', title: '在当前预览浏览器中直接打开这个网址',
          onclick: async () => {
            const ok = await jumpToUrl(node.url);
            if (ok) toast('已跳转到该页面', 'ok', 1600);
          },
        }, ic('globe'), '打开此页面'),
        el('span', { class: 'muted small' }, '直接在当前预览浏览器中打开，无需手动复制到地址栏'),
      ));
      body.appendChild(field('等待条件', selectInput(node, 'wait_until', [['domcontentloaded', 'DOM 加载完成（推荐）'], ['load', '页面完全加载'], ['networkidle', '网络空闲']])));
      body.appendChild(field('超时（毫秒）', numInput(node, 'timeout_ms', 1000)));
      body.appendChild(field('打开后等待（毫秒）', numInput(node, 'wait_after_ms', 0)));
    } else if (node.type === 'wait') {
      body.appendChild(field('等待方式', selectInput(node, 'mode', [['delay', '固定延时'], ['element', '等待指定元素出现']], rerender)));
      if (node.mode === 'element') {
        body.appendChild(el('div', { class: 'sect-title' }, '目标元素'));
        body.appendChild(targetEditor(node.target ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' }, { withinOptions: [['page', '整页（page）']], hint: '点击页面上要等待出现的元素', testLabel: '等待元素' }));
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
        testLabel: '点击目标',
      }));
      body.appendChild(el('div', { class: 'muted small' }, '提示：点击后若打开新标签页会自动切换过去；「返回上一页」可回到之前的页面。'));
    } else if (node.type === 'input') {
      node.target ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' };
      body.appendChild(el('div', { class: 'sect-title' }, '输入框目标'));
      body.appendChild(targetEditor(node.target, {
        withinOptions: [['page', '整页（page）'], ...LOOP_WITHIN_OPTIONS],
        rootSelectorFor: (w) => loopRootFor(node.id, w),
        hint: '点击页面上的输入框',
        testLabel: '输入框',
      }));
      body.appendChild(field('输入文本（支持 {page} / {loop_index}）', textInput(node, 'text', '要输入的文字')));
      body.appendChild(checkbox(node, 'clear_first', '输入前清空原有内容', null, true));
      body.appendChild(checkbox(node, 'press_enter', '输入后按回车', null, false));
    } else if (node.type === 'scroll') {
      body.appendChild(field('滚动范围', selectInput(node, 'scope', [['page', '整页滚动'], ['container', '局部容器滚动']], rerender)));
      if (node.scope === 'container') {
        body.appendChild(el('div', { class: 'sect-title' }, '滚动容器'));
        body.appendChild(targetEditor(node.container ||= { selector_type: 'css', selector: '', nth: 0, within: 'page' }, { hint: '点击页面中可滚动的容器', testLabel: '滚动容器' }));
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
        el('br'), '• 登录凭证仅保存在本机任务中，不保存账号密码。',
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
        hint: '点击列表中的任意一行/一个商品卡：自动匹配全部同类元素并循环每一项（无需手写选择器）；也可点「匹配全部同类」或使用「自动识别」/选点菜单的「循环列表」',
        testLabel: '列表项',
        multiPick: 'loop',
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
        body.appendChild(targetEditor(node.next, { withinOptions: [['page', '整页（page）']], hint: '点击页面底部的下一页按钮', testLabel: '下一页按钮' }));
      } else {
        body.appendChild(field('每次滚动后等待（毫秒）', numInput(node, 'scroll_interval_ms', 800)));
      }
      body.appendChild(field('最大页数 / 次数', numInput(node, 'max_pages', 1)));
      body.appendChild(checkbox(node, 'stop_if_repeat', '翻页后内容与上一页相同则停止（防死循环）', null, true));
      if (node.mode !== 'scroll') body.appendChild(field('翻页后等待（毫秒）', numInput(node, 'wait_after_click_ms', 600)));
      body.appendChild(el('div', { class: 'muted small' }, `循环内有 ${(node.children || []).length} 个子步骤（通常放「列表循环」等）。`));
    } else if (node.type === 'filter') {
      if (!node.source || typeof node.source !== 'object') node.source = { mode: 'text', target: { selector_type: 'css', selector: '', nth: 0, within: 'page' }, format: [] };
      const src = node.source;
      src.mode ||= 'text';
      src.format ||= [];
      if (!node.match || typeof node.match !== 'object') node.match = { op: 'contains_any', values: [] };
      node.match.op ||= 'contains_any';
      node.on_mismatch = 'skip_iteration';
      body.appendChild(el('div', { class: 'muted small', style: { lineHeight: 1.7, marginBottom: '8px' } },
        '对当前列表项的某个值（如商品卡片里的店铺名）做匹配：命中则继续执行后续步骤；未命中则跳过本项剩余步骤，并丢弃本项已提取的数据（不写入结果）。'));
      body.appendChild(field('取值方式', selectInput(src, 'mode', [['text', '元素文本 text'], ['href', '链接 href'], ['attr', '属性 attr'], ['html', 'HTML innerHTML'], ['var', '循环变量 var']], rerender)));
      if (src.mode === 'var') {
        const varIn = el('input', { class: 'input mono', value: src.var || '', placeholder: '循环变量名，如 shop' });
        varIn.addEventListener('input', () => { src.var = varIn.value.trim(); markDirty(); commitHistory('fltvar:' + node.id, 1200); });
        body.appendChild(field('变量名', varIn));
      } else {
        if (src.mode === 'attr') {
          const attrIn = el('input', { class: 'input', value: src.attr || '', placeholder: '属性名，如 data-shop' });
          attrIn.addEventListener('input', () => { src.attr = attrIn.value.trim(); markDirty(); commitHistory('fltattr:' + node.id, 1200); });
          body.appendChild(field('属性名', attrIn));
        }
        if (!src.target) src.target = { selector_type: 'css', selector: '', nth: 0, within: 'page' };
        const withinOpts = [['page', '整页（page）'], ...LOOP_WITHIN_OPTIONS];
        if (!withinOpts.some(o => o[0] === (src.target.within || 'page'))) src.target.within = 'page';
        body.appendChild(el('div', { class: 'sect-title' }, '筛选取值元素'));
        body.appendChild(targetEditor(src.target, {
          withinOptions: withinOpts,
          rootSelectorFor: (w) => loopRootFor(node.id, w),
          hint: '点击用于判断的元素，例如商品卡片里的店铺名',
          testLabel: '筛选取值元素',
          mode: src.mode || 'text',
          attr: src.attr || '',
        }));
      }
      body.appendChild(field('匹配方式', selectInput(node.match, 'op', Object.entries(FILTER_OP_LABELS), rerender)));
      const fop = node.match.op || 'contains_any';
      if (fop === 'contains_any' || fop === 'contains_all') {
        const ta = el('textarea', { class: 'input', rows: 4, placeholder: '每行一个关键词，例如：\n小米京东自营旗舰店\n小米官方旗舰店' });
        ta.value = (node.match.values || []).join('\n');
        ta.addEventListener('input', () => {
          node.match.values = ta.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          markDirty(); commitHistory('fltvals:' + node.id, 1000);
        });
        body.appendChild(field(fop === 'contains_any' ? '关键词（包含任意一个即通过）' : '关键词（全部包含才通过）', ta, '每行一个关键词；取值文本包含其中任意一个即视为匹配通过'));
      } else {
        const vin = el('input', { class: 'input', value: node.match.value || '', placeholder: fop === 'regex' || fop === 'not_regex' ? '正则表达式，如 ^小米' : '要匹配的文本' });
        vin.addEventListener('input', () => { node.match.value = vin.value; markDirty(); commitHistory('fltval:' + node.id, 1000); });
        body.appendChild(field('匹配值', vin));
      }
      body.appendChild(el('div', { class: 'muted small', style: { marginTop: '8px' } }, '提示：筛选节点必须放在「列表循环」内部；保存时若配置无效会提示原因。'));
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
      box.appendChild(targetEditor(node.repeat, {
        withinOptions: [['page', '整页（page）']],
        hint: '点击重复的每一行（如每条评论、表格的行）：自动匹配全部同类行，每行生成一条记录；也可点「匹配全部同类」',
        testLabel: '重复块',
        multiPick: 'repeat',
      }));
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
      for (const [v, lab] of [['text', '元素文本 text'], ['href', '链接 href'], ['attr', '属性 attr'], ['html', 'HTML innerHTML'], ['media', '媒体文件（图片/视频/音频）media'], ['var', '循环变量 var']]) modeSel.appendChild(el('option', { value: v }, lab));
      modeSel.value = f.mode || 'text';
      modeSel.addEventListener('change', () => {
        f.mode = modeSel.value;
        if (f.mode === 'attr' && !f.attr) f.attr = 'src';
        if (f.mode === 'media') f.media = Object.assign({ kind: 'auto', download: true }, f.media || {});
        markDirty(); commitHistory('fmode:' + idx, 0); renderProps();
      });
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
        if (f.mode === 'media') {
          // 媒体采集：自动解析 img/video/audio 真实地址（含懒加载 data-src/srcset），默认下载到 数据目录/media/<运行目录>/
          f.media = Object.assign({ kind: 'auto', download: true }, f.media || {});
          const mkind = el('select', { class: 'select' });
          for (const [v, lab] of [['auto', '自动识别（图片/视频/音频）'], ['image', '只要图片'], ['video', '只要视频'], ['audio', '只要音频']]) mkind.appendChild(el('option', { value: v }, lab));
          mkind.value = f.media.kind || 'auto';
          mkind.addEventListener('change', () => { f.media.kind = mkind.value; markDirty(); commitHistory('fmkind:' + idx, 0); });
          card.appendChild(el('div', { class: 'row', style: { marginBottom: '5px' } }, el('span', { class: 'muted small', style: { width: '62px' } }, '媒体类型'), mkind));
          const dlChk = el('input', { type: 'checkbox' });
          dlChk.checked = f.media.download !== false;
          dlChk.addEventListener('change', () => { f.media.download = dlChk.checked; markDirty(); commitHistory('fmdl:' + idx, 0); });
          card.appendChild(el('label', { class: 'row small', style: { gap: '6px', marginBottom: '5px' } }, dlChk,
            el('span', null, '下载到本地（字段值为相对路径 media/run_*/文件名；取消勾选则只记录媒体 URL）')));
          card.appendChild(el('div', { class: 'muted small', style: { marginBottom: '5px', lineHeight: '1.6' } },
            '提示：选择器可点图片/视频本身，也可点包含它的卡片/容器；会自动处理懒加载（data-src / srcset）与 <video><source>。视频较大时下载耗时较长，失败时保留原始 URL。'));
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
          hint: f.mode === 'media' ? '点击图片/视频元素，或包含它的卡片/容器（自动解析真实媒体地址并下载）' : '点击页面上要提取的元素（文本/链接/属性）',
          testLabel: '字段「' + (f.name || f.key || '') + '」',
          mode: f.mode || 'text',
          attr: f.attr || '',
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
  function dbgLogLineEl(l) {
    const lv = { info: 'INFO', warn: 'WARN', error: 'ERROR', success: 'OK' }[l.level] || l.level;
    return el('div', { class: 'log-line ' + (l.level || 'info') },
      el('span', { class: 'lv' }, lv),
      l.node_id ? el('span', { class: 'nid' }, `[${l.node_id}]`) : null,
      el('span', { class: 'msg' }, l.message || ''));
  }

  /** 调试日志增量追加（保持最多 300 行、底部位时自动跟随）；不再整块重建日志列表，避免闪烁/滚动跳动 */
  function appendDbgLogs(entries) {
    if (dbgTab !== 'logs' || !entries || !entries.length) return;
    const list = dbgBody.querySelector('.log-list');
    if (!list) { renderDbg(); return; }
    const nearBottom = dbgBody.scrollHeight - dbgBody.scrollTop - dbgBody.clientHeight < 36;
    for (const l of entries) {
      list.appendChild(dbgLogLineEl(l));
      if (l.shot) list.appendChild(el('img', { class: 'dbg-shot', src: l.shot, alt: '失败截图' }));
    }
    while (list.querySelectorAll('.log-line').length > 300) {
      const first = list.firstElementChild;
      if (!first) break;
      list.removeChild(first);
      if (list.firstElementChild && list.firstElementChild.classList.contains('dbg-shot')) list.removeChild(list.firstElementChild);
    }
    if (nearBottom) dbgBody.scrollTop = dbgBody.scrollHeight;
  }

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
        list.appendChild(dbgLogLineEl(l));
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

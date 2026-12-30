// 嵌套块式流程画布渲染 + 原生拖拽排序
import { el } from '../lib/ui.js?v=20261230d';
import { icon } from '../lib/icons.js?v=20261230d';

export const NODE_META = {
  open: { label: '打开网页', icon: 'globe', tint: 'nav' },
  wait: { label: '等待/延时', icon: 'clock', tint: 'nav' },
  click: { label: '点击', icon: 'cursor', tint: 'act' },
  input: { label: '输入文字', icon: 'type', tint: 'act' },
  scroll: { label: '滚动', icon: 'scroll', tint: 'act' },
  login: { label: '登录', icon: 'login', tint: 'act' },
  loop_list: { label: '列表循环', icon: 'repeat', tint: 'loop' },
  loop_page: { label: '翻页循环', icon: 'pages', tint: 'loop' },
  filter: { label: '筛选', icon: 'filter', tint: 'data' },
  extract: { label: '提取数据', icon: 'download', tint: 'data' },
  back: { label: '返回上一页', icon: 'undo', tint: 'nav' },
};
export const NODE_ORDER = ['open', 'wait', 'click', 'input', 'scroll', 'login', 'loop_list', 'loop_page', 'filter', 'extract', 'back'];
export const LOOP_TYPES = ['loop_list', 'loop_page'];
export const FILTER_OP_LABELS = {
  contains_any: '包含任一',
  contains_all: '包含全部',
  contains: '包含',
  not_contains: '不包含',
  equals: '等于',
  regex: '正则匹配',
  not_regex: '正则不匹配',
};

export function nodeSummary(node) {
  const t = node.type;
  if (t === 'open') return node.url || '';
  if (t === 'click') return (node.target || {}).selector || '';
  if (t === 'input') return '输入：' + String(node.text || '').slice(0, 24);
  if (t === 'wait') return node.mode === 'element' ? '等待元素 ' + ((node.target || {}).selector || '') : (node.ms || 0) + ' ms';
  if (t === 'scroll') return { screen: '滚动一屏', bottom: '滚动到底部', times: '滚动 ' + (node.times || 1) + ' 次' }[node.mode || 'screen'] || '';
  if (t === 'login') return '手动登录并保存会话';
  if (t === 'loop_list') return (node.children || []).length + ' 步 · ' + ((node.items || {}).selector || '');
  if (t === 'loop_page') {
    const mode = { click_next: '点击下一页', scroll: '滚动加载', url_template: 'URL 模板' }[node.mode || 'click_next'] || '';
    return mode + ' · 最多 ' + (node.max_pages || 20) + ' 页';
  }
  if (t === 'extract') {
    const table = node.table || 'main';
    const where = table === 'main' ? '主表' : table === 'loop_vars' ? '循环变量' : '子表 ' + table;
    return where + ' · ' + (node.fields || []).length + ' 个字段';
  }
  if (t === 'filter') {
    const m = node.match || {};
    const op = FILTER_OP_LABELS[m.op] || '条件';
    let vals = Array.isArray(m.values) ? m.values.filter(Boolean) : (m.value ? [m.value] : []);
    const txt = vals.join(' / ');
    return op + '：' + (txt.length > 44 ? txt.slice(0, 44) + '…' : (txt || '未设置')) + ' · 不匹配跳过';
  }
  if (t === 'back') return '返回上一级页面';
  return '';
}

export function renderFlow(host, nodes, opts = {}) {
  host.innerHTML = '';
  let dragId = null;

  const clearInd = () => host.querySelectorAll('.drop-before,.drop-after,.drop-inside,.drag-over').forEach(e => e.classList.remove('drop-before', 'drop-after', 'drop-inside', 'drag-over'));

  function buildList(list, parentLoopId) {
    const box = el('div', { class: 'children-list', dataset: { parent: parentLoopId || '' } });
    for (const node of list) box.appendChild(buildNode(node));
    return box;
  }

  const collapsedIds = opts.collapsedIds || new Set();
  const searchQ = String(opts.searchQuery || '').trim().toLowerCase();
  const ownText = (node) => {
    try {
      const copy = Object.assign({}, node);
      delete copy.children;
      return (JSON.stringify(copy) + ' ' + ((NODE_META[node.type] || {}).label || '') + ' ' + nodeSummary(node)).toLowerCase();
    } catch (e) { return ''; }
  };
  const nodeMatches = (node) => !!searchQ && ownText(node).includes(searchQ);
  const subtreeMatches = (node) => {
    if (!nodeMatches(node)) {
      for (const c of node.children || []) if (subtreeMatches(c)) return true;
      return false;
    }
    return true;
  };

  function buildNode(node) {
    const meta = NODE_META[node.type] || { label: node.type, icon: 'dot', tint: 'nav' };
    const isLoop = LOOP_TYPES.includes(node.type);
    const summary = nodeSummary(node);
    const disabled = !!node.disabled;
    const hit = nodeMatches(node);
    // 搜索时若循环内部有命中，自动临时展开，避免结果被收起隐藏
    const collapsed = isLoop && collapsedIds.has(node.id) && !(searchQ && subtreeMatches(node));
    const head = el('div', { class: 'node-head', draggable: 'true', title: (node.title || meta.label) + (summary ? ' · ' + summary : '') + (disabled ? '（已禁用，运行时跳过）' : '') },
      isLoop ? el('button', {
        class: 'n-collapse', type: 'button',
        title: collapsed ? '展开循环子步骤' : '收起循环子步骤',
        'aria-label': collapsed ? '展开循环子步骤' : '收起循环子步骤',
        'aria-expanded': collapsed ? 'false' : 'true',
        html: icon(collapsed ? 'chevronRight' : 'chevronDown'),
        onclick: (e) => { e.stopPropagation(); opts.onToggleCollapse && opts.onToggleCollapse(node.id); },
      }) : null,
      el('span', { class: 'ic n-ic tint-' + meta.tint, html: icon(meta.icon) }),
      el('span', { class: 'n-text' },
        el('span', { class: 'n-title' }, node.title || meta.label, disabled ? el('span', { class: 'n-off-tag' }, '已禁用') : null),
        el('span', { class: 'n-meta' }, (disabled ? '已禁用 · ' : '') + meta.label + (summary ? ' · ' + summary : '')),
      ),
      el('span', { class: 'n-actions' },
        isLoop ? el('button', { class: 'n-act', type: 'button', title: '添加子步骤', 'aria-label': '添加子步骤', html: icon('plus'), onclick: (e) => { e.stopPropagation(); opts.onAddChild && opts.onAddChild(node.id, node); } }) : null,
        el('button', { class: 'n-act' + (disabled ? ' n-act-on' : ''), type: 'button', title: disabled ? '启用该步骤' : '禁用该步骤（运行时跳过，保留配置）', 'aria-label': disabled ? '启用步骤' : '禁用步骤', html: icon('power'), onclick: (e) => { e.stopPropagation(); opts.onToggleDisabled && opts.onToggleDisabled(node.id, node); } }),
        el('button', { class: 'n-act danger', type: 'button', title: '删除节点', 'aria-label': '删除节点', html: icon('trash'), onclick: (e) => { e.stopPropagation(); opts.onDelete && opts.onDelete(node.id); } }),
      ),
    );
    const nodeEl = el('div', {
      class: 'node t-' + node.type
        + (opts.selectedId === node.id ? ' selected' : '')
        + (opts.runningId === node.id ? ' running' : '')
        + (opts.failedId === node.id ? ' failed' : '')
        + (disabled ? ' disabled' : '')
        + (hit ? ' search-hit' : '')
        + (collapsed ? ' is-collapsed' : ''),
      dataset: { id: node.id, type: node.type },
    }, head);
    if (isLoop) {
      const children = node.children || [];
      if (collapsed) {
        nodeEl.appendChild(el('div', { class: 'node-collapsed-hint' }, '已收起 ' + children.length + ' 个子步骤（点左侧箭头展开）'));
      } else {
        const childWrap = el('div', { class: 'node-children' }, buildList(children, node.id));
        if (!children.length) childWrap.appendChild(el('div', { class: 'append-hint' }, '把步骤拖到这里，或选中循环后从左侧添加'));
        nodeEl.appendChild(childWrap);
      }
    }
    head.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      opts.onSelect && opts.onSelect(node.id);
    });
    head.addEventListener('dragstart', (e) => {
      dragId = node.id;
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', node.id); } catch (err) { /* ignore */ }
      e.stopPropagation();
      nodeEl.classList.add('dragging');
    });
    head.addEventListener('dragend', () => { dragId = null; nodeEl.classList.remove('dragging'); clearInd(); });

    nodeEl.addEventListener('dragover', (e) => {
      if (!dragId || dragId === node.id) return;
      const inner = e.target.closest && e.target.closest('.node');
      if (inner && inner !== nodeEl) return; // 交给内部节点处理
      const r = nodeEl.getBoundingClientRect();
      const relY = (e.clientY - r.top) / Math.max(1, r.height);
      let pos = relY < 0.5 ? 'before' : 'after';
      if (isLoop && relY > 0.38) pos = 'inside';
      e.preventDefault();
      clearInd();
      nodeEl.classList.add(pos === 'inside' ? 'drop-inside' : 'drop-' + pos);
    });
    nodeEl.addEventListener('drop', (e) => {
      if (!dragId || dragId === node.id) return;
      const inner = e.target.closest && e.target.closest('.node');
      if (inner && inner !== nodeEl) return;
      e.preventDefault();
      e.stopPropagation();
      const r = nodeEl.getBoundingClientRect();
      const relY = (e.clientY - r.top) / Math.max(1, r.height);
      let pos = relY < 0.5 ? 'before' : 'after';
      if (isLoop && relY > 0.38) pos = 'inside';
      const id = dragId;
      dragId = null;
      clearInd();
      opts.onDrop && opts.onDrop(id, node.id, pos);
    });
    return nodeEl;
  }

  const rootBox = buildList(nodes || [], null);
  rootBox.classList.add('root-list');
  const endZone = el('div', { class: 'append-hint end-zone' }, '拖到此处追加到流程末尾');
  rootBox.appendChild(endZone);
  rootBox.addEventListener('dragover', (e) => {
    if (!dragId) return;
    if (e.target !== rootBox && !e.target.classList.contains('append-hint')) return;
    e.preventDefault();
    rootBox.classList.add('drag-over');
  });
  rootBox.addEventListener('dragleave', () => rootBox.classList.remove('drag-over'));
  rootBox.addEventListener('drop', (e) => {
    if (!dragId) return;
    if (e.target !== rootBox && !e.target.classList.contains('append-hint')) return;
    e.preventDefault();
    const id = dragId;
    dragId = null;
    clearInd();
    opts.onDrop && opts.onDrop(id, null, 'end');
  });
  host.appendChild(rootBox);
}

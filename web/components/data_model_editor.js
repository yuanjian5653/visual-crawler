// 任务级数据模型编辑器（Power BI 风格数据建模画布）：
// 表卡片可拖动移动；字段可拖到其他表/字段间（换表/排序）或拖到左侧字段池；拖字段边缘圆点到另一字段建立连接；
// 右侧属性面板可改字段显示名/所在表/顺序、表显示名/行来源/删除（仅新建表）、连线基数/方向/删除。
import { el, ic, toast } from '../lib/ui.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const CARD_W = 272;
const MIN_CANVAS_W = 1100;
const MIN_CANVAS_H = 720;
const ZOOM_MIN = 0.35;
const ZOOM_MAX = 2;

function rid(prefix) { return prefix + Math.random().toString(36).slice(2, 10); }
function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
function svg(tag, attrs = {}) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

export class DataModelEditor {
  constructor(host, opts = {}) {
    this.host = host;
    this.model = opts.model;
    this.onChange = opts.onChange || (() => {});
    this.disposed = false;
    this.selected = null;          // {kind:'field'|'table'|'relation', key?, tableId?, relId?}
    this.dragCtx = null;           // {type:'field'|'relation', key, tableId}
    this.rowSourceManual = new Set();
    this.zoom = clamp(Number(this.model && this.model.view && this.model.view.zoom) || 1, ZOOM_MIN, ZOOM_MAX);
    this._build();
    this.renderAll();
  }

  // ---------------- 模型访问辅助 ----------------
  _ensure() {
    if (!this.model || typeof this.model !== 'object') this.model = { version: 1, view: { zoom: 1 }, tables: [], pool: [], relations: [] };
    if (!Array.isArray(this.model.tables)) this.model.tables = [];
    if (!Array.isArray(this.model.pool)) this.model.pool = [];
    if (!Array.isArray(this.model.relations)) this.model.relations = [];
    if (!this.model.view || typeof this.model.view !== 'object') this.model.view = { zoom: 1 };
  }
  _table(tid) { return (this.model.tables || []).find((t) => t.id === tid) || null; }
  _findField(key) {
    for (const t of this.model.tables || []) {
      for (let i = 0; i < (t.columns || []).length; i++) {
        if (t.columns[i].key === key) return { field: t.columns[i], table: t, index: i, inPool: false };
      }
    }
    for (let i = 0; i < (this.model.pool || []).length; i++) {
      if (this.model.pool[i].key === key) return { field: this.model.pool[i], table: null, index: i, inPool: true };
    }
    return null;
  }
  _fieldCount(t) { return (t && t.columns ? t.columns.length : 0); }
  _sourceLabel(src) {
    const t = this._table(src);
    if (t) return t.name || src;
    if (src === 'main') return '主表';
    if (String(src || '').startsWith('sub:')) return String(src).slice(4);
    return src || '—';
  }
  _relation(relId) { return (this.model.relations || []).find((r) => r.id === relId) || null; }
  _descendantsOf(tid) {
    // 所有（直接或间接）以 tid 为行来源的表 id 集合
    const out = new Set();
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of this.model.tables || []) {
        if (!t || t.kind !== 'custom') continue;
        if (t.id === tid || out.has(t.id)) continue;
        if (t.row_source === tid || out.has(t.row_source)) { out.add(t.id); changed = true; }
      }
    }
    return out;
  }
  _rowSourceOptions(table) {
    const banned = new Set([table.id, ...this._descendantsOf(table.id)]);
    const opts = [{ value: 'main', label: '主表行（每条主表行 1 行）' }];
    for (const t of this.model.tables || []) {
      if (banned.has(t.id)) continue;
      if (t.id === 'main') continue;
      opts.push({ value: t.id, label: `${t.name}（沿用该表的行）` });
    }
    if (!opts.some((o) => o.value === table.row_source || o.value === (table.row_source || 'main'))) {
      opts.push({ value: table.row_source || 'main', label: table.row_source || 'main' });
    }
    return opts;
  }

  // ---------------- DOM 骨架 ----------------
  _build() {
    this.host.innerHTML = '';
    this.root = el('div', { class: 'dme' });

    // 左：字段池
    this.poolCount = el('span', { class: 'dme-side-count' }, '0');
    this.poolHost = el('div', { class: 'dme-pool' });
    this.poolHost.addEventListener('dragover', (e) => {
      if (!this.dragCtx || this.dragCtx.type !== 'field') return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch (err) { /* ignore */ }
      this.poolHost.classList.add('drop-target');
    });
    this.poolHost.addEventListener('dragleave', (e) => {
      if (!this.poolHost.contains(e.relatedTarget)) this.poolHost.classList.remove('drop-target');
    });
    this.poolHost.addEventListener('drop', (e) => {
      if (!this.dragCtx || this.dragCtx.type !== 'field') return;
      e.preventDefault();
      const ctx = this.dragCtx;
      this.dragCtx = null;
      this.poolHost.classList.remove('drop-target');
      if (ctx.tableId) this.moveFieldToPool(ctx.key);
    });
    const side = el('aside', { class: 'dme-side' },
      el('div', { class: 'dme-side-head' }, ic('layers', 'dme-side-ic'), el('span', null, '字段池'), this.poolCount),
      el('div', { class: 'dme-side-hint' }, '不参与输出/导出的字段暂存在这里；拖回右侧任意表即可重新使用。'),
      this.poolHost,
    );

    // 中：工具栏 + 画布
    this.zoomLabel = el('span', { class: 'dme-zoom-val' }, '100%');
    this.canvas = el('div', { class: 'dme-canvas' });
    this.stage = el('div', { class: 'dme-stage' });
    this.wrap = el('div', { class: 'dme-canvas-wrap' }, this.canvas);
    this.stage.appendChild(this.wrap);
    this._bindPan();

    const toolbar = el('div', { class: 'dme-toolbar' },
      el('button', { class: 'btn small primary', type: 'button', onclick: () => this.addTable(), title: '新建一张输出表（子表）' }, ic('plus'), '新建表'),
      el('span', { class: 'dme-toolbar-hint' }, '拖字段换表/排序 · 拖字段右侧圆点到另一字段建立连接 · 拖表头移动表 · 滚轮平移画布'),
      el('span', { class: 'grow' }),
      el('div', { class: 'dme-zoom' },
        el('button', { class: 'btn tiny icon-btn', type: 'button', title: '缩小画布', 'aria-label': '缩小画布', onclick: () => this.setZoom(this.zoom - 0.1) }, '−'),
        this.zoomLabel,
        el('button', { class: 'btn tiny icon-btn', type: 'button', title: '放大画布', 'aria-label': '放大画布', onclick: () => this.setZoom(this.zoom + 0.1) }, '+'),
        el('button', { class: 'btn tiny', type: 'button', title: '缩放到适合显示全部表', onclick: () => this.fitView() }, '适应'),
      ),
    );
    const main = el('section', { class: 'dme-main' }, toolbar, this.stage);

    // 右：属性面板
    this.inspector = el('aside', { class: 'dme-inspector' });
    this.root.appendChild(side);
    this.root.appendChild(main);
    this.root.appendChild(this.inspector);
    this.host.appendChild(this.root);

    this._onResize = () => { if (!this.disposed) { this.applyZoom(); this.drawRelations(); } };
    window.addEventListener('resize', this._onResize);
  }

  _bindPan() {
    let pan = null;
    let down = null;
    this.stage.addEventListener('pointerdown', (e) => {
      this._panJustDragged = false;
      if (e.button !== 0 && e.button !== 1) return;
      // 表格卡片与连接线可点区（.dme-rel-hit）不启动画布平移：否则 pointer capture 会吞掉连接线的 click，导致连接无法选中/编辑
      if (e.target.closest('.dme-table') || e.target.closest('.dme-rel-hit')) return;
      down = { x: e.clientX, y: e.clientY, sl: this.stage.scrollLeft, st: this.stage.scrollTop };
    });
    this.stage.addEventListener('pointermove', (e) => {
      if (!down) return;
      if (!pan) {
        // 移动超过阈值才进入平移，避免普通点击被当成平移而吞掉 click
        if (Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) < 4) return;
        pan = down;
        down = null;
        this._panJustDragged = true;
        this.stage.classList.add('panning');
        try { this.stage.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      }
      this.stage.scrollLeft = pan.sl - (e.clientX - pan.x);
      this.stage.scrollTop = pan.st - (e.clientY - pan.y);
    });
    const end = () => { down = null; if (pan) { pan = null; this.stage.classList.remove('panning'); } };
    this.stage.addEventListener('pointerup', end);
    this.stage.addEventListener('pointercancel', end);
    this.stage.addEventListener('click', (e) => {
      if (this._panJustDragged) { this._panJustDragged = false; return; }
      if (!e.target.closest('.dme-table') && !e.target.closest('.dme-rel-hit')) this.select(null);
    });
  }

  // ---------------- 选择 / 变更 ----------------
  select(sel) {
    const same = JSON.stringify(sel || null) === JSON.stringify(this.selected || null);
    this.selected = sel || null;
    if (same) return;
    this._markSelection();
    this.renderInspector();
  }
  _changed(key = '', coalesceMs = 0) {
    if (this.onChange) this.onChange(key, coalesceMs);
  }
  _markSelection() {
    const s = this.selected || {};
    this.canvas.querySelectorAll('.dme-field').forEach((elx) => {
      elx.classList.toggle('selected', s.kind === 'field' && elx.dataset.key === s.key);
    });
    this.canvas.querySelectorAll('.dme-table').forEach((elx) => {
      elx.classList.toggle('selected', s.kind === 'table' && elx.dataset.table === s.tableId);
    });
    this.canvas.querySelectorAll('.dme-rel').forEach((p) => {
      p.classList.toggle('selected', s.kind === 'relation' && p.dataset.rel === s.relId);
    });
    this.poolHost.querySelectorAll('.dme-pool-field').forEach((elx) => {
      elx.classList.toggle('selected', s.kind === 'field' && elx.dataset.key === s.key);
    });
  }

  // ---------------- 字段移动 / 表管理 ----------------
  _removeRelationsFor(tableId, key) {
    const before = this.model.relations.length;
    this.model.relations = this.model.relations.filter((r) => !(
      (r.from_table === tableId && r.from_field === key) || (r.to_table === tableId && r.to_field === key)
    ));
    return before - this.model.relations.length;
  }
  moveFieldToTable(key, toTableId, targetKey = '', pos = 'end') {
    const info = this._findField(key);
    const target = this._table(toTableId);
    if (!info || !target) return;
    const fromTid = info.inPool ? null : info.table.id;
    if (fromTid === toTableId && targetKey === key) return;
    const field = info.field;
    if (info.inPool) this.model.pool = this.model.pool.filter((c) => c.key !== key);
    else info.table.columns = info.table.columns.filter((c) => c.key !== key);
    // 新表第一次拖入字段：默认行来源取该字段的原提取表
    if (target.kind === 'custom' && this._fieldCount(target) === 0 && !this.rowSourceManual.has(target.id)) {
      if (field.source === 'main' || this._table(field.source)) target.row_source = field.source;
    }
    let inserted = false;
    if (targetKey && targetKey !== key) {
      const idx = target.columns.findIndex((c) => c.key === targetKey);
      if (idx >= 0) {
        target.columns.splice(pos === 'before' ? idx : idx + 1, 0, field);
        inserted = true;
      }
    }
    if (!inserted) target.columns.push(field);
    let removedRels = 0;
    if (fromTid && fromTid !== toTableId) removedRels = this._removeRelationsFor(fromTid, key);
    this.selected = { kind: 'field', tableId: toTableId, key };
    this.renderAll();
    this._changed('field_move');
    if (removedRels) toast(`已移除 ${removedRels} 条与原表字段相关的连接`, 'info', 3200);
  }
  moveFieldToPool(key) {
    const info = this._findField(key);
    if (!info || info.inPool) return;
    const fromTid = info.table.id;
    info.table.columns = info.table.columns.filter((c) => c.key !== key);
    this.model.pool.push(info.field);
    const removed = this._removeRelationsFor(fromTid, key);
    this.selected = { kind: 'field', tableId: null, key };
    this.renderAll();
    this._changed('field_pool');
    if (removed) toast(`字段已移入字段池，并移除 ${removed} 条相关连接`, 'ok', 3200);
    else toast('字段已移入字段池（暂不输出/导出）', 'ok');
  }
  addTable() {
    const names = new Set(this.model.tables.map((t) => t.name));
    let i = 1;
    while (names.has('新表' + i)) i++;
    const cx = (this.stage.scrollLeft + this.stage.clientWidth / 2) / this.zoom - CARD_W / 2;
    const cy = (this.stage.scrollTop + this.stage.clientHeight / 2) / this.zoom - 80;
    const t = {
      id: rid('t_'), name: '新表' + i, kind: 'custom', origin: null, row_source: 'main',
      x: Math.round(Math.max(20, cx)), y: Math.round(Math.max(20, cy)), columns: [],
    };
    this.model.tables.push(t);
    this.selected = { kind: 'table', tableId: t.id };
    this.renderAll();
    this._changed('table_add');
    toast(`已新建「${t.name}」，把字段拖进去即可`, 'ok');
  }
  deleteTable(tid) {
    const t = this._table(tid);
    if (!t || t.kind !== 'custom') return;
    if (!confirm(`删除表「${t.name}」？表内 ${this._fieldCount(t)} 个字段会回到字段池，相关连接将被移除。`)) return;
    for (const c of t.columns || []) this.model.pool.push(c);
    this.model.relations = this.model.relations.filter((r) => r.from_table !== tid && r.to_table !== tid);
    for (const other of this.model.tables) {
      if (other.kind === 'custom' && other.row_source === tid) other.row_source = 'main';
    }
    this.model.tables = this.model.tables.filter((x) => x.id !== tid);
    this.rowSourceManual.delete(tid);
    if (this.selected && (this.selected.tableId === tid || (this.selected.kind === 'table' && this.selected.tableId === tid))) this.selected = null;
    this.renderAll();
    this._changed('table_delete');
    toast(`已删除表「${t.name}」，字段已移入字段池`, 'ok');
  }
  createRelation(fromTable, fromField, toTable, toField) {
    if (!fromTable || !toTable || fromTable === toTable) { toast('请在两张不同的表之间建立连接', 'err'); return; }
    const dup = this.model.relations.find((r) => (
      (r.from_table === fromTable && r.from_field === fromField && r.to_table === toTable && r.to_field === toField)
      || (r.from_table === toTable && r.from_field === toField && r.to_table === fromTable && r.to_field === fromField)
    ));
    if (dup) {
      this.selected = { kind: 'relation', relId: dup.id };
      this._markSelection();
      this.renderInspector();
      toast('这两个字段之间已存在连接', 'info');
      return;
    }
    const rel = {
      id: rid('rel_'), from_table: fromTable, from_field: fromField, to_table: toTable, to_field: toField,
      cardinality: '1:N', direction: 'single',
    };
    this.model.relations.push(rel);
    this.selected = { kind: 'relation', relId: rel.id };
    this.renderAll();
    this._changed('relation_add');
    toast('已建立连接（默认 起点 1 → 终点 N 单向，可在右侧修改）', 'ok', 3200);
  }

  // ---------------- 渲染：字段池 ----------------
  renderPool() {
    this.poolHost.innerHTML = '';
    const pool = this.model.pool || [];
    this.poolCount.textContent = String(pool.length);
    if (!pool.length) {
      this.poolHost.appendChild(el('div', { class: 'dme-pool-empty' },
        ic('layers', 'dme-empty-ic'),
        el('div', null, '字段池为空'),
        el('div', { class: 'dme-empty-sub' }, '把不输出的字段拖到这里暂存'),
      ));
      return;
    }
    for (const c of pool) this.poolHost.appendChild(this._poolChip(c));
    this.poolHost.appendChild(el('div', { class: 'dme-pool-drop' }, '拖字段到这里移入字段池'));
  }
  _poolChip(c) {
    const node = el('div', {
      class: 'dme-pool-field' + (this.selected && this.selected.kind === 'field' && this.selected.key === c.key ? ' selected' : ''),
      draggable: 'true', tabindex: '0', dataset: { key: c.key },
      title: `${c.key} · 原提取表：${this._sourceLabel(c.source)}`,
      'aria-label': `${c.name}（${c.key}）`,
    },
      ic('type', 'dme-fic'),
      el('span', { class: 'dme-fname' }, c.name || c.key),
      el('span', { class: 'dme-fsrc' }, '↦ ' + this._sourceLabel(c.source)),
    );
    node.addEventListener('click', (e) => { e.stopPropagation(); this.select({ kind: 'field', tableId: null, key: c.key }); });
    node.addEventListener('dragstart', (e) => {
      this.dragCtx = { type: 'field', key: c.key, tableId: null };
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.key); } catch (err) { /* ignore */ }
      node.classList.add('dragging');
      e.stopPropagation();
    });
    node.addEventListener('dragend', () => { this.dragCtx = null; node.classList.remove('dragging'); this.clearDropMarks(); });
    return node;
  }

  // ---------------- 渲染：画布与表 ----------------
  renderCanvas() {
    this.canvas.innerHTML = '';
    this.canvas.appendChild(this._buildDefs());
    // 表卡片
    for (const t of this.model.tables || []) {
      this.canvas.appendChild(this._buildTable(t));
    }
    // 连接线 SVG + 命中层
    this.linksSvg = svg('svg', { class: 'dme-links', 'aria-hidden': 'true' });
    this.canvas.appendChild(this.linksSvg);
  }
  _buildDefs() {
    const defs = svg('defs');
    const mkMarker = (id, orient) => {
      const m = svg('marker', { id, viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 7, markerHeight: 7, orient });
      m.appendChild(svg('path', { d: 'M 0 1 L 9 5 L 0 9 z', class: 'dme-arrow-head' }));
      return m;
    };
    defs.appendChild(mkMarker('dme-arrow-end', 'auto'));
    defs.appendChild(mkMarker('dme-arrow-start', 'auto-start-reverse'));
    return defs;
  }
  _buildTable(t) {
    const card = el('div', {
      class: 'dme-table kind-' + (t.kind || 'custom') + (this.selected && this.selected.kind === 'table' && this.selected.tableId === t.id ? ' selected' : ''),
      dataset: { table: t.id },
      style: { left: Math.round(t.x) + 'px', top: Math.round(t.y) + 'px' },
    });
    const kindLabel = t.kind === 'main' ? '主表' : (t.kind === 'sub' ? '原流程子表' : '新建表');
    const head = el('div', { class: 'dme-th', title: '拖动表头移动表；点击选中表' },
      ic(t.kind === 'main' ? 'table' : (t.kind === 'sub' ? 'pages' : 'layers'), 'dme-th-ic'),
      el('span', { class: 'dme-th-name' }, t.name || t.id),
      el('span', { class: 'dme-th-kind ' + (t.kind || 'custom') }, kindLabel),
      el('span', { class: 'dme-th-count' }, this._fieldCount(t) + ' 列'),
    );
    this._bindTableDrag(card, head, t);
    card.appendChild(head);

    const cols = el('div', { class: 'dme-cols' });
    for (const c of t.columns || []) cols.appendChild(this._buildField(t, c));
    cols.appendChild(el('div', { class: 'dme-drop-hint' }, this._fieldCount(t) ? '拖到此处放到本表末尾' : '把字段拖到这里加入本表'));
    card.appendChild(cols);
    if (t.kind === 'custom') {
      const rs = t.row_source === 'main' ? (this._table('main')?.name || '主表') : (this._table(t.row_source)?.name || t.row_source || '主表');
      card.appendChild(el('div', { class: 'dme-tfoot' }, el('span', { class: 'dme-tfoot-k' }, '行来源'), el('span', { class: 'dme-tfoot-v', title: rs }, rs)));
    }
    card.addEventListener('dragover', (e) => {
      if (!this.dragCtx || this.dragCtx.type !== 'field') return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'move'; } catch (err) { /* ignore */ }
      this.clearDropMarks();
      card.classList.add('drop-target');
    });
    card.addEventListener('dragleave', (e) => { if (!card.contains(e.relatedTarget)) card.classList.remove('drop-target'); });
    card.addEventListener('drop', (e) => {
      if (!this.dragCtx || this.dragCtx.type !== 'field') return;
      e.preventDefault();
      e.stopPropagation();
      const ctx = this.dragCtx;
      this.dragCtx = null;
      this.clearDropMarks();
      this.moveFieldToTable(ctx.key, t.id, '', 'end');
    });
    return card;
  }
  _bindTableDrag(card, head, t) {
    let drag = null;
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      drag = { sx: e.clientX, sy: e.clientY, ox: t.x, oy: t.y, moved: false, pid: e.pointerId };
      try { head.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = (e.clientX - drag.sx) / this.zoom;
      const dy = (e.clientY - drag.sy) / this.zoom;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      drag.moved = true;
      card.classList.add('dragging');
      t.x = Math.round(Math.max(0, drag.ox + dx));
      t.y = Math.round(Math.max(0, drag.oy + dy));
      card.style.left = t.x + 'px';
      card.style.top = t.y + 'px';
      this._updateCanvasSize();
      this.applyZoom(false);
      this.drawRelations();
    });
    const end = () => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      card.classList.remove('dragging');
      if (moved) {
        this.selected = { kind: 'table', tableId: t.id };
        this._markSelection();
        this.renderInspector();
        this._changed('table_move:' + t.id, 600);
      } else {
        this.select({ kind: 'table', tableId: t.id });
      }
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
  }
  _buildField(t, c) {
    const selected = !!(this.selected && this.selected.kind === 'field' && this.selected.key === c.key);
    const moved = c.source !== t.id;
    const chip = el('div', {
      class: 'dme-field' + (selected ? ' selected' : '') + (moved ? ' moved' : ''),
      draggable: 'true', tabindex: '0', dataset: { table: t.id, key: c.key },
      title: `${c.name || c.key}（${c.key}）· 原提取表：${this._sourceLabel(c.source)}`,
      'aria-label': `${c.name}（${c.key}）`,
    },
      ic('list', 'dme-fic dme-fgrip'),
      el('span', { class: 'dme-fname' }, c.name || c.key),
      el('span', { class: 'dme-fkey' }, c.key),
      moved ? el('span', { class: 'dme-fsrc', title: '原提取表：' + this._sourceLabel(c.source) }, '↦ ' + this._sourceLabel(c.source)) : null,
      el('span', { class: 'dme-dot', draggable: 'true', title: '拖动圆点到另一张表的字段，建立表连接', 'aria-label': '拖动建立连接' }),
    );
    chip.addEventListener('click', (e) => {
      if (e.target.closest('.dme-dot')) return;
      e.stopPropagation();
      this.select({ kind: 'field', tableId: t.id, key: c.key });
    });
    chip.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.select({ kind: 'field', tableId: t.id, key: c.key }); }
    });
    // 拖字段本体 = 换表/排序
    chip.addEventListener('dragstart', (e) => {
      if (e.target.closest('.dme-dot')) return;
      this.dragCtx = { type: 'field', key: c.key, tableId: t.id };
      try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.key); } catch (err) { /* ignore */ }
      chip.classList.add('dragging');
      e.stopPropagation();
    });
    chip.addEventListener('dragend', () => { this.dragCtx = null; chip.classList.remove('dragging'); this.clearDropMarks(); });
    // 拖圆点 = 建立连接
    const dot = chip.querySelector('.dme-dot');
    dot.addEventListener('dragstart', (e) => {
      this.dragCtx = { type: 'relation', key: c.key, tableId: t.id };
      try { e.dataTransfer.effectAllowed = 'link'; e.dataTransfer.setData('text/plain', 'rel:' + c.key); } catch (err) { /* ignore */ }
      chip.classList.add('linking');
      this.root.classList.add('dme-linking');
      e.stopPropagation();
    });
    dot.addEventListener('dragend', () => {
      this.dragCtx = null;
      chip.classList.remove('linking');
      this.root.classList.remove('dme-linking');
      this.clearDropMarks();
    });
    chip.addEventListener('dragover', (e) => {
      if (!this.dragCtx) return;
      e.preventDefault();
      e.stopPropagation();
      try { e.dataTransfer.dropEffect = this.dragCtx.type === 'relation' ? 'link' : 'move'; } catch (err) { /* ignore */ }
      this.clearDropMarks();
      if (this.dragCtx.type === 'relation') {
        const ok = this.dragCtx.tableId !== t.id;
        chip.classList.add(ok ? 'rel-target' : 'rel-target-bad');
      } else {
        const r = chip.getBoundingClientRect();
        chip.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
      }
    });
    chip.addEventListener('drop', (e) => {
      if (!this.dragCtx) return;
      e.preventDefault();
      e.stopPropagation();
      const ctx = this.dragCtx;
      this.dragCtx = null;
      const r = chip.getBoundingClientRect();
      const before = e.clientY < r.top + r.height / 2;
      this.clearDropMarks();
      this.root.classList.remove('dme-linking');
      if (ctx.type === 'relation') {
        this.createRelation(ctx.tableId, ctx.key, t.id, c.key);
      } else {
        if (ctx.key === c.key) { this.renderAll(); return; }
        this.moveFieldToTable(ctx.key, t.id, c.key, before ? 'before' : 'after');
      }
    });
    return chip;
  }
  clearDropMarks() {
    this.root.querySelectorAll('.drop-before,.drop-after,.drop-target,.rel-target,.rel-target-bad').forEach((n) => {
      n.classList.remove('drop-before', 'drop-after', 'drop-target', 'rel-target', 'rel-target-bad');
    });
  }

  // ---------------- 连接线绘制 ----------------
  drawRelations() {
    if (!this.linksSvg || this.disposed) return;
    const svgEl = this.linksSvg;
    svgEl.innerHTML = '';
    const canvasRect = this.canvas.getBoundingClientRect();
    if (!canvasRect.width) return;
    const z = this.zoom;
    const center = (tid, key) => {
      const chipEl = this.canvas.querySelector(`.dme-field[data-table="${CSS.escape(tid)}"][data-key="${CSS.escape(key)}"]`);
      if (!chipEl) return null;
      const r = chipEl.getBoundingClientRect();
      return { x: (r.left + r.width / 2 - canvasRect.left) / z, y: (r.top + r.height / 2 - canvasRect.top) / z, left: (r.left - canvasRect.left) / z, right: (r.right - canvasRect.left) / z, top: (r.top - canvasRect.top) / z, bottom: (r.bottom - canvasRect.top) / z };
    };
    const selectedId = this.selected && this.selected.kind === 'relation' ? this.selected.relId : '';
    for (const rel of this.model.relations || []) {
      const a = center(rel.from_table, rel.from_field);
      const b = center(rel.to_table, rel.to_field);
      if (!a || !b) continue;
      const goRight = b.x >= a.x;
      const x1 = goRight ? a.right : a.left;
      const x2 = goRight ? b.left : b.right;
      const y1 = a.y;
      const y2 = b.y;
      const dx = Math.max(40, Math.abs(x2 - x1) * 0.5);
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + (goRight ? dx : -dx)).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - (goRight ? dx : -dx)).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const sel = rel.id === selectedId;
      const hit = svg('path', { d, class: 'dme-rel-hit', 'data-rel': rel.id });
      hit.addEventListener('click', (e) => { e.stopPropagation(); this.select({ kind: 'relation', relId: rel.id }); });
      svgEl.appendChild(hit);
      const path = svg('path', {
        d, class: 'dme-rel' + (sel ? ' selected' : ''), 'data-rel': rel.id, fill: 'none',
        'marker-end': 'url(#dme-arrow-end)',
        'marker-start': rel.direction === 'both' ? 'url(#dme-arrow-start)' : '',
      });
      if (!rel.direction || rel.direction !== 'both') path.removeAttribute('marker-start');
      svgEl.appendChild(path);
      // 基数标签
      const card = rel.cardinality || '1:N';
      const labFrom = card === 'N:1' ? 'N' : '1';
      const labTo = card === 'N:1' ? '1' : (card === '1:1' ? '1' : 'N');
      const lx1 = x1 + (goRight ? 10 : -10);
      const ly1 = y1 - 8;
      const lx2 = x2 + (goRight ? -10 : 10);
      const ly2 = y2 - 8;
      const t1 = svg('text', { x: lx1.toFixed(1), y: ly1.toFixed(1), class: 'dme-rel-label', 'text-anchor': 'middle' });
      t1.textContent = labFrom;
      const t2 = svg('text', { x: lx2.toFixed(1), y: ly2.toFixed(1), class: 'dme-rel-label', 'text-anchor': 'middle' });
      t2.textContent = labTo;
      svgEl.appendChild(t1);
      svgEl.appendChild(t2);
    }
  }

  // ---------------- 画布尺寸 / 缩放 ----------------
  _updateCanvasSize() {
    let maxX = 0;
    let maxY = 0;
    for (const t of this.model.tables || []) {
      const cardEl = this.canvas.querySelector(`.dme-table[data-table="${CSS.escape(t.id)}"]`);
      const w = cardEl ? cardEl.offsetWidth : CARD_W;
      const h = cardEl ? cardEl.offsetHeight : 120;
      maxX = Math.max(maxX, (t.x || 0) + w);
      maxY = Math.max(maxY, (t.y || 0) + h);
    }
    this.canvasW = Math.max(MIN_CANVAS_W, Math.ceil(maxX + 180));
    this.canvasH = Math.max(MIN_CANVAS_H, Math.ceil(maxY + 180));
    this.canvas.style.width = this.canvasW + 'px';
    this.canvas.style.height = this.canvasH + 'px';
  }
  applyZoom(updateWrap = true) {
    const z = this.zoom;
    this.canvas.style.transform = `scale(${z})`;
    this.canvas.style.transformOrigin = '0 0';
    this.wrap.style.width = Math.round((this.canvasW || MIN_CANVAS_W) * z) + 'px';
    this.wrap.style.height = Math.round((this.canvasH || MIN_CANVAS_H) * z) + 'px';
    this.zoomLabel.textContent = Math.round(z * 100) + '%';
    if (updateWrap) this.drawRelations();
  }
  setZoom(z) {
    const next = Math.round(clamp(z, ZOOM_MIN, ZOOM_MAX) * 100) / 100;
    if (next === this.zoom) return;
    const stage = this.stage;
    const cx = (stage.scrollLeft + stage.clientWidth / 2) / this.zoom;
    const cy = (stage.scrollTop + stage.clientHeight / 2) / this.zoom;
    this.zoom = next;
    if (this.model.view) this.model.view.zoom = next;
    this.applyZoom(false);
    stage.scrollLeft = Math.max(0, cx * next - stage.clientWidth / 2);
    stage.scrollTop = Math.max(0, cy * next - stage.clientHeight / 2);
    this.drawRelations();
    this._changed('zoom', 800);
  }
  fitView() {
    const tables = this.model.tables || [];
    if (!tables.length) { this.zoom = 1; this.applyZoom(); return; }
    let minX = Infinity, minY = Infinity, maxX = 0, maxY = 0;
    for (const t of tables) {
      const cardEl = this.canvas.querySelector(`.dme-table[data-table="${CSS.escape(t.id)}"]`);
      const w = cardEl ? cardEl.offsetWidth : CARD_W;
      const h = cardEl ? cardEl.offsetHeight : 120;
      minX = Math.min(minX, t.x || 0);
      minY = Math.min(minY, t.y || 0);
      maxX = Math.max(maxX, (t.x || 0) + w);
      maxY = Math.max(maxY, (t.y || 0) + h);
    }
    const sw = Math.max(200, this.stage.clientWidth - 48);
    const sh = Math.max(160, this.stage.clientHeight - 48);
    const z = clamp(Math.min(sw / Math.max(1, maxX - minX), sh / Math.max(1, maxY - minY)), ZOOM_MIN, 1.2);
    this.zoom = Math.round(z * 100) / 100;
    if (this.model.view) this.model.view.zoom = this.zoom;
    this.applyZoom(false);
    this.stage.scrollLeft = Math.max(0, (minX - 12) * this.zoom);
    this.stage.scrollTop = Math.max(0, (minY - 12) * this.zoom);
    this.drawRelations();
    this._changed('zoom', 800);
  }

  // ---------------- 渲染：属性面板 ----------------
  renderInspector() {
    this.inspector.innerHTML = '';
    const s = this.selected;
    if (!s) {
      this.inspector.appendChild(el('div', { class: 'dme-ins-empty' },
        ic('edit', 'dme-empty-ic'),
        el('div', { class: 'dme-ins-empty-title' }, '未选中'),
        el('div', { class: 'dme-empty-sub' }, '点击字段、表或连接线，在这里修改属性'),
        el('ul', { class: 'dme-ins-tips' },
          el('li', null, '拖字段到其他表 / 字段前后：换表与排序'),
          el('li', null, '拖字段右侧圆点到另一张表的字段：建立连接'),
          el('li', null, '拖表头：移动表位置（随任务保存）'),
          el('li', null, '把字段拖到左侧字段池：暂不输出/导出'),
        ),
      ));
      return;
    }
    if (s.kind === 'field') return this._renderFieldInspector(s);
    if (s.kind === 'table') return this._renderTableInspector(s);
    if (s.kind === 'relation') return this._renderRelationInspector(s);
  }
  _insHead(title, sub) {
    return el('div', { class: 'dme-ins-head' },
      ic('edit', 'dme-ins-ic'),
      el('span', { class: 'dme-ins-title' }, title),
      sub ? el('span', { class: 'dme-ins-sub mono', title: sub }, sub) : null,
    );
  }
  _renderFieldInspector(s) {
    const info = this._findField(s.key);
    if (!info) { this.selected = null; this.renderInspector(); return; }
    const f = info.field;
    const inPool = info.inPool;
    this.inspector.appendChild(this._insHead('字段设置', f.key));
    // 显示名
    const nameIn = el('input', { class: 'input', value: f.name || f.key, maxlength: '80', 'aria-label': '字段显示名' });
    nameIn.addEventListener('input', () => {
      f.name = nameIn.value;
      const chipEl = this.canvas.querySelector(`.dme-field[data-key="${CSS.escape(f.key)}"] .dme-fname`) || this.poolHost.querySelector(`.dme-pool-field[data-key="${CSS.escape(f.key)}"] .dme-fname`);
      if (chipEl) chipEl.textContent = f.name || f.key;
      this._changed('fname:' + f.key, 800);
    });
    nameIn.addEventListener('change', () => { f.name = String(nameIn.value || '').trim() || f.key; this.renderAll(); this._changed('fname:' + f.key); });
    nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); nameIn.blur(); } });
    this.inspector.appendChild(el('label', { class: 'dme-ins-field' }, el('span', { class: 'dme-lbl' }, '显示列名'), nameIn));

    const whereSel = el('select', { class: 'select', 'aria-label': '字段所在表' });
    whereSel.appendChild(el('option', { value: '__pool__' }, '字段池（暂不输出/导出）'));
    for (const t of this.model.tables || []) {
      whereSel.appendChild(el('option', { value: t.id }, t.kind === 'main' ? `${t.name}（主表）` : t.name));
    }
    whereSel.value = inPool ? '__pool__' : info.table.id;
    whereSel.addEventListener('change', () => {
      if (whereSel.value === '__pool__') { if (!inPool) this.moveFieldToPool(f.key); }
      else if (whereSel.value !== (inPool ? '' : info.table.id)) this.moveFieldToTable(f.key, whereSel.value, '', 'end');
      else this.renderInspector();
    });
    this.inspector.appendChild(el('label', { class: 'dme-ins-field' }, el('span', { class: 'dme-lbl' }, '放到哪个表'), whereSel));

    // 原提取来源
    this.inspector.appendChild(el('div', { class: 'dme-ins-meta' },
      el('span', null, '字段 key：', el('code', { class: 'mono' }, f.key)),
      el('br'),
      el('span', null, '原提取表：', el('b', null, this._sourceLabel(f.source))),
      inPool ? null : el('span', { class: 'dme-ins-moved' }, f.source !== info.table.id ? '（已跨表移动）' : ''),
    ));

    if (!inPool) {
      const cols = info.table.columns || [];
      const idx = cols.findIndex((c) => c.key === f.key);
      const move = (dir) => {
        const j = idx + dir;
        if (j < 0 || j >= cols.length) return;
        [cols[idx], cols[j]] = [cols[j], cols[idx]];
        this.renderAll();
        this._changed('forder:' + f.key);
      };
      this.inspector.appendChild(el('div', { class: 'dme-ins-row' },
        el('button', { class: 'btn tiny', type: 'button', disabled: idx <= 0, onclick: () => move(-1) }, '↑ 上移'),
        el('button', { class: 'btn tiny', type: 'button', disabled: idx >= cols.length - 1, onclick: () => move(1) }, '↓ 下移'),
        el('span', { class: 'grow' }),
        el('button', { class: 'btn tiny', type: 'button', title: '把该字段移入字段池（暂不输出）', onclick: () => this.moveFieldToPool(f.key) }, '移入字段池'),
      ));
      if (f.source !== info.table.id) {
        let rule;
        if (info.table.id === 'main' && f.source !== 'main') {
          rule = `跨表取值：取每条主表行在原表「${this._sourceLabel(f.source)}」中的第一个非空值。`;
        } else if (info.table.id !== 'main' && f.source === 'main') {
          rule = '跨表取值：把主表中该字段的值复制到本表每一行。';
        } else {
          const rsLabel = info.table.kind === 'custom' ? (this._table(info.table.row_source)?.name || info.table.row_source || '主表') : '该表原始行';
          rule = `跨表取值：若本表行来源（${rsLabel}）链路上包含原表「${this._sourceLabel(f.source)}」则直接取对应行值，否则取同一主表行原表「${this._sourceLabel(f.source)}」的第一个非空值。`;
        }
        this.inspector.appendChild(el('div', { class: 'dme-ins-note moved' }, rule));
      }
    } else {
      this.inspector.appendChild(el('div', { class: 'dme-ins-note' }, '该字段在字段池中：不参与运行结果展示，也不会出现在任何导出里；拖回任意表即可重新输出。'));
    }
  }
  _tableRowSourceChain(tid) {
    // 返回 tid 的行来源链路（含自身）：如 t_custom -> sub:reviews -> main
    const chain = [];
    let cur = this._table(tid);
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur.id);
      if (cur.id === 'main' || cur.kind !== 'custom') break;
      cur = this._table(cur.row_source || 'main');
    }
    return chain;
  }
  _renderTableInspector(s) {
    const t = this._table(s.tableId);
    if (!t) { this.selected = null; this.renderInspector(); return; }
    this.inspector.appendChild(this._insHead(t.kind === 'custom' ? '新建表设置' : (t.kind === 'main' ? '主表设置' : '子表设置'), t.id));
    const nameIn = el('input', { class: 'input', value: t.name || '', maxlength: '80', 'aria-label': '表显示名' });
    nameIn.addEventListener('input', () => {
      t.name = nameIn.value;
      const nm = this.canvas.querySelector(`.dme-table[data-table="${CSS.escape(t.id)}"] .dme-th-name`);
      if (nm) nm.textContent = t.name || t.id;
      this._changed('tname:' + t.id, 800);
    });
    nameIn.addEventListener('change', () => { t.name = String(nameIn.value || '').trim() || '表'; this.renderAll(); this._changed('tname:' + t.id); });
    nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); nameIn.blur(); } });
    this.inspector.appendChild(el('label', { class: 'dme-ins-field' }, el('span', { class: 'dme-lbl' }, '表显示名（导出 sheet 名也用它）'), nameIn));

    const kindDesc = t.kind === 'main' ? '主表：每条主表记录 1 行（固定）'
      : (t.kind === 'sub' ? '原流程子表：沿用流程提取出的行（固定）' : '新建表：行数据由「行来源」表派生（每条来源行生成 1 行）');
    this.inspector.appendChild(el('div', { class: 'dme-ins-meta' }, kindDesc, el('br'), el('span', null, '字段数：', el('b', null, String(this._fieldCount(t))))));

    if (t.kind === 'custom') {
      const rsSel = el('select', { class: 'select', 'aria-label': '行来源' });
      for (const o of this._rowSourceOptions(t)) rsSel.appendChild(el('option', { value: o.value }, o.label));
      rsSel.value = t.row_source || 'main';
      rsSel.addEventListener('change', () => {
        t.row_source = rsSel.value;
        this.rowSourceManual.add(t.id);
        this.renderAll();
        this._changed('trow:' + t.id);
      });
      this.inspector.appendChild(el('label', { class: 'dme-ins-field' }, el('span', { class: 'dme-lbl' }, '行来源（每行来源行生成 1 行）'), rsSel));
      this.inspector.appendChild(el('div', { class: 'dme-ins-note' }, '新表第一次拖入字段时，行来源默认取该字段的原提取表，可在这里修改。跨来源字段按同一主表行广播或取第一个非空值。'));
    } else if (t.kind === 'sub') {
      this.inspector.appendChild(el('div', { class: 'dme-ins-note' }, '流程原有子表不能删除，可改显示名；字段可拖走或拖到字段池，表变空后不输出/不导出。'));
    } else {
      this.inspector.appendChild(el('div', { class: 'dme-ins-note' }, '主表不能删除，可改显示名；字段可拖到其他表/字段池。'));
    }

    if (t.kind === 'custom') {
      this.inspector.appendChild(el('div', { class: 'dme-ins-row' },
        el('span', { class: 'grow' }),
        el('button', { class: 'btn tiny danger', type: 'button', onclick: () => this.deleteTable(t.id) }, ic('trash'), '删除表'),
      ));
      this.inspector.appendChild(el('div', { class: 'dme-ins-note' }, '删除表后表内字段回到字段池，以它为行来源的表改为以主表为行来源，相关连接一并移除。'));
    }
  }
  _renderRelationInspector(s) {
    const rel = this._relation(s.relId);
    if (!rel) { this.selected = null; this.renderInspector(); return; }
    this.inspector.appendChild(this._insHead('连接设置', rel.id));
    const labelOf = (tid, key) => {
      const t = this._table(tid);
      const c = t && (t.columns || []).find((x) => x.key === key);
      return `${t ? t.name : tid}.${c ? (c.name || c.key) : key}`;
    };
    this.inspector.appendChild(el('div', { class: 'dme-ins-meta' },
      el('div', { class: 'dme-rel-end' }, el('span', { class: 'dme-rel-tag' }, '起点'), labelOf(rel.from_table, rel.from_field)),
      el('div', { class: 'dme-rel-end' }, el('span', { class: 'dme-rel-tag' }, '终点'), labelOf(rel.to_table, rel.to_field)),
    ));
    const cardSel = el('select', { class: 'select', 'aria-label': '连接基数' });
    for (const [v, lab] of [['1:N', '1:N（起点 1，终点 N）'], ['N:1', 'N:1（起点 N，终点 1）'], ['1:1', '1:1（两侧都唯一）']]) cardSel.appendChild(el('option', { value: v }, lab));
    cardSel.value = rel.cardinality || '1:N';
    cardSel.addEventListener('change', () => { rel.cardinality = cardSel.value; this.renderAll(); this._changed('relcard:' + rel.id); });
    this.inspector.appendChild(el('label', { class: 'dme-ins-field' }, el('span', { class: 'dme-lbl' }, '基数'), cardSel));

    const dirSel = el('select', { class: 'select', 'aria-label': '连接方向' });
    for (const [v, lab] of [['single', '单向（起点 → 终点）'], ['both', '双向（两端都有箭头）']]) dirSel.appendChild(el('option', { value: v }, lab));
    dirSel.value = rel.direction || 'single';
    dirSel.addEventListener('change', () => { rel.direction = dirSel.value; this.renderAll(); this._changed('reldir:' + rel.id); });
    this.inspector.appendChild(el('label', { class: 'dme-ins-field' }, el('span', { class: 'dme-lbl' }, '方向'), dirSel));

    this.inspector.appendChild(el('div', { class: 'dme-ins-note' },
      '1 端字段在运行后要求值唯一（1:1 两侧都校验）；重复时会在运行结果页标红并禁用宽表导出。连接用于：决定子表挂接主表、导出附带关联外键、宽表 JOIN。'));
    this.inspector.appendChild(el('div', { class: 'dme-ins-row' },
      el('button', { class: 'btn tiny', type: 'button', title: '交换连接的起点与终点（同时把 1:N / N:1 基数对调）', onclick: () => {
        const ft = rel.from_table, ff = rel.from_field;
        rel.from_table = rel.to_table; rel.from_field = rel.to_field;
        rel.to_table = ft; rel.to_field = ff;
        if (rel.cardinality === '1:N') rel.cardinality = 'N:1';
        else if (rel.cardinality === 'N:1') rel.cardinality = '1:N';
        this.renderAll();
        this._changed('relswap:' + rel.id);
        toast('已交换连接起点与终点', 'ok');
      } }, '交换起点/终点'),
      el('span', { class: 'grow' }),
      el('button', { class: 'btn tiny danger', type: 'button', onclick: () => {
        this.model.relations = this.model.relations.filter((r) => r.id !== rel.id);
        this.selected = null;
        this.renderAll();
        this._changed('rel_del');
        toast('已删除连接', 'ok');
      } }, ic('trash'), '删除连接'),
    ));
  }

  // ---------------- 整体渲染 / 生命周期 ----------------
  renderAll() {
    if (this.disposed) return;
    this._ensure();
    // 选中项失效则清除
    if (this.selected) {
      if (this.selected.kind === 'field' && !this._findField(this.selected.key)) this.selected = null;
      else if (this.selected.kind === 'table' && !this._table(this.selected.tableId)) this.selected = null;
      else if (this.selected.kind === 'relation' && !this._relation(this.selected.relId)) this.selected = null;
    }
    this.renderPool();
    this.renderCanvas();
    this.renderInspector();
    this._updateCanvasSize();
    this.applyZoom(false);
    requestAnimationFrame(() => { if (!this.disposed) this.drawRelations(); });
    setTimeout(() => { if (!this.disposed) { this._updateCanvasSize(); this.applyZoom(false); } }, 60);
  }
  setModel(model) {
    this.model = model;
    this.rowSourceManual.clear();
    this.zoom = clamp(Number(this.model && this.model.view && this.model.view.zoom) || 1, ZOOM_MIN, ZOOM_MAX);
    this.selected = null;
    this.renderAll();
  }
  destroy() {
    this.disposed = true;
    window.removeEventListener('resize', this._onResize);
    this.host.innerHTML = '';
  }
}

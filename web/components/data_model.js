// 数据结构模型（数据模型视图风格）：主表 / 子表 / 自定义表以卡片呈现，卡片可拖动摆放，
// 表之间按真实模型关系（schema.relations）绘制连接线与基数；没有显式关系时回退默认外键关联（子表 parent_seq → 主表 seq）。
// 点击表、列或连接线查看详细数据与关系信息。
import { api, el, ic } from '../lib/ui.js?v=20261230d';

const TYPE_ICON = { href: 'external', html: 'code', attr: 'code' };
const MAX_ROWS = 200;
const TAIL_ROWS = 100;
const CARD_MIN_W = 212;
const CARD_GAP_X = 96;
const CARD_GAP_Y = 16;
const BOARD_MIN_H = 220;

function svgEl(tag, attrs = {}) {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== null && v !== undefined && v !== '') n.setAttribute(k, v);
  }
  return n;
}
function escAttr(v) {
  return (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, '\\$&');
}
function colKeyOf(field) {
  return field === 'seq' ? '__seq' : (field === 'parent_seq' ? '__parent' : field);
}

export class DataModelView {
  constructor(host, opts = {}) {
    this.host = host;
    this.runId = opts.runId;
    this.schema = opts.schema || { main: [], subtables: {} };
    this.stats = opts.stats || {};
    this.onTableChange = opts.onTableChange || (() => {});
    this.modelActive = !!opts.modelActive;
    this.layoutCustom = !!opts.layoutCustom;
    this.tableCounts = opts.tableCounts || null;
    this.savedPositions = (opts.board && typeof opts.board.positions === 'object') ? opts.board.positions : null;
    this.positions = {};
    this.defaultPositions = {};
    this.relations = [];
    this.selectedRel = '';
    this.relPaths = new Map();
    this.tailMode = false;
    this.selected = opts.initialTable || 'main';
    this.focusKey = '';
    this.counts = {};
    this.detailToken = 0;
    this.disposed = false;
    this.renderedRows = [];
    this.renderedCols = null;
    this.renderedTotal = 0;
    this.currentTableId = '';
    this.tbody = null;
    this.detailFoot = null;
    this.cards = new Map();
    this.countEls = new Map();
    this.tableScroll = null;
    this._lastDragEnd = 0;
    this._saveTimer = null;
    this._onResize = () => this.drawLinks();
    this._build();
  }

  // ---------------- 构建 ----------------
  _build() {
    const schemaTables = Array.isArray(this.schema.tables) && this.schema.tables.length
      ? this.schema.tables.map((t) => ({
        id: t.id, name: t.name || t.id, code: t.kind === 'main' ? 'main' : (t.origin || t.id),
        kind: t.kind === 'main' ? 'main' : 'sub', customKind: t.kind, cols: t.columns || [],
        rowSource: t.row_source || '',
      }))
      : null;
    if (schemaTables) {
      this.tables = schemaTables;
    } else {
      const mainCols = this.schema.main || [];
      const subEntries = Object.entries(this.schema.subtables || {});
      this.tables = [
        { id: 'main', name: '主表', code: 'main', kind: 'main', cols: mainCols },
        ...subEntries.map(([name, st]) => ({
          id: 'sub:' + name, name: st.title || name, code: name, kind: 'sub', cols: st.columns || [],
        })),
      ];
    }
    this.tableLabels = new Map(this.tables.map((t) => [t.id, t.name]));
    if (!this.tables.some(t => t.id === this.selected)) this.selected = 'main';
    this._buildRelations();

    const wrap = el('div', { class: 'dm' });
    const bar = el('div', { class: 'dm-bar' },
      ic('layers', 'dm-bar-ic'),
      el('span', { class: 'dm-bar-title' }, '数据结构'),
      el('span', { class: 'dm-bar-hint' }, this.modelActive
        ? '按任务数据模型快照展示（字段归属/顺序/连接以任务编辑器「数据模型」为准）· 拖动表头可移动表 · 点击表/列/连接线查看详情'
        : (this.layoutCustom
          ? '历史自定义字段布局 · 主表与子表通过 parent_seq → seq 关联 · 拖动表头可移动表'
          : '主表与子表通过 parent_seq → seq 关联 · 拖动表头可移动表 · 点击连接线查看表连接')),
      this.modelActive ? el('span', { class: 'badge small dm-layout-tag', title: '新运行会冻结任务数据模型快照；要调整请到任务编辑器的「数据模型」' }, '数据模型快照') : null,
      this.layoutCustom && !this.modelActive ? el('span', { class: 'badge small warn dm-layout-tag', title: '该历史运行保存过按运行的字段布局' }, '历史自定义布局') : null,
      this.tables.length > 1 ? el('button', {
        type: 'button', class: 'btn tiny dm-reset-btn', title: '恢复默认的卡片排列',
        onclick: () => this.resetLayout(),
      }, '重置布局') : null,
    );
    this.relBar = el('div', { class: 'dm-relbar hidden', 'aria-live': 'polite' });

    const stage = el('div', { class: 'dm-stage' });
    this.stage = stage;
    const board = el('div', { class: 'dm-board' });
    this.board = board;
    // 必须用 SVG 命名空间创建，否则浏览器按 HTML 未知元素处理，连线不会绘制
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'dm-links');
    svg.setAttribute('aria-hidden', 'true');
    this.svg = svg;

    for (const t of this.tables) board.appendChild(this._card(t));
    board.appendChild(svg);
    stage.appendChild(board);
    stage.addEventListener('click', (e) => {
      if (e.target === stage || e.target === board || e.target === svg) this.selectRelation('');
    });

    // 详细数据区
    const detail = el('div', { class: 'dm-detail' });
    this.detailTitle = el('span', { class: 'dm-detail-title' });
    this.detailCode = el('span', { class: 'dm-detail-code mono' });
    this.detailCount = el('span', { class: 'badge small' });
    this.detailNote = el('span', { class: 'dm-detail-note' }, '点击列标签可定位到对应列');
    const tailChk = el('input', { type: 'checkbox', 'aria-label': '只看最新 100 行' });
    this.tailChk = tailChk;
    tailChk.addEventListener('change', () => {
      if (this.disposed) return;
      this.tailMode = !!tailChk.checked;
      this.renderedRows = [];
      this.currentTableId = '';
      this.loadDetail();
    });
    const tailToggle = el('label', {
      class: 'dm-tail-toggle', title: this.modelActive
        ? '开启后只显示最新 100 行，运行中自动跟随最新数据；关闭时显示前 200 行'
        : '开启后只显示最新 100 行；关闭时显示前 200 行',
    }, tailChk, '只看最新 100 行');
    const detailHead = el('div', { class: 'dm-detail-head' },
      ic('table', 'dm-detail-ic'), this.detailTitle, this.detailCode, this.detailCount,
      el('div', { class: 'dm-detail-right' }, tailToggle, this.detailNote));
    this.detailBody = el('div', { class: 'dm-detail-body' });
    detail.appendChild(detailHead);
    detail.appendChild(this.detailBody);

    wrap.appendChild(bar);
    wrap.appendChild(this.relBar);
    wrap.appendChild(stage);
    wrap.appendChild(detail);
    this.host.appendChild(wrap);

    this._measureDefaultPositions();
    this._applyPositions(true);

    window.addEventListener('resize', this._onResize);
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.drawLinks());
      this._ro.observe(board);
    }

    this.onTableChange(this.selected);
    this._applySelection();
    this._refreshCounts();
    this.loadDetail();
    requestAnimationFrame(() => this.drawLinks());
    setTimeout(() => this.drawLinks(), 80);
  }

  _buildRelations() {
    const ids = new Set(this.tables.map(t => t.id));
    const raw = Array.isArray(this.schema.relations) ? this.schema.relations : [];
    const rels = [];
    const seen = new Set();
    for (const r of raw) {
      if (!r || !ids.has(r.from_table) || !ids.has(r.to_table)) continue;
      const id = String(r.id || ('rel_' + rels.length));
      if (seen.has(id)) continue;
      seen.add(id);
      rels.push({
        id,
        from_table: r.from_table, from_field: String(r.from_field || ''),
        to_table: r.to_table, to_field: String(r.to_field || ''),
        cardinality: (r.cardinality === '1:1' || r.cardinality === 'N:1') ? r.cardinality : '1:N',
        direction: r.direction === 'both' ? 'both' : 'single',
        implicit: false,
      });
    }
    if (!rels.length) {
      const main = this.tables.find(t => t.kind === 'main');
      if (main) {
        for (const t of this.tables) {
          if (t === main || t.kind !== 'sub') continue;
          rels.push({
            id: 'implicit:' + t.id,
            from_table: main.id, from_field: 'seq',
            to_table: t.id, to_field: 'parent_seq',
            cardinality: '1:N', direction: 'single', implicit: true,
          });
        }
      }
    }
    this.relations = rels;
    const valid = new Set(rels.map(r => r.id));
    if (this.selectedRel && !valid.has(this.selectedRel)) this.selectedRel = '';
  }

  _measureDefaultPositions() {
    const def = {};
    const main = this.tables.find(t => t.kind === 'main');
    const others = this.tables.filter(t => t !== main);
    if (main) {
      const mainCard = this.cards.get(main.id);
      def[main.id] = { x: 0, y: 0 };
      const xRight = (mainCard ? mainCard.offsetWidth : CARD_MIN_W) + CARD_GAP_X;
      let y = 0;
      for (const t of others) {
        const card = this.cards.get(t.id);
        def[t.id] = { x: xRight, y };
        y += (card ? card.offsetHeight : 120) + CARD_GAP_Y;
      }
    } else {
      let y = 0;
      for (const t of others) {
        const card = this.cards.get(t.id);
        def[t.id] = { x: 0, y };
        y += (card ? card.offsetHeight : 120) + CARD_GAP_Y;
      }
    }
    this.defaultPositions = def;
  }

  _applyPositions(useSaved = true) {
    const saved = (useSaved && this.savedPositions) || {};
    this.positions = {};
    for (const t of this.tables) {
      const d = this.defaultPositions[t.id] || { x: 0, y: 0 };
      const s = saved[t.id];
      let p = d;
      if (s && typeof s === 'object' && Number.isFinite(Number(s.x)) && Number.isFinite(Number(s.y))) {
        p = { x: Math.max(0, Math.round(Number(s.x))), y: Math.max(0, Math.round(Number(s.y))) };
      }
      this.positions[t.id] = { x: p.x, y: p.y };
      const card = this.cards.get(t.id);
      if (card) {
        card.style.left = p.x + 'px';
        card.style.top = p.y + 'px';
      }
    }
    this._updateBoardSize();
    this.drawLinks();
  }

  _updateBoardSize() {
    let maxX = 0;
    let maxY = 0;
    for (const t of this.tables) {
      const p = this.positions[t.id] || { x: 0, y: 0 };
      const card = this.cards.get(t.id);
      maxX = Math.max(maxX, p.x + (card ? card.offsetWidth : CARD_MIN_W));
      maxY = Math.max(maxY, p.y + (card ? card.offsetHeight : 120));
    }
    const minW = this.stage ? Math.max(0, this.stage.clientWidth - 28) : 0;
    this.board.style.width = Math.max(maxX + 24, minW) + 'px';
    this.board.style.height = Math.max(maxY + 24, BOARD_MIN_H) + 'px';
  }

  resetLayout() {
    if (this.disposed) return;
    this.savedPositions = null;
    this._applyPositions(false);
    this._savePositions();
  }

  _savePositions() {
    if (!this.runId) return;
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(async () => {
      this._saveTimer = null;
      if (this.disposed) return;
      const positions = {};
      for (const [tid, p] of Object.entries(this.positions)) {
        positions[tid] = { x: Math.round(p.x), y: Math.round(p.y) };
      }
      try {
        await api('PUT', `/api/runs/${this.runId}/board`, { positions });
        this.savedPositions = positions;
      } catch (e) { /* 布局保存失败不影响查看 */ }
    }, 350);
  }

  _card(t) {
    const card = el('div', {
      class: 'dm-card ' + (t.kind === 'main' ? 'is-main' : 'is-sub') + (this.selected === t.id ? ' selected' : ''),
      dataset: { table: t.id }, role: 'button', tabindex: '0',
      'aria-label': (t.kind === 'main' ? '主表 ' : '子表 ') + t.name + '，点击查看详细数据',
    });
    const count = el('span', { class: 'dm-tcount' }, '…');
    this.countEls.set(t.id, count);
    const head = el('div', { class: 'dm-card-head', title: '拖动移动表卡片' },
      ic(t.kind === 'main' ? 'table' : (t.customKind === 'custom' ? 'layers' : 'pages'), 'dm-tab'),
      el('span', { class: 'dm-tname', title: t.name }, t.name),
      (t.kind === 'main') ? el('span', { class: 'dm-tcode' }, t.code) : null,
      count,
    );
    const colsEl = el('div', { class: 'dm-cols' });
    if (t.kind === 'main') {
      colsEl.appendChild(this._col(t, { key: '__seq', name: 'seq', tag: '主键', icon: 'key', keyCol: true, hint: '主键：主表行号' }));
    } else {
      colsEl.appendChild(this._col(t, { key: '__parent', name: 'parent_seq', tag: '外键 → seq', icon: 'key', keyCol: true, hint: '外键：关联主表的 seq' }));
    }
    for (const c of t.cols) {
      const nm = c.name || c.key;
      const fromTid = c.from || c.source || '';
      const fromLabel = (fromTid && fromTid !== t.id) ? (this.tableLabels.get(fromTid) || fromTid) : '';
      colsEl.appendChild(this._col(t, {
        key: c.key, name: nm, tag: nm !== c.key ? c.key : '',
        hint: '列 ' + c.key + (fromLabel ? '（来自「' + fromLabel + '」）' : ''),
        icon: TYPE_ICON[c.mode] || 'type',
        fromLabel,
      }));
    }
    if (!t.cols.length) colsEl.appendChild(el('div', { class: 'dm-col-empty' }, '还没有字段'));
    card.appendChild(head);
    card.appendChild(colsEl);
    this.cards.set(t.id, card);

    card.addEventListener('click', () => {
      if (Date.now() - this._lastDragEnd < 200) return;
      this.select(t.id);
    });
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.select(t.id); }
    });
    card.addEventListener('mouseenter', () => this._hot(t.id, true));
    card.addEventListener('mouseleave', () => this._hot(t.id, false));
    this._bindCardDrag(card, head, t);
    return card;
  }

  _bindCardDrag(card, head, t) {
    let drag = null;
    head.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const pos = this.positions[t.id] || { x: 0, y: 0 };
      drag = { sx: e.clientX, sy: e.clientY, ox: pos.x, oy: pos.y, moved: false, pid: e.pointerId };
      try { head.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag || this.disposed) return;
      const dx = e.clientX - drag.sx;
      const dy = e.clientY - drag.sy;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
      drag.moved = true;
      card.classList.add('dragging');
      const x = Math.max(0, Math.round(drag.ox + dx));
      const y = Math.max(0, Math.round(drag.oy + dy));
      this.positions[t.id] = { x, y };
      card.style.left = x + 'px';
      card.style.top = y + 'px';
      this._updateBoardSize();
      this.drawLinks();
    });
    const end = (e) => {
      if (!drag) return;
      const moved = drag.moved;
      const pid = drag.pid;
      drag = null;
      try { head.releasePointerCapture(pid); } catch (err) { /* ignore */ }
      card.classList.remove('dragging');
      if (moved) {
        this._lastDragEnd = Date.now();
        this._savePositions();
        this.select(t.id);
      }
    };
    head.addEventListener('pointerup', end);
    head.addEventListener('pointercancel', end);
  }

  _col(t, c) {
    return el('button', {
      class: 'dm-col' + (c.keyCol ? ' is-key' : ''), type: 'button',
      dataset: { table: t.id, key: c.key },
      title: c.hint || c.name,
      onclick: (e) => { e.stopPropagation(); this.select(t.id, c.key); },
    },
      ic(c.icon || 'type', 'dm-ctype'),
      el('span', { class: 'dm-cname' }, c.name),
      c.fromLabel ? el('span', { class: 'dm-cfrom', title: '来自「' + c.fromLabel + '」，跨表取值' }, '↦' + c.fromLabel) : null,
      c.tag ? el('span', { class: 'dm-ckey' }, c.tag) : null,
    );
  }

  // ---------------- 选中态 / 连线 ----------------
  select(tableId, key) {
    if (this.disposed) return;
    const changed = this.selected !== tableId;
    const nextKey = key || '';
    if (!changed && nextKey === this.focusKey) {
      // 再次点击同一列：取消定位
      this.focusKey = '';
      this._applySelection();
      this._applyFocus(false);
      return;
    }
    this.selected = tableId;
    this.focusKey = nextKey;
    this.selectedRel = '';
    if (changed) this.onTableChange(tableId);
    this._applySelection();
    if (changed) this.loadDetail(); else this._applyFocus(true);
  }

  selectRelation(relId) {
    if (this.disposed) return;
    const next = relId || '';
    if (next === this.selectedRel) {
      this.selectedRel = '';
    } else {
      this.selectedRel = next;
      if (next) this.focusKey = '';
    }
    this._applySelection();
  }

  _tableName(tid) {
    return this.tableLabels.get(tid) || tid;
  }

  _applySelection() {
    const selRel = this.selectedRel ? this.relations.find(r => r.id === this.selectedRel) : null;
    const relTables = new Set();
    const relFields = new Set();
    if (selRel) {
      relTables.add(selRel.from_table);
      relTables.add(selRel.to_table);
      relFields.add(selRel.from_table + '.' + colKeyOf(selRel.from_field));
      relFields.add(selRel.to_table + '.' + colKeyOf(selRel.to_field));
    }
    for (const [id, card] of this.cards) {
      card.classList.toggle('selected', id === this.selected);
      card.classList.toggle('rel-end', relTables.has(id));
      card.querySelectorAll('.dm-col').forEach((c) => {
        c.classList.toggle('is-focus', id === this.selected && c.dataset.key === this.focusKey);
        c.classList.toggle('rel-field', relFields.has(id + '.' + c.dataset.key));
      });
    }
    for (const rel of this.relations) {
      const path = this.relPaths.get(rel.id);
      if (!path) continue;
      const selected = !!(selRel && rel.id === selRel.id);
      const active = !selRel && !!this.selected && (this.selected === rel.from_table || this.selected === rel.to_table);
      path.classList.toggle('selected', selected);
      path.classList.toggle('active', active);
      path.setAttribute('marker-end', selected ? 'url(#dm-arrow-sel)' : 'url(#dm-arrow)');
      if (rel.direction === 'both') path.setAttribute('marker-start', selected ? 'url(#dm-arrow-sel)' : 'url(#dm-arrow)');
      const hit = this.relHits ? this.relHits.get(rel.id) : null;
      if (hit) hit.classList.toggle('selected', selected);
    }
    this._renderRelBar(selRel);
  }

  _renderRelBar(rel) {
    if (!this.relBar) return;
    if (!rel) {
      this.relBar.classList.add('hidden');
      this.relBar.innerHTML = '';
      return;
    }
    const fromLabel = this._tableName(rel.from_table) + '.' + (rel.from_field || '—');
    const toLabel = this._tableName(rel.to_table) + '.' + (rel.to_field || '—');
    this.relBar.classList.remove('hidden');
    this.relBar.innerHTML = '';
    this.relBar.append(
      ic('layers', 'dm-relbar-ic'),
      el('span', { class: 'dm-relbar-k' }, '表连接'),
      el('span', { class: 'dm-relbar-ends' }, fromLabel + ' → ' + toLabel),
      el('span', { class: 'badge small' }, rel.cardinality.replace(':', ' : ') + ' · ' + (rel.direction === 'both' ? '双向' : '单向')),
      el('span', { class: 'dm-relbar-note' }, rel.implicit
        ? '默认外键关联（子表 parent_seq → 主表 seq）'
        : '来自任务数据模型，可在编辑器的「数据模型」中修改'),
      el('button', {
        type: 'button', class: 'dm-relbar-x', title: '取消选中连接线', 'aria-label': '取消选中连接线',
        onclick: (e) => { e.stopPropagation(); this.selectRelation(''); },
      }, ic('x')),
    );
  }

  _hot(id, on) {
    for (const rel of this.relations) {
      if (rel.from_table === id || rel.to_table === id) {
        const p = this.relPaths.get(rel.id);
        if (p) p.classList.toggle('hot', on);
      }
    }
  }

  _anchor(tableId, field, bRect) {
    const card = this.cards.get(tableId);
    if (!card) return null;
    const key = colKeyOf(field);
    let colEl = null;
    if (key) {
      try { colEl = card.querySelector(`.dm-col[data-key="${escAttr(key)}"]`); } catch (e) { colEl = null; }
    }
    if (colEl) {
      const r = colEl.getBoundingClientRect();
      return {
        x: r.left - bRect.left, y: r.top - bRect.top,
        left: r.left - bRect.left, right: r.right - bRect.left,
        top: r.top - bRect.top, bottom: r.bottom - bRect.top,
        cy: r.top - bRect.top + r.height / 2,
      };
    }
    const r = card.getBoundingClientRect();
    return {
      x: r.left - bRect.left, y: r.top - bRect.top,
      left: r.left - bRect.left, right: r.right - bRect.left,
      top: r.top - bRect.top, bottom: r.bottom - bRect.top,
      cy: r.top - bRect.top + Math.min(30, r.height / 2),
    };
  }

  drawLinks() {
    if (this.disposed || !this.board || !this.svg) return;
    const svgNode = this.svg;
    svgNode.innerHTML = '';
    this.relPaths = new Map();
    this.relHits = new Map();
    const w = this.board.clientWidth;
    const h = this.board.clientHeight;
    if (!w || !h) return;
    svgNode.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svgNode.setAttribute('width', w);
    svgNode.setAttribute('height', h);

    const defs = svgEl('defs');
    const marker = (id, fill) => {
      const m = svgEl('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
      m.appendChild(svgEl('path', { d: 'M 0 1 L 9 5 L 0 9 z', fill }));
      return m;
    };
    defs.appendChild(marker('dm-arrow', '#8FA79A'));
    defs.appendChild(marker('dm-arrow-sel', '#C8451F'));
    svgNode.appendChild(defs);

    if (this.relations.length) {
      const bRect = this.board.getBoundingClientRect();
      for (const rel of this.relations) {
        const a = this._anchor(rel.from_table, rel.from_field, bRect);
        const b = this._anchor(rel.to_table, rel.to_field, bRect);
        if (!a || !b) continue;
        const same = rel.from_table === rel.to_table;
        const goRight = b.x >= a.x;
        let x1;
        let x2;
        let c1x;
        let c2x;
        if (same) {
          x1 = a.right;
          x2 = b.right + 40;
          c1x = x1 + 40;
          c2x = x2 + 40;
        } else {
          x1 = goRight ? a.right : a.left;
          x2 = goRight ? b.left : b.right;
          const dx = Math.max(36, Math.abs(x2 - x1) * 0.5);
          c1x = x1 + (goRight ? dx : -dx);
          c2x = x2 - (goRight ? dx : -dx);
        }
        const y1 = a.cy;
        const y2 = b.cy;
        const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${y1.toFixed(1)}, ${c2x.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
        const hit = svgEl('path', { d, class: 'dm-rel-hit', 'data-rel': rel.id });
        hit.addEventListener('click', (e) => { e.stopPropagation(); this.selectRelation(rel.id); });
        svgNode.appendChild(hit);
        const path = svgEl('path', {
          d, class: 'dm-link', 'data-rel': rel.id, fill: 'none', 'marker-end': 'url(#dm-arrow)',
        });
        if (rel.direction === 'both') path.setAttribute('marker-start', 'url(#dm-arrow)');
        svgNode.appendChild(path);
        const label = svgEl('text', {
          x: ((x1 + x2) / 2).toFixed(1),
          y: ((y1 + y2) / 2 - 7 - (this.relPaths.size % 3) * 11).toFixed(1),
          class: 'dm-rel', 'text-anchor': 'middle',
        });
        label.textContent = rel.cardinality.replace(':', ' : ');
        const tip = svgEl('title');
        tip.textContent = `${this._tableName(rel.from_table)}.${rel.from_field} → ${this._tableName(rel.to_table)}.${rel.to_field}（${rel.cardinality}，${rel.direction === 'both' ? '双向' : '单向'}）`;
        label.appendChild(tip);
        svgNode.appendChild(label);
        this.relPaths.set(rel.id, path);
        this.relHits.set(rel.id, hit);
      }
    }
    this._applySelection();
  }

  // ---------------- 行数 ----------------
  _setCount(id, n) {
    this.counts[id] = n;
    const c = this.countEls.get(id);
    if (c) c.textContent = (n ?? '—') + ' 行';
  }

  async _refreshCounts() {
    const stats = this.stats || {};
    if (typeof stats.rows === 'number') this._setCount('main', stats.rows);
    for (const [name, v] of Object.entries(stats.subtables || {})) this._setCount('sub:' + name, v);
    // 模型运行：后端已按快照实时统计各表行数（run.table_counts），无需逐表请求
    if (this.modelActive && this.tableCounts && Object.keys(this.tableCounts).length) {
      for (const t of this.tables) {
        if (this.tableCounts[t.id] !== undefined) this._setCount(t.id, this.tableCounts[t.id]);
      }
      return;
    }
    await Promise.all(this.tables.map(async (t) => {
      try {
        const res = await api('GET', `/api/runs/${this.runId}/items?table=${encodeURIComponent(t.id)}&limit=1&offset=0`);
        if (!this.disposed) this._setCount(t.id, res.total);
      } catch (e) { /* 总数获取失败不影响展示 */ }
    }));
  }

  /** 运行中静默刷新：更新行数与当前明细表（增量追加新行），不重建模型卡片、不闪烁加载态 */
  async refresh(stats, tableCounts) {
    if (this.disposed) return;
    if (stats) this.stats = stats;
    if (tableCounts !== undefined) this.tableCounts = tableCounts;
    await this._refreshCounts();
    await this.loadDetail(true);
  }

  // ---------------- 详细数据 ----------------
  _rowKey(r) {
    return String(r && r.seq != null ? r.seq : '') + ':' + String(r && r.parent_seq != null ? r.parent_seq : '');
  }

  _prefixSame(newRows, oldRows) {
    if (!Array.isArray(oldRows) || !Array.isArray(newRows) || newRows.length < oldRows.length) return false;
    for (let i = 0; i < oldRows.length; i++) {
      if (this._rowKey(newRows[i]) !== this._rowKey(oldRows[i])) return false;
    }
    return true;
  }

  _scrollToTail() {
    if (this.tableScroll) this.tableScroll.scrollTop = this.tableScroll.scrollHeight;
  }

  _footText(count, total) {
    if (this.tailMode) return `显示最新 ${count} / ${total} 条（最多预览 ${TAIL_ROWS} 条，导出为全量）`;
    return `显示 ${count} / ${total} 条（最多预览 ${MAX_ROWS} 条，导出为全量）`;
  }

  async loadDetail(silent = false) {
    const token = ++this.detailToken;
    const t = this.tables.find(x => x.id === this.selected) || this.tables[0];
    const st0 = this.tableScroll;
    const prevScroll = silent && st0
      ? { top: st0.scrollTop, left: st0.scrollLeft, nearBottom: (st0.scrollHeight - st0.scrollTop - st0.clientHeight) < 48 }
      : null;
    this.detailTitle.textContent = '详细数据 · ' + (t.kind === 'main' ? '主表' : '子表 ' + t.name);
    this.detailCode.textContent = t.code;
    this.detailNote.textContent = this.focusKey ? '已定位到选中列' : '点击列标签可定位到对应列';
    if (!silent) {
      this.detailCount.textContent = this.counts[t.id] !== undefined ? this.counts[t.id] + ' 行' : '加载中…';
      this.detailBody.innerHTML = '';
      this.tableScroll = null;
      this.detailBody.appendChild(el('div', { class: 'dm-loading' }, el('span', { class: 'dm-spinner' }), '正在加载数据…'));
    }

    if (!t.cols.length) {
      this.detailCount.textContent = (this.counts[t.id] ?? 0) + ' 行';
      this.detailBody.innerHTML = '';
      this.tbody = null;
      this.renderedRows = [];
      this.currentTableId = '';
      this.detailBody.appendChild(el('div', { class: 'panel-empty' }, ic('table', 'pe-ic'),
        el('div', null, '该表还没有字段'),
        el('div', { class: 'pe-sub' }, '请到流程编辑器的「提取数据」节点里添加字段')));
      return;
    }

    let limit = MAX_ROWS;
    let offset = 0;
    if (this.tailMode) {
      limit = TAIL_ROWS;
      const known = Number(this.counts[t.id]);
      offset = Number.isFinite(known) ? Math.max(0, known - TAIL_ROWS) : 0;
    }
    let res;
    try {
      res = await api('GET', `/api/runs/${this.runId}/items?table=${encodeURIComponent(t.id)}&limit=${limit}&offset=${offset}`);
    } catch (e) {
      if (token !== this.detailToken || this.disposed) return;
      if (silent) return; // 静默刷新失败时保留已展示的数据，等待下一次刷新
      this.detailBody.innerHTML = '';
      this.detailCount.textContent = '—';
      this.detailBody.appendChild(el('div', { class: 'panel-empty' }, ic('alert', 'pe-ic'),
        el('div', null, '加载失败：' + e.message),
        el('button', { class: 'btn small', style: { marginTop: '8px' }, onclick: () => this.loadDetail() }, '重试')));
      return;
    }
    if (token !== this.detailToken || this.disposed) return;
    this._setCount(t.id, res.total);
    const rows = res.rows || [];
    const total = res.total ?? rows.length;
    const sameTable = this.currentTableId === t.id && !!(this.tbody && this.renderedCols);
    // 静默刷新且展示行完全没变（只是总数增加但前 200 行不变 / 数据无变化）：不重绘，避免滚动位置跳动/闪烁
    if (silent && sameTable && rows.length === this.renderedRows.length
        && this._prefixSame(rows, this.renderedRows)
        && (total === this.renderedTotal || (!this.tailMode && rows.length >= MAX_ROWS))) {
      this.renderedTotal = total;
      this.detailCount.textContent = total + ' 行';
      if (this.detailFoot) this.detailFoot.textContent = this._footText(rows.length, total);
      this._applyFocus(false);
      return;
    }
    // 静默刷新且仅在末尾追加新行：只追加新 <tr>，不重绘整张表
    if (silent && sameTable && total >= this.renderedTotal && rows.length > this.renderedRows.length
        && this._prefixSame(rows, this.renderedRows)) {
      const oldLen = this.renderedRows.length;
      for (let i = oldLen; i < rows.length; i++) this.tbody.appendChild(this._buildRow(t, this.renderedCols, rows[i]));
      this.renderedRows = rows.slice();
      this.renderedTotal = total;
      this.detailCount.textContent = total + ' 行';
      if (this.detailFoot) this.detailFoot.textContent = this._footText(rows.length, total);
      if (this.tableScroll) {
        if (this.tailMode) {
          if (!prevScroll || prevScroll.nearBottom) this._scrollToTail();
          else { this.tableScroll.scrollTop = prevScroll.top; this.tableScroll.scrollLeft = prevScroll.left; }
        } else if (prevScroll) {
          this.tableScroll.scrollTop = prevScroll.top;
          this.tableScroll.scrollLeft = prevScroll.left;
        }
      }
      this._applyFocus(false);
      return;
    }
    this._renderDetail(t, res);
    if (this.tableScroll) {
      if (this.tailMode) {
        if (!silent || !prevScroll || prevScroll.nearBottom) this._scrollToTail();
        else { this.tableScroll.scrollTop = prevScroll.top; this.tableScroll.scrollLeft = prevScroll.left; }
      } else if (prevScroll) {
        this.tableScroll.scrollTop = prevScroll.top;
        this.tableScroll.scrollLeft = prevScroll.left;
      }
    }
    this._applyFocus(false);
  }

  _colHint(t, c) {
    const fromTid = c.from || c.source || '';
    const fromLabel = (fromTid && fromTid !== t.id) ? (this.tableLabels.get(fromTid) || fromTid) : '';
    return '列 ' + c.key + (fromLabel ? '（来自「' + fromLabel + '」）' : '');
  }

  _mediaKindOf(v) {
    const m = /^media\/[^\s]+\.([a-z0-9]{2,5})$/i.exec(String(v || '').trim());
    if (!m) return '';
    const ext = m[1].toLowerCase();
    if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif'].includes(ext)) return 'image';
    if (['mp4', 'm4v', 'mov', 'webm', 'ogv', 'mkv', 'avi'].includes(ext)) return 'video';
    if (['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'weba'].includes(ext)) return 'audio';
    return '';
  }
  _mediaCell(v) {
    const kind = this._mediaKindOf(v);
    if (!kind) return null;
    const href = '/' + String(v).split('/').map(encodeURIComponent).join('/');
    const name = String(v).split('/').pop();
    if (kind === 'image') {
      const img = el('img', { src: href, alt: '媒体预览', loading: 'lazy' });
      const a = el('a', { class: 'dm-media-cell dm-media-img', href, target: '_blank', rel: 'noopener', title: v }, img);
      img.addEventListener('error', () => { a.classList.add('is-broken'); a.textContent = v; });
      return a;
    }
    return el('a', { class: 'dm-media-cell dm-media-file', href, target: '_blank', rel: 'noopener', title: v },
      (kind === 'video' ? '▶ ' : '♫ ') + name);
  }
  _buildRow(t, cols, r) {
    const tr = el('tr');
    for (const c of cols) {
      const v = c.cell(r);
      const isKey = c.key === '__seq' || c.key === '__parent';
      const mediaEl = isKey ? null : this._mediaCell(v);
      tr.appendChild(el('td', {
        class: (isKey ? 'dm-keycell mono' : 'wrap') + (mediaEl ? ' dm-media-td' : ''),
        dataset: { key: c.key },
        title: String(v).length > 30 ? String(v) : undefined,
      }, mediaEl || v));
    }
    return tr;
  }

  _renderDetail(t, res) {
    const rows = res.rows || [];
    const total = res.total ?? rows.length;
    this.detailCount.textContent = total + ' 行';
    const cols = [];
    if (t.kind === 'main') {
      cols.push({ key: '__seq', label: '#', hint: 'seq（主表行号 / 主键）', cell: r => String(r.seq) });
      for (const c of t.cols) cols.push({ key: c.key, label: c.name || c.key, hint: this._colHint(t, c), cell: r => String((r.data || {})[c.key] ?? '') });
    } else {
      cols.push({ key: '__parent', label: '主表行', hint: 'parent_seq（外键，关联主表 seq）', cell: r => String(r.parent_seq ?? '') });
      cols.push({ key: '__seq', label: '#', hint: 'seq（子表行号）', cell: r => String(r.seq) });
      for (const c of t.cols) cols.push({ key: c.key, label: c.name || c.key, hint: this._colHint(t, c), cell: r => String((r.data || {})[c.key] ?? '') });
    }

    const thead = el('thead', null, el('tr', null, ...cols.map(c => el('th', {
      class: (c.key === '__seq' || c.key === '__parent') ? 'dm-keycell' : '', dataset: { key: c.key }, title: c.hint,
    }, c.label))));
    const tbody = el('tbody');
    if (!rows.length) {
      tbody.appendChild(el('tr', { class: 'dm-empty-row' }, el('td', { colspan: cols.length }, '还没有数据行')));
    } else {
      for (const r of rows) tbody.appendChild(this._buildRow(t, cols, r));
    }
    const foot = el('div', { class: 'dm-foot muted small' }, this._footText(rows.length, total));
    this.detailBody.innerHTML = '';
    this.tableScroll = el('div', { class: 'table-scroll dm-table-scroll' },
      el('table', { class: 'table table-compact dm-table' }, thead, tbody));
    this.detailBody.appendChild(this.tableScroll);
    this.detailBody.appendChild(foot);
    this.currentTableId = t.id;
    this.tbody = tbody;
    this.renderedCols = cols;
    this.renderedRows = rows.slice();
    this.renderedTotal = total;
    this.detailFoot = foot;
  }

  _applyFocus(scroll) {
    for (const [id, card] of this.cards) {
      card.querySelectorAll('.dm-col').forEach((c) => {
        c.classList.toggle('is-focus', id === this.selected && c.dataset.key === this.focusKey);
      });
    }
    if (this.detailBody) {
      this.detailBody.querySelectorAll('th[data-key], td[data-key]').forEach((cell) => {
        const on = !!this.focusKey && cell.dataset.key === this.focusKey;
        cell.classList.toggle('is-focus', on);
      });
      this.detailNote.textContent = this.focusKey ? '已定位到选中列' : '点击列标签可定位到对应列';
    }
    if (scroll && this.focusKey && this.tableScroll) {
      const th = Array.from(this.tableScroll.querySelectorAll('th')).find(x => x.dataset.key === this.focusKey);
      if (th) {
        const box = this.tableScroll;
        const r = th.getBoundingClientRect();
        const br = box.getBoundingClientRect();
        const target = box.scrollLeft + (r.left - br.left) - box.clientWidth / 2 + r.width / 2;
        const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        box.scrollTo({ left: Math.max(0, target), behavior: reduce ? 'auto' : 'smooth' });
      }
    }
  }

  destroy() {
    this.disposed = true;
    this.detailToken++;
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    window.removeEventListener('resize', this._onResize);
    if (this._ro) { try { this._ro.disconnect(); } catch (e) { /* ignore */ } this._ro = null; }
    this.host.innerHTML = '';
  }
}

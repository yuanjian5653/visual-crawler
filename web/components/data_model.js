// 数据结构模型（Power BI 模型视图风格）：主表 / 子表卡片只显示列标签，
// 主表与子表用连线表达 1:N 关系（子表 parent_seq → 主表 seq）；点击表或列查看详细数据。
import { api, el, ic } from '../lib/ui.js?v=20261219i';

const TYPE_ICON = { href: 'external', html: 'code', attr: 'code' };
const MAX_ROWS = 200;

export class DataModelView {
  constructor(host, opts = {}) {
    this.host = host;
    this.runId = opts.runId;
    this.schema = opts.schema || { main: [], subtables: {} };
    this.stats = opts.stats || {};
    this.onTableChange = opts.onTableChange || (() => {});
    this.selected = opts.initialTable || 'main';
    this.focusKey = '';
    this.counts = {};
    this.detailToken = 0;
    this.disposed = false;
    this.cards = new Map();
    this.countEls = new Map();
    this.links = new Map();
    this.tableScroll = null;
    this._onResize = () => this.drawLinks();
    this._build();
  }

  // ---------------- 构建 ----------------
  _build() {
    const mainCols = this.schema.main || [];
    const subEntries = Object.entries(this.schema.subtables || {});
    this.tables = [
      { id: 'main', name: '主表', code: 'main', kind: 'main', cols: mainCols },
      ...subEntries.map(([name, st]) => ({
        id: 'sub:' + name, name: st.title || name, code: name, kind: 'sub', cols: st.columns || [],
      })),
    ];
    if (!this.tables.some(t => t.id === this.selected)) this.selected = 'main';

    const wrap = el('div', { class: 'dm' });
    const bar = el('div', { class: 'dm-bar' },
      ic('layers', 'dm-bar-ic'),
      el('span', { class: 'dm-bar-title' }, '数据结构'),
      el('span', { class: 'dm-bar-hint' }, '主表与子表通过 parent_seq → seq 关联 · 点击表或列查看详细数据'),
    );

    const stage = el('div', { class: 'dm-stage' });
    const board = el('div', { class: 'dm-board' });
    this.board = board;
    // 必须用 SVG 命名空间创建，否则浏览器按 HTML 未知元素处理，连线不会绘制
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'dm-links');
    svg.setAttribute('aria-hidden', 'true');
    this.svg = svg;

    const mainTable = this.tables.find(t => t.kind === 'main');
    const subs = this.tables.filter(t => t.kind === 'sub');
    board.appendChild(this._card(mainTable));
    if (subs.length) {
      const subWrap = el('div', { class: 'dm-subs' });
      for (const t of subs) subWrap.appendChild(this._card(t));
      board.appendChild(subWrap);
    } else {
      stage.classList.add('no-subs');
    }
    board.appendChild(this.svg);
    stage.appendChild(board);

    // 详细数据区
    const detail = el('div', { class: 'dm-detail' });
    this.detailTitle = el('span', { class: 'dm-detail-title' });
    this.detailCode = el('span', { class: 'dm-detail-code mono' });
    this.detailCount = el('span', { class: 'badge small' });
    this.detailNote = el('span', { class: 'dm-detail-note' }, '点击列标签可定位到对应列');
    const detailHead = el('div', { class: 'dm-detail-head' },
      ic('table', 'dm-detail-ic'), this.detailTitle, this.detailCode, this.detailCount, this.detailNote);
    this.detailBody = el('div', { class: 'dm-detail-body' });
    detail.appendChild(detailHead);
    detail.appendChild(this.detailBody);

    wrap.appendChild(bar);
    wrap.appendChild(stage);
    wrap.appendChild(detail);
    this.host.appendChild(wrap);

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

  _card(t) {
    const card = el('div', {
      class: 'dm-card ' + (t.kind === 'main' ? 'is-main' : 'is-sub') + (this.selected === t.id ? ' selected' : ''),
      dataset: { table: t.id }, role: 'button', tabindex: '0',
      'aria-label': (t.kind === 'main' ? '主表 ' : '子表 ') + t.name + '，点击查看详细数据',
    });
    const count = el('span', { class: 'dm-tcount' }, '…');
    this.countEls.set(t.id, count);
    const head = el('div', { class: 'dm-card-head' },
      ic(t.kind === 'main' ? 'table' : 'pages', 'dm-tab'),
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
      colsEl.appendChild(this._col(t, {
        key: c.key, name: nm, tag: nm !== c.key ? c.key : '', hint: '列 ' + c.key,
        icon: TYPE_ICON[c.mode] || 'type',
      }));
    }
    if (!t.cols.length) colsEl.appendChild(el('div', { class: 'dm-col-empty' }, '还没有字段'));
    card.appendChild(head);
    card.appendChild(colsEl);
    this.cards.set(t.id, card);

    card.addEventListener('click', () => this.select(t.id));
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); this.select(t.id); }
    });
    card.addEventListener('mouseenter', () => this._hot(t.id, true));
    card.addEventListener('mouseleave', () => this._hot(t.id, false));
    return card;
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
    if (changed) this.onTableChange(tableId);
    this._applySelection();
    if (changed) this.loadDetail(); else this._applyFocus(true);
  }

  _applySelection() {
    for (const [id, card] of this.cards) {
      card.classList.toggle('selected', id === this.selected);
      card.querySelectorAll('.dm-col').forEach((c) => {
        c.classList.toggle('is-focus', id === this.selected && c.dataset.key === this.focusKey);
      });
    }
    for (const [id, path] of this.links) {
      path.classList.toggle('active', this.selected === 'main' || this.selected === id);
    }
    this.svg.querySelectorAll('.dm-link-dot').forEach((d) => {
      const id = d.dataset.table;
      d.classList.toggle('active', this.selected === 'main' || this.selected === id);
    });
  }

  _hot(id, on) {
    if (id === 'main') {
      for (const p of this.links.values()) p.classList.toggle('hot', on);
    } else {
      const p = this.links.get(id);
      if (p) p.classList.toggle('hot', on);
    }
  }

  drawLinks() {
    if (this.disposed || !this.board) return;
    const subs = this.tables.filter(t => t.kind === 'sub');
    if (!subs.length) { this.svg.innerHTML = ''; return; }
    const mainCard = this.cards.get('main');
    if (!mainCard) return;
    const bRect = this.board.getBoundingClientRect();
    const w = this.board.scrollWidth;
    const h = this.board.scrollHeight;
    if (!w || !h) return;
    this.svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    this.svg.setAttribute('width', w);
    this.svg.setAttribute('height', h);
    const mRect = mainCard.getBoundingClientRect();
    const mx = mRect.right - bRect.left + 3;
    const my = mRect.top - bRect.top + Math.min(30, mRect.height / 2);
    const parts = [];
    for (const t of subs) {
      const card = this.cards.get(t.id);
      if (!card) continue;
      const r = card.getBoundingClientRect();
      const tx = r.left - bRect.left - 3;
      const ty = r.top - bRect.top + Math.min(26, r.height / 2);
      const dx = Math.max(34, (tx - mx) * 0.55);
      const d = `M ${mx.toFixed(1)} ${my.toFixed(1)} C ${(mx + dx).toFixed(1)} ${my.toFixed(1)}, ${(tx - dx).toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
      const lx = ((mx + tx) / 2).toFixed(1);
      const ly = ((my + ty) / 2 - 7).toFixed(1);
      parts.push(`<path d="${d}" class="dm-link" data-table="${t.id}" pathLength="100" fill="none"/>`);
      parts.push(`<text x="${lx}" y="${ly}" class="dm-rel" text-anchor="middle">1 : N</text>`);
      parts.push(`<circle cx="${mx.toFixed(1)}" cy="${my.toFixed(1)}" r="3" class="dm-link-dot" data-table="${t.id}"/>`);
      parts.push(`<circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="3" class="dm-link-dot" data-table="${t.id}"/>`);
    }
    this.svg.innerHTML = parts.join('');
    this.links = new Map();
    this.svg.querySelectorAll('path.dm-link').forEach(p => this.links.set(p.dataset.table, p));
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
    await Promise.all(this.tables.map(async (t) => {
      try {
        const res = await api('GET', `/api/runs/${this.runId}/items?table=${encodeURIComponent(t.id)}&limit=1&offset=0`);
        if (!this.disposed) this._setCount(t.id, res.total);
      } catch (e) { /* 总数获取失败不影响展示 */ }
    }));
  }

  /** 运行中静默刷新：更新行数与当前明细表，不重建模型卡片、不闪烁加载态、保留表格滚动位置 */
  async refresh(stats) {
    if (this.disposed) return;
    if (stats) this.stats = stats;
    await this._refreshCounts();
    await this.loadDetail(true);
  }

  // ---------------- 详细数据 ----------------
  async loadDetail(silent = false) {
    const token = ++this.detailToken;
    const t = this.tables.find(x => x.id === this.selected) || this.tables[0];
    const prevScroll = silent && this.tableScroll
      ? { top: this.tableScroll.scrollTop, left: this.tableScroll.scrollLeft } : null;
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
      this.detailBody.appendChild(el('div', { class: 'panel-empty' }, ic('table', 'pe-ic'),
        el('div', null, '该表还没有字段'),
        el('div', { class: 'pe-sub' }, '请到流程编辑器的「提取数据」节点里添加字段')));
      return;
    }

    let res;
    try {
      res = await api('GET', `/api/runs/${this.runId}/items?table=${encodeURIComponent(t.id)}&limit=${MAX_ROWS}&offset=0`);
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
    this._renderDetail(t, res);
    if (prevScroll && this.tableScroll) {
      this.tableScroll.scrollTop = prevScroll.top;
      this.tableScroll.scrollLeft = prevScroll.left;
    }
    this._applyFocus(false);
  }

  _renderDetail(t, res) {
    const rows = res.rows || [];
    const total = res.total ?? rows.length;
    this.detailCount.textContent = total + ' 行';
    const cols = [];
    if (t.kind === 'main') {
      cols.push({ key: '__seq', label: '#', hint: 'seq（主表行号 / 主键）', cell: r => String(r.seq) });
      for (const c of t.cols) cols.push({ key: c.key, label: c.name || c.key, hint: '列 ' + c.key, cell: r => String((r.data || {})[c.key] ?? '') });
    } else {
      cols.push({ key: '__parent', label: '主表行', hint: 'parent_seq（外键，关联主表 seq）', cell: r => String(r.parent_seq ?? '') });
      cols.push({ key: '__seq', label: '#', hint: 'seq（子表行号）', cell: r => String(r.seq) });
      for (const c of t.cols) cols.push({ key: c.key, label: c.name || c.key, hint: '列 ' + c.key, cell: r => String((r.data || {})[c.key] ?? '') });
    }

    const thead = el('thead', null, el('tr', null, ...cols.map(c => el('th', {
      class: (c.key === '__seq' || c.key === '__parent') ? 'dm-keycell' : '', dataset: { key: c.key }, title: c.hint,
    }, c.label))));
    const tbody = el('tbody');
    if (!rows.length) {
      tbody.appendChild(el('tr', { class: 'dm-empty-row' }, el('td', { colspan: cols.length }, '还没有数据行')));
    } else {
      for (const r of rows) {
        tbody.appendChild(el('tr', null, ...cols.map((c) => {
          const v = c.cell(r);
          const isKey = c.key === '__seq' || c.key === '__parent';
          return el('td', {
            class: isKey ? 'dm-keycell mono' : 'wrap',
            dataset: { key: c.key },
            title: v.length > 30 ? v : undefined,
          }, v);
        })));
      }
    }
    this.detailBody.innerHTML = '';
    this.tableScroll = el('div', { class: 'table-scroll dm-table-scroll' },
      el('table', { class: 'table table-compact dm-table' }, thead, tbody));
    this.detailBody.appendChild(this.tableScroll);
    this.detailBody.appendChild(el('div', { class: 'dm-foot muted small' },
      `显示 ${rows.length} / ${total} 条（最多预览 ${MAX_ROWS} 条，导出为全量）`));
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
    window.removeEventListener('resize', this._onResize);
    if (this._ro) { try { this._ro.disconnect(); } catch (e) { /* ignore */ } this._ro = null; }
    this.host.innerHTML = '';
  }
}

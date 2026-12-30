// 实时投屏：WebSocket 帧 → canvas；输入转发；选点探测/高亮
import { el } from '../lib/ui.js?v=20261230d';

export class Screencast {
  constructor(host, opts = {}) {
    this.host = host;
    this.host = host;
    this.wsUrl = opts.wsUrl;
    this.w = opts.w || 1280;
    this.h = opts.h || 800;
    this.interactive = opts.interactive !== false;
    this.onEvent = opts.onEvent || (() => {});
    this.onHover = opts.onHover || (() => {});
    this.onClose = opts.onClose || (() => {});
    this.onOpen = opts.onOpen || (() => {});
    this.onScroll = opts.onScroll || (() => {});
    this.connected = false;
    this.mode = 'browse';
    this.rootSelector = '';
    this.ws = null;
    this.pending = new Map();
    this.seq = 1;
    this.lastImg = null;
    this.destroyed = false;
    this._hoverId = 0;
    this._lastProbe = 0;
    this._lastMove = 0;
    this._lastPointer = { x: 0, y: 0 };
    this._wheelTimer = null;
    this._lastWheelAt = 0;
    this._fitRaf = 0;
    this.ready = new Promise((res) => { this._resolveReady = res; });
    this._build();
    this._fitStage();
    this._ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this._fitStage());
      this._ro.observe(this.host);
    }
    this._onWinResize = () => this._fitStage();
    window.addEventListener('resize', this._onWinResize);
    requestAnimationFrame(() => this._fitStage());
    this._connect();
  }

  /** 投屏画面自适应容器：按 1280×800 比例等比缩放到能完整显示整个浏览画面 */
  _fitStage() {
    if (this.destroyed || !this.stage || !this.host) return;
    if (this._fitRaf) return;
    this._fitRaf = requestAnimationFrame(() => {
      this._fitRaf = 0;
      if (this.destroyed || !this.stage || !this.host) return;
      const cs = getComputedStyle(this.host);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const aw = Math.max(80, this.host.clientWidth - padX);
      const ah = Math.max(60, this.host.clientHeight - padY);
      const ratio = this.w / this.h;
      let w = aw;
      let h = w / ratio;
      if (h > ah) { h = ah; w = h * ratio; }
      this.stage.style.width = Math.round(w) + 'px';
      this.stage.style.height = Math.round(h) + 'px';
    });
  }

  _build() {
    this.canvas = el('canvas', { width: this.w, height: this.h, tabindex: '0' });
    this.hl = el('div', { class: 'sc-hl hidden' });
    this.pv = el('div', { class: 'sc-preview hidden' });
    this.pickBanner = el('div', { class: 'sc-pick-banner hidden' },
      el('span', { class: 'pb-dot' }), '选点模式 · 在画面中点击目标元素 · Esc 退出');
    this.connNote = el('div', { class: 'sc-conn-note hidden' },
      el('span', { class: 'dm-spinner' }), el('span', { class: 'cn-text' }, ''));
    this.stage = el('div', { class: 'sc-stage mode-browse' },
      this.canvas, this.pv, this.hl, this.pickBanner, this.connNote);
    this.host.appendChild(this.stage);
    this.ctx = this.canvas.getContext('2d');
    this._bind();
  }

  _bind() {
    const c = this.canvas;
    c.addEventListener('pointermove', (e) => {
      if (!this.interactive) return;
      const { x, y } = this._coords(e);
      this._lastPointer = { x, y };
      if (this.mode === 'pick') {
        const now = performance.now();
        if (now - this._lastProbe < 90) return;
        this._lastProbe = now;
        const hid = ++this.seq;
        this._hoverId = hid;
        this.request('probe', x, y).then((info) => {
          if (this._hoverId !== hid) return;
          if (info) {
            this.setHighlight(info.rect, this._labelOf(info));
          } else {
            this.clearHighlight();
          }
          this.onHover(info);
        });
      } else {
        const now = performance.now();
        if (now - this._lastMove < 50) return;
        this._lastMove = now;
        this.sendInput({ kind: 'mouse', action: 'move', x, y });
      }
    });
    c.addEventListener('pointerdown', (e) => {
      if (!this.interactive) return;
      c.focus();
      if (this.mode !== 'browse') return;
      const { x, y } = this._coords(e);
      this.sendInput({ kind: 'mouse', action: 'down', x, y, button: e.button === 2 ? 'right' : 'left' });
    });
    c.addEventListener('pointerup', (e) => {
      if (!this.interactive || this.mode !== 'browse') return;
      const { x, y } = this._coords(e);
      this.sendInput({ kind: 'mouse', action: 'up', x, y, button: e.button === 2 ? 'right' : 'left' });
    });
    c.addEventListener('wheel', (e) => {
      if (!this.interactive) return;
      e.preventDefault();
      const { x, y } = this._coords(e);
      this._lastPointer = { x, y };
      this._lastWheelAt = performance.now();
      this.sendInput({ kind: 'wheel', x, y, dx: e.deltaX, dy: e.deltaY });
      // 选点模式：滚动过程中持续重新探测指针位置下的元素，让高亮框跟随页面移动
      if (this.mode === 'pick') this._schedulePickReprobe(0);
      // 预览模式：通知编辑层重新请求选择器预览坐标，让黄色/绿色框跟随元素移动
      this.onScroll({ x, y, mode: this.mode });
    }, { passive: false });
    c.addEventListener('keydown', (e) => {
      if (!this.interactive || this.mode !== 'browse') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      if (k === 'Tab' || k === 'F5' || k === 'F12') return;
      e.preventDefault();
      this.sendInput({ kind: 'key', key: k });
    });
    c.addEventListener('pointerleave', () => {
      if (this.mode === 'pick') { this.clearHighlight(); this.onHover(null); }
    });
  }

  _schedulePickReprobe(delay) {
    if (this._wheelTimer) return;
    this._wheelTimer = setTimeout(async () => {
      this._wheelTimer = null;
      if (this.mode !== 'pick' || this.destroyed || !this.connected) return;
      const hid = ++this.seq;
      this._hoverId = hid;
      const info = await this.request('probe', this._lastPointer.x, this._lastPointer.y);
      if (this._hoverId !== hid || this.destroyed || this.mode !== 'pick') return;
      if (info) this.setHighlight(info.rect, this._labelOf(info));
      else this.clearHighlight();
      this.onHover(info);
      // 仍处于连续滚动（平滑滚动/连续滚轮）时尽快探测下一帧位置，保持高亮框跟随
      if (performance.now() - (this._lastWheelAt || 0) < 180) this._schedulePickReprobe(24);
    }, delay || 0);
  }

  _coords(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(this.w - 1, (e.clientX - r.left) / r.width * this.w));
    const y = Math.max(0, Math.min(this.h - 1, (e.clientY - r.top) / r.height * this.h));
    return { x: Math.round(x), y: Math.round(y) };
  }

  _connect() {
    if (this.destroyed) return;
    try { if (this.ws) { this.ws.onclose = null; this.ws.onmessage = null; this.ws.onopen = null; try { this.ws.close(); } catch (e) { /* ignore */ } } } catch (e) { /* ignore */ }
    let ws;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch (e) {
      console.warn('ws connect fail', e);
      this._failPending();
      this.onClose();
      return;
    }
    this.ws = ws;
    this.connected = false;
    ws.onopen = () => {
      if (this.destroyed || this.ws !== ws) return;
      this.connected = true;
      if (this._resolveReady) this._resolveReady();
      this.onOpen();
    };
    ws.onclose = () => {
      if (this.destroyed || this.ws !== ws) return;
      this.connected = false;
      this._failPending();
      this.onClose();
    };
    ws.onerror = () => {};
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.t === 'frame') { this._showFrame(msg.data); return; }
      if (msg.t === 'probe' || msg.t === 'pick') {
        const p = this.pending.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(msg.id);
          p.resolve(msg.info || null);
        }
        return;
      }
      this.onEvent(msg);
    };
  }

  _failPending() {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pending.clear();
  }

  /** 断线后重建 WebSocket（沿用同一个会话与画布） */
  reconnect() {
    if (this.destroyed) return;
    this._connect();
  }

  send(msg) {
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(JSON.stringify(msg)); } catch (e) { /* ignore */ }
    }
  }

  sendInput(msg) { this.send(Object.assign({ t: 'in' }, msg)); }

  request(kind, x, y, root) {
    return new Promise((resolve) => {
      if (!this.connected || !this.ws || this.ws.readyState !== 1) { resolve(null); return; }
      const id = ++this.seq;
      const timer = setTimeout(() => { this.pending.delete(id); resolve(null); }, 2500);
      this.pending.set(id, { resolve, timer });
      const payload = { t: kind, id, x, y };
      if (root || this.rootSelector) payload.root = root || this.rootSelector;
      this.send(payload);
    });
  }

  pick(x, y, root) { return this.request('pick', x, y, root); }

  _showFrame(data) {
    if (this.destroyed) return;
    const img = new Image();
    img.onload = () => { this.lastImg = img; this.redraw(); };
    img.src = 'data:image/jpeg;base64,' + data;
  }

  redraw() {
    const c = this.ctx;
    c.clearRect(0, 0, this.w, this.h);
    if (this.lastImg) c.drawImage(this.lastImg, 0, 0, this.w, this.h);
  }

  _labelOf(info) {
    const tag = '<' + info.tag + '>';
    return tag + (info.text ? ' · ' + info.text.slice(0, 32) : '');
  }

  setHighlight(rect, label) {
    if (!rect) { this.clearHighlight(); return; }
    const x = Math.max(0, Math.min(this.w - 1, rect.x));
    const y = Math.max(0, Math.min(this.h - 1, rect.y));
    const w = Math.max(1, Math.min(this.w - x, rect.w));
    const h = Math.max(1, Math.min(this.h - y, rect.h));
    this.hl.style.left = (x / this.w * 100) + '%';
    this.hl.style.top = (y / this.h * 100) + '%';
    this.hl.style.width = (w / this.w * 100) + '%';
    this.hl.style.height = (h / this.h * 100) + '%';
    this.hl.innerHTML = '';
    if (label) this.hl.appendChild(el('span', { class: 'hl-tag' }, label));
    this.hl.classList.remove('hidden');
  }

  clearHighlight() {
    this.hl.classList.add('hidden');
  }

  // ---------------- 选择器预览叠加（非选点模式下的匹配元素高亮） ----------------
  _pvBox(rect, opts = {}) {
    if (!rect) return null;
    const x = Math.max(0, Math.min(this.w - 1, rect.x));
    const y = Math.max(0, Math.min(this.h - 1, rect.y));
    const w = Math.max(1, Math.min(this.w - x, rect.w));
    const h = Math.max(1, Math.min(this.h - y, rect.h));
    const kind = opts.primary ? ' is-primary' : opts.scope ? ' is-scope' : ' is-minor';
    const box = el('div', { class: 'pv-box' + kind });
    if ((opts.primary || opts.scope) && y < 28) box.classList.add('is-tag-below');
    box.style.left = (x / this.w * 100) + '%';
    box.style.top = (y / this.h * 100) + '%';
    box.style.width = (w / this.w * 100) + '%';
    box.style.height = (h / this.h * 100) + '%';
    if (opts.label) box.appendChild(el('span', { class: 'pv-tag' }, opts.label));
    return box;
  }

  showPreview(res) {
    if (!this.pv) return;
    this.pv.innerHTML = '';
    if (!res) { this.clearPreview(); return; }
    if (!res.ok) {
      this.pv.appendChild(el('div', { class: 'pv-note' + (res.rootMissing ? ' is-soft' : ' is-err') }, res.error || '无法预览该选择器'));
      this.pv.classList.remove('hidden');
      return;
    }
    const total = res.total || 0;
    if (res.inPage && total > 0) {
      // 有头模式：高亮框已直接画进真实页面（真实浏览器窗口与投屏画面都能看到），画布不再重复叠加
      this.clearPreview();
      return;
    }
    const primary = res.primary;
    const matches = res.matches || [];
    if (!total) {
      this.pv.appendChild(el('div', { class: 'pv-note' }, '未在当前页面匹配到元素：' + (res.selector || '').slice(0, 80)));
      this.pv.classList.remove('hidden');
      return;
    }
    // 作用范围根（循环项 / 重复项）：用绿色虚线标出第一个根元素边界
    if (res.rootRect && res.rootCount) {
      const rr = res.rootRect;
      const visible = rr.w > 0 && rr.h > 0 && rr.x + rr.w > 0 && rr.y + rr.h > 0 && rr.x < this.w && rr.y < this.h;
      if (visible) {
        const scopeLabel = `作用范围 · 第 1 个根元素${res.rootCount > 1 ? '（共 ' + res.rootCount + ' 个）' : ''}`;
        const sbox = this._pvBox(rr, { scope: true, label: scopeLabel });
        if (sbox) this.pv.appendChild(sbox);
      }
    }
    const base = `匹配 ${total} 个`;
    if (primary && res.primaryInView) {
      const label = `${base} · 第 ${(primary.index ?? res.nth ?? 0) + 1} 个 <${primary.tag}>${primary.text ? ' “' + primary.text + '”' : ''}`;
      const box = this._pvBox(primary.rect, { primary: true, label });
      if (box) this.pv.appendChild(box);
    }
    // 其余命中元素用细虚线框显示，方便看清同类元素分布
    for (const m of matches) {
      if (primary && m.index === primary.index) continue;
      const box = this._pvBox(m.rect, { primary: false });
      if (box) this.pv.appendChild(box);
    }
    if (res.outside || !res.primaryInView) {
      this.pv.appendChild(el('div', { class: 'pv-note is-err' },
        `第 ${(primary?.index ?? res.nth ?? 0) + 1} 个匹配在当前视口外（共 ${total} 个）`));
    }
    this.pv.classList.remove('hidden');
  }

  clearPreview() {
    if (!this.pv) return;
    this.pv.classList.add('hidden');
    this.pv.innerHTML = '';
  }

  setMode(mode) {
    this.mode = mode === 'pick' ? 'pick' : 'browse';
    this.stage.className = 'sc-stage mode-' + this.mode;
    if (this.pickBanner) this.pickBanner.classList.toggle('hidden', this.mode !== 'pick');
    if (this.mode !== 'pick') this.clearHighlight();
  }

  showConn(text) {
    if (!this.connNote) return;
    const t = this.connNote.querySelector('.cn-text');
    if (t) t.textContent = text || '预览连接已断开';
    this.connNote.classList.remove('hidden');
  }

  hideConn() {
    if (this.connNote) this.connNote.classList.add('hidden');
  }

  setRoot(sel) { this.rootSelector = sel || ''; }
  setInteractive(v) { this.interactive = !!v; }

  destroy() {
    this.destroyed = true;
    clearTimeout(this._wheelTimer);
    this._wheelTimer = null;
    if (this._fitRaf) { cancelAnimationFrame(this._fitRaf); this._fitRaf = 0; }
    if (this._ro) { try { this._ro.disconnect(); } catch (e) { /* ignore */ } this._ro = null; }
    if (this._onWinResize) window.removeEventListener('resize', this._onWinResize);
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    try { if (this.ws) { this.ws.onclose = null; this.ws.close(); } } catch (e) { /* ignore */ }
    if (this.stage && this.stage.parentNode) this.stage.parentNode.removeChild(this.stage);
  }
}

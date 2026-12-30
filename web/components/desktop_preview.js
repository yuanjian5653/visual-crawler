// 桌面外壳（Electron）预览适配器：
// 用真实的原生 WebContentsView 替代投屏 canvas；编辑器通过 WebSocket 接收调试/导航事件。
// 内嵌页面由 Electron 直接渲染，用户在其上点击/滚动/输入零转发延迟；
// 选点、高亮、预览由 Python 后端通过 CDP 接入同一页面执行，画面直接呈现在内嵌视图中。
import { el } from '../lib/ui.js?v=20261230d';

export class DesktopPreview {
  constructor(host, opts = {}) {
    this.host = host;
    this.opts = opts;
    this.mode = 'browse';
    this.rootSelector = '';
    this.destroyed = false;
    this.connected = false;
    this.visible = opts.visible !== false;
    this.sessionId = null;
    this._onEvent = null;
    this.ws = null;
    this._wsRetry = null;
    this._wsAttempts = 0;

    this.host.classList.add('sc-desktop-host');
    this.cover = el('div', { class: 'sc-desktop-cover' },
      el('span', { class: 'dm-spinner' }),
      el('span', { class: 'sdc-text' }, '正在载入内嵌 Chromium…'));
    // 供 editor 里 addEventListener('click') 占位的空节点（真实交互发生原生视图上）
    this.canvas = el('div', { class: 'sc-desktop-canvas' });
    this.host.appendChild(this.canvas);
    this.host.appendChild(this.cover);

    this.ready = Promise.resolve(true);
    this._onResize = () => this.syncBounds();
    this._ro = new ResizeObserver(() => this.syncBounds());
    this._ro.observe(this.host);
    window.addEventListener('resize', this._onResize);
    this._hideTimer = setTimeout(() => this.cover.classList.add('is-dim'), 900);

    this.syncBounds();
    if (this.visible) {
      try { window.wbDesktop.showView(); } catch (e) { /* ignore */ }
      requestAnimationFrame(() => this.syncBounds());
      setTimeout(() => this.syncBounds(), 220);
    } else {
      try { window.wbDesktop.hideView(); } catch (e) { /* ignore */ }
    }
  }

  /** 显示/隐藏原生内嵌视图（切到数据模型等非浏览视图时隐藏，避免原生视图悬浮遮挡页面） */
  setVisible(on) {
    on = !!on;
    if (this.destroyed) return;
    if (this.visible === on) { if (on) this.syncBounds(); return; }
    this.visible = on;
    try {
      if (on) {
        window.wbDesktop.showView();
        this.syncBounds();
        requestAnimationFrame(() => this.syncBounds());
        setTimeout(() => this.syncBounds(), 220);
      } else {
        window.wbDesktop.hideView();
      }
    } catch (e) { /* ignore */ }
  }

  syncBounds() {
    if (this.destroyed || !window.wbDesktop || !this.visible) return;
    const r = this.host.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return;
    const pad = 3;
    window.wbDesktop.setBounds({
      x: Math.round(r.left + pad),
      y: Math.round(r.top + pad),
      width: Math.round(r.width - pad * 2),
      height: Math.round(r.height - pad * 2),
    });
  }

  connectEditorWs(sessionId, onEvent) {
    this.sessionId = sessionId;
    this._onEvent = onEvent;
    this._wsAttempts = 0;
    this._openWs();
  }

  _openWs() {
    if (this.destroyed || !this.sessionId) return;
    clearTimeout(this._wsRetry);
    try {
      if (this.ws) {
        this.ws.onclose = null;
        this.ws.onmessage = null;
        this.ws.onopen = null;
        try { this.ws.close(); } catch (e) { /* ignore */ }
      }
    } catch (e) { /* ignore */ }
    let ws;
    try {
      ws = new WebSocket(`ws://${location.host}/ws/editor/${this.sessionId}`);
    } catch (e) {
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.destroyed || this.ws !== ws) return;
      this.connected = true;
      this._wsAttempts = 0;
      this._setCover('', false);
    };
    ws.onmessage = (ev) => {
      if (this.destroyed || this.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.t === 'frame') return; // 桌面模式不渲染投屏帧
      if (this._onEvent) this._onEvent(msg);
    };
    ws.onclose = () => {
      if (this.destroyed || this.ws !== ws) return;
      this.connected = false;
      this._scheduleReconnect();
    };
    ws.onerror = () => {};
  }

  _scheduleReconnect() {
    if (this.destroyed) return;
    this._wsAttempts += 1;
    this._setCover(this._wsAttempts > 2 ? '后台编辑会话连接中断，正在重试…（若服务已重启，请刷新编辑器）' : '正在重新连接编辑会话…', true);
    clearTimeout(this._wsRetry);
    this._wsRetry = setTimeout(async () => {
      if (this.destroyed || !this.sessionId) return;
      let alive = null;
      try {
        const res = await fetch(`/api/editor/${this.sessionId}/alive`);
        alive = await res.json();
      } catch (e) { alive = null; }
      if (this.destroyed) return;
      if (alive && alive.exists) {
        if (this._wsAttempts <= 8) this._openWs();
        else this._setCover('后台编辑会话连接中断，请刷新编辑器页面重试', true);
      } else {
        this._setCover('后台编辑会话已失效（可能服务已重启），请刷新编辑器页面', true);
      }
    }, 1400);
  }

  _setCover(text, show) {
    if (!this.cover) return;
    const t = this.cover.querySelector('.sdc-text');
    if (t) t.textContent = text || '';
    if (show) {
      this.cover.classList.remove('is-dim', 'hidden');
    } else {
      this.cover.classList.add('is-dim');
    }
  }

  setMode(mode) {
    this.mode = mode === 'pick' ? 'pick' : 'browse';
    this.host.classList.toggle('desktop-pick', this.mode === 'pick');
  }
  setRoot(sel) { this.rootSelector = sel || ''; }
  setHighlight() { /* 高亮由页面内脚本直接绘制 */ }
  clearHighlight() {}
  showConn(text) { this._setCover(text || '正在连接…', true); }
  hideConn() { this._setCover('', false); }
  reconnect() { this._openWs(); }
  // 预览高亮层由后端通过 preview_probe.js 直接画在真实页面内，画布无需再叠加
  showPreview(res) {
    if (this.opts.onPreview) { try { this.opts.onPreview(res); } catch (e) { /* ignore */ } }
  }
  clearPreview() {}

  destroy() {
    this.destroyed = true;
    clearTimeout(this._hideTimer);
    clearTimeout(this._wsRetry);
    try { if (this.ws) { this.ws.onclose = null; this.ws.onmessage = null; this.ws.close(); } } catch (e) { /* ignore */ }
    this.ws = null;
    try { this._ro.disconnect(); } catch (e) { /* ignore */ }
    window.removeEventListener('resize', this._onResize);
    try { window.wbDesktop.hideView(); } catch (e) { /* ignore */ }
    this.host.classList.remove('sc-desktop-host', 'desktop-pick');
    try { this.cover && this.cover.remove(); } catch (e) { /* ignore */ }
    try { this.canvas && this.canvas.remove(); } catch (e) { /* ignore */ }
  }
}

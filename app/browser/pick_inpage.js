// 有头模式页面内选点：在真实浏览器窗口里直接悬停高亮、点击选中（Esc 取消）。
// 选中后通过 Playwright 绑定的 window.__wbPickEvent 回传坐标，服务端再复用 pick_probe.js 计算元素信息。
(cfg) => {
  // 脚本被注入到每个 iframe 文档时带上该 frame 的 iframe 选择器路径（外层→内层），事件里原样回传
  const MY_FRAMES = (cfg && Array.isArray(cfg.frames)) ? cfg.frames.slice() : [];
  // 键盘导航（↑父级 ↓子级 ←→兄弟）：只移动高亮框到新元素，不重装脚本
  if (cfg && cfg.focus) {
    const cur = window.__wbInpagePicker;
    if (cur && typeof cur.focus === 'function') {
      try { cur.focus(cfg.focus); } catch (e) { /* ignore */ }
    }
    return;
  }
  const prev = window.__wbInpagePicker;
  if (prev && prev.stop) { try { prev.stop(); } catch (e) { /* ignore */ } }
  window.__wbInpagePicker = null;
  if (!cfg || cfg.clear) return;

  const layer = document.createElement('div');
  layer.id = '__wb_pick_layer';
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;overflow:hidden;';
  const box = document.createElement('div');
  box.style.cssText = 'position:absolute;display:none;box-sizing:border-box;border:2px solid #FF7C5C;'
    + 'background:rgba(255,124,92,.16);border-radius:2px;'
    + 'box-shadow:0 0 0 1px rgba(0,0,0,.35),0 0 18px rgba(255,124,92,.32);';
  const tag = document.createElement('div');
  tag.style.cssText = 'position:absolute;left:-2px;bottom:calc(100% + 4px);max-width:400px;white-space:nowrap;'
    + 'overflow:hidden;text-overflow:ellipsis;padding:0 6px;height:20px;line-height:20px;border-radius:4px;'
    + 'background:#A6381E;color:#FFF6F2;font:11px/20px "Cascadia Mono",Consolas,monospace;'
    + 'box-shadow:0 2px 8px rgba(0,0,0,.35);';
  box.appendChild(tag);
  layer.appendChild(box);
  document.documentElement.appendChild(layer);

  let lastEl = null;
  let lastPt = null;
  let scrollTimer = null;
  let rafId = 0;
  let alive = true;
  let kbFocus = null; // 键盘导航（↑↓←→）找到的元素：鼠标再次移动前滚动时以它为准保持高亮

  function labelOf(el) {
    let cls = '';
    try {
      const cn = typeof el.className === 'string' ? el.className : '';
      cls = cn.trim() ? '.' + cn.trim().split(/\s+/).slice(0, 2).join('.') : '';
    } catch (e) { cls = ''; }
    let id = '';
    try { id = el.id ? '#' + el.id : ''; } catch (e) { id = ''; }
    const txt = ((el.innerText || el.textContent || '') + '').replace(/\s+/g, ' ').trim().slice(0, 36);
    const fr = MY_FRAMES.length ? 'iframe 内 · ' : '';
    return `${fr}<${el.tagName.toLowerCase()}${id}${cls}>${txt ? ' “' + txt + '”' : ''} · 点击选取 · Esc 取消`;
  }

  function pickAt(x, y) {
    try {
      let el = document.elementFromPoint(x, y);
      if (el && layer.contains(el)) el = null;
      if (el === document.documentElement) el = document.body;
      return el && el.nodeType === 1 ? el : null;
    } catch (e) { return null; }
  }

  function draw(el) {
    if (!el || !el.getBoundingClientRect) { box.style.display = 'none'; return; }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) { box.style.display = 'none'; return; }
    box.style.display = 'block';
    const lx = Math.max(0, r.left);
    const ly = Math.max(0, r.top);
    box.style.left = lx + 'px';
    box.style.top = ly + 'px';
    box.style.width = Math.max(1, Math.min(window.innerWidth, r.right) - lx) + 'px';
    box.style.height = Math.max(1, Math.min(window.innerHeight, r.bottom) - ly) + 'px';
    tag.textContent = labelOf(el);
    const below = r.top < 26;
    tag.style.top = below ? 'calc(100% + 4px)' : 'auto';
    tag.style.bottom = below ? 'auto' : 'calc(100% + 4px)';
  }

  function onMove(e) {
    lastPt = { x: e.clientX, y: e.clientY };
    kbFocus = null;
    const el = pickAt(e.clientX, e.clientY);
    if (el === lastEl) return;
    lastEl = el;
    draw(el);
    if (el) send({ type: 'hover', x: Math.round(e.clientX), y: Math.round(e.clientY) });
  }

  // 页面滚动 / 缩放时，按指针位置重新定位并重画高亮框（让提示框跟随页面移动）
  function redrawAt() {
    if (!lastPt && !kbFocus) return;
    const prevEl = lastEl;
    const el = (kbFocus && document.contains(kbFocus)) ? kbFocus : (lastPt ? pickAt(lastPt.x, lastPt.y) : null);
    lastEl = el;
    draw(el);
    if (el && el !== prevEl && lastPt) send({ type: 'hover', x: Math.round(lastPt.x), y: Math.round(lastPt.y) });
  }

  // 滚动时在下一帧绘制前重画高亮框，避免 setTimeout 延迟导致高亮/提示框落后于页面
  function redrawSoon() {
    if (!alive || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (alive) redrawAt();
    });
  }

  function onScroll() {
    if (!alive || (!lastPt && !kbFocus)) return;
    redrawSoon();
  }

  function onWheel() {
    if (!alive) return;
    redrawSoon();
    // 滚动停止后再校准一次：指针下元素可能已变化，需同步悬停信息（提示/右侧面板）
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      if (alive) redrawAt();
    }, 120);
  }

  function send(obj) {
    if (MY_FRAMES.length && obj && typeof obj === 'object' && obj.frames === undefined) obj.frames = MY_FRAMES;
    const text = JSON.stringify(obj);
    try {
      if (typeof window.__wbPickEvent === 'function') { window.__wbPickEvent(text); return; }
    } catch (e) { /* fall through */ }
    // 桌面内嵌模式（CDP attach）通过 console 前缀回传，无需预注入绑定
    try { console.log('__WB_PICK_EVENT__' + text); } catch (e) { /* ignore */ }
  }

  function onDown(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onClick(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const x = Math.round(e.clientX);
    const y = Math.round(e.clientY);
    stop();
    send({ type: 'pick', x, y });
  }

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      stop();
      send({ type: 'cancel' });
      return;
    }
    // 选点键盘导航：页面持有焦点时方向键 / Enter 交给编辑器处理（↑父级 ↓子级 ←→兄弟 Enter 确认）
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      send({ type: 'key', key: e.key });
    }
  }

  function stop() {
    alive = false;
    if (scrollTimer) { clearTimeout(scrollTimer); scrollTimer = null; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('mousedown', onDown, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('wheel', onWheel, true);
    window.removeEventListener('resize', onScroll);
    try { layer.remove(); } catch (e) { /* ignore */ }
    if (window.__wbInpagePicker === api) window.__wbInpagePicker = null;
  }

  const api = {
    stop,
    focus(selector) {
      if (!alive || !selector) return;
      let el = null;
      try { el = document.querySelector(selector); } catch (e) { el = null; }
      if (!el) return;
      kbFocus = el;
      lastEl = el;
      draw(el);
    },
  };
  window.__wbInpagePicker = api;
  document.addEventListener('mousemove', onMove, true);
  document.addEventListener('mousedown', onDown, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('scroll', onScroll, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('wheel', onWheel, { capture: true, passive: true });
  window.addEventListener('resize', onScroll);
}

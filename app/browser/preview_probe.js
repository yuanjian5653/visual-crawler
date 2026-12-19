// 选择器预览探测：在当前页面（或指定范围内）按选择器查找匹配元素，返回视口坐标供投屏叠加高亮。
// 入参：{ selector, selector_type: 'css'|'xpath', nth, root, scroll, in_page }
// 有头模式（in_page=true）会把高亮层直接画进真实页面，并随页面滚动/缩放自动重绘跟随元素。
(opts) => {
  const o = opts || {};
  // 清理上一次直接画在真实页面里的预览叠加层（有头模式用）
  try { if (typeof window.__wbPvCleanup === 'function') window.__wbPvCleanup(); } catch (e) { /* ignore */ }
  const stale = document.getElementById('__wb_pv_layer');
  if (stale) stale.remove();
  window.__wbPvCleanup = null;
  if (o.clear) return { ok: true, cleared: true };
  const sel = String(o.selector || '').trim();
  if (!sel) return { ok: false, error: '选择器为空' };
  const type = o.selector_type === 'xpath' ? 'xpath' : 'css';
  const nth = Math.max(0, parseInt(o.nth || 0, 10) || 0);
  const rootSel = String(o.root || '').trim();

  const result = compute(nth, type, rootSel, sel, !!o.scroll);
  if (o.in_page) {
    try { result.inPage = mountInPage(result); } catch (e) { result.inPage = false; }
  }
  return result;

  function rectOf(e) {
    const r = e.getBoundingClientRect();
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  }

  function compute(nth, type, rootSel, sel, doScroll) {
    let scope = document;
    let rootCount = 0;
    let rootEl = null;
    if (rootSel) {
      try {
        const roots = Array.from(document.querySelectorAll(rootSel));
        rootCount = roots.length;
        if (!rootCount) {
          return { ok: false, rootMissing: true, selector: sel, rootSel: rootSel.slice(0, 80),
            error: '当前页面未找到范围根元素：' + rootSel.slice(0, 80) + '（在循环/重复项内取值的字段，请先导航或调试到对应列表页再预览）' };
        }
        scope = roots[0];
        rootEl = roots[0];
      } catch (e) {
        return { ok: false, error: '范围选择器语法错误：' + String(e.message || '').slice(0, 80) };
      }
    }
    let els = [];
    try {
      if (type === 'xpath') {
        let expr = sel;
        if (scope !== document) {
          if (expr.startsWith('/')) expr = '.' + expr;
          else if (!expr.startsWith('.')) expr = './' + expr;
        }
        const res = document.evaluate(expr, scope, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        for (let i = 0; i < res.snapshotLength; i++) {
          const n = res.snapshotItem(i);
          if (n && n.nodeType === 1) els.push(n);
        }
      } else {
        els = Array.from(scope.querySelectorAll(sel));
      }
    } catch (e) {
      return { ok: false, error: '选择器语法错误：' + String(e.message || '').slice(0, 100) };
    }
    const total = els.length;
    if (!total) {
      const rootRect0 = rootEl ? rectOf(rootEl) : null;
      return { ok: true, selector: sel, total: 0, matches: [], primary: null, nth, rootCount, rootRect: rootRect0, outside: false };
    }
    const vis = (e) => {
      try {
        const r = e.getBoundingClientRect();
        const s = getComputedStyle(e);
        return r.width > 0.5 && r.height > 0.5 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
      } catch (err) { return false; }
    };
    const infoOf = (e, index) => {
      const raw = ((e.innerText || e.textContent || '') + '').replace(/\s+/g, ' ').trim().slice(0, 64);
      let cls = '';
      try { cls = typeof e.className === 'string' ? e.className.trim().split(/\s+/).slice(0, 2).join('.') : ''; } catch (err) { cls = ''; }
      return { index, tag: e.tagName.toLowerCase(), text: raw, cls, rect: rectOf(e) };
    };
    const primaryEl = els[Math.min(nth, total - 1)];
    if (doScroll) {
      try { primaryEl.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) { /* ignore */ }
    }
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const inView = (r) => r.w > 0 && r.h > 0 && r.x + r.w > 0 && r.y + r.h > 0 && r.x < vw && r.y < vh;
    const primary = infoOf(primaryEl, Math.min(nth, total - 1));
    const primaryInView = inView(primary.rect);
    const rootRect = rootEl ? rectOf(rootEl) : null;
    const matches = [];
    let offscreen = 0;
    let examined = 0;
    for (let i = 0; i < els.length; i++) {
      const e = els[i];
      const isPrimary = e === primaryEl;
      if (!isPrimary && matches.length >= 40) break;
      if (!isPrimary && examined >= 500) break;
      examined++;
      if (!vis(e)) continue;
      const r = rectOf(e);
      if (!inView(r)) { if (!isPrimary) offscreen++; continue; }
      const item = infoOf(e, i);
      if (!isPrimary) item.rect = r;
      matches.push(item);
    }
    return {
      ok: true, selector: sel, total, primary, primaryInView, matches, offscreen,
      nth, rootCount, rootRect, outside: !primaryInView, inPage: false,
    };
  }

  // 有头模式：把高亮层直接画在真实页面里，并随滚动/缩放重绘，让框跟随元素移动
  function mountInPage(first) {
    const layer = document.createElement('div');
    layer.id = '__wb_pv_layer';
    layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;overflow:hidden;';
    document.documentElement.appendChild(layer);

    const mk = (rect, kind, label) => {
      if (!rect) return;
      const d = document.createElement('div');
      const base = 'position:absolute;box-sizing:border-box;border-radius:2px;';
      if (kind === 'scope') d.style.cssText = base + 'border:1.5px dashed rgba(31,155,110,.95);background:rgba(127,209,174,.07);';
      else if (kind === 'primary') d.style.cssText = base + 'border:2px solid #F0A500;background:rgba(255,200,87,.16);box-shadow:0 0 0 1px rgba(0,0,0,.25),0 0 14px rgba(255,200,87,.35);z-index:2;';
      else d.style.cssText = base + 'border:1.5px dashed rgba(240,165,0,.85);background:rgba(255,205,130,.05);';
      const lx = Math.max(0, rect.x);
      const ly = Math.max(0, rect.y);
      d.style.left = lx + 'px';
      d.style.top = ly + 'px';
      d.style.width = Math.max(1, Math.min(window.innerWidth, rect.x + rect.w) - lx) + 'px';
      d.style.height = Math.max(1, Math.min(window.innerHeight, rect.y + rect.h) - ly) + 'px';
      if (label) {
        const t = document.createElement('div');
        const below = rect.y < 26;
        t.textContent = label;
        t.style.cssText = 'position:absolute;left:-2px;' + (below ? 'top:calc(100% + 4px);' : 'bottom:calc(100% + 4px);')
          + 'max-width:420px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 6px;height:20px;line-height:20px;border-radius:4px;'
          + 'font:11px/20px "Cascadia Mono",Consolas,monospace;'
          + (kind === 'scope' ? 'background:#174A3B;color:#D8F5E8;' : 'background:#7A4A0E;color:#FFF3D6;')
          + 'box-shadow:0 2px 8px rgba(0,0,0,.35);';
        d.appendChild(t);
      }
      layer.appendChild(d);
    };

    const paint = (data) => {
      layer.innerHTML = '';
      if (!data || !data.ok || !data.total) return;
      if (data.rootRect && data.rootCount) {
        mk(data.rootRect, 'scope', `作用范围 · 第 1 个根元素${data.rootCount > 1 ? '（共 ' + data.rootCount + ' 个）' : ''}`);
      }
      for (const m of data.matches) {
        if (data.primary && m.index === data.primary.index) continue;
        mk(m.rect, 'minor');
      }
      if (data.primary && data.primaryInView) {
        mk(data.primary.rect, 'primary', `匹配 ${data.total} 个 · 第 ${(data.primary.index ?? data.nth ?? 0) + 1} 个 <${data.primary.tag}>${data.primary.text ? ' “' + data.primary.text + '”' : ''}`);
      }
    };
    paint(first);

    let rafId = 0;
    let tailTimer = null;
    let alive = true;
    const paintNow = () => {
      if (!alive) return;
      try { paint(compute(nth, type, rootSel, sel, false)); } catch (e) { /* ignore */ }
    };
    // 滚动时在下一帧绘制前重算坐标并重画，保证高亮框紧跟页面（不再用 setTimeout 节流造成延迟）
    const refresh = () => {
      if (!alive || rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        paintNow();
      });
    };
    // 滚轮停止后再补一次校准（惯性滚动 / 懒加载导致布局微调）
    const onWheel = () => {
      refresh();
      if (tailTimer) clearTimeout(tailTimer);
      tailTimer = setTimeout(() => { tailTimer = null; refresh(); }, 120);
    };
    const cleanup = () => {
      alive = false;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      if (tailTimer) { clearTimeout(tailTimer); tailTimer = null; }
      const l = document.getElementById('__wb_pv_layer');
      if (l) l.remove();
      window.removeEventListener('scroll', refresh, true);
      document.removeEventListener('scroll', refresh, true);
      window.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('resize', refresh);
      if (window.__wbPvCleanup === cleanup) window.__wbPvCleanup = null;
    };
    window.__wbPvCleanup = cleanup;
    // 页面滚动事件在 Chrome 中先经过 document 捕获阶段，document 与 window 都挂上以兼容滚动容器/整页滚动
    window.addEventListener('scroll', refresh, true);
    document.addEventListener('scroll', refresh, true);
    window.addEventListener('wheel', onWheel, { capture: true, passive: true });
    window.addEventListener('resize', refresh);
    return true;
  }
}

([x, y, rootSel, nav]) => {
  const vis = (e) => {
    try {
      const r = e.getBoundingClientRect();
      const s = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    } catch (err) { return false; }
  };
  const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  const cleanCls = (el, n) => Array.from(el.classList || []).filter(c => /^[A-Za-z_-][\w-]*$/.test(c)).slice(0, n);
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      try { if (document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id); } catch (e) {}
    }
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift('#' + esc(cur.id)); break; }
      const cls = cleanCls(cur, 2);
      if (cls.length) part += '.' + cls.map(esc).join('.');
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      try { if (document.querySelectorAll(parts.join(' > ')).length === 1) break; } catch (e) {}
      cur = parent;
    }
    return parts.join(' > ');
  }
  function relPath(el, root) {
    const parts = [];
    let cur = el;
    while (cur && cur !== root && cur.nodeType === 1) {
      let part = cur.tagName.toLowerCase();
      const cls = cleanCls(cur, 1);
      if (cls.length) part += '.' + esc(cls[0]);
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter(c => c.tagName === cur.tagName);
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = parent;
    }
    return cur === root ? parts.join(' > ') : '';
  }
  function xpathOf(el) {
    const segs = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      let i = 1, sib = cur;
      while ((sib = sib.previousElementSibling)) if (sib.tagName === cur.tagName) i++;
      segs.unshift(cur.tagName.toLowerCase() + '[' + i + ']');
      cur = cur.parentElement;
    }
    return '/' + segs.join('/');
  }
  function textOf(e) { return ((e.innerText || e.textContent || '')).replace(/\s+/g, ' ').trim().slice(0, 120); }
  function findSimilar(el) {
    let cur = el;
    for (let level = 0; level < 7 && cur && cur.parentElement; level++) {
      const parent = cur.parentElement;
      if (parent === document.body || parent === document.documentElement) break;
      const tag = cur.tagName;
      const sibs = Array.from(parent.children).filter(c => c.tagName === tag && vis(c));
      if (sibs.length >= 2) {
        let group = sibs;
        const cls = cleanCls(cur, 1)[0];
        if (cls) {
          const g = sibs.filter(c => c.classList.contains(cls));
          // 有 class 时只认同 class 的同类；同 class 没有多个说明这一层不是同类组，继续向上找（不要混入不同 class 的兄弟）
          if (g.length >= 2) group = g;
          else group = [];
        }
        if (group.length >= 2) {
          const parentSel = cssPath(parent);
          const cands = [];
          if (cls) cands.push(parentSel + ' > ' + tag.toLowerCase() + '.' + esc(cls));
          cands.push(parentSel + ' > ' + tag.toLowerCase());
          for (const sel of cands) {
            try {
              const m = Array.from(document.querySelectorAll(sel));
              if (m.length >= 2 && m.includes(cur)) {
                return { row_selector: sel, count: m.length, row_el: cur };
              }
            } catch (e) {}
          }
        }
      }
      cur = parent;
    }
    return { row_selector: null, count: 0, row_el: null };
  }
  // 键盘导航：按当前元素的选择器移动（parent / child / prev / next）
  let el = null;
  if (nav && nav.selector) {
    try { el = document.querySelector(nav.selector); } catch (e) { el = null; }
    if (!el) return null;
    const dir = String(nav.dir || '');
    if (dir === 'parent') {
      const p = el.parentElement;
      if (!p || p === document.documentElement) {
        if (el === document.body) return null;
        el = document.body;
      } else {
        el = p;
      }
    } else if (dir === 'child') {
      let c = el.firstElementChild;
      while (c && !vis(c)) c = c.nextElementSibling;
      if (!c) return null;
      el = c;
    } else if (dir === 'next' || dir === 'prev') {
      let s = dir === 'next' ? el.nextElementSibling : el.previousElementSibling;
      while (s && !vis(s)) s = dir === 'next' ? s.nextElementSibling : s.previousElementSibling;
      if (!s) return null;
      el = s;
    }
    if (!el || el.nodeType !== 1) return null;
  } else {
    el = document.elementFromPoint(x, y);
    if (!el) return null;
    if (el === document.documentElement) el = document.body || el;
    if (!el || el.nodeType !== 1) return null;
  }
  const r = el.getBoundingClientRect();
  const attrs = {};
  ['href', 'src', 'alt', 'title', 'aria-label', 'placeholder', 'name', 'type', 'value', 'rel'].forEach(a => {
    const v = el.getAttribute && el.getAttribute(a);
    if (v != null) attrs[a] = String(v).slice(0, 200);
  });
  if (el.id) attrs.id = el.id;
  if (typeof el.className === 'string' && el.className) attrs.class = el.className.slice(0, 200);
  const sim = findSimilar(el);
  let in_row = '';
  if (sim.row_el && sim.row_el !== el) in_row = relPath(el, sim.row_el);
  let in_root = '';
  if (rootSel) {
    try {
      const root = el.closest(rootSel);
      if (root) in_root = relPath(el, root);
    } catch (e) {}
  }
  return {
    tag: el.tagName.toLowerCase(),
    text: textOf(el).slice(0, 80),
    selector: cssPath(el),
    xpath: xpathOf(el),
    rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    attrs: attrs,
    similar: { row_selector: sim.row_selector, count: sim.count },
    in_row: in_row,
    in_root: in_root
  };
}

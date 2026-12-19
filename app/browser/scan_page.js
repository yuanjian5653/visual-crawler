() => {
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
  const textOf = (e) => ((e.innerText || e.textContent || '')).replace(/\s+/g, ' ').trim();
  const priceLike = (s) => /[¥￥$£€]\s*\d|\d+(\.\d+)?\s*元/.test(s);
  const sigOf = (e) => e.tagName + '|' + Array.from(e.classList).sort().join(' ');

  // ---------- 列表候选 ----------
  const lists = [];
  const boxes = Array.from(document.querySelectorAll('ul, ol, tbody, div, section, main'));
  for (const box of boxes) {
    if (!vis(box) || box.children.length < 3 || box.children.length > 500) continue;
    try { if (box.closest('nav, aside, footer, header')) continue; } catch (e) {}
    const kids = Array.from(box.children).filter(vis);
    if (kids.length < 3) continue;
    const counts = {};
    for (const k of kids) { const s = sigOf(k); counts[s] = (counts[s] || 0) + 1; }
    let bestSig = '', bestCount = 0;
    for (const s in counts) if (counts[s] > bestCount) { bestCount = counts[s]; bestSig = s; }
    if (bestCount < 3) continue;
    const tag = bestSig.split('|')[0];
    const sampleRow = kids.find(k => sigOf(k) === bestSig);
    let parentSel = '';
    try { parentSel = cssPath(box); } catch (e) { continue; }
    const cls = cleanCls(sampleRow, 1)[0];
    let rowSel = '';
    const cands = (cls ? [parentSel + ' > ' + tag.toLowerCase() + '.' + esc(cls)] : []).concat([parentSel + ' > ' + tag.toLowerCase()]);
    for (const c of cands) {
      try {
        const m = document.querySelectorAll(c);
        if (m.length >= 3 && m.length <= 600) { rowSel = c; break; }
      } catch (e) {}
    }
    if (!rowSel) continue;
    let allRows = [];
    try { allRows = Array.from(document.querySelectorAll(rowSel)); } catch (e) { continue; }
    if (allRows.length < 2) continue;
    const rows = allRows.slice(0, 3);
    const r0 = rows[0];
    if (!r0) continue;
    const fields = [];
    const used = new Set();
    const push = (key, name, mode, attr, sel, sample) => {
      if (fields.length >= 6) return;
      const k2 = mode + '|' + sel + '|' + (attr || '');
      if (used.has(k2)) return;
      used.add(k2);
      fields.push({ key: key, name: name, mode: mode, attr: attr || '', selector: sel, sample: (sample || '').slice(0, 60) });
    };
    const good = [];
    const els = Array.from(r0.querySelectorAll('a[href], img, h1, h2, h3, h4, h5, p, span, td, li, strong, em, b, small'));
    for (const el of els) {
      if (!vis(el)) continue;
      const text = textOf(el);
      if (text.length > 160) continue;
      let sel = '';
      try { sel = relPath(el, r0); } catch (e) { sel = ''; }
      if (!sel) continue;
      try { if (rows[1] && !rows[1].querySelector(sel)) continue; } catch (e) { continue; }
      good.push({ el: el, text: text, sel: sel });
    }
    let gotTitle = false, gotLink = false, gotImg = false, gotPrice = false, gotRating = false, gotDate = false;
    for (const g of good) {
      const isLink = g.el.tagName === 'A' && g.el.hasAttribute('href');
      if (isLink && g.text && g.text.length >= 2 && !gotLink) {
        push('link', '链接', 'href', '', g.sel, g.text);
        gotLink = true;
        if (!gotTitle) { push('title', '标题', 'text', '', g.sel, g.text); gotTitle = true; }
      }
    }
    for (const g of good) {
      const el = g.el, text = g.text, sel = g.sel;
      const clsName = ((typeof el.className === 'string' ? el.className : '') + ' ' + (el.id || '')).toLowerCase();
      if (el.tagName === 'IMG' && !gotImg) { push('image', '图片', 'attr', 'src', sel, ''); gotImg = true; continue; }
      if (!text) continue;
      if (!gotPrice && (priceLike(text) || /price/.test(clsName))) { push('price', '价格', 'text', '', sel, text); gotPrice = true; continue; }
      if (!gotRating && /rating|star|评分/.test(clsName)) { push('rating', '评分', 'text', '', sel, text); gotRating = true; continue; }
      if (!gotDate && /date|time|日期|时间/.test(clsName)) { push('date', '日期', 'text', '', sel, text); gotDate = true; continue; }
    }
    let extra = 0;
    for (const g of good) {
      if (fields.length >= 6 || extra >= 2) break;
      if (g.el.tagName === 'IMG' || !g.text) continue;
      if (fields.some(f => f.selector === g.sel && f.mode === 'text')) continue;
      const n = fields.length + 1;
      push('field_' + n, '字段' + n, 'text', '', g.sel, g.text);
      extra++;
    }
    if (!fields.length) continue;
    const seenKeys = {};
    fields.forEach(f => {
      let k = f.key;
      if (seenKeys[k]) { let n = 2; while (seenKeys[k + '_' + n]) n++; k = k + '_' + n; f.key = k; }
      seenKeys[k] = 1;
    });
    const linkCount = r0.querySelectorAll('a[href]').length;
    const imgCount = r0.querySelectorAll('img').length;
    const hasPrice = fields.some(f => priceLike(f.sample || ''));
    const rowScore = linkCount * 1.5 + imgCount * 3 + fields.length * 3 + (hasPrice ? 12 : 0);
    const score = Math.round((Math.min(allRows.length, 30) * 1.5 + rowScore * 2) * 10) / 10;
    lists.push({
      row_selector: rowSel, parent_selector: parentSel, count: allRows.length, score: score,
      samples: rows.map(r => textOf(r).slice(0, 60)), fields: fields
    });
  }
  lists.sort((a, b) => b.score - a.score);

  // ---------- 翻页/加载更多 候选 ----------
  const links = [];
  const seenSel = new Set();
  const cands2 = Array.from(document.querySelectorAll('a, button, [role="button"], input[type="button"], li, span'));
  for (const el of cands2) {
    if (!vis(el)) continue;
    const t = textOf(el).slice(0, 40);
    const cls = typeof el.className === 'string' ? el.className : '';
    const id = el.id || '';
    const rel = el.getAttribute('rel') || '';
    const aria = el.getAttribute('aria-label') || '';
    const hay = (t + ' ' + cls + ' ' + id + ' ' + rel + ' ' + aria).toLowerCase();
    if (!/next|prev|下一页|上一页|下一頁|上一頁|加载|更多|more|pager|pagination|page|›|»|‹|«/.test(hay)) continue;
    let sel = '';
    try { sel = cssPath(el); } catch (e) { continue; }
    if (!sel || seenSel.has(sel)) continue;
    seenSel.add(sel);
    let pcls = '';
    if (el.parentElement) pcls = (typeof el.parentElement.className === 'string' ? el.parentElement.className : '') + ' ' + (el.parentElement.id || '');
    links.push({
      selector: sel, tag: el.tagName.toLowerCase(), text: t, cls: cls.slice(0, 160), id: id.slice(0, 80),
      rel: rel, aria: aria.slice(0, 80), parent_cls: pcls.slice(0, 160),
      disabled: !!el.disabled || /disabled/i.test(cls + ' ' + pcls)
    });
    if (links.length > 400) break;
  }
  return { url: location.href, title: document.title, lists: lists, links: links };
}

// 宽表导出弹窗：明细宽表（LEFT JOIN）/ 聚合宽表（主表一行），可选参与表/字段与逐字段聚合方式
import { api, el, ic, toast, openModal } from '../lib/ui.js?v=20261230d';

async function downloadWide(runId, payload) {
  const res = await fetch(`/api/runs/${runId}/wide/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    let msg = `导出失败 (${res.status})`;
    try {
      const txt = await res.text();
      try { const j = JSON.parse(txt); msg = typeof j.detail === 'string' ? j.detail : txt; } catch (e) { msg = txt || msg; }
    } catch (e) { /* ignore */ }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') || '';
  const m = /filename="?([^";]+)"?/.exec(cd);
  const name = m ? m[1] : `wide_${runId}.${payload.fmt || 'xlsx'}`;
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: name, style: { display: 'none' } });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 4000);
}

export async function openWideExportModal({ run, onExported }) {
  let opts;
  try { opts = await api('GET', `/api/runs/${run.id}/wide/options`); }
  catch (e) { toast(e.message, 'err', 4000); return null; }

  const mode = 'detail';
  let fmt = 'xlsx';
  const mainCols = (opts.main && opts.main.columns) || [];
  const mainSel = new Map(mainCols.map((c) => [c.key, true]));
  const targets = (opts.tables || []).map((t) => ({
    id: t.id, name: t.name, kind: t.kind, columns: t.columns || [],
    path: t.path || [],
    checked: true,
    fields: new Map((t.columns || []).map((c) => [c.key, { checked: true, agg: 'first' }])),
  }));

  let curMode = mode;
  const root = el('div', { class: 'we mode-detail' });
  const aggLabels = opts.agg_ops || [];
  const nameOf = (id) => (id === 'main' ? ((opts.main && opts.main.name) || '主表') : ((targets.find((t) => t.id === id) || {}).name || id));

  // 顶部：模式与格式
  const btnDetail = el('button', { class: 'we-seg-btn active', type: 'button', onclick: () => setMode('detail') }, '明细宽表（LEFT JOIN）');
  const btnAgg = el('button', { class: 'we-seg-btn', type: 'button', onclick: () => setMode('aggregate') }, '聚合宽表（主表一行）');
  const fmtSel = el('select', { class: 'select we-fmt', 'aria-label': '导出格式' },
    el('option', { value: 'xlsx' }, 'Excel（.xlsx）'),
    el('option', { value: 'csv' }, 'CSV（.csv）'),
    el('option', { value: 'json' }, 'JSON（.json）'),
  );
  fmtSel.value = fmt;
  fmtSel.addEventListener('change', () => { fmt = fmtSel.value; });
  root.appendChild(el('div', { class: 'we-top' },
    el('div', { class: 'we-seg' }, btnDetail, btnAgg),
    el('label', { class: 'we-fmt-wrap' }, el('span', { class: 'we-lbl' }, '导出格式'), fmtSel),
  ));
  const modeHint = el('div', { class: 'we-hint' });
  root.appendChild(modeHint);

  function setMode(m) {
    curMode = m;
    root.classList.toggle('mode-detail', m === 'detail');
    root.classList.toggle('mode-aggregate', m === 'aggregate');
    btnDetail.classList.toggle('active', m === 'detail');
    btnAgg.classList.toggle('active', m === 'aggregate');
    modeHint.textContent = m === 'detail'
      ? '明细宽表：以主表为基准，按连接字段把所选子表记录逐条横向拼到主表行（一条子表记录一行，主表行会重复；保留没有匹配子表的主表行，即 LEFT JOIN）；多张子表按顺序逐级 JOIN。'
      : '聚合宽表：主表始终保持一行；每张所选子表的字段按右侧聚合方式合并成一个单元格（默认第一个非空值）。列名带「（聚合方式）」。';
  }

  if (!opts.valid) {
    const msgs = (opts.checks || []).filter((c) => !c.ok).map((c) => c.message).filter(Boolean);
    root.appendChild(el('div', { class: 'we-warn', role: 'alert' },
      ic('alert', 'we-warn-ic'),
      el('div', null,
        el('b', null, '关系校验未通过，宽表导出已禁用'),
        el('div', { class: 'we-warn-msgs' }, msgs.join('；') || '1 端字段存在重复值'),
        el('div', { class: 'we-warn-sub' }, '请到任务编辑器的「数据模型」更换连接字段或修正数据（修改后需重新运行任务）'),
      ),
    ));
  }
  if (!targets.length) {
    root.appendChild(el('div', { class: 'we-empty' }, ic('alert', 'we-empty-ic'),
      '当前数据模型中没有通过连接与主表可达的其他表；请先在任务编辑器的「数据模型」里为表建立连接，再重新运行任务。'));
  }

  // 主表字段
  const mainCount = el('span', { class: 'we-count' });
  const mainGrid = el('div', { class: 'we-fields' });
  function updateCounts() {
    const n = [...mainSel.values()].filter(Boolean).length;
    mainCount.textContent = `已选 ${n} / ${mainCols.length}`;
    const chosenTables = targets.filter((t) => t.checked && [...t.fields.values()].some((f) => f.checked)).length;
    boardCount.textContent = `已选 ${chosenTables} 张子表`;
  }
  for (const c of mainCols) {
    const cb = el('input', { type: 'checkbox', checked: mainSel.get(c.key) });
    cb.addEventListener('change', () => { mainSel.set(c.key, cb.checked); updateCounts(); });
    mainGrid.appendChild(el('label', { class: 'we-fchip' + (mainSel.get(c.key) ? ' on' : ''), title: c.key },
      cb, el('span', { class: 'we-fname' }, c.name || c.key), el('span', { class: 'we-fkey mono' }, c.key)));
  }
  root.appendChild(el('div', { class: 'we-section' },
    el('div', { class: 'we-sec-head' }, ic('table', 'we-sec-ic'), el('span', { class: 'we-sec-title' }, (opts.main && opts.main.name) || '主表', ' · 字段'), mainCount),
    mainGrid,
  ));

  // 子表
  const boardCount = el('span', { class: 'we-count' });
  const targetsHost = el('div', { class: 'we-targets' });
  for (const t of targets) {
    const headCb = el('input', { type: 'checkbox', checked: t.checked });
    const sec = el('div', { class: 'we-section we-target' });
    const pathIds = [];
    for (const st of (t.path || [])) { if (!pathIds.length) pathIds.push(st.from_table); pathIds.push(st.to_table); }
    const pathTxt = pathIds.map(nameOf).join(' → ');
    headCb.addEventListener('change', () => {
      t.checked = headCb.checked;
      for (const f of t.fields.values()) f.checked = t.checked;
      sec.querySelectorAll('.we-ffield input[type="checkbox"]').forEach((x) => { x.checked = t.checked; });
      updateCounts();
    });
    const grid = el('div', { class: 'we-fields we-fields-rows' });
    for (const c of t.columns) {
      const st = t.fields.get(c.key);
      const cb = el('input', { type: 'checkbox', checked: st.checked });
      cb.addEventListener('change', () => {
        st.checked = cb.checked;
        if (cb.checked) { t.checked = true; headCb.checked = true; }
        updateCounts();
      });
      const aggSel = el('select', { class: 'select we-agg', 'aria-label': '聚合方式' });
      for (const a of aggLabels) aggSel.appendChild(el('option', { value: a.value }, a.label));
      aggSel.value = st.agg;
      aggSel.addEventListener('change', () => { st.agg = aggSel.value; });
      grid.appendChild(el('div', { class: 'we-ffield', title: c.key + ' · 原提取表 ' + (c.source || '') },
        el('label', { class: 'we-ff-label' }, cb, el('span', { class: 'we-fname' }, c.name || c.key), el('span', { class: 'we-fkey mono' }, c.key)),
        aggSel));
    }
    sec.appendChild(el('div', { class: 'we-sec-head' },
      headCb,
      ic(t.kind === 'custom' ? 'layers' : 'pages', 'we-sec-ic'),
      el('span', { class: 'we-sec-title' }, t.name),
      el('span', { class: 'we-path mono', title: '连接路径' }, pathTxt || nameOf('main')),
    ));
    sec.appendChild(grid);
    targetsHost.appendChild(sec);
  }
  root.appendChild(el('div', { class: 'we-subhead' },
    el('span', { class: 'we-sec-title' }, '参与的子表与字段'),
    el('span', { class: 'we-subhint' }, '未建立连接的表不会出现在这里；连接路径按 1:N 关系逐级 JOIN'),
    boardCount,
  ));
  root.appendChild(targetsHost);

  setMode(mode);
  updateCounts();

  return openModal('宽表导出', root, [
    { label: '取消' },
    {
      label: '导出宽表', class: 'primary', onClick: async (close) => {
        if (!opts.valid) { toast('关系校验未通过（1 端字段不唯一），宽表导出已禁用', 'err', 4200); return; }
        const payload = {
          mode: curMode,
          fmt,
          main_fields: mainCols.filter((c) => mainSel.get(c.key)).map((c) => c.key),
          targets: targets.filter((t) => t.checked).map((t) => ({
            table: t.id,
            fields: t.columns.filter((c) => t.fields.get(c.key).checked).map((c) => ({ key: c.key, agg: t.fields.get(c.key).agg })),
          })).filter((tg) => tg.fields.length),
        };
        if (!payload.main_fields.length && !payload.targets.length) { toast('请至少勾选一个字段', 'err'); return; }
        try {
          await downloadWide(run.id, payload);
          toast('宽表已导出', 'ok');
          close();
          if (onExported) onExported();
        } catch (e) { toast(e.message, 'err', 5000); }
      },
    },
  ], { wide: true });
}

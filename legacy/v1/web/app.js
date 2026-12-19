/* 网店数据采集器 · 前端（原生 JS，无构建） */
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));
const main = $('#main');

const state = {
  view: 'tasks',
  tasks: [],
  templates: [],
  runs: [],
  runId: null,
  logsLastId: 0,
  pickerTimer: null,
  runTimer: null,
};

const PLATFORM_LABELS = { xiaomi: '小米商城', jd: '京东', taobao: '淘宝/天猫', pdd: '拼多多' };
const STATUS_LABELS = { queued: '排队中', running: '运行中', success: '成功', failed: '失败', stopped: '已停止' };

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), ms);
}
async function api(path, opts = {}) {
  const res = await fetch('/api' + path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text.slice(0, 300) || res.statusText);
  }
  return res.json();
}

/* ---------------- 顶部统计 ---------------- */
async function refreshTopStats() {
  try {
    const s = await api('/stats');
    $('#topStats').innerHTML =
      `<span>任务 <b>${s.tasks}</b></span><span>运行 <b>${s.runs}</b></span>` +
      `<span>商品 <b>${s.products}</b></span><span>评论 <b>${s.comments}</b></span>`;
  } catch (e) { /* 忽略 */ }
}

/* ---------------- 路由 ---------------- */
function parseHash() {
  const h = (location.hash || '#/tasks').replace(/^#\//, '');
  const [view, arg] = h.split('/');
  return { view: view || 'tasks', arg: arg || null };
}

function setNav(view) {
  $$('#nav .nav-item').forEach((a) => a.classList.toggle('active', a.dataset.view === view || (view === 'run' && a.dataset.view === 'runs')));
}

async function render() {
  const { view, arg } = parseHash();
  if (state.pickerTimer) { clearInterval(state.pickerTimer); state.pickerTimer = null; }
  if (state.runTimer) { clearTimeout(state.runTimer); state.runTimer = null; }
  setNav(view);
  try {
    if (view === 'tasks') await renderTasks();
    else if (view === 'templates') await renderTemplates();
    else if (view === 'runs') await renderRuns();
    else if (view === 'run') await renderRunDetail(Number(arg));
    else if (view === 'data') await renderData();
    else if (view === 'picker') await renderPicker();
    else { location.hash = '#/tasks'; }
  } catch (e) {
    main.innerHTML = `<div class="card"><div class="card-title">出错了</div><div class="muted">${esc(e.message)}</div></div>`;
  }
  refreshTopStats();
}

/* ---------------- 任务列表 ---------------- */
async function renderTasks() {
  state.tasks = await api('/tasks');
  main.innerHTML = `
    <div class="page-head">
      <div><h1>任务</h1><div class="sub">采集任务列表 · 点「运行」立即采集，点「编辑」修改配置</div></div>
      <div class="row"><button class="primary" id="btnNewTask">＋ 新建任务</button></div>
    </div>
    <div class="card">
      <table>
        <thead><tr>
          <th>ID</th><th>名称</th><th>平台</th><th>类型</th><th>更新时间</th><th>操作</th>
        </tr></thead>
        <tbody>
          ${state.tasks.length ? state.tasks.map((t) => `
            <tr>
              <td>${t.id}</td>
              <td><b>${esc(t.name)}</b><div class="thin">${esc(t.config.keyword || '')}${t.config.max_products ? ' · 最多 ' + t.config.max_products + ' 个' : ''}</div></td>
              <td>${esc(PLATFORM_LABELS[t.platform] || t.platform)}</td>
              <td>${t.type === 'template' ? '模板' : '自定义'}</td>
              <td>${esc(t.updated_at || '')}</td>
              <td class="row">
                <button class="small primary" data-run="${t.id}">▶ 运行</button>
                <button class="small" data-edit="${t.id}">✎ 编辑</button>
                <button class="small danger" data-del="${t.id}">🗑 删除</button>
              </td>
            </tr>`).join('') : `<tr><td colspan="6"><div class="empty">还没有任务。点右上角「新建任务」，或去「模板」一键创建。</div></td></tr>`}
        </tbody>
      </table>
    </div>`;
  $('#btnNewTask').onclick = () => showTaskEditor(null);
  $$('[data-run]', main).forEach((b) => (b.onclick = async () => {
    try {
      const run = await api(`/tasks/${b.dataset.run}/run`, { method: 'POST' });
      location.hash = `#/run/${run.id}`;
    } catch (e) { toast('启动失败：' + e.message); }
  }));
  $$('[data-edit]', main).forEach((b) => (b.onclick = () => {
    const t = state.tasks.find((x) => String(x.id) === b.dataset.edit);
    showTaskEditor(t);
  }));
  $$('[data-del]', main).forEach((b) => (b.onclick = async () => {
    if (!confirm('确定删除这个任务？(已采集的数据会保留)')) return;
    try { await api(`/tasks/${b.dataset.del}`, { method: 'DELETE' }); toast('已删除'); render(); } catch (e) { toast(e.message); }
  }));
}

/* ---------------- 任务编辑器（表单式） ---------------- */
function defaultConfig() {
  return { keyword: '手机', max_products: 20, page_size: 20, delay: 0.8, timeout: 20, retries: 2, fetch_sku: true, fetch_params: true, fetch_comments: true, max_comments: 0, comment_delay: 0.3 };
}

function showTaskEditor(task) {
  const cfg = Object.assign(defaultConfig(), task ? task.config : {});
  const isEdit = !!task;
  const steps = (task && task.config.steps) || [
    { type: 'open', title: '打开搜索页', url: 'https://www.mi.com/shop/search?keyword=' + (cfg.keyword || '手机') },
    { type: 'loop', title: '翻页循环', loop_type: 'url_list' },
    { type: 'extract', title: '提取列表字段', fields: ['product_id', 'name', 'price', 'market_price'] },
    { type: 'loop', title: '逐个商品循环', loop_type: 'item_list' },
    { type: 'extract', title: '调用商品详情接口', fields: ['skus', 'params'] },
  ];
  main.innerHTML = `
    <div class="page-head">
      <div><h1>${isEdit ? '编辑任务' : '新建任务'}</h1><div class="sub">表单式配置（八爪鱼工作模式）</div></div>
      <div class="row"><button id="btnCancel">取消</button><button class="primary" id="btnSave">保存</button></div>
    </div>
    <div class="card">
      <div class="card-title">基本信息</div>
      <div class="form-grid">
        <label class="field">任务名称<input type="text" id="fName" value="${esc(task ? task.name : '小米商城-手机')}" /></label>
        <label class="field">平台<select id="fPlatform">
          ${Object.entries(PLATFORM_LABELS).map(([k, v]) => `<option value="${k}" ${task && task.platform === k ? 'selected' : ''}>${v}</option>`).join('')}
        </select></label>
        <label class="field">任务类型<select id="fType">
          <option value="custom" ${!task || task.type === 'custom' ? 'selected' : ''}>自定义</option>
          <option value="template" ${task && task.type === 'template' ? 'selected' : ''}>模板</option>
        </select></label>
      </div>
    </div>
    <div class="card">
      <div class="card-title">采集参数</div>
      <div class="form-grid">
        <label class="field">搜索关键词<input type="text" id="fKeyword" value="${esc(cfg.keyword)}" /></label>
        <label class="field">最多商品数<input type="number" id="fMax" min="1" max="500" value="${esc(cfg.max_products)}" /></label>
        <label class="field">每页数量<input type="number" id="fPageSize" min="1" max="50" value="${esc(cfg.page_size)}" /></label>
        <label class="field">请求间隔（秒）<input type="number" id="fDelay" step="0.1" min="0" value="${esc(cfg.delay)}" /></label>
        <label class="field">超时（秒）<input type="number" id="fTimeout" min="5" value="${esc(cfg.timeout)}" /></label>
        <label class="field">重试次数<input type="number" id="fRetries" min="1" value="${esc(cfg.retries)}" /></label>
        <label class="field">每商品最多评论（0=全部）<input type="number" id="fMaxComments" min="0" value="${esc(cfg.max_comments ?? 0)}" /></label>
        <label class="field">评论翻页间隔（秒）<input type="number" id="fCommentDelay" step="0.1" min="0" value="${esc(cfg.comment_delay ?? 0.3)}" /></label>
      </div>
      <div class="row mt12">
        <label class="check"><input type="checkbox" id="fSku" ${cfg.fetch_sku ? 'checked' : ''} /> 抓取款式（SKU）与各自价格</label>
        <label class="check"><input type="checkbox" id="fParams" ${cfg.fetch_params ? 'checked' : ''} /> 抓取详细规格参数（用浏览器渲染参数页，每商品约 3~6 秒）</label>
        <label class="check"><input type="checkbox" id="fComments" ${cfg.fetch_comments ? 'checked' : ''} /> 抓取评论（全部分页，每页 20，量大时耗时较长）</label>
      </div>
    </div>
    <div class="card">
      <div class="card-title">采集步骤（八爪鱼式流程，当前为表单式只读预览）</div>
      <ol class="muted" style="padding-left: 18px; line-height: 1.9">
        ${steps.map((s) => `<li><b>${esc(s.title || s.type)}</b>${s.url ? ' · ' + esc(s.url) : ''}${s.fields ? ' · 字段: ' + esc(s.fields.join(', ')) : ''}</li>`).join('')}
      </ol>
      <div class="muted mt8">第一版按步骤顺序执行；节点式自由连线编辑器在未来版本提供。</div>
    </div>`;

  $('#btnCancel').onclick = () => { location.hash = '#/tasks'; };
  $('#btnSave').onclick = async () => {
    const payload = {
      name: $('#fName').value.trim() || '未命名任务',
      platform: $('#fPlatform').value,
      type: $('#fType').value,
      config: {
        keyword: $('#fKeyword').value.trim() || '手机',
        max_products: Number($('#fMax').value) || 20,
        page_size: Number($('#fPageSize').value) || 20,
        delay: Number($('#fDelay').value) || 0.8,
        timeout: Number($('#fTimeout').value) || 20,
        retries: Number($('#fRetries').value) || 2,
        fetch_sku: $('#fSku').checked,
        fetch_params: $('#fParams').checked,
        fetch_comments: $('#fComments').checked,
        max_comments: Number($('#fMaxComments').value) || 0,
        comment_delay: Number($('#fCommentDelay').value) || 0,
        steps,
      },
    };
    try {
      if (isEdit) await api(`/tasks/${task.id}`, { method: 'PUT', body: JSON.stringify(payload) });
      else await api('/tasks', { method: 'POST', body: JSON.stringify(payload) });
      toast('已保存');
      location.hash = '#/tasks';
      render();
    } catch (e) { toast('保存失败：' + e.message); }
  };
}

/* ---------------- 模板 ---------------- */
async function renderTemplates() {
  state.templates = await api('/templates');
  main.innerHTML = `
    <div class="page-head"><div><h1>模板</h1><div class="sub">开箱即用的平台模板（小米商城可用；其余平台为占位）</div></div></div>
    <div class="tpl-grid">
      ${state.templates.map((t) => `
        <div class="tpl-card ${t.available ? '' : 'unavailable'}">
          <div class="name">${esc(t.name)}</div>
          <div class="desc">${esc(t.desc || '')}</div>
          <div class="row">
            <span class="badge ${t.available ? 'success' : 'warn'}">${t.available ? '可用' : '待适配'}</span>
            <button class="small primary" data-tpl="${t.key}" ${t.available ? '' : 'disabled'}>使用模板</button>
          </div>
        </div>`).join('')}
    </div>`;
  $$('[data-tpl]', main).forEach((b) => (b.onclick = async () => {
    try {
      const task = await api(`/tasks/from-template/${b.dataset.tpl}`, { method: 'POST' });
      toast('已从模板创建任务：' + task.name);
      location.hash = '#/tasks';
      render();
    } catch (e) { toast(e.message); }
  }));
}

/* ---------------- 运行记录 ---------------- */
async function renderRuns() {
  state.runs = await api('/runs');
  main.innerHTML = `
    <div class="page-head"><div><h1>运行记录</h1><div class="sub">每次运行的进度、日志与结果</div></div></div>
    <div class="card">
      <table>
        <thead><tr><th>ID</th><th>任务</th><th>平台</th><th>状态</th><th>开始时间</th><th>商品/评论</th><th>操作</th></tr></thead>
        <tbody>
          ${state.runs.length ? state.runs.map((r) => `
            <tr>
              <td>${r.id}</td>
              <td>${esc(r.task_name || '-')}</td>
              <td>${esc(PLATFORM_LABELS[r.platform] || r.platform || '')}</td>
              <td><span class="badge ${esc(r.status)}">${esc(STATUS_LABELS[r.status] || r.status)}</span></td>
              <td>${esc(r.started_at || '')}</td>
              <td>${(r.stats && r.stats.products) || 0} / ${(r.stats && r.stats.comments) || 0}</td>
              <td><button class="small" data-open="${r.id}">查看</button></td>
            </tr>`).join('') : `<tr><td colspan="7"><div class="empty">还没有运行记录。去「任务」里点「运行」。</div></td></tr>`}
        </tbody>
      </table>
    </div>`;
  $$('[data-open]', main).forEach((b) => (b.onclick = () => { location.hash = `#/run/${b.dataset.open}`; }));
}

/* ---------------- 运行详情 ---------------- */
async function renderRunDetail(runId) {
  state.runId = runId;
  state.logsLastId = 0;
  const run = await api(`/runs/${runId}`);
  const logs = await api(`/runs/${runId}/logs?after_id=0`);
  if (logs.length) state.logsLastId = logs[logs.length - 1].id;
  const items = await api(`/runs/${runId}/items`);
  paintRunDetail(run, logs, items);

  if (run.status === 'queued' || run.status === 'running') {
    scheduleRunRefresh(runId);
  }
}

function paintRunDetail(run, logs, items) {
  const stats = run.stats || {};
  const total = stats.total || 0;
  const done = stats.products || 0;
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const running = run.status === 'queued' || run.status === 'running';
  const logHtml = logs.map((l) =>
    `<div class="log-line"><span class="ts">${esc(l.ts)}</span> <span class="lv-${esc(l.level)}">[${esc(l.level)}]</span> ${esc(l.message)}</div>`
  ).join('');

  const productsHtml = items.products.length ? items.products.map((p) => {
    const skus = p.skus || [];
    const skuText = skus.slice(0, 4).map((s) => `${s.name || s.sku_id} ¥${s.price || '-'}`).join('；');
    return `<tr>
      <td>${esc(p.product_id)}</td>
      <td><b>${esc(p.name)}</b><div class="thin">${esc(p.desc || '')}</div></td>
      <td>¥${esc(p.price)}</td>
      <td>¥${esc(p.market_price)}</td>
      <td>${skus.length} 款<div class="thin">${esc(skuText)}</div></td>
      <td><a href="${esc(p.url)}" target="_blank" rel="noreferrer">打开</a></td>
    </tr>`;
  }).join('') : `<tr><td colspan="6"><div class="empty">暂无商品数据</div></td></tr>`;

  const commentsHtml = items.comments.length ? items.comments.map((c) =>
    `<tr><td>${esc(c.product_id)}</td><td>${esc(c.user)}</td><td>${esc(c.content)}</td><td>${esc(c.rating)}</td><td>${esc(c.time)}</td></tr>`
  ).join('') : `<tr><td colspan="5"><div class="empty">暂无评论数据（小米商城评论接口暂未定位）</div></td></tr>`;

  main.innerHTML = `
    <div class="page-head">
      <div><h1>运行 #${run.id}</h1>
        <div class="sub">状态 <span class="badge ${esc(run.status)}">${esc(STATUS_LABELS[run.status] || run.status)}</span>
        · 开始 ${esc(run.started_at || '-')} · 结束 ${esc(run.finished_at || '-')}
        ${run.error ? ' · <span style="color:#b91c1c">' + esc(run.error) + '</span>' : ''}</div>
      </div>
      <div class="row">
        ${running ? '<button class="orange" id="btnStop">■ 停止</button>' : ''}
        <a class="btn" href="/api/runs/${run.id}/export?fmt=csv">导出 CSV</a>
        <a class="btn" href="/api/runs/${run.id}/export?fmt=xlsx">导出 Excel</a>
        <a class="btn" href="/api/runs/${run.id}/export?fmt=json">导出 JSON</a>
        <button id="btnBack">返回</button>
      </div>
    </div>
    <div class="card">
      <div class="row" style="justify-content:space-between">
        <div><b>${done}</b> 个商品 / 共 <b>${total || '?'}</b> 个目标 · <b>${stats.comments || 0}</b> 条评论 · 失败 <b>${stats.failed || 0}</b> 次</div>
        <div class="muted">${pct}%</div>
      </div>
      <div class="progress-bar mt8"><div style="width:${pct}%"></div></div>
    </div>
    <div class="card">
      <div class="card-title">运行日志</div>
      <div class="log-box" id="logBox">${logHtml || '<div class="muted">暂无日志</div>'}</div>
    </div>
    <div class="card">
      <div class="card-title">商品数据（${items.products.length}）</div>
      <table>
        <thead><tr><th>商品ID</th><th>名称</th><th>价格</th><th>原价</th><th>款式(SKU)</th><th>链接</th></tr></thead>
        <tbody>${productsHtml}</tbody>
      </table>
    </div>
    <div class="card">
      <div class="card-title">评论数据（${items.comments.length}）</div>
      <table>
        <thead><tr><th>商品ID</th><th>用户</th><th>内容</th><th>评分</th><th>时间</th></tr></thead>
        <tbody>${commentsHtml}</tbody>
      </table>
    </div>`;

  const logBox = $('#logBox');
  if (logBox) logBox.scrollTop = logBox.scrollHeight;
  const btnStop = $('#btnStop');
  if (btnStop) btnStop.onclick = async () => {
    try { await api(`/runs/${run.id}/stop`, { method: 'POST' }); toast('已发送停止信号'); } catch (e) { toast(e.message); }
  };
  $('#btnBack').onclick = () => { location.hash = '#/runs'; };
}

function scheduleRunRefresh(runId) {
  state.runTimer = setTimeout(async () => {
    if (String(state.runId) !== String(runId)) return;
    try {
      const run = await api(`/runs/${runId}`);
      const newLogs = await api(`/runs/${runId}/logs?after_id=${state.logsLastId}`);
      const items = await api(`/runs/${runId}/items`);
      const box = $('#logBox');
      if (newLogs.length && box) {
        box.insertAdjacentHTML('beforeend', newLogs.map((l) =>
          `<div class="log-line"><span class="ts">${esc(l.ts)}</span> <span class="lv-${esc(l.level)}">[${esc(l.level)}]</span> ${esc(l.message)}</div>`
        ).join(''));
        box.scrollTop = box.scrollHeight;
        state.logsLastId = newLogs[newLogs.length - 1].id;
      }
      // 数据变了就重绘（保留日志由 logs 重建）
      const allLogs = await api(`/runs/${runId}/logs?after_id=0`);
      paintRunDetail(run, allLogs, items);
      if (run.status === 'queued' || run.status === 'running') scheduleRunRefresh(runId);
      else toast('运行结束：' + (STATUS_LABELS[run.status] || run.status));
    } catch (e) { /* 忽略，下次再刷 */ }
  }, 1500);
}

/* ---------------- 数据视图 ---------------- */
async function renderData() {
  const runs = await api('/runs');
  const selected = runs.length ? runs[0].id : null;
  main.innerHTML = `
    <div class="page-head"><div><h1>数据</h1><div class="sub">按运行记录查看采集结果</div></div></div>
    <div class="card">
      <div class="row">
        <label class="field">运行记录
          <select id="dRun">
            ${runs.map((r) => `<option value="${r.id}" ${r.id === selected ? 'selected' : ''}>#${r.id} · ${esc(r.task_name || '')} · ${esc(STATUS_LABELS[r.status] || r.status)}</option>`).join('')}
          </select>
        </label>
        <div id="dExport" class="row"></div>
      </div>
    </div>
    <div id="dTable"></div>`;

  async function load(runId) {
    if (!runId) { $('#dTable').innerHTML = '<div class="card"><div class="empty">还没有运行记录</div></div>'; return; }
    const items = await api(`/runs/${runId}/items`);
    $('#dExport').innerHTML = `
      <a class="btn" href="/api/runs/${runId}/export?fmt=csv">导出 CSV</a>
      <a class="btn" href="/api/runs/${runId}/export?fmt=xlsx">导出 Excel</a>
      <a class="btn" href="/api/runs/${runId}/export?fmt=json">导出 JSON</a>`;
    $('#dTable').innerHTML = `
      <div class="card">
        <div class="card-title">商品数据（${items.products.length}）</div>
        <table>
          <thead><tr><th>商品ID</th><th>名称</th><th>价格</th><th>原价</th><th>款式</th><th>参数</th><th>链接</th></tr></thead>
          <tbody>
            ${items.products.length ? items.products.map((p) => `
              <tr>
                <td>${esc(p.product_id)}</td>
                <td><b>${esc(p.name)}</b></td>
                <td>¥${esc(p.price)}</td>
                <td>¥${esc(p.market_price)}</td>
                <td>${(p.skus || []).map((s) => `${esc(s.name)} ¥${esc(s.price)}`).join('<br>') || '-'}</td>
                <td class="thin">${esc(JSON.stringify(p.params || {}).slice(0, 160))}</td>
                <td><a href="${esc(p.url)}" target="_blank" rel="noreferrer">打开</a></td>
              </tr>`).join('') : '<tr><td colspan="7"><div class="empty">暂无数据</div></td></tr>'}
          </tbody>
        </table>
      </div>
      <div class="card">
        <div class="card-title">评论数据（${items.comments.length}）</div>
        <table>
          <thead><tr><th>商品ID</th><th>用户</th><th>内容</th><th>评分</th><th>时间</th></tr></thead>
          <tbody>${items.comments.length ? items.comments.map((c) => `<tr><td>${esc(c.product_id)}</td><td>${esc(c.user)}</td><td>${esc(c.content)}</td><td>${esc(c.rating)}</td><td>${esc(c.time)}</td></tr>`).join('') : '<tr><td colspan="5"><div class="empty">暂无评论数据</div></td></tr>'}</tbody>
        </table>
      </div>`;
  }

  if (selected) {
    const sel = $('#dRun');
    sel.onchange = () => load(sel.value);
    await load(selected);
  } else {
    $('#dTable').innerHTML = '<div class="card"><div class="empty">还没有运行记录</div></div>';
  }
}

/* ---------------- 选点工具 ---------------- */
async function renderPicker() {
  main.innerHTML = `
    <div class="page-head"><div><h1>选点工具</h1><div class="sub">弹出一个真实浏览器窗口：鼠标悬停高亮，点一下元素，自动回传 CSS/XPath 选择器</div></div></div>
    <div class="card">
      <div class="form-grid">
        <label class="field">目标页面 URL<input type="text" id="pUrl" value="https://www.mi.com/shop/search?keyword=手机" /></label>
        <label class="field">打开后等待（毫秒）<input type="number" id="pWait" value="1500" min="0" /></label>
        <label class="field">最长等待（秒）<input type="number" id="pTimeout" value="300" min="5" /></label>
        <label class="field">浏览器<select id="pBrowser">
          <option value="auto">自动（Chrome→Edge→自带）</option>
          <option value="chrome">系统 Chrome</option>
          <option value="edge">系统 Edge</option>
          <option value="chromium">自带内核</option>
        </select></label>
      </div>
      <div class="row mt12">
        <button class="primary" id="pStart">打开浏览器并开始选点</button>
        <button id="pStop" disabled>停止</button>
        <span class="muted" id="pStatus">空闲</span>
      </div>
    </div>
    <div class="card">
      <div class="card-title">选点结果</div>
      <div id="pResult" class="muted">未开始</div>
    </div>`;

  const statusEl = $('#pStatus');
  const resultEl = $('#pResult');
  const stopBtn = $('#pStop');

  async function poll() {
    try {
      const st = await api('/picker/status');
      statusEl.textContent = st.status === 'idle' ? '空闲' : st.status === 'starting' ? '启动浏览器中…' : st.status === 'running' ? '等待你点击元素…' : st.status === 'done' ? '选点完成' : st.status === 'timeout' ? '超时' : st.status === 'cancelled' ? '已取消' : '出错：' + (st.error || '');
      if (st.status === 'running') stopBtn.disabled = false;
      if (st.result) {
        stopBtn.disabled = true;
        const r = st.result;
        resultEl.innerHTML = `
          <div class="row"><span class="badge success">已选到</span></div>
          <div class="mt8"><b>文本：</b>${esc(r.text || '')}</div>
          <div class="mt8"><b>标签：</b>${esc(r.tag || '')}</div>
          <div class="mt8"><b>CSS 选择器：</b></div>
          <pre class="result">${esc(r.css || '')}</pre>
          <div class="mt8"><b>XPath：</b></div>
          <pre class="result">${esc(r.xpath || '')}</pre>
          <button class="small mt8" id="pCopyCss">复制 CSS</button>`;
        const btn = $('#pCopyCss');
        if (btn) btn.onclick = () => navigator.clipboard?.writeText(r.css || '').then(() => toast('已复制'));
      }
      if (st.status === 'error') { stopBtn.disabled = true; resultEl.innerHTML = `<span style="color:#b91c1c">${esc(st.error || '')}</span>`; }
      if (st.status === 'timeout' || st.status === 'cancelled') { stopBtn.disabled = true; }
    } catch (e) { /* 忽略 */ }
  }

  state.pickerTimer = setInterval(poll, 1000);
  poll();

  $('#pStart').onclick = async () => {
    try {
      await api('/picker/start', { method: 'POST', body: JSON.stringify({ url: $('#pUrl').value.trim(), wait_ms: Number($('#pWait').value) || 0, timeout_s: Number($('#pTimeout').value) || 300, browser: $('#pBrowser').value }) });
      toast('已启动，请看弹出的浏览器窗口');
      resultEl.textContent = '等待选点…';
    } catch (e) { toast('启动失败：' + e.message); }
  };
  stopBtn.onclick = async () => { try { await api('/picker/stop', { method: 'POST' }); toast('已停止'); } catch (e) { toast(e.message); } };
}

/* ---------------- 启动 ---------------- */
window.addEventListener('hashchange', render);
render();

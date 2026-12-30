// 任务列表页：文件夹 / 标签 / 搜索 / 最近运行状态筛选 / 一键重跑
import { api, el, ic, toast, openModal, fmtTime, statusLabel, statusClass } from '../lib/ui.js?v=20261230d';

export const fullscreen = false;

const EMPTY_ART = `
<svg viewBox="0 0 168 104" width="168" height="104" fill="none" aria-hidden="true">
  <path d="M38 22v60" stroke="#C9D3C7" stroke-width="1.6" stroke-dasharray="3 5" stroke-linecap="round"/>
  <circle cx="38" cy="22" r="6.5" fill="#E7EFE9" stroke="#1B4D3E" stroke-width="1.5"/>
  <circle cx="38" cy="52" r="6.5" fill="#F6EDDB" stroke="#B8873A" stroke-width="1.5"/>
  <circle cx="38" cy="82" r="6.5" fill="#FAE8E1" stroke="#C4522F" stroke-width="1.5"/>
  <rect x="60" y="11" width="86" height="22" rx="7" fill="#FFFFFF" stroke="#DCE2D8" stroke-width="1.4"/>
  <rect x="60" y="41" width="86" height="22" rx="7" fill="#FFFFFF" stroke="#DCE2D8" stroke-width="1.4"/>
  <rect x="60" y="71" width="86" height="22" rx="7" fill="#FFFFFF" stroke="#DCE2D8" stroke-width="1.4"/>
  <rect x="70" y="19" width="34" height="6" rx="3" fill="#DCE2D8"/>
  <rect x="70" y="49" width="46" height="6" rx="3" fill="#DCE2D8"/>
  <rect x="70" y="79" width="28" height="6" rx="3" fill="#F0C9BD"/>
</svg>`;

function parseTags(text) {
  const out = [];
  for (const x of String(text || '').split(/[,，;；\s]+/)) {
    const v = x.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 20);
}

export async function render(app) {
  const wrap = el('div', { class: 'page' });
  app.appendChild(wrap);
  let allTasks = [];
  const filters = { q: '', status: '', folder: '' };
  await load();
  return { destroy() {} };

  function taskStatusGroup(t) {
    if (!t.last_run_id) return 'never';
    const s = t.last_run_status || '';
    if (s === 'queued' || s === 'running') return 'running';
    return s || 'never';
  }

  function filteredTasks() {
    const q = filters.q.trim().toLowerCase();
    return allTasks.filter((t) => {
      if (filters.status) {
        const g = taskStatusGroup(t);
        if (filters.status === 'running' ? g !== 'running' : g !== filters.status) return false;
      }
      if (filters.folder) {
        if (filters.folder === '__none__') { if (t.folder) return false; }
        else if ((t.folder || '') !== filters.folder) return false;
      }
      if (q) {
        const hay = [t.name, t.description, t.folder, ...(t.tags || []), '#' + t.id].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  async function load() {
    wrap.innerHTML = '';
    try { allTasks = await api('GET', '/api/tasks'); } catch (e) { toast(e.message, 'err'); allTasks = []; }
    const folders = Array.from(new Set(allTasks.map((t) => t.folder || '').filter(Boolean))).sort();
    const tagSet = new Set();
    allTasks.forEach((t) => (t.tags || []).forEach((x) => tagSet.add(x)));

    const head = el('div', { class: 'page-head' },
      el('div', null,
        el('h1', { class: 'page-title' }, '任务'),
        el('div', { class: 'page-sub' }, '创建任务后在可视化流程编辑器里配置步骤、选点与自动识别，再运行并导出数据')),
      el('div', { class: 'row' },
        el('a', { class: 'btn', href: '#/templates' }, ic('layers'), '从模板创建'),
        el('button', { class: 'btn primary', onclick: openCreate }, ic('plus'), '新建任务'),
      ),
    );
    wrap.appendChild(head);

    if (!allTasks.length) {
      wrap.appendChild(el('div', { class: 'card empty-state' },
        el('div', { class: 'empty-art', html: EMPTY_ART }),
        el('div', { class: 'empty-title' }, '还没有任务'),
        el('div', { class: 'empty-desc' }, '从模板开始最快：Books to Scrape 示例覆盖了完整流程；小米 / 京东 / 淘宝 / 拼多多 提供了骨架。'),
        el('div', { class: 'empty-steps' },
          el('span', null, '① 新建任务 / 选模板'), el('span', { class: 'es-arrow' }, '→'),
          el('span', null, '② 点选页面元素搭流程'), el('span', { class: 'es-arrow' }, '→'),
          el('span', null, '③ 运行并导出数据'),
        ),
        el('div', { class: 'row', style: { justifyContent: 'center', marginTop: '14px' } },
          el('a', { class: 'btn', href: '#/templates' }, ic('layers'), '浏览模板'),
          el('button', { class: 'btn primary', onclick: openCreate }, ic('plus'), '新建任务'),
        ),
      ));
      return;
    }

    const ledger = el('div', { class: 'ledger' });
    wrap.appendChild(ledger);

    // 工具条：搜索 / 状态筛选 / 文件夹筛选
    const searchIn = el('input', { class: 'input task-search', type: 'search', placeholder: '搜索任务名称、描述、文件夹、标签…', value: filters.q, 'aria-label': '搜索任务' });
    const statusSel = el('select', { class: 'select task-filter', 'aria-label': '按最近运行状态筛选' });
    for (const [v, label] of [['', '全部状态'], ['success', '成功'], ['failed', '失败'], ['running', '运行中'], ['stopped', '已停止'], ['never', '未运行']]) {
      statusSel.appendChild(el('option', { value: v }, label));
    }
    statusSel.value = filters.status;
    const folderSel = el('select', { class: 'select task-filter', 'aria-label': '按文件夹筛选' });
    folderSel.appendChild(el('option', { value: '' }, '全部文件夹'));
    for (const f of folders) folderSel.appendChild(el('option', { value: f }, f));
    folderSel.appendChild(el('option', { value: '__none__' }, '未分组'));
    if (filters.folder && !Array.from(folderSel.options).some((o) => o.value === filters.folder)) filters.folder = '';
    folderSel.value = filters.folder;
    const btnClearFilters = el('button', {
      class: 'btn small ghost hidden', type: 'button',
      onclick: () => {
        filters.q = ''; filters.status = ''; filters.folder = '';
        searchIn.value = ''; statusSel.value = ''; folderSel.value = '';
        renderRows();
      },
    }, ic('x'), '清空筛选');
    const tools = el('div', { class: 'task-tools' },
      el('span', { class: 'task-search-wrap' }, ic('search', 'ts-ic'), searchIn),
      statusSel, folderSel, btnClearFilters,
      el('span', { class: 'task-tags-hint muted small' }, tagSet.size ? ('共 ' + tagSet.size + ' 个标签') : ''),
    );
    wrap.appendChild(tools);

    const tbody = el('tbody');
    const tableCard = el('div', { class: 'card table-card' }, el('table', { class: 'table' },
      el('thead', null, el('tr', null,
        el('th', null, '任务'),
        el('th', { class: 'num-col' }, '步骤'),
        el('th', null, '最近运行'),
        el('th', null, '最近时间'),
        el('th', { class: 'num-col' }, '累计行数'),
        el('th', null, '操作'),
      )),
      tbody));
    wrap.appendChild(tableCard);

    searchIn.addEventListener('input', () => { filters.q = searchIn.value; renderRows(); });
    statusSel.addEventListener('change', () => { filters.status = statusSel.value; renderRows(); });
    folderSel.addEventListener('change', () => { filters.folder = folderSel.value; renderRows(); });
    renderRows();

    function renderRows() {
      const list = filteredTasks();
      const activeFilters = !!(filters.q.trim() || filters.status || filters.folder);
      btnClearFilters.classList.toggle('hidden', !activeFilters);
      const totalRows = list.reduce((n, t) => n + (t.total_rows || 0), 0);
      const ledParts = [
        el('span', null, el('b', null, String(activeFilters ? list.length + ' / ' + allTasks.length : allTasks.length)), activeFilters ? ' 个匹配任务' : ' 个任务'),
        el('span', { class: 'sep' }),
        el('span', null, el('b', null, String(totalRows)), ' 行已采集'),
      ];
      if (folders.length) {
        ledParts.push(el('span', { class: 'sep' }), el('span', null, el('b', null, String(folders.length)), ' 个文件夹'));
      }
      ledger.innerHTML = '';
      ledger.append(...ledParts);
      tbody.innerHTML = '';
      if (!list.length) {
        tbody.appendChild(el('tr', null, el('td', { colspan: '6' },
          el('div', { class: 'task-no-match' },
            el('div', null, '没有符合筛选条件的任务'),
            el('button', {
              class: 'btn small', type: 'button',
              onclick: () => {
                filters.q = ''; filters.status = ''; filters.folder = '';
                searchIn.value = ''; statusSel.value = ''; folderSel.value = '';
                renderRows();
              },
            }, '清空搜索与筛选'),
          ))));
        return;
      }
      for (const t of list) {
        const open = () => { location.hash = '#/editor/' + t.id; };
        const tags = t.tags || [];
        tbody.appendChild(el('tr', {
          class: 'task-row',
          tabindex: '0',
          onclick: (e) => { if (e.target.closest('a,button,select,input')) return; open(); },
          onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); },
        },
          el('td', null,
            el('div', { class: 'task-name-row' },
              el('span', { class: 'task-name' }, t.name),
              t.folder ? el('span', { class: 'task-folder', title: '文件夹：' + t.folder }, ic('folder'), t.folder) : null,
              tags.map((tg) => el('span', { class: 'task-tag', title: '标签：' + tg }, '#' + tg)),
            ),
            t.description ? el('div', { class: 'task-desc', title: t.description }, t.description) : null),
          el('td', { class: 'num-col' }, el('span', { class: 'num' }, String(t.node_count)), el('span', { class: 'unit' }, '步')),
          el('td', null, t.last_run_id
            ? el('span', { class: 'badge ' + statusClass(t.last_run_status) }, el('i', { class: 'bdot' }), statusLabel(t.last_run_status))
            : el('span', { class: 'muted small' }, '未运行')),
          el('td', null, t.last_run_id ? el('span', { class: 'mono time' }, fmtTime(t.last_run_finished_at || t.last_run_started_at)) : el('span', { class: 'muted' }, '—')),
          el('td', { class: 'num-col' }, el('span', { class: 'num' }, String(t.total_rows || 0))),
          el('td', null, el('div', { class: 'actions' },
            el('button', { class: 'btn small primary', onclick: open }, '编辑流程'),
            el('button', {
              class: 'btn small', title: t.last_run_id ? '一键重跑：用当前配置再运行一次' : '立即运行任务',
              onclick: () => runTask(t),
            }, t.last_run_id ? ic('rerun') : ic('play'), t.last_run_id ? '重跑' : '运行'),
            el('button', { class: 'btn small icon-btn', onclick: () => openEdit(t), title: '编辑名称/描述/文件夹/标签', 'aria-label': '编辑任务信息' }, ic('edit')),
            el('button', { class: 'btn small icon-btn', onclick: () => dupTask(t), title: '复制任务', 'aria-label': '复制任务' }, ic('copy')),
            el('button', { class: 'btn small icon-btn danger', onclick: () => delTask(t), title: '删除任务', 'aria-label': '删除任务' }, ic('trash')),
          )),
        ));
      }
    }
  }

  function openCreate() {
    const nameIn = el('input', { class: 'input', placeholder: '例如：京东手机采集' });
    const urlIn = el('input', { class: 'input', placeholder: '可选：起始网址 https://...' });
    const folderIn = el('input', { class: 'input', placeholder: '可选：例如 电商 / 京东' });
    const tagsIn = el('input', { class: 'input', placeholder: '可选：逗号分隔，例如 手机, 每日监控' });
    const body = el('div', null,
      el('label', { class: 'field' }, el('span', { class: 'lbl' }, '任务名称'), nameIn),
      el('label', { class: 'field' }, el('span', { class: 'lbl' }, '起始网址（可选，会生成第一个「打开网页」步骤）'), urlIn),
      el('div', { class: 'row', style: { gap: '10px', alignItems: 'flex-end' } },
        el('label', { class: 'field', style: { flex: '1' } }, el('span', { class: 'lbl' }, '文件夹'), folderIn),
        el('label', { class: 'field', style: { flex: '1' } }, el('span', { class: 'lbl' }, '标签'), tagsIn),
      ),
    );
    openModal('新建任务', body, [
      { label: '取消' },
      { label: '创建并编辑流程', class: 'primary', onClick: async (close) => {
        const name = nameIn.value.trim();
        if (!name) { toast('请填写任务名称', 'err'); return; }
        try {
          const t = await api('POST', '/api/tasks', {
            name, start_url: urlIn.value.trim() || null,
            folder: folderIn.value.trim(), tags: parseTags(tagsIn.value),
          });
          close();
          location.hash = '#/editor/' + t.id;
        } catch (e) { toast(e.message, 'err'); }
      } },
    ]);
  }

  async function openEdit(t) {
    let full;
    try { full = await api('GET', '/api/tasks/' + t.id); } catch (e) { toast(e.message, 'err'); return; }
    const nameIn = el('input', { class: 'input', value: full.name || '' });
    const descIn = el('input', { class: 'input', value: full.description || '', placeholder: '可选：任务说明' });
    const folderIn = el('input', { class: 'input', value: full.folder || '', placeholder: '可选：文件夹名称' });
    const tagsIn = el('input', { class: 'input', value: (full.tags || []).join(', '), placeholder: '可选：逗号分隔标签' });
    const body = el('div', null,
      el('label', { class: 'field' }, el('span', { class: 'lbl' }, '任务名称'), nameIn),
      el('label', { class: 'field' }, el('span', { class: 'lbl' }, '任务描述'), descIn),
      el('div', { class: 'row', style: { gap: '10px', alignItems: 'flex-end' } },
        el('label', { class: 'field', style: { flex: '1' } }, el('span', { class: 'lbl' }, '文件夹'), folderIn),
        el('label', { class: 'field', style: { flex: '1' } }, el('span', { class: 'lbl' }, '标签'), tagsIn),
      ),
    );
    openModal('编辑任务信息', body, [
      { label: '取消' },
      { label: '保存', class: 'primary', onClick: async (close) => {
        const name = nameIn.value.trim();
        if (!name) { toast('请填写任务名称', 'err'); return; }
        try {
          await api('PUT', '/api/tasks/' + t.id, {
            name, description: descIn.value.trim(), flow: full.flow, settings: full.settings,
            model: full.model || null, folder: folderIn.value.trim(), tags: parseTags(tagsIn.value),
          });
          close();
          toast('任务信息已更新', 'ok');
          await load();
        } catch (e) { toast(e.message, 'err'); }
      } },
    ]);
  }

  async function runTask(t) {
    try {
      let body;
      // 桌面外壳：复用内嵌 Chromium 标签页运行（新建一个标签页专门跑本次任务）
      const desk = (typeof window !== 'undefined' && window.wbDesktop && window.wbDesktop.enabled) ? window.wbDesktop : null;
      if (desk) {
        const tab = await desk.newTab('');
        body = { attach_cdp: desk.cdpUrl, attach_exclude: desk.backendUrl, attach_tab: (tab && tab.key) || '' };
      }
      const r = await api('POST', '/api/tasks/' + t.id + '/runs', body);
      location.hash = '#/run/' + r.id;
    } catch (e) { toast(e.message, 'err', 4000); }
  }
  async function dupTask(t) {
    try { await api('POST', '/api/tasks/' + t.id + '/duplicate'); toast('已复制', 'ok'); await load(); } catch (e) { toast(e.message, 'err'); }
  }
  async function delTask(t) {
    if (!confirm('确定删除任务「' + t.name + '」？其运行记录与数据一并删除。')) return;
    try { await api('DELETE', '/api/tasks/' + t.id); toast('已删除', 'ok'); await load(); } catch (e) { toast(e.message, 'err'); }
  }
}

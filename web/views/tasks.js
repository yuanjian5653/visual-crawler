// 任务列表页
import { api, el, ic, toast, openModal, fmtTime, statusLabel, statusClass } from '../lib/ui.js?v=20261219f';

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

export async function render(app) {
  const wrap = el('div', { class: 'page' });
  app.appendChild(wrap);
  await load();
  return { destroy() {} };

  async function load() {
    wrap.innerHTML = '';
    let tasks = [];
    try { tasks = await api('GET', '/api/tasks'); } catch (e) { toast(e.message, 'err'); }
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

    if (!tasks.length) {
      wrap.appendChild(el('div', { class: 'card empty-state' },
        el('div', { class: 'empty-art', html: EMPTY_ART }),
        el('div', { class: 'empty-title' }, '还没有任务'),
        el('div', { class: 'empty-desc' }, '从模板开始最快：Books to Scrape 示例覆盖了完整流程；小米 / 京东 / 淘宝 / 拼多多 提供了骨架。'),
        el('div', { class: 'row', style: { justifyContent: 'center', marginTop: '16px' } },
          el('a', { class: 'btn', href: '#/templates' }, ic('layers'), '浏览模板'),
          el('button', { class: 'btn primary', onclick: openCreate }, ic('plus'), '新建任务'),
        ),
      ));
      return;
    }

    const totalRows = tasks.reduce((n, t) => n + (t.total_rows || 0), 0);
    wrap.appendChild(el('div', { class: 'ledger' },
      el('span', null, el('b', null, String(tasks.length)), ' 个任务'),
      el('span', { class: 'sep' }),
      el('span', null, el('b', null, String(totalRows)), ' 行已采集'),
    ));

    const tbody = el('tbody');
    for (const t of tasks) {
      const open = () => { location.hash = '#/editor/' + t.id; };
      tbody.appendChild(el('tr', {
        class: 'task-row',
        tabindex: '0',
        onclick: (e) => { if (e.target.closest('a,button')) return; open(); },
        onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); },
      },
        el('td', null,
          el('div', { class: 'task-name' }, t.name),
          t.description ? el('div', { class: 'task-desc', title: t.description }, t.description) : null),
        el('td', null, el('span', { class: 'num' }, String(t.node_count)), el('span', { class: 'unit' }, '步')),
        el('td', null, t.last_run_id
          ? el('span', { class: 'badge ' + statusClass(t.last_run_status) }, el('i', { class: 'bdot' }), statusLabel(t.last_run_status))
          : el('span', { class: 'muted small' }, '未运行')),
        el('td', null, t.last_run_id ? el('span', { class: 'mono time' }, fmtTime(t.last_run_finished_at || t.last_run_started_at)) : el('span', { class: 'muted' }, '—')),
        el('td', null, el('span', { class: 'num' }, String(t.total_rows || 0))),
        el('td', null, el('div', { class: 'actions' },
          el('button', { class: 'btn small primary', onclick: open }, '编辑流程'),
          el('button', { class: 'btn small', onclick: () => runTask(t), title: '立即运行任务' }, ic('play'), '运行'),
          el('button', { class: 'btn small icon-btn', onclick: () => dupTask(t), title: '复制任务', 'aria-label': '复制任务' }, ic('copy')),
          el('button', { class: 'btn small icon-btn danger', onclick: () => delTask(t), title: '删除任务', 'aria-label': '删除任务' }, ic('trash')),
        )),
      ));
    }
    wrap.appendChild(el('div', { class: 'card table-card' }, el('table', { class: 'table' },
      el('thead', null, el('tr', null, ['任务', '步骤', '最近运行', '最近时间', '累计行数', '操作'].map(h => el('th', null, h)))),
      tbody)));
  }

  function openCreate() {
    const nameIn = el('input', { class: 'input', placeholder: '例如：京东手机采集' });
    const urlIn = el('input', { class: 'input', placeholder: '可选：起始网址 https://...' });
    const body = el('div', null,
      el('label', { class: 'field' }, el('span', { class: 'lbl' }, '任务名称'), nameIn),
      el('label', { class: 'field' }, el('span', { class: 'lbl' }, '起始网址（可选，会生成第一个「打开网页」步骤）'), urlIn),
    );
    openModal('新建任务', body, [
      { label: '取消' },
      { label: '创建并编辑流程', class: 'primary', onClick: async (close) => {
        const name = nameIn.value.trim();
        if (!name) { toast('请填写任务名称', 'err'); return; }
        try {
          const t = await api('POST', '/api/tasks', { name, start_url: urlIn.value.trim() || null });
          close();
          location.hash = '#/editor/' + t.id;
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

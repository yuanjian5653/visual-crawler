// 数据页：按运行列出结果 + 导出
import { api, el, ic, toast, fmtTime, statusLabel, statusClass } from '../lib/ui.js?v=20261230d';

export const fullscreen = false;

export async function render(app) {
  const wrap = el('div', { class: 'page' });
  app.appendChild(wrap);
  const host = el('div');
  wrap.appendChild(el('div', { class: 'page-head' },
    el('div', null,
      el('h1', { class: 'page-title' }, '数据'),
      el('div', { class: 'page-sub' }, '每次运行的结果独立保存；进入运行详情查看数据与截图，或直接导出 CSV / Excel / JSON'),
    ),
    el('div', { class: 'row' }, el('button', { class: 'btn', onclick: load }, ic('refresh'), '刷新')),
  ));
  wrap.appendChild(host);
  await load();
  return { destroy() {} };

  async function load() {
    host.innerHTML = '';
    let runs = [];
    try { runs = await api('GET', '/api/runs'); } catch (e) { toast(e.message, 'err'); }
    if (!runs.length) {
      host.appendChild(el('div', { class: 'card empty-state' },
        ic('database', 'empty-ic'),
        el('div', { class: 'empty-title' }, '还没有运行记录'),
        el('div', { class: 'empty-desc' }, '运行任意任务后，采集结果会按次保存在这里。'),
        el('div', { class: 'row', style: { justifyContent: 'center', marginTop: '16px' } },
          el('a', { class: 'btn primary', href: '#/tasks' }, '去任务页'),
        ),
      ));
      return;
    }
    const tbody = el('tbody');
    for (const r of runs) {
      const stats = r.stats || {};
      const sub = Object.entries(stats.subtables || {}).map(([k, v]) => `${k} ${v}`).join(' / ');
      tbody.appendChild(el('tr', null,
        el('td', null, el('span', { class: 'mono run-id' }, '#' + r.id)),
        el('td', { class: 'runs-task-cell' }, el('span', { class: 'task-name', title: r.task_name || ('任务 ' + r.task_id) }, r.task_name || ('任务 ' + r.task_id))),
        el('td', null, el('span', { class: 'badge ' + statusClass(r.status) }, el('i', { class: 'bdot' }), statusLabel(r.status))),
        el('td', null, el('span', { class: 'mono time' }, fmtTime(r.started_at))),
        el('td', null, el('span', { class: 'mono time' }, fmtTime(r.finished_at))),
        el('td', { class: 'num-col' },
          el('span', { class: 'num' }, String(stats.rows ?? '—'))),
        el('td', null, sub ? el('span', { class: 'muted small' }, sub) : el('span', { class: 'muted' }, '—')),
        el('td', null, el('div', { class: 'actions nowrap' },
          el('button', { class: 'btn small primary', onclick: () => location.hash = '#/run/' + r.id }, '查看'),
          el('span', { class: 'export-group' },
            el('a', { href: `/api/runs/${r.id}/export?fmt=csv`, target: '_blank', title: '导出 CSV' }, 'CSV'),
            el('a', { href: `/api/runs/${r.id}/export?fmt=xlsx`, target: '_blank', title: '导出 Excel' }, 'Excel'),
            el('a', { href: `/api/runs/${r.id}/export?fmt=json`, target: '_blank', title: '导出 JSON' }, 'JSON'),
          ),
        )),
      ));
    }
    host.appendChild(el('div', { class: 'card table-card' }, el('table', { class: 'table table-runs' },
      el('thead', null, el('tr', null,
        el('th', null, '运行'),
        el('th', null, '任务'),
        el('th', null, '状态'),
        el('th', null, '开始'),
        el('th', null, '结束'),
        el('th', { class: 'num-col' }, '主表行数'),
        el('th', null, '子表'),
        el('th', null, '操作'),
      )),
      tbody)));
  }
}

// 模板库
import { api, el, ic, toast } from '../lib/ui.js?v=20261230d';

export const fullscreen = false;

const MONOGRAMS = { books: '书', xiaomi: '米', jd: '京', taobao: '淘', pdd: '拼' };

export async function render(app) {
  const wrap = el('div', { class: 'page' });
  app.appendChild(wrap);
  let templates = [];
  try { templates = await api('GET', '/api/templates'); } catch (e) { toast(e.message, 'err'); }

  wrap.appendChild(el('div', { class: 'page-head' },
    el('div', null,
      el('h1', { class: 'page-title' }, '模板'),
      el('div', { class: 'page-sub' }, '开箱即用的完整流程模板：Books / 小米商城为可直接跑通的示例，京东 / 淘宝 / 拼多多需先登录保存会话；使用后会创建一个任务，可在流程编辑器里继续修改'),
    ),
  ));

  const grid = el('div', { class: 'tpl-grid' });
  for (const t of templates) {
    grid.appendChild(el('article', { class: 'card tpl-card' + (t.skeleton ? ' is-skeleton' : ' is-example') },
      el('div', { class: 'tpl-top' },
        el('div', { class: 'tpl-mono' }, MONOGRAMS[t.key] || '采'),
        el('div', { class: 'tpl-id' },
          el('div', { class: 'tpl-name' }, t.name),
          el('div', { class: 'tpl-platform' }, t.platform, el('span', { class: 'dotsep' }), t.node_count + ' 个步骤'),
        ),
        t.skeleton ? el('span', { class: 'badge warn' }, '骨架') : el('span', { class: 'badge ok' }, '完整流程'),
      ),
      el('p', { class: 'tpl-desc' }, t.description || ''),
      el('div', { class: 'tpl-foot' },
        el('span', { class: 'tpl-key mono' }, t.key),
        el('button', { class: 'btn small primary', onclick: () => useTemplate(t) }, '使用模板', ic('arrowRight')),
      ),
    ));
  }
  wrap.appendChild(grid);
  return { destroy() {} };

  async function useTemplate(t) {
    try {
      const task = await api('POST', `/api/templates/${t.key}/use`);
      toast('已创建任务：' + task.name, 'ok');
      location.hash = '#/editor/' + task.id;
    } catch (e) { toast(e.message, 'err'); }
  }
}

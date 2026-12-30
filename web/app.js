// 应用入口：hash 路由 + 视图切换 + 引擎状态
import * as tasksView from './views/tasks.js?v=20261230d';
import * as templatesView from './views/templates.js?v=20261230d';
import * as dataView from './views/data.js?v=20261230d';
import * as editorView from './views/editor.js?v=20261230d';
import * as runView from './views/run.js?v=20261230d';

const routes = [
  { re: /^#?\/?$|^#\/tasks$/, view: tasksView, nav: 'tasks', params: () => ({}) },
  { re: /^#\/templates$/, view: templatesView, nav: 'templates', params: () => ({}) },
  { re: /^#\/data$/, view: dataView, nav: 'data', params: () => ({}) },
  { re: /^#\/editor\/(\d+)$/, view: editorView, nav: 'tasks', params: (m) => ({ taskId: Number(m[1]) }) },
  { re: /^#\/run\/(\d+)$/, view: runView, nav: 'tasks', params: (m) => ({ runId: Number(m[1]) }) },
];

let current = null;
let routeSeq = 0;

function setActiveNav(name) {
  document.querySelectorAll('#topnav a').forEach(a => {
    a.classList.toggle('active', a.dataset.view === name);
    if (a.dataset.view === name) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
}

async function refreshEngine() {
  const host = document.getElementById('engineStatus');
  if (!host) return;
  const text = host.querySelector('.engine-text');
  try {
    const res = await fetch('/api/health');
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error('offline');
    host.className = 'engine-status ok';
    if (text) text.textContent = data.playwright ? '浏览器引擎就绪' : '服务已连接';
  } catch (e) {
    host.className = 'engine-status err';
    if (text) text.textContent = '引擎离线';
  }
}

async function route() {
  const seq = ++routeSeq;
  const hash = location.hash || '#/tasks';
  let matched = null;
  for (const r of routes) {
    const m = hash.match(r.re);
    if (m) { matched = { r, m }; break; }
  }
  if (!matched) { location.hash = '#/tasks'; return; }
  if (current && current.destroy) {
    try { current.destroy(); } catch (e) { console.warn('view destroy', e); }
  }
  current = null;
  const app = document.getElementById('app');
  app.innerHTML = '';
  app.className = matched.r.view.fullscreen ? 'fullscreen' : '';
  setActiveNav(matched.r.nav);
  try {
    const view = await matched.r.view.render(app, matched.r.params(matched.m)) || null;
    // 渲染期间 hash 又变了（快速点击跳转）：丢弃这次已过期的视图，避免覆盖新页面 / 遗留未关闭的会话
    if (seq !== routeSeq) {
      try { if (view && view.destroy) view.destroy(); } catch (e) { /* ignore */ }
      return;
    }
    current = view;
  } catch (e) {
    if (seq !== routeSeq) return;
    console.error(e);
    app.appendChild(Object.assign(document.createElement('div'), { className: 'page', textContent: '页面加载失败：' + e.message }));
  }
}

window.addEventListener('hashchange', route);
if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', () => { route(); refreshEngine(); });
else { route(); refreshEngine(); }

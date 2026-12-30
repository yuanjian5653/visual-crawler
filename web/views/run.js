// 运行结果页：以数据为中心（数据结构模型 + 明细表），附日志与失败截图；不再展示浏览器画面
import { api, el, ic, toast, fmtTime, statusLabel, statusClass } from '../lib/ui.js?v=20261230d';
import { DataModelView } from '../components/data_model.js?v=20261230d';
import { openWideExportModal } from '../components/wide_export.js?v=20261230d';

export const fullscreen = false;

const TABS = [
  ['data', '数据', 'table'],
  ['logs', '日志', 'terminal'],
  ['shots', '截图', 'camera'],
];
const LOG_VIEW_MAX = 600;
const LOG_LV_TEXT = { info: 'INFO', warn: 'WARN', error: 'ERROR', success: 'OK' };

export async function render(app, { runId }) {
  let run = null;
  let destroyed = false;
  let timer = null;
  let logs = [];
  let afterId = 0;
  let activeTab = 'data';
  let activeTable = 'main';
  let panelToken = 0;
  let modelView = null;
  let headSig = '';
  let statsSig = '';
  let statRefs = null;
  let lastWatchBoundsKey = '';
  let shotsSig = '';
  let lastDataRefresh = 0;
  // 日志筛选 / 搜索 / 自动滚动
  let logLevel = 'all';
  let logQuery = '';
  let logAutoScroll = true;
  try { logAutoScroll = localStorage.getItem('wb_run_log_scroll') !== '0'; } catch (e) { logAutoScroll = true; }
  let logToolbar = null, logScroll = null, logList = null, logCountEl = null, logLevelSel = null, logAutoChk = null;

  // 桌面外壳：在运行结果页右侧观看本次运行所用内嵌标签页的画面（Web 模式下自动隐藏）
  const desk = (typeof window !== 'undefined' && window.wbDesktop && window.wbDesktop.enabled) ? window.wbDesktop : null;
  let watchOn = false;
  let watchPref = null;        // 用户手动开关偏好（null=自动：运行中默认观看）
  let watchAutoTried = false;
  let watchTabKey = '';
  let watchTabId = '';
  let watchTabTitle = '';
  let watchTabUrl = '';
  let watchTabGone = false;
  let watchViewShown = false;
  let watchToken = 0;
  let watchRaf = 0;
  let watchRo = null;
  let watchUnsubTabs = null;
  let watchFull = false;
  let watchWidthPx = 0;        // 用户拖动调整后的观看画面宽度（px；0 = 默认比例）
  let notifiedDone = false;
  let watchResizerEl = null;
  let watchExpandBtn = null;
  let watchPane = null, watchStage = null, watchTitleEl = null, watchUrlEl = null, watchStateEl = null, watchHintEl = null, watchCloseBtn = null;

  const page = el('div', { class: 'run-page' });
  app.appendChild(page);

  try {
    run = await api('GET', '/api/runs/' + runId);
  } catch (e) {
    page.appendChild(el('div', { class: 'card card-pad' }, '加载失败：' + e.message));
    return { destroy() {} };
  }

  // ---------------- 骨架 ----------------
  const headHost = el('div', { class: 'run-head-host' });
  const liveText = el('span', { class: 'run-live-text' }, '正在等待任务开始…');
  const liveProgress = el('span', { class: 'run-live-progress hidden' });
  const liveBar = el('div', { class: 'run-livebar hidden' },
    el('span', { class: 'run-spinner', 'aria-hidden': 'true' }),
    el('span', { class: 'run-live-label' }, '最新动态'),
    liveText,
    liveProgress,
  );
  const statsHost = el('div', { class: 'run-stats-host' });

  const tabEls = new Map();
  const tabBadges = new Map();
  const tabsEl = el('div', { class: 'tabs run-tabs', role: 'tablist', 'aria-label': '运行详情' });
  for (const [key, label, ico] of TABS) {
    const badge = el('span', { class: 'run-tab-n' }, '0');
    tabBadges.set(key, badge);
    const btn = el('button', {
      type: 'button', role: 'tab', dataset: { tab: key },
      onclick: () => switchTab(key),
    }, ic(ico), label, badge);
    tabEls.set(key, btn);
    tabsEl.appendChild(btn);
  }
  const boardMeta = el('span', { class: 'run-board-meta' }, '');
  const panelBody = el('div', { class: 'run-panel' });
  const board = el('section', { class: 'run-board' },
    el('div', { class: 'run-board-head' }, tabsEl, boardMeta),
    panelBody,
  );

  const mainCol = el('div', { class: 'run-main' }, liveBar, statsHost, board);
  const layout = el('div', { class: 'run-layout' }, mainCol);
  if (desk) {
    watchTitleEl = el('span', { class: 'rw-title' }, '运行画面');
    watchUrlEl = el('span', { class: 'rw-url' }, '');
    watchStateEl = el('span', { class: 'rw-state' }, '');
    watchCloseBtn = el('button', { type: 'button', class: 'rw-close', title: '收起运行画面', 'aria-label': '收起运行画面', onclick: () => setWatch(false, true) }, ic('x'));
    watchExpandBtn = el('button', { type: 'button', class: 'rw-expand', title: '放大观看画面（铺满窗口）', 'aria-label': '放大观看画面', onclick: () => setWatchFull(!watchFull) }, ic('maximize'));
    watchHintEl = el('div', { class: 'rw-hint' }, '');
    watchStage = el('div', { class: 'run-watch-stage' }, watchHintEl);
    watchResizerEl = el('div', { class: 'rw-resizer', title: '拖动调整观看画面宽度', 'aria-label': '调整观看画面宽度', onpointerdown: startWatchResize });
    watchPane = el('aside', { class: 'run-watch hidden', 'aria-label': '运行画面' },
      el('div', { class: 'rw-head' }, el('span', { class: 'rw-dot' }), watchTitleEl, watchStateEl, watchExpandBtn, watchCloseBtn),
      watchUrlEl,
      watchStage,
      watchResizerEl,
    );
    layout.appendChild(watchPane);
  }
  page.appendChild(headHost);
  page.appendChild(layout);

  syncTabs();
  renderHead(true);
  renderStats(true);
  renderPanel();
  updateLiveBar();
  if (desk) initWatch();
  await poll();
  if (!destroyed && isLive()) timer = setInterval(poll, 900);

  return {
    destroy() {
      destroyed = true;
      if (timer) clearInterval(timer);
      if (modelView) { modelView.destroy(); modelView = null; }
      destroyWatch();
    },
  };

  // ---------------- 基础状态 ----------------
  function isLive() { return ['queued', 'running'].includes(run.status); }
  function schemaNow() { return run.schema || { main: [], subtables: {} }; }
  function statsNow() { return run.stats || {}; }

  function syncTabs() {
    for (const [key] of TABS) {
      const btn = tabEls.get(key);
      const on = key === activeTab;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    const stats = statsNow();
    const tc = (run.model_active && run.table_counts) ? run.table_counts : null;
    const totalRows = tc
      ? Object.values(tc).reduce((a, b) => a + Number(b || 0), 0)
      : Number(stats.rows || 0) + Object.values(stats.subtables || {}).reduce((a, b) => a + Number(b || 0), 0);
    tabBadges.get('data').textContent = String(totalRows);
    tabBadges.get('logs').textContent = String(logs.length);
    tabBadges.get('shots').textContent = String((run.shots || []).length);
    boardMeta.textContent = isLive()
      ? '运行中 · 数据实时更新'
      : (run.status === 'success' ? '运行已完成' : run.status === 'stopped' ? '运行已停止' : run.status === 'failed' ? '运行失败' : '');
    boardMeta.classList.toggle('live', isLive());
  }

  function switchTab(key) {
    if (activeTab === key) return;
    activeTab = key;
    syncTabs();
    renderPanel();
  }

  // ---------------- 顶部标题区 ----------------
  function renderHead(force = false) {
    const canWatch = !!desk && !!watchTabKey && !watchTabGone;
    const sig = [run.id, run.status, run.error || '', run.finished_at || '', run.started_at || '', run.task_name || '', run.task_exists,
      run.model_active ? 1 : 0, run.wide_possible ? 1 : 0, run.layout_custom ? 1 : 0,
      watchOn ? 1 : 0, canWatch ? 1 : 0, watchTabTitle].join('|');
    if (!force && sig === headSig) return;
    headSig = sig;
    headHost.innerHTML = '';
    const running = isLive();
    const left = el('div', { class: 'run-head-left' },
      el('a', { class: 'run-back', href: '#/data', title: '返回数据列表', 'aria-label': '返回数据列表' }, ic('arrowLeft'), el('span', null, '数据')),
      el('div', { class: 'run-title-wrap' },
        el('div', { class: 'run-title-row' },
          el('h1', { class: 'run-title' }, `运行 #${run.id}`),
          el('span', { class: 'badge ' + statusClass(run.status) }, el('i', { class: 'bdot' }), statusLabel(run.status)),
        ),
        el('div', { class: 'run-sub' },
          el('span', { class: 'run-task-name' }, run.task_name || ('任务 ' + run.task_id)),
          el('span', { class: 'run-dot' }),
          el('span', null, `${fmtTime(run.started_at)} 开始`),
          run.finished_at ? [el('span', { class: 'run-dot' }), el('span', null, `${fmtTime(run.finished_at)} 结束`)] : null,
        ),
      ),
    );
    const actions = el('div', { class: 'row run-actions' },
      desk ? el('button', {
        class: 'btn small watch-toggle' + (watchOn ? ' primary' : ''), type: 'button', onclick: toggleWatch,
        disabled: !canWatch, 'aria-pressed': watchOn ? 'true' : 'false',
        title: canWatch ? (watchOn ? '收起内嵌运行画面' : '在右侧显示本次运行所用内嵌标签页的画面') : '本次运行没有可观看的内嵌标签页（使用了独立浏览器，或标签页已关闭）',
      }, ic('monitor'), watchOn ? '收起画面' : '观看运行画面') : null,
      running ? el('button', { class: 'btn small danger', onclick: stopRun, type: 'button' }, ic('stop'), '停止') : null,
      (!isLive() && run.resumable) ? el('button', { class: 'btn small primary', onclick: resumeRun, type: 'button', title: '从上次中断处继续（跳过已完成的循环项 / 已翻过的页，数据接续到本次运行）' }, ic('play'), '继续运行') : null,
      (!running && run.task_exists !== false) ? el('button', { class: 'btn small', type: 'button', onclick: rerunRun, title: '用该任务当前保存的配置再运行一次' }, ic('rerun'), '重跑') : null,
      run.task_exists === false ? null : el('a', { class: 'btn small', href: '#/editor/' + run.task_id }, ic('edit'), '编辑流程'),
      run.model_active ? el('button', {
        class: 'btn small', type: 'button', onclick: openWideExport,
        title: run.wide_possible ? '按数据模型关系导出明细宽表（LEFT JOIN）/ 聚合宽表' : '关系校验未通过或无可用连接：点击查看说明',
      }, ic('layers'), '宽表') : null,
      el('span', { class: 'export-group' },
        el('a', { href: `/api/runs/${run.id}/export?fmt=xlsx`, target: '_blank', title: run.model_active ? '导出 Excel（按数据模型输出：主表 + 各子表，并自动附明细/聚合宽表 sheets）' : '导出 Excel（主表 + 各子表）' }, ic('download'), 'Excel'),
        el('a', { href: `/api/runs/${run.id}/export?fmt=csv`, target: '_blank', title: '导出 CSV（主表）' }, 'CSV'),
        el('a', { href: `/api/runs/${run.id}/export?fmt=json`, target: '_blank', title: '导出 JSON（含子表）' }, 'JSON'),
      ),
    );
    headHost.appendChild(el('div', { class: 'run-head' }, left, actions));
  }

  function notifyRunDone() {
    if (notifiedDone || !desk || !desk.notify) return;
    notifiedDone = true;
    const snap = run.settings_snapshot || {};
    if (snap.notify_on_done === false) return;
    const st = run.status;
    const stats = run.stats || {};
    const rows = Number(stats.rows || 0);
    const sub = Object.values(stats.subtables || {}).reduce((a, b) => a + Number(b || 0), 0);
    const title = st === 'success' ? '采集完成' : st === 'failed' ? '采集失败' : st === 'stopped' ? '采集已停止' : '采集结束';
    const taskName = run.task_name || ('任务 ' + run.task_id);
    const detail = st === 'success'
      ? `主表 ${rows} 行${sub ? ' · 子表 ' + sub + ' 行' : ''}`
      : (run.error ? String(run.error).slice(0, 80) : `主表 ${rows} 行`);
    try {
      desk.notify({
        title: title + ' · ' + taskName,
        body: '运行 #' + run.id + '：' + detail,
        silent: !!snap.notify_silent,
        runId: run.id,
      });
    } catch (e) { /* ignore */ }
  }

  async function rerunRun() {
    try {
      let body;
      if (desk) {
        const tab = await desk.newTab('');
        body = { attach_cdp: desk.cdpUrl, attach_exclude: desk.backendUrl, attach_tab: (tab && tab.key) || '' };
      }
      const r = await api('POST', '/api/tasks/' + run.task_id + '/runs', body);
      location.hash = '#/run/' + r.id;
    } catch (e) { toast(e.message, 'err', 4000); }
  }

  function updateLiveBar() {
    const running = isLive();
    liveBar.classList.toggle('hidden', !running);
    if (!running) return;
    const prog = (run.stats && run.stats.progress && run.stats.progress.text) ? String(run.stats.progress.text) : '';
    if (prog) {
      liveProgress.textContent = prog;
      liveProgress.title = '当前循环进度：' + prog;
      liveProgress.classList.remove('hidden');
    } else {
      liveProgress.classList.add('hidden');
    }
    if (run.status === 'queued' && !logs.length) {
      liveText.textContent = '任务已排队，等待空闲执行位…';
      return;
    }
    const last = logs[logs.length - 1];
    liveText.textContent = last ? (last.message || '') : '正在启动浏览器并加载页面…';
  }

  // ---------------- 统计卡片（局部更新数值，不整块重建，避免运行中每秒闪烁） ----------------
  function renderStats(force = false) {
    const stats = statsNow();
    const schemaCfg = schemaNow();
    const subKeys = Object.keys(schemaCfg.subtables || {});
    const mainVal = String((run.model_active && run.table_counts ? run.table_counts.main : stats.rows) ?? 0);
    const subVals = subKeys.map((k) => String(
      run.model_active && run.table_counts
        ? (run.table_counts[k] ?? 0)
        : ((stats.subtables || {})[k] ?? (String(k).startsWith('sub:') ? ((stats.subtables || {})[k.slice(4)] ?? 0) : 0))
    ));
    const duration = stats.duration_ms ? (stats.duration_ms / 1000).toFixed(1) + 's' : (isLive() ? '进行中' : '—');
    const footParts = [];
    if (stats.pages) footParts.push(`翻页 ${stats.pages} 页`);
    if (run.started_at) footParts.push(`${fmtTime(run.started_at).slice(11)} → ${run.finished_at ? fmtTime(run.finished_at).slice(11) : '…'}`);
    const foot = footParts.join(' · ') || '—';
    const sig = JSON.stringify([mainVal, subVals, duration, foot, run.model_active ? 1 : 0]);
    if (!force && sig === statsSig) return;
    statsSig = sig;
    const layoutKey = [
      run.model_active ? 1 : 0, isLive() ? 1 : 0, run.error || '',
      subKeys.map((k) => (schemaCfg.subtables?.[k]?.title || k)).join('|'),
    ].join('#');
    if (!force && statRefs && statRefs.layoutKey === layoutKey) {
      // 仅数值/耗时变化：更新既有 DOM 文本，不重建卡片
      statRefs.mainVal.textContent = mainVal;
      subKeys.forEach((k, i) => { if (statRefs.subVals[i]) statRefs.subVals[i].textContent = subVals[i]; });
      statRefs.metaVal.textContent = duration;
      statRefs.metaFoot.textContent = foot;
      return;
    }
    statsHost.innerHTML = '';
    const grid = el('div', { class: 'run-stats' });
    // 主表
    const mainValEl = el('span', null, mainVal);
    grid.appendChild(el('div', { class: 'run-stat is-primary' },
      el('div', { class: 'rs-top' },
        ic('database', 'rs-ic'),
        el('span', { class: 'rs-label' }, '主表'),
        el('span', { class: 'rs-code mono' }, 'main'),
      ),
      el('div', { class: 'rs-val' }, mainValEl, el('span', { class: 'rs-unit' }, '行')),
    ));
    // 各子表（按 schema 渲染，行数为 0 时也显示，避免运行过程中卡片跳动）
    const subValEls = [];
    subKeys.forEach((k, i) => {
      const title = (schemaCfg.subtables?.[k]?.title || k);
      const v = el('span', null, subVals[i]);
      subValEls.push(v);
      grid.appendChild(el('div', { class: 'run-stat' },
        el('div', { class: 'rs-top' },
          ic('pages', 'rs-ic'),
          el('span', { class: 'rs-label', title: title }, title),
          el('span', { class: 'rs-code mono', title: k }, k),
        ),
        el('div', { class: 'rs-val' }, v, el('span', { class: 'rs-unit' }, '行')),
      ));
    });
    // 耗时 / 页数
    const metaVal = el('span', null, duration);
    const metaFoot = el('div', { class: 'rs-foot' }, foot);
    grid.appendChild(el('div', { class: 'run-stat is-meta' },
      el('div', { class: 'rs-top' },
        ic('clock', 'rs-ic'),
        el('span', { class: 'rs-label' }, '耗时'),
      ),
      el('div', { class: 'rs-val' + (isLive() ? ' rs-state' : '') }, metaVal),
      metaFoot,
    ));
    statsHost.appendChild(grid);
    if (run.error) {
      statsHost.appendChild(el('div', { class: 'run-error', role: 'alert' },
        ic('alert', 'run-error-ic'),
        el('div', { class: 'run-error-body' },
          el('div', { class: 'run-error-title' }, '运行出错'),
          el('div', { class: 'run-error-msg' }, run.error),
        ),
        run.task_exists === false ? null : el('a', { class: 'btn small', href: '#/editor/' + run.task_id }, '去修改流程'),
      ));
    }
    statRefs = { layoutKey, mainVal: mainValEl, subVals: subValEls, metaVal, metaFoot };
  }

  // ---------------- 面板 ----------------
  function renderPanel() {
    panelToken++;
    const token = panelToken;
    if (modelView) { modelView.destroy(); modelView = null; }
    panelBody.innerHTML = '';
    panelBody.className = 'run-panel tab-' + activeTab;
    logToolbar = logScroll = logList = logCountEl = logLevelSel = logAutoChk = null;
    if (activeTab === 'logs') { renderLogs(); return; }
    if (activeTab === 'shots') { renderShots(); return; }
    renderData(token);
  }

  function renderData(token) {
    const schema = schemaNow();
    const hasMain = (schema.main || []).length > 0;
    const subNames = Object.keys(schema.subtables || {});
    if (!hasMain && !subNames.length) {
      panelBody.appendChild(el('div', { class: 'panel-empty run-empty' }, ic('table', 'pe-ic'),
        el('div', { class: 'run-empty-title' }, '这个流程还没有定义数据字段'),
        el('div', { class: 'pe-sub' }, '到流程编辑器的「提取数据」节点里添加字段并保存后，重新运行即可看到数据'),
        el('a', { class: 'btn small', href: '#/editor/' + run.task_id, style: { marginTop: '12px' } }, ic('edit'), '编辑流程'),
      ));
      return;
    }
    const validIds = Array.isArray(schema.tables) && schema.tables.length
      ? new Set(schema.tables.map((t) => t.id))
      : new Set(['main', ...subNames.map(n => 'sub:' + n)]);
    if (!validIds.has(activeTable)) activeTable = 'main';
    // 关系校验警告（1 端字段不唯一 → 宽表导出禁用，明细/基础导出照常）
    const badChecks = (run.relation_checks || []).filter((c) => !c.ok);
    if (run.model_active && badChecks.length) {
      panelBody.appendChild(el('div', { class: 'dm-relwarn', role: 'alert' },
        ic('alert', 'dm-relwarn-ic'),
        el('div', { class: 'dm-relwarn-body' },
          el('div', { class: 'dm-relwarn-title' }, '关系校验未通过：1 端字段存在重复值（宽表/合并导出已禁用）'),
          ...badChecks.map((c) => el('div', { class: 'dm-relwarn-msg' }, c.message || `${c.from_table}.${c.from_field} → ${c.to_table}.${c.to_field}`)),
          el('div', { class: 'dm-relwarn-hint' }, '可在任务编辑器的「数据模型」中更换连接字段或删除连接，保存后重新运行任务；已有明细与基础导出不受影响。'),
        ),
      ));
    }
    const host = el('div', { class: 'dm-host' });
    panelBody.appendChild(host);
    if (token !== panelToken) return;
    modelView = new DataModelView(host, {
      runId: run.id,
      schema,
      stats: statsNow(),
      tableCounts: run.table_counts || null,
      initialTable: activeTable,
      board: run.board || null,
      layoutCustom: !!run.layout_custom,
      modelActive: !!run.model_active,
      onTableChange: (id) => { activeTable = id; },
    });
    lastDataRefresh = Date.now();
  }

  function openWideExport() {
    openWideExportModal({ run });
  }

  function logLineEl(l) {
    const lv = LOG_LV_TEXT[l.level] || String(l.level || 'INFO').toUpperCase();
    return el('div', { class: 'log-line ' + (l.level || 'info') },
      el('span', { class: 'lv' }, lv),
      el('span', { class: 'nid' }, (l.ts || '').slice(11, 19)),
      l.node_id ? el('span', { class: 'nid' }, `[${l.node_id}]`) : null,
      el('span', { class: 'msg' }, l.message || ''),
    );
  }

  function logFiltered() {
    const q = logQuery.trim().toLowerCase();
    return logs.filter((l) => {
      if (logLevel !== 'all' && (l.level || 'info') !== logLevel) return false;
      if (!q) return true;
      const hay = `${l.message || ''} ${l.node_id || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function logLevelCounts() {
    const c = { all: logs.length, info: 0, success: 0, warn: 0, error: 0 };
    for (const l of logs) {
      const k = LOG_LV_TEXT[l.level] ? l.level : 'info';
      c[k] = (c[k] || 0) + 1;
    }
    return c;
  }

  function updateLogToolbar() {
    if (!logToolbar) return;
    const c = logLevelCounts();
    if (logLevelSel) {
      const opts = [
        ['all', `全部级别 (${c.all})`], ['info', `信息 INFO (${c.info})`], ['success', `成功 OK (${c.success})`],
        ['warn', `警告 WARN (${c.warn})`], ['error', `错误 ERROR (${c.error})`],
      ];
      for (const [v, label] of opts) {
        const opt = Array.from(logLevelSel.options).find((o) => o.value === v);
        if (opt) opt.textContent = label;
      }
      logLevelSel.value = logLevel;
    }
    if (logCountEl) {
      const matched = logFiltered().length;
      logCountEl.textContent = matched === logs.length ? `共 ${logs.length} 条` : `显示 ${matched} / ${logs.length} 条`;
    }
    if (logAutoChk) logAutoChk.checked = logAutoScroll;
  }

  function renderLogRows(opts = {}) {
    if (!logList || !logScroll) return;
    updateLogToolbar();
    const matched = logFiltered();
    const shown = matched.slice(-LOG_VIEW_MAX);
    const prevTop = logScroll.scrollTop;
    logList.innerHTML = '';
    if (!shown.length) {
      logList.appendChild(el('div', { class: 'log-no-match' }, logs.length ? '没有符合筛选条件的日志' : '还没有日志'));
    } else {
      const frag = document.createDocumentFragment();
      for (const l of shown) frag.appendChild(logLineEl(l));
      logList.appendChild(frag);
    }
    if (shown.length > 0 && matched.length > shown.length) {
      logList.appendChild(el('div', { class: 'log-more-note' }, `仅显示最近 ${shown.length} 条（共 ${matched.length} 条符合条件）`));
    }
    if (logAutoScroll) logScroll.scrollTop = logScroll.scrollHeight;
    else logScroll.scrollTop = opts.keepScroll ? prevTop : 0;
  }

  function renderLogs() {
    if (activeTab !== 'logs') return;
    panelBody.innerHTML = '';
    logToolbar = logScroll = logList = logCountEl = logLevelSel = logAutoChk = null;
    if (!logs.length) {
      panelBody.appendChild(el('div', { class: 'panel-empty run-empty' }, ic('terminal', 'pe-ic'),
        el('div', { class: 'run-empty-title' }, isLive() ? '正在等待日志…' : '本次运行没有日志'),
        el('div', { class: 'pe-sub' }, isLive() ? '任务开始执行后，每个步骤的日志会实时出现在这里' : '日志用于记录每个步骤的执行结果与耗时')));
      return;
    }
    const searchInp = el('input', {
      class: 'log-search', type: 'search', placeholder: '搜索日志关键词 / 节点 ID…', value: logQuery,
      'aria-label': '搜索日志',
    });
    searchInp.addEventListener('input', () => { logQuery = searchInp.value; renderLogRows({}); });
    logLevelSel = el('select', { class: 'log-level', 'aria-label': '按级别筛选' },
      el('option', { value: 'all' }, '全部级别'), el('option', { value: 'info' }, '信息 INFO'),
      el('option', { value: 'success' }, '成功 OK'), el('option', { value: 'warn' }, '警告 WARN'),
      el('option', { value: 'error' }, '错误 ERROR'),
    );
    logLevelSel.value = logLevel;
    logLevelSel.addEventListener('change', () => { logLevel = logLevelSel.value; renderLogRows({}); });
    logCountEl = el('span', { class: 'log-count' }, '');
    logAutoChk = el('input', { type: 'checkbox', 'aria-label': '自动滚动到最新日志' });
    logAutoChk.checked = logAutoScroll;
    logAutoChk.addEventListener('change', () => {
      logAutoScroll = !!logAutoChk.checked;
      try { localStorage.setItem('wb_run_log_scroll', logAutoScroll ? '1' : '0'); } catch (e) { /* ignore */ }
      if (logAutoScroll && logScroll) logScroll.scrollTop = logScroll.scrollHeight;
    });
    logToolbar = el('div', { class: 'log-toolbar' },
      ic('search', 'log-tb-ic'), searchInp, logLevelSel,
      el('span', { class: 'grow' }), logCountEl,
      el('label', { class: 'log-auto', title: '开启后新日志自动滚动到底部；关闭后保持当前阅读位置' }, logAutoChk, '自动滚动'),
    );
    logScroll = el('div', { class: 'log-scroll' });
    const consoleEl = el('div', { class: 'run-logconsole' });
    logList = el('div', { class: 'log-list' });
    consoleEl.appendChild(logList);
    logScroll.appendChild(consoleEl);
    panelBody.appendChild(el('div', { class: 'run-logs' }, logToolbar, logScroll));
    renderLogRows({});
  }

  function renderShots() {
    if (activeTab !== 'shots') return;
    panelBody.innerHTML = '';
    const shots = run.shots || [];
    shotsSig = shotsSigOf(shots);
    if (!shots.length) {
      panelBody.appendChild(el('div', { class: 'panel-empty run-empty' }, ic('camera', 'pe-ic'),
        el('div', { class: 'run-empty-title' }, '没有失败截图'),
        el('div', { class: 'pe-sub' }, '节点执行失败时会自动截图并保存在这里'),
        isLive() ? el('div', { class: 'run-shots-live' }, el('span', { class: 'run-spinner' }), '运行中，出现失败截图会自动显示') : null));
      return;
    }
    const gridEl = el('div', { class: 'shot-grid run-shot-grid' });
    for (const s of shots) {
      const url = `/api/runs/${run.id}/shots/${s.id}`;
      gridEl.appendChild(el('a', { href: url, target: '_blank', rel: 'noopener', title: `节点 ${s.node_id || ''} · ${s.ts || ''}` },
        el('img', { src: url, alt: '失败截图 ' + (s.node_id || ''), loading: 'lazy' }),
        el('div', { class: 'shot-cap' }, `${s.node_id || '—'} · ${s.ts || ''}`),
      ));
    }
    panelBody.appendChild(gridEl);
  }

  function shotsSigOf(shots) { return (shots || []).map(s => s.id).join(','); }

  // ---------------- 桌面模式：观看运行画面 ----------------
  function onWatchKey(e) {
    if (e.key === 'Escape' && watchFull) { e.preventDefault(); setWatchFull(false); }
  }
  function initWatch() {
    try { watchUnsubTabs = desk.onTabs(onTabsSnap); } catch (e) { watchUnsubTabs = null; }
    try {
      const saved = Number(localStorage.getItem('wb_run_watch_w') || 0);
      if (saved >= 360) { watchWidthPx = saved; page.style.setProperty('--watch-w', watchWidthPx + 'px'); }
    } catch (e) { /* ignore */ }
    window.addEventListener('scroll', onWatchViewportChange, true);
    window.addEventListener('resize', onWatchViewportChange);
    document.addEventListener('keydown', onWatchKey);
    if (typeof ResizeObserver !== 'undefined' && watchStage) {
      watchRo = new ResizeObserver(() => scheduleWatchBounds());
      watchRo.observe(watchStage);
    }
    desk.tabs().then(onTabsSnap).catch(() => {});
    updateWatchFromRun();
  }

  function destroyWatch() {
    if (watchRaf) { cancelAnimationFrame(watchRaf); watchRaf = 0; }
    window.removeEventListener('scroll', onWatchViewportChange, true);
    window.removeEventListener('resize', onWatchViewportChange);
    document.removeEventListener('keydown', onWatchKey);
    document.body.classList.remove('rw-dragging');
    if (watchRo) { try { watchRo.disconnect(); } catch (e) { /* ignore */ } watchRo = null; }
    if (watchUnsubTabs) { try { watchUnsubTabs(); } catch (e) { /* ignore */ } watchUnsubTabs = null; }
    watchToken++;
    if (desk && watchViewShown) {
      watchViewShown = false;
      try { desk.hideView(); } catch (e) { /* ignore */ }
    }
  }

  function onWatchViewportChange() {
    // 窗口变窄时把自定义宽度限制在可用范围内，避免挤压左侧数据面板
    if (watchWidthPx && watchPane) {
      const max = Math.max(340, Math.min(window.innerWidth * 0.66, window.innerWidth - 420));
      page.style.setProperty('--watch-w', Math.round(Math.min(watchWidthPx, max)) + 'px');
    }
    scheduleWatchBounds();
  }

  // 拖动分隔条调整观看画面宽度（最小 360px，最大不超过窗口 70%），宽度记忆到本地
  function startWatchResize(e) {
    if (!watchOn || watchFull) return;
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = watchPane ? watchPane.getBoundingClientRect().width : 480;
    document.body.classList.add('rw-dragging');
    if (watchResizerEl) watchResizerEl.classList.add('dragging');
    const onMove = (ev) => {
      const w = startW + (startX - ev.clientX);
      const max = Math.max(360, Math.min(window.innerWidth * 0.7, window.innerWidth - 380));
      watchWidthPx = Math.round(Math.min(Math.max(340, w), max));
      page.style.setProperty('--watch-w', watchWidthPx + 'px');
      scheduleWatchBounds();
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      document.body.classList.remove('rw-dragging');
      if (watchResizerEl) watchResizerEl.classList.remove('dragging');
      try { localStorage.setItem('wb_run_watch_w', String(watchWidthPx)); } catch (err) { /* ignore */ }
      scheduleWatchBounds();
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
  }

  function syncWatchButtons() {
    if (!watchExpandBtn) return;
    watchExpandBtn.classList.toggle('active', !!(watchOn && watchFull));
    watchExpandBtn.innerHTML = '';
    watchExpandBtn.appendChild(ic((watchOn && watchFull) ? 'minimize' : 'maximize'));
    watchExpandBtn.title = (watchOn && watchFull) ? '还原观看画面（显示数据面板）' : '放大观看画面（铺满窗口）';
    watchExpandBtn.setAttribute('aria-pressed', (watchOn && watchFull) ? 'true' : 'false');
  }

  function setWatchFull(on) {
    const next = !!on && watchOn && !!desk;
    watchFull = next;
    page.classList.toggle('watch-full', next);
    syncWatchButtons();
    requestAnimationFrame(() => scheduleWatchBounds());
    setTimeout(() => scheduleWatchBounds(), 260);
  }

  function onTabsSnap(snap) {
    if (destroyed || !snap) return;
    if (!watchTabKey) return;
    const hit = ((snap.tabs) || []).find((t) => t.key === watchTabKey);
    if (hit) {
      const changed = watchTabGone || watchTabTitle !== (hit.title || '') || watchTabUrl !== (hit.url || '') || watchTabId !== hit.id;
      watchTabGone = false;
      watchTabId = hit.id;
      watchTabTitle = hit.title || '';
      watchTabUrl = hit.url || '';
      if (changed) { updateWatchChrome(); renderHead(true); }
      if (watchOn) {
        if (snap.activeId && snap.activeId !== hit.id) desk.activateTab(hit.id).catch(() => {});
        scheduleWatchBounds();
      }
      return;
    }
    const wasGone = watchTabGone;
    watchTabGone = true;
    watchTabId = '';
    if (watchOn || watchViewShown) {
      watchViewShown = false;
      try { desk.hideView(); } catch (e) { /* ignore */ }
      if (watchOn) toast('运行所用的标签页已关闭，已收起运行画面', 'err', 3200);
    }
    watchOn = false;
    watchToken++;
    updateWatchChrome();
    if (!wasGone) renderHead(true);
  }

  function updateWatchFromRun() {
    if (!desk) return;
    const live = run.live || null;
    if (!live || !live.used || !live.tab) {
      if (watchTabKey) {
        watchTabKey = ''; watchTabId = ''; watchTabGone = false; watchTabTitle = ''; watchTabUrl = '';
        watchOn = false; watchToken++;
        watchHideView();
        updateWatchChrome();
        renderHead(true);
      }
      return;
    }
    if (watchTabKey !== live.tab) {
      watchTabKey = live.tab;
      watchTabId = ''; watchTabGone = false; watchTabTitle = ''; watchTabUrl = '';
      desk.tabs().then(onTabsSnap).catch(() => {});
      if (watchPref === null && !watchAutoTried && isLive()) {
        watchAutoTried = true;
        watchOn = true;
        requestAnimationFrame(() => scheduleWatchBounds());
      }
      updateWatchChrome();
      renderHead(true);
      return;
    }
    if (watchPref === null && !watchAutoTried && !watchTabGone && isLive()) {
      watchAutoTried = true;
      watchOn = true;
      requestAnimationFrame(() => scheduleWatchBounds());
    }
    updateWatchChrome();
  }

  function updateWatchChrome() {
    if (!desk || !watchPane) return;
    if (!watchOn && watchFull) { watchFull = false; page.classList.remove('watch-full'); }
    page.classList.toggle('with-watch', watchOn);
    page.classList.toggle('watch-full', watchOn && watchFull);
    watchPane.classList.toggle('hidden', !watchOn);
    syncWatchButtons();
    const gone = watchTabGone;
    const title = gone ? '标签页已关闭' : (watchTabTitle || '内嵌浏览器 · 运行画面');
    if (watchTitleEl) { watchTitleEl.textContent = title; watchTitleEl.title = title; }
    if (watchUrlEl) {
      watchUrlEl.textContent = gone ? '运行所用标签页已被关闭，重新运行任务后可继续观看' : (watchTabUrl || '');
      watchUrlEl.title = watchTabUrl || '';
    }
    const st = run.status;
    const label = st === 'running' ? '运行中' : st === 'queued' ? '排队中' : st === 'stopped' ? '已停止' : st === 'failed' ? '运行失败' : '已结束';
    if (watchStateEl) {
      watchStateEl.textContent = label;
      watchStateEl.className = 'rw-state' + ((st === 'running' || st === 'queued') ? ' live' : '');
    }
    if (!watchOn) return;
    if (gone) showWatchHint('运行所用的标签页已关闭，无法继续查看画面（可重新运行任务）', true);
    else if (!watchTabKey) showWatchHint('本次运行未使用内嵌浏览器（独立浏览器无窗口画面）', true);
    else if (!watchViewShown) showWatchHint('正在载入内嵌运行画面…', true);
    else showWatchHint('', false);
  }

  function showWatchHint(text, show) {
    if (!watchHintEl) return;
    watchHintEl.textContent = text || '';
    watchHintEl.classList.toggle('hidden', !show);
  }

  function watchBounds() {
    if (!watchStage) return null;
    const r = watchStage.getBoundingClientRect();
    if (r.width < 60 || r.height < 60) return null;
    if (r.bottom <= 8 || r.top >= window.innerHeight - 8 || r.right <= 8 || r.left >= window.innerWidth - 8) return { off: true };
    const pad = 3;
    return {
      x: Math.round(r.left + pad), y: Math.round(r.top + pad),
      width: Math.round(r.width - pad * 2), height: Math.round(r.height - pad * 2),
    };
  }

  function scheduleWatchBounds() {
    if (!desk || !watchOn || destroyed || watchRaf) return;
    watchRaf = requestAnimationFrame(() => { watchRaf = 0; syncWatchView(); });
  }

  function watchHideView() {
    if (!desk || !watchViewShown) return;
    watchViewShown = false;
    try { desk.hideView(); } catch (e) { /* ignore */ }
  }

  function syncWatchView() {
    if (!desk || destroyed) return;
    if (!watchOn || watchTabGone || !watchTabKey) { watchHideView(); return; }
    const b = watchBounds();
    if (!b || b.off) { watchHideView(); return; }
    const bkey = `${b.x},${b.y},${b.width},${b.height}`;
    if (bkey !== lastWatchBoundsKey) {
      lastWatchBoundsKey = bkey;
      desk.setBounds(b);
    }
    if (watchViewShown) return;
    // 先激活运行标签页，再把原生视图显示到预览区上方（WebContentsView 永远盖在 DOM 之上）
    const token = ++watchToken;
    showWatchHint('正在载入内嵌运行画面…', true);
    desk.tabs().then((snap) => {
      if (token !== watchToken || destroyed || !watchOn) return null;
      const hit = ((snap && snap.tabs) || []).find((t) => t.key === watchTabKey);
      if (!hit) {
        watchTabGone = true;
        watchOn = false;
        watchViewShown = false;
        try { desk.hideView(); } catch (e) { /* ignore */ }
        updateWatchChrome();
        renderHead(true);
        return null;
      }
      watchTabId = hit.id;
      watchTabTitle = hit.title || watchTabTitle;
      watchTabUrl = hit.url || watchTabUrl;
      return desk.activateTab(hit.id);
    }).then(() => {
      if (token !== watchToken || destroyed || !watchOn || watchTabGone) return;
      const b2 = watchBounds();
      if (!b2 || b2.off) return;
      watchViewShown = true;
      desk.setBounds(b2);
      desk.showView();
      showWatchHint('', false);
      updateWatchChrome();
    }).catch(() => { /* ignore */ });
  }

  function setWatch(on, manual = false) {
    if (!desk) return;
    const can = !!watchTabKey && !watchTabGone;
    if (on && !can) {
      if (manual) toast('本次运行没有可观看的内嵌标签页（使用了独立浏览器，或标签页已关闭）', 'err', 3200);
      on = false;
    }
    if (manual) watchPref = !!on;
    if (watchOn === on) { updateWatchChrome(); renderHead(true); return; }
    watchOn = on;
    if (!on) { watchFull = false; page.classList.remove('watch-full'); }
    watchToken++;
    if (!on) watchHideView();
    updateWatchChrome();
    renderHead(true);
    if (on) {
      requestAnimationFrame(() => { scheduleWatchBounds(); setTimeout(scheduleWatchBounds, 80); });
    }
  }

  function toggleWatch() { setWatch(!watchOn, true); }

  // ---------------- 运行控制 / 轮询 ----------------
  async function stopRun() {
    try { await api('POST', `/api/runs/${runId}/stop`); toast('已发送停止信号', 'ok'); setTimeout(poll, 400); }
    catch (e) { toast(e.message, 'err'); }
  }

  // 断点续跑：复用本次运行记录，从上次中断的循环迭代继续（已采数据保留，编号接续）
  async function resumeRun() {
    try {
      await api('POST', `/api/runs/${runId}/resume`);
      toast('已从断点继续运行', 'ok');
      setTimeout(() => window.location.reload(), 120);
    } catch (e) { toast(e.message, 'err', 4500); }
  }

  async function poll() {
    if (destroyed) return;
    try {
      const wasLive = isLive();
      run = await api('GET', '/api/runs/' + runId);
      if (desk) updateWatchFromRun();
      renderHead();
      renderStats();

      const newLogs = await api('GET', `/api/runs/${runId}/logs?after_id=${afterId}`);
      if (newLogs.length) {
        afterId = newLogs[newLogs.length - 1].id;
        logs.push(...newLogs);
        if (activeTab === 'logs') {
          if (!logList) renderLogs();
          else renderLogRows({ keepScroll: true });
        }
      }
      updateLiveBar();
      syncTabs();

      // 失败截图在运行过程中出现时，若正停在截图页则刷新
      const shotsSigNow = shotsSigOf(run.shots);
      if (activeTab === 'shots' && shotsSigNow !== shotsSig) renderShots();

      if (wasLive && !isLive()) {
        if (timer) { clearInterval(timer); timer = null; }
        notifyRunDone();
        renderHead(true);
        renderStats(true);
        if (activeTab === 'data' && modelView) await modelView.refresh(statsNow(), run.table_counts || null);
        else renderPanel();
        return;
      }

      // 运行中且正查看数据：约每 1 秒静默刷新行数与明细（新行增量追加，不打断滚动）
      if (isLive() && activeTab === 'data' && modelView && Date.now() - lastDataRefresh > 1100) {
        lastDataRefresh = Date.now();
        modelView.refresh(statsNow(), run.table_counts || null);
      }
    } catch (e) { /* 瞬时网络错误忽略，下个周期重试 */ }
  }
}

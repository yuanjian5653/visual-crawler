// 通用 UI 工具：api / DOM 构造 / 图标 / toast / modal / 格式化
import { icon } from './icons.js?v=20261230d';

export async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch (e) {
    throw new Error('网络错误：' + e.message);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!res.ok) {
    let msg = '请求失败 (' + res.status + ')';
    if (data && data.detail) {
      if (typeof data.detail === 'string') msg = data.detail;
      else if (Array.isArray(data.detail)) msg = data.detail.map(d => d.msg || JSON.stringify(d)).join('；');
      else msg = JSON.stringify(data.detail);
    }
    throw new Error(msg);
  }
  return data;
}

export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k === 'html') node.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') node.value = v;
      else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'draggable' || k === 'readOnly') node[k] = !!v;
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, v);
    }
  }
  appendChildren(node, children);
  return node;
}

/** 生成一个包裹 SVG 图标的 span：ic('save') / ic('plus', 'tool-ic tint-nav') */
export function ic(name, cls = '') {
  const s = document.createElement('span');
  s.className = 'ic' + (cls ? ' ' + cls : '');
  s.innerHTML = icon(name);
  return s;
}

function appendChildren(node, children) {
  for (const c of children) {
    if (c === undefined || c === null || c === false) continue;
    if (Array.isArray(c)) { appendChildren(node, c); continue; }
    if (c instanceof Node) node.appendChild(c);
    else node.appendChild(document.createTextNode(String(c)));
  }
}

let toastTimer = null;
export function toast(msg, kind = 'info', ms = 2600) {
  const t = document.getElementById('toast');
  if (!t) return;
  const ico = kind === 'err' ? 'alert' : kind === 'ok' ? 'check' : 'info';
  t.innerHTML = '';
  t.appendChild(ic(ico, 'toast-ic'));
  t.appendChild(el('span', null, msg));
  t.className = 'toast ' + (kind === 'err' ? 'err' : kind === 'ok' ? 'ok' : 'info');
  // 重新触发入场动画
  void t.offsetWidth;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove('show'); }, ms);
}

export function openModal(title, bodyEl, actions = [], opts = {}) {
  const root = document.getElementById('modalRoot');
  const backdrop = el('div', { class: 'modal-backdrop' });
  // 桌面外壳：原生内嵌视图总在最上层，弹窗打开期间先收起视图，关闭动画结束后再恢复
  const canHold = !!(window.wbDesktop && window.wbDesktop.holdView);
  let held = false;
  if (canHold) { try { window.wbDesktop.holdView(true); held = true; } catch (e) { held = false; } }
  const releaseHold = () => {
    if (!held) return;
    held = false;
    try { window.wbDesktop.holdView(false); } catch (e) { /* ignore */ }
  };
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    backdrop.classList.add('closing');
    const finish = () => { releaseHold(); if (opts.onClose) opts.onClose(); };
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) { backdrop.remove(); finish(); } else { setTimeout(() => { backdrop.remove(); finish(); }, 150); }
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const foot = el('div', { class: 'modal-foot' });
  for (const a of actions) {
    foot.appendChild(el('button', { class: 'btn ' + (a.class || ''), onclick: () => a.onClick ? a.onClick(close) : close() }, a.label));
  }
  if (!actions.length) foot.appendChild(el('button', { class: 'btn', onclick: close }, '关闭'));
  const modal = el('div', { class: 'modal' + (opts.wide ? ' modal-wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    el('div', { class: 'modal-head' },
      el('span', { class: 'modal-title' }, title),
      el('button', { class: 'btn ghost tiny icon-btn', onclick: close, 'aria-label': '关闭', title: '关闭（Esc）' }, ic('x'))),
    el('div', { class: 'modal-body' }, bodyEl),
    foot,
  );
  backdrop.appendChild(modal);
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(); });
  root.appendChild(backdrop);
  document.addEventListener('keydown', onKey);
  const first = modal.querySelector('.modal-body input:not([type="checkbox"]):not([type="radio"]), .modal-body select, .modal-body textarea');
  if (first) setTimeout(() => { try { first.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }, 60);
  return close;
}

export function fmtTime(s) {
  if (!s) return '—';
  return String(s).replace('T', ' ').slice(0, 19);
}

const STATUS_MAP = {
  queued: ['排队中', ''],
  running: ['运行中', 'primary'],
  success: ['成功', 'ok'],
  failed: ['失败', 'err'],
  stopped: ['已停止', 'warn'],
};
export function statusLabel(s) { return (STATUS_MAP[s] || [s || '—', ''])[0]; }
export function statusClass(s) { return (STATUS_MAP[s] || [s, ''])[1]; }
export function esc(s) { return String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); }

/** 状态徽标（带圆点）：renderStatusBadge(run.status, big) */
export function statusBadge(status) {
  return el('span', { class: 'badge ' + statusClass(status) }, el('i', { class: 'bdot' }), statusLabel(status));
}

export function uid(prefix = 'n') { return prefix + '_' + Math.random().toString(36).slice(2, 10); }

// Shell mínimo de Ganttlog. No build step, no framework.
// Provee los helpers globales que po.js consume (api, send, el, esc, toast,
// openModal, closeModal, fmtShortDate, todayISO, VIEW_RENDER, currentView)
// y un router hash de una sola vista: todo vive bajo #/po/*.

// ---------- core helpers ----------
const api = (path, opts) => fetch(`/api${path}`, opts).then((r) => {
  if (!r.ok) throw new Error(`${path} -> ${r.status}`);
  return r.status === 204 ? null : r.json();
});

const send = (path, method, body) => api(path, {
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

const el = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const todayISO = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD local
const fmtShortDate = (iso) => {
  // numérico = epoch de medianoche UTC (como Date.parse('YYYY-MM-DD')) → formatear en UTC
  if (typeof iso === 'number') {
    return new Date(iso).toLocaleDateString('es-PE', { day: '2-digit', month: 'short', timeZone: 'UTC' });
  }
  // 'YYYY-MM-DD' → construir fecha LOCAL (evita el corrimiento de un día por zona horaria)
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  if (!m) return String(iso);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    .toLocaleDateString('es-PE', { day: '2-digit', month: 'short' });
};

// ---------- toast ----------
let toastTimer;
function toast(msg, kind = '') {
  const t = el('toast');
  t.textContent = msg;
  t.className = 'toast show ' + kind;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast ' + kind; }, 2600);
}

// ---------- modal ----------
function openModal(title, bodyHtml, onMount) {
  el('modal-title').textContent = title;
  el('modal-body').innerHTML = bodyHtml;
  el('modal').hidden = false;
  document.body.style.overflow = 'hidden';
  if (onMount) onMount(el('modal-body'));
  const first = el('modal-body').querySelector('input,select,textarea,button');
  if (first) first.focus();
}
function closeModal() {
  el('modal').hidden = true;
  el('modal-body').innerHTML = '';
  document.body.style.overflow = '';
}
el('modal-close').addEventListener('click', closeModal);
el('modal').addEventListener('click', (e) => { if (e.target === el('modal')) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el('modal').hidden) closeModal(); });

// ---------- tema día / noche ----------
// El dataset.theme se fija antes del primer paint en index.html; aquí solo el toggle.
function wireThemeToggle() {
  const btn = el('theme-toggle');
  const apply = (t) => {
    document.documentElement.dataset.theme = t;
    localStorage.setItem('pg-theme', t);
    btn.querySelector('.tt-ico').textContent = t === 'night' ? '☾' : '☀';
    btn.querySelector('.tt-lbl').textContent = t === 'night' ? 'Nocturna' : 'Diurna';
  };
  apply(document.documentElement.dataset.theme || 'night');
  btn.addEventListener('click', () => {
    apply(document.documentElement.dataset.theme === 'night' ? 'day' : 'night');
  });
}

// ---------- título configurable (APP_TITLE del backend) ----------
async function loadMeta() {
  try {
    const meta = await api('/meta');
    if (meta?.title) {
      window.APP_TITLE = meta.title;
      document.title = meta.title;
      const brand = el('app-brand');
      if (brand) brand.textContent = meta.title;
    }
  } catch { /* el default del HTML se queda */ }
}

// ---------- router ----------
// Una sola vista: po.js registra VIEW_RENDER.po y maneja sus sub-rutas
// (#/po/personas, #/po/timeline, #/po/config) y sus filtros dentro del hash.
const VIEW_RENDER = {};

function currentView() {
  // Corta también en '?': los filtros viven en el hash
  // (#/po?label=prioridad:alta&person=ana).
  const h = location.hash.replace(/^#\/?/, '').split(/[/?]/)[0];
  return h === 'po' ? 'po' : 'po';
}

function route() {
  if (!location.hash || !/^#\/?po/.test(location.hash)) {
    location.replace('#/po');
    return; // el replace dispara otro hashchange
  }
  // Siempre re-render: las sub-rutas y filtros viven en el hash, así que un
  // cambio de hash debe repintar la vista.
  VIEW_RENDER.po?.();
}
window.addEventListener('hashchange', route);

window.addEventListener('DOMContentLoaded', () => {
  wireThemeToggle();
  loadMeta();
  route();
});

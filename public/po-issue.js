/* ============================================================================
   po-issue.js — PORTAL DEL ISSUE.

   La vista por defecto de un issue, en tres formas con el mismo código:
   modal de vistazo, página propia (#/po/issue/<KEY>, recargable y
   compartible) y, dentro de ambas:
   - Barra de PROPIEDADES a la derecha, todo editable en sitio (guarda al
     cambiar, sin modo edición; «✓ guardado» o el error del servidor en línea).
   - Una columna con título editable, banner de bloqueo, Descripción
     (Ver/Editar), Pasos, Dependencias y Actividad (comentarios + historial
     por campo).

   Se carga DESPUÉS de po.js y usa sus helpers vía window.PO._ (poApi, msgErr,
   labelChip…) y los globales de shell.js (api, esc, toast, openModal,
   closeModal, fmtShortDate). Solo habla con la API: /api/po/*.
   ============================================================================ */

(function () {
  'use strict';

  const P = () => window.PO._;
  const enc = encodeURIComponent;

  // Estado de la vista abierta. Un solo issue a la vez (el modal es único).
  const ST = {
    key: null,
    issue: null,
    people: null,              // /po/people (todas las activas; se filtran por tablero)
    ltByMf: {},                // /po/label-types?tablero=X, cacheado por tablero
    tab: 'desc',
    actFilter: 'all',
    editingBody: false,
    sideOpen: false,           // propiedades desplegadas en pantallas estrechas
    dr: null                   // control de rango de fechas montado
  };

  const ip = (rest) => `/po/issues/${enc(ST.key)}${rest || ''}`;

  // ------------------------------------------------------------ utilidades --

  function hace(ts) {
    const t = Date.parse(ts);
    if (Number.isNaN(t)) return '';
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 45) return 'hace un momento';
    const m = Math.round(s / 60);
    if (m < 60) return `hace ${m} min`;
    const h = Math.round(m / 60);
    if (h < 24) return `hace ${h} h`;
    const d = Math.round(h / 24);
    if (d < 30) return `hace ${d} d`;
    return new Date(t).toLocaleDateString('es', { day: '2-digit', month: 'short', year: 'numeric' });
  }
  const cuando = (ts) => (ts ? new Date(ts).toLocaleString('es',
    { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

  function lsGet(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* capado */ } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch { /* capado */ } }

  const md = (src) => (window.mdToHtml ? window.mdToHtml(String(src || '')) : esc(src || ''));

  /** Prefijos de clave conocidos (los de los tableros del catálogo). */
  function keyRegex() {
    const pre = new Set();
    (P().macros || []).forEach((m) => { if (m.key_prefix) pre.add(String(m.key_prefix).toUpperCase()); });
    const alt = [...pre].map((p) => p.replace(/[^A-Z0-9]/g, '')).filter(Boolean).join('|');
    if (!alt) return null;
    return new RegExp(`\\b(?:${alt})-\\d+\\b`, 'g');
  }

  /**
   * Convierte WEB-12 / OPS-3… en enlaces que abren ese issue. Se hace AQUÍ,
   * sobre el DOM ya pintado, y no en po-md.js: ese renderer es genérico y no
   * debe saber de claves de issue.
   */
  function linkifyKeys(root) {
    if (!root) return;
    const re = keyRegex();
    if (!re) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (n.parentElement && n.parentElement.closest('a, code, pre, textarea, button')) return NodeFilter.FILTER_REJECT;
        re.lastIndex = 0;
        return re.test(n.nodeValue) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach((n) => {
      const frag = document.createDocumentFragment();
      const s = n.nodeValue;
      let last = 0;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(s))) {
        if (m.index > last) frag.appendChild(document.createTextNode(s.slice(last, m.index)));
        const a = document.createElement('a');
        a.href = `#/po/issue/${m[0]}`;
        a.className = 'poi-key';
        a.dataset.key = m[0];
        a.textContent = m[0];
        frag.appendChild(a);
        last = m.index + m[0].length;
      }
      if (last < s.length) frag.appendChild(document.createTextNode(s.slice(last)));
      n.parentNode.replaceChild(frag, n);
    });
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* http sin contexto seguro */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }

  // ------------------------------------------------------------- catálogos --

  async function loadPeople() {
    if (!ST.people) ST.people = await api('/po/people');
    return ST.people;
  }
  async function loadLabelTypes(mf) {
    if (!mf) return [];
    if (!ST.ltByMf[mf]) ST.ltByMf[mf] = await api(`/po/label-types?tablero=${enc(mf)}`);
    return ST.ltByMf[mf];
  }
  async function ensureMacros() {
    if (!(P().macros || []).length) P().macros = await api('/po/tableros');
  }
  /** Personas elegibles: las del tablero del issue + las globales + las ya asignadas. */
  function peopleFor(issue) {
    const asignadas = new Set((issue.assignees || []).map((a) => a.handle));
    return (ST.people || []).filter((p) => !p.tablero || p.tablero === issue.tablero || asignadas.has(p.handle));
  }
  function bySegment(people) {
    const groups = [];
    const seen = new Map();
    people.forEach((p) => {
      const k = p.segment || '';
      if (!seen.has(k)) {
        const g = { name: p.segment_name || 'Sin segmento', color: p.segment_color, items: [] };
        seen.set(k, g); groups.push(g);
      }
      seen.get(k).items.push(p);
    });
    return groups;
  }
  const personName = (handle) => ((ST.people || []).find((p) => p.handle === handle) || {}).name || handle;

  // ------------------------------------------------------------------ abrir --
  //
  // Dos formas de ver un issue, mismo código:
  //   modal → vistazo rápido desde el kanban / Gantt / por persona;
  //   page  → el PORTAL del issue en #/po/issue/<KEY> (recargable, compartible).

  /** Carga issue + catálogos. Devuelve el issue o null (ya avisó). */
  async function load(key) {
    key = String(key || '').trim().toUpperCase();
    if (!key) return null;
    let issue;
    try {
      issue = await P().poApi(`/po/issues/${enc(key)}`);
    } catch (err) {
      toast(err.status === 404 ? `${key} no existe` : 'No se pudo abrir el issue', 'bad');
      return null;
    }
    // Los catálogos son opcionales: sin ellos la vista se pinta igual.
    await Promise.all([
      ensureMacros().catch(() => {}),
      loadPeople().catch(() => {}),
      loadLabelTypes(issue.tablero).catch(() => {})
    ]);
    if (ST.key !== issue.key) {
      ST.editingBody = false;
      ST.actFilter = 'all';
    }
    ST.key = issue.key;
    ST.issue = issue;
    return issue;
  }

  /** Vistazo en modal (lo que abre una tarjeta del kanban). */
  async function open(key) {
    const issue = await load(key);
    if (!issue) return;
    ST.mode = 'modal';
    openModal(issue.key, `<div class="poi poi-mode-modal" data-key="${esc(issue.key)}"></div>`, (body) => {
      ST.root = body.querySelector('.poi');
      paintPortal();
    });
    const a = document.activeElement;
    if (a && a.matches && a.matches('input, textarea, select')) a.blur();
  }

  /** Página completa: el portal (#/po/issue/KEY). */
  async function page(key) {
    const host = el('po-root');
    if (!host) return;
    if (el('modal') && !el('modal').hidden && document.querySelector('#modal-body .poi')) closeModal();
    host.innerHTML = '<div class="chart-empty">Cargando…</div>';
    const issue = await load(key);
    if (!issue) {
      host.innerHTML = `<div class="poi-page"><p class="poi-hint">No se pudo abrir ${esc(String(key))}.</p>
        <a class="btn btn-sm" href="#/po">← Volver al tablero</a></div>`;
      return;
    }
    if (!host.isConnected) return;
    ST.mode = 'page';
    host.innerHTML = `<div class="poi poi-page poi-mode-${ST.mode}" data-key="${esc(issue.key)}"></div>`;
    ST.root = host.querySelector('.poi');
    window.scrollTo(0, 0);
    return paintPortal();
  }

  function isOpen(key) {
    const m = el('modal');
    return !!(m && !m.hidden && document.querySelector(`#modal-body .poi[data-key="${CSS.escape(String(key).toUpperCase())}"]`));
  }

  const mfLabel = (i) => esc((i.tablero_emoji ? i.tablero_emoji + ' ' : '') + (i.tablero_name || i.tablero || ''));
  const pageHash = (k) => `#/po/issue/${k}`;

  // ---------------------------------------------------------------- portal --

  function paintPortal() {
    const r = ST.root;
    r.innerHTML = `
      <header class="poi-toolbar" id="poi-toolbar"></header>
      <div class="poi-grid">
        <div class="poi-main">
          <div id="poi-head"></div>
          <section class="poi-sec" id="poi-sec-desc"></section>
          <section class="poi-sec" id="poi-sec-steps"></section>
          <section class="poi-sec" id="poi-sec-deps"></section>
          <section class="poi-sec" id="poi-sec-act"></section>
        </div>
        <aside class="poi-side${ST.sideOpen ? ' open' : ''}" id="poi-side" aria-label="Propiedades">
          <button type="button" class="poi-side-toggle" id="poi-side-toggle" aria-expanded="${ST.sideOpen}">
            <span class="poi-side-lbl">Propiedades</span><span class="poi-side-sum" id="poi-side-sum"></span><span class="poi-caret" aria-hidden="true">▾</span>
          </button>
          <div class="poi-props" id="poi-props"></div>
        </aside>
      </div>`;
    r.querySelector('#poi-side-toggle').addEventListener('click', () => {
      ST.sideOpen = !ST.sideOpen;
      r.querySelector('#poi-side').classList.toggle('open', ST.sideOpen);
      r.querySelector('#poi-side-toggle').setAttribute('aria-expanded', String(ST.sideOpen));
    });
    renderToolbar();
    renderHead();
    renderSide();
    renderDesc();
    renderSteps(el('poi-sec-steps'));
    renderDeps();
    renderActivity();
  }

  function renderToolbar() {
    const host = el('poi-toolbar');
    if (!host) return;
    const i = ST.issue;
    const modal = ST.mode === 'modal';
    host.innerHTML = `
      <nav class="poi-crumbs" aria-label="Ruta">
        ${modal ? '' : '<a class="poi-back" href="#/po">← Volver al tablero</a><span class="poi-sep" aria-hidden="true">·</span>'}
        ${i.tablero ? `<a href="#/po?tablero=${enc(i.tablero)}" title="Tablero de ${esc(i.tablero_name || i.tablero)}">${mfLabel(i)}</a><span class="poi-sep" aria-hidden="true">›</span>` : ''}
        <b class="poi-crumb-key">${esc(i.key)}</b>
      </nav>
      <div class="poi-tools">
        <button type="button" class="btn btn-ghost btn-sm poi-ibtn" data-tool="copy" title="Copiar enlace" aria-label="Copiar enlace">⧉</button>
        ${modal ? `<a class="btn btn-ghost btn-sm poi-ibtn" href="${pageHash(i.key)}" data-nav title="Abrir en página completa" aria-label="Abrir en página completa">⤢</a>` : ''}
        <div class="poi-menu">
          <button type="button" class="btn btn-ghost btn-sm poi-ibtn" data-tool="more" aria-haspopup="menu" aria-expanded="false"
             title="Más acciones" aria-label="Más acciones">⋯</button>
          <div class="poi-menu-pop" role="menu" hidden>
            <button type="button" role="menuitem" data-tool="edit-all">✎ Editar todo</button>
            <button type="button" role="menuitem" data-tool="copy-key">⧉ Copiar clave</button>
            <a role="menuitem" href="#/po/timeline${i.tablero ? `?tablero=${enc(i.tablero)}` : ''}" data-nav>▤ Abrir en Gantt</a>
            <span class="poi-menu-note">Creado ${esc(hace(i.created_at))}</span>
          </div>
        </div>
        ${modal ? '<button type="button" class="btn btn-ghost btn-sm poi-ibtn" data-tool="close" title="Cerrar (Esc)" aria-label="Cerrar (Esc)">✕</button>' : ''}
      </div>`;

    // Navegar desde el modal: se cierra primero (el hash manda después).
    host.querySelectorAll('[data-nav]').forEach((a) => a.addEventListener('click', () => {
      if (ST.mode === 'modal') closeModal();
    }));
    const pop = host.querySelector('.poi-menu-pop');
    const more = host.querySelector('[data-tool="more"]');
    const setMenu = (on) => { pop.hidden = !on; more.setAttribute('aria-expanded', String(on)); };
    host.querySelectorAll('[data-tool]').forEach((b) => b.addEventListener('click', async (e) => {
      const t = b.dataset.tool;
      if (t === 'more') { e.stopPropagation(); setMenu(pop.hidden); return; }
      setMenu(false);
      if (t === 'copy') {
        const url = `${location.origin}${location.pathname}${pageHash(i.key)}`;
        const ok = await copyText(url);
        toast(ok ? `Enlace a ${i.key} copiado` : url, ok ? 'good' : undefined);
      } else if (t === 'copy-key') {
        const ok = await copyText(i.key);
        toast(ok ? `${i.key} copiado` : i.key, ok ? 'good' : undefined);
      } else if (t === 'edit-all') {
        window.PO.openIssue(i.key, 'editar');
      } else if (t === 'close') {
        closeModal();
      }
    }));
  }

  // Un clic fuera cierra el menú ⋯.
  document.addEventListener('click', (e) => {
    document.querySelectorAll('.poi-menu-pop:not([hidden])').forEach((p) => {
      if (!p.parentElement.contains(e.target)) {
        p.hidden = true;
        const b = p.parentElement.querySelector('[data-tool="more"]');
        if (b) b.setAttribute('aria-expanded', 'false');
      }
    });
  });

  // Delegado: en el MODAL, un WEB-12 enlazado abre ese issue en el mismo modal.
  // En la página, el <a href="#/po/issue/WEB-12"> navega solo.
  document.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('#modal-body .poi a.poi-key');
    if (!a) return;
    e.preventDefault();
    open(a.dataset.key);
  });

  /** Tras guardar: el servidor manda. Repinta la vista (y el kanban de detrás si es modal). */
  async function applyFresh(fresh) {
    const mfChanged = fresh.tablero !== ST.issue.tablero;
    ST.issue = fresh;
    if (mfChanged) await loadLabelTypes(fresh.tablero).catch(() => {});
    renderToolbar();
    renderHead();
    renderSide();
    renderDeps();
    renderActivity();
    renderSteps(el('poi-sec-steps'));
    if (ST.mode === 'modal') P().renderPO();
  }

  /** Re-pide el detalle (las rutas de checklist no traen el hilo). */
  async function refetch() {
    const fresh = await P().poApi(ip());
    await applyFresh(fresh);
  }

  // ------------------------------------------------------- cabecera / título --

  function renderHead() {
    const host = el('poi-head');
    if (!host) return;
    const i = ST.issue;
    const stc = (P().STATUS_COLOR || {})[i.status] || 'var(--muted)';
    host.innerHTML = `
      <h1 class="poi-title" id="poi-title" tabindex="0" title="Clic para editar el título">${esc(i.title)}</h1>
      <div class="poi-metaline">
        <span class="poi-badge-st" style="--stc:${stc}">${esc(window.PO.STATUS_LABEL[i.status] || i.status)}</span>
        ${i.status === 'blocked' ? '<span class="poi-pill" data-st="bloqueada">⛔ bloqueado</span>' : ''}
        ${i.gantt_name ? `<span class="poi-hint">Gantt: <b>${esc(i.gantt_name)}</b></span>` : ''}
        <span class="poi-hint" title="${esc(cuando(i.updated_at))}">Actualizado ${esc(hace(i.updated_at))}</span>
      </div>
      <div class="poi-err" id="poi-title-err" hidden></div>
      ${i.status === 'blocked' ? `<div class="poi-blocked" role="status" id="poi-blocked">
        <span>⛔ <b>Bloqueado:</b> ${esc(i.blocked_reason || '—')}</span>
        <button type="button" class="poi-x" id="poi-block-edit" title="Editar el motivo" aria-label="Editar el motivo del bloqueo">✎</button>
      </div>` : ''}`;
    const be = host.querySelector('#poi-block-edit');
    if (be) be.addEventListener('click', () => {
      const box = host.querySelector('#poi-blocked');
      box.innerHTML = `<div class="poi-blockedit">
        <textarea id="poi-block-ta" rows="2" aria-label="Motivo del bloqueo">${esc(i.blocked_reason || '')}</textarea>
        <div class="poi-row-actions">
          <button type="button" class="btn btn-ghost btn-sm" id="poi-block-c">Cancelar</button>
          <button type="button" class="btn btn-primary btn-sm" id="poi-block-s">Guardar motivo</button>
        </div></div>`;
      const ta = box.querySelector('#poi-block-ta');
      ta.focus();
      box.querySelector('#poi-block-c').addEventListener('click', renderHead);
      const save = async () => {
        const v = ta.value.trim();
        if (!v) { toast('El motivo es obligatorio', 'bad'); ta.focus(); return; }
        try {
          await applyFresh(await P().poApi(ip(), 'PATCH', { status: 'blocked', blocked_reason: v }));
          toast('Motivo guardado', 'good');
        } catch (err) {
          const e2 = el('poi-title-err');
          if (e2) { e2.hidden = false; e2.textContent = P().msgErr(err); }
        }
      };
      box.querySelector('#poi-block-s').addEventListener('click', save);
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); renderHead(); }
      });
    });
    const h = host.querySelector('#poi-title');
    const edit = () => {
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'poi-title-input';
      input.value = i.title;
      input.setAttribute('aria-label', 'Título');
      h.replaceWith(input);
      input.focus();
      input.select();
      let done = false;
      const finish = async (save) => {
        if (done) return;
        done = true;
        const v = input.value.trim();
        if (!save || !v || v === i.title) {
          if (save && !v) toast('El título no puede quedar vacío', 'bad');
          renderHead();
          return;
        }
        try {
          await applyFresh(await P().poApi(ip(), 'PATCH', { title: v }));
          toast('Título guardado', 'good');
        } catch (err) {
          renderHead();
          const e = el('poi-title-err');
          if (e) { e.hidden = false; e.textContent = P().msgErr(err); }
        }
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
      });
      input.addEventListener('blur', () => finish(true));
    };
    h.addEventListener('click', edit);
    h.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); edit(); } });
  }

  // ------------------------------------------------------------ propiedades --

  const STATUS_COL = () => P().STATUS_COLOR || {};

  function prop(id, label, ctl, extra) {
    return `<div class="poi-prop${extra ? ' ' + extra : ''}" data-prop="${id}">
      <div class="poi-prop-lbl"><span>${label}</span><span class="poi-st" aria-live="polite"></span></div>
      <div class="poi-prop-ctl">${ctl}</div>
      <div class="poi-err" hidden></div>
    </div>`;
  }

  function setSt(id, text, kind) {
    const row = document.querySelector(`#poi-props .poi-prop[data-prop="${id}"]`);
    if (!row) return;
    const st = row.querySelector('.poi-st');
    st.textContent = text;
    st.className = 'poi-st' + (kind ? ' ' + kind : '');
    if (kind === 'ok') setTimeout(() => { if (st.isConnected && st.textContent === text) st.textContent = ''; }, 2200);
  }
  function showErr(id, msg) {
    const row = document.querySelector(`#poi-props .poi-prop[data-prop="${id}"]`);
    if (!row) { toast(msg, 'bad'); return; }
    const e = row.querySelector('.poi-err');
    e.hidden = false;
    e.textContent = msg;
  }

  /** PATCH de una o varias propiedades; el error del servidor queda en su fila. */
  async function savePatch(patch, id) {
    setSt(id, 'guardando…');
    try {
      const fresh = await P().poApi(ip(), 'PATCH', patch);
      await applyFresh(fresh);
      setSt(id, '✓ guardado', 'ok');
      return true;
    } catch (err) {
      renderSide();                               // vuelve al valor del servidor
      setSt(id, 'no se guardó', 'bad');
      showErr(id, P().msgErr(err, 'No se pudo guardar'));
      return false;
    }
  }

  function renderSide() {
    const host = el('poi-props');
    if (!host) return;
    if (ST.dr && ST.dr.destroy) { try { ST.dr.destroy(); } catch { /* ya cerrado */ } }
    const i = ST.issue;
    const own = P().owner(i);
    const secs = new Set(P().seconds(i).map((s) => s.handle));
    const people = peopleFor(i);
    const lts = (ST.ltByMf[i.tablero] || []).filter((t) => t.labels.length);
    const active = new Set((i.labels || []).map((l) => `${l.type_key}:${l.key}`));
    const pr = P().urlSegura(i.pr_url);

    const sum = el('poi-side-sum');
    if (sum) sum.textContent = [window.PO.STATUS_LABEL[i.status], `P${i.priority}`, own ? own.name.split(' ')[0] : null]
      .filter(Boolean).join(' · ');

    // Etiquetas del issue que NO están en el catálogo de su tablero (p. ej.
    // tras mudarlo): se enseñan aparte para poder quitarlas, no se esconden.
    const enCatalogo = new Set(lts.flatMap((t) => t.labels.map((l) => `${t.key}:${l.key}`)));
    const huerfanas = (i.labels || []).filter((l) => !enCatalogo.has(`${l.type_key}:${l.key}`));

    host.innerHTML = [
      prop('status', 'Estado', `
        <select id="poi-status" class="poi-sel" data-st="${esc(i.status)}" style="--stc:${STATUS_COL()[i.status] || 'var(--muted)'}">
          ${window.PO.STATUSES.map(([s, l]) => `<option value="${s}"${s === i.status ? ' selected' : ''}>${esc(l)}</option>`).join('')}
        </select>
        <div class="poi-blockask" id="poi-blockask"${i.status === 'blocked' ? '' : ' hidden'}>
          <textarea id="poi-block-reason" rows="2" placeholder="¿Qué lo bloquea? (obligatorio)">${esc(i.blocked_reason || '')}</textarea>
          <div class="poi-row-actions">
            <button type="button" class="btn btn-ghost btn-sm" id="poi-block-cancel"${i.status === 'blocked' ? ' hidden' : ''}>Cancelar</button>
            <button type="button" class="btn btn-primary btn-sm" id="poi-block-ok">${i.status === 'blocked' ? 'Actualizar motivo' : 'Bloquear'}</button>
          </div>
        </div>`),
      prop('priority', 'Prioridad', `<select id="poi-priority" class="poi-sel">${P().PRIORITIES.map(([v, l]) =>
        `<option value="${v}"${v === i.priority ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`),
      prop('responsable', 'Responsable', `<select id="poi-owner" class="poi-sel">
          <option value="">— sin responsable —</option>
          ${bySegment(people).map((g) => `<optgroup label="${esc(g.name)}">${g.items.map((p) =>
            `<option value="${esc(p.handle)}"${own && own.handle === p.handle ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</optgroup>`).join('')}
        </select>`),
      prop('secundarios', 'Secundarios', people.length ? `<div class="poi-chips">${people.map((p) =>
        `<label class="poi-pchip${secs.has(p.handle) ? ' on' : ''}" title="${esc(p.name)}${p.segment_name ? ' · ' + esc(p.segment_name) : ''}">
          <input type="checkbox" value="${esc(p.handle)}"${secs.has(p.handle) ? ' checked' : ''}><span>${esc(p.name.split(' ')[0])}</span></label>`).join('')}</div>`
        : '<p class="poi-hint">No hay personas en este tablero.</p>'),
      prop('labels', 'Etiquetas', `<div id="poi-labels">${lts.map((t) => `
          <div class="poi-lgroup">
            <span class="poi-lgroup-name">${esc(t.name)}</span>
            <div class="poi-chips">${t.labels.map((l) => {
              const ref = `${t.key}:${l.key}`;
              return `<button type="button" class="po-chip po-chip-btn${active.has(ref) ? ' on' : ''}" style="--chip:${esc(l.color)}"
                data-label="${esc(ref)}" data-type="${esc(t.key)}" aria-pressed="${active.has(ref)}">${esc(l.name)}</button>`;
            }).join('')}</div>
          </div>`).join('') || '<p class="poi-hint">Sin etiquetas en el catálogo de este tablero.</p>'}
          ${huerfanas.length ? `<div class="poi-lgroup"><span class="poi-lgroup-name">Fuera de este tablero</span>
            <div class="poi-chips">${huerfanas.map((l) => `<button type="button" class="po-chip po-chip-btn on" style="--chip:${esc(l.color)}"
              data-label="${esc(l.type_key + ':' + l.key)}" data-type="${esc(l.type_key)}" title="Quitar">${esc(l.name)} ✕</button>`).join('')}</div></div>` : ''}
        </div>`),
      prop('fechas', 'Fechas', '<div id="poi-fechas"></div>'),
      prop('tablero', 'Tablero', `<select id="poi-mf" class="poi-sel">${P().mfOptions(i.tablero)}</select>`),
      prop('repo', 'Repositorio', `<input type="text" id="poi-repo" value="${esc(i.repo_own || '')}"
          placeholder="${i.repo && !i.repo_own ? 'heredado: ' + esc(i.repo) : 'owner/repo'}" autocomplete="off">
          ${i.repo && !i.repo_own ? `<small class="poi-hint">Vacío = hereda <b>${esc(i.repo)}</b> del tablero.</small>` : ''}`),
      prop('pr_url', 'PR', `<div class="poi-inline">
          <input type="url" id="poi-pr" value="${esc(i.pr_url || '')}" placeholder="https://github.com/owner/repo/pull/12" autocomplete="off">
          ${pr ? `<a class="btn btn-ghost btn-sm poi-ext" href="${esc(pr)}" target="_blank" rel="noopener" title="Abrir la PR">↗</a>` : ''}
        </div>`),
      prop('gantt_name', 'Nombre corto (Gantt)', `<input type="text" id="poi-gantt" maxlength="60" value="${esc(i.gantt_name || '')}"
          placeholder="${esc(i.title.slice(0, 40))}" autocomplete="off">`),
      `<dl class="poi-meta">
        <dt>Fuente</dt><dd>${i.source_ref ? esc(i.source_ref) : '—'}</dd>
        <dt>Creado</dt><dd title="${esc(cuando(i.created_at))}">${esc(cuando(i.created_at))}</dd>
        <dt>Actualizado</dt><dd title="${esc(cuando(i.updated_at))}">${esc(hace(i.updated_at))}</dd>
      </dl>`
    ].join('');
    wireSide(host);
  }

  function wireSide(host) {
    const i = ST.issue;
    const $ = (s) => host.querySelector(s);

    // Estado: «Bloqueado» pide el motivo en línea ANTES de guardar.
    const sel = $('#poi-status');
    const ask = $('#poi-blockask');
    sel.addEventListener('change', () => {
      if (sel.value === 'blocked') {
        ask.hidden = false;
        $('#poi-block-cancel').hidden = false;
        $('#poi-block-reason').focus();
        return;
      }
      savePatch({ status: sel.value }, 'status');
    });
    $('#poi-block-cancel').addEventListener('click', () => { sel.value = i.status; ask.hidden = true; });
    const block = () => {
      const reason = $('#poi-block-reason').value.trim();
      if (!reason) {
        showErr('status', 'El motivo del bloqueo es obligatorio');
        $('#poi-block-reason').focus();
        return;
      }
      savePatch({ status: 'blocked', blocked_reason: reason }, 'status');
    };
    $('#poi-block-ok').addEventListener('click', block);
    $('#poi-block-reason').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); block(); }
    });

    $('#poi-priority').addEventListener('change', (e) => savePatch({ priority: Number(e.target.value) }, 'priority'));
    $('#poi-owner').addEventListener('change', (e) => savePatch({ responsable: e.target.value || null }, 'responsable'));

    host.querySelectorAll('.poi-pchip input').forEach((cb) => cb.addEventListener('change', () => {
      cb.closest('.poi-pchip').classList.toggle('on', cb.checked);
      const list = [...host.querySelectorAll('.poi-pchip input:checked')].map((x) => x.value);
      savePatch({ secundarios: list }, 'secundarios');
    }));

    // Etiquetas: radio dentro de su grupo (una por tipo, el servidor lo exige).
    host.querySelectorAll('#poi-labels .po-chip-btn').forEach((b) => b.addEventListener('click', () => {
      const ref = b.dataset.label;
      const type = b.dataset.type;
      const estaba = b.classList.contains('on');
      const refs = (i.labels || []).map((l) => `${l.type_key}:${l.key}`).filter((r) => r.split(':')[0] !== type);
      if (!estaba) refs.push(ref);
      savePatch({ labels: refs }, 'labels');
    }));

    ST.dr = window.PoDateRange ? window.PoDateRange.mount($('#poi-fechas'), {
      start: i.start_date ? String(i.start_date).slice(0, 10) : null,
      end: i.due_date ? String(i.due_date).slice(0, 10) : null,
      onChange(a, b) {
        const s0 = i.start_date ? String(i.start_date).slice(0, 10) : null;
        const d0 = i.due_date ? String(i.due_date).slice(0, 10) : null;
        if ((a || null) === s0 && (b || null) === d0) return;
        savePatch({ start_date: a || null, due_date: b || null }, 'fechas');
      }
    }) : null;

    // Tablero: un 400 de alcance (etiqueta o persona de otro frente) se
    // enseña tal cual en la fila; nada se traga.
    $('#poi-mf').addEventListener('change', (e) => savePatch({ tablero: e.target.value }, 'tablero'));

    const onText = (sel2, id, field, toVal) => {
      const inp = $(sel2);
      const orig = inp.value;
      const commit = () => { if (inp.value.trim() !== orig.trim()) savePatch({ [field]: toVal(inp.value.trim()) }, id); };
      inp.addEventListener('change', commit);
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); inp.value = orig; inp.blur(); }
      });
    };
    // `repo` edita el PROPIO (repo_own): el heredado no se copia como suyo.
    onText('#poi-repo', 'repo', 'repo', (v) => v || null);
    onText('#poi-pr', 'pr_url', 'pr_url', (v) => v || null);
    onText('#poi-gantt', 'gantt_name', 'gantt_name', (v) => v);

  }

  // ------------------------------------------------------------- secciones --

  const secHead = (title, extra) => `<div class="poi-sec-head"><h2>${title}</h2>${extra || ''}</div>`;

  // ============================================================ DESCRIPCIÓN

  function renderDesc() {
    const host = el('poi-sec-desc');
    if (!host) return;
    const i = ST.issue;
    const ed = ST.editingBody;
    host.innerHTML = `
      ${secHead('Descripción', `<div class="poi-toggle" role="group" aria-label="Modo de la descripción">
        <button type="button" data-m="view" class="${ed ? '' : 'on'}" aria-pressed="${!ed}">Ver</button>
        <button type="button" data-m="edit" class="${ed ? 'on' : ''}" aria-pressed="${ed}">Editar</button></div>`)}
      ${ed ? `
        <textarea id="poi-body-ta" rows="12" class="po-mono" placeholder="Markdown…" aria-label="Descripción en markdown">${esc(i.body_md || '')}</textarea>
        <div class="poi-row-actions">
          <span class="poi-hint">⌘/Ctrl + Enter guarda · Esc cancela</span>
          <button type="button" class="btn btn-ghost btn-sm" id="poi-body-cancel">Cancelar</button>
          <button type="button" class="btn btn-primary btn-sm" id="poi-body-save">Guardar</button>
        </div>
        <div class="poi-err" id="poi-body-err" hidden></div>`
      : i.body_md
        ? `<div class="po-md poi-md" id="poi-body-view">${md(i.body_md)}</div>`
        : '<button type="button" class="poi-empty-desc" id="poi-body-add">Agrega una descripción…</button>'}`;
    linkifyKeys(host.querySelector('#poi-body-view'));
    const setEd = (on) => { ST.editingBody = on; renderDesc(); if (on) { const t = el('poi-body-ta'); if (t) t.focus(); } };
    host.querySelectorAll('.poi-toggle button').forEach((b) => b.addEventListener('click', () => setEd(b.dataset.m === 'edit')));
    const add = host.querySelector('#poi-body-add');
    if (add) add.addEventListener('click', () => setEd(true));
    if (!ed) return;
    const ta = host.querySelector('#poi-body-ta');
    host.querySelector('#poi-body-cancel').addEventListener('click', () => setEd(false));
    const save = async () => {
      const err = host.querySelector('#poi-body-err');
      err.hidden = true;
      try {
        const fresh = await P().poApi(ip(), 'PATCH', { body_md: ta.value });
        ST.editingBody = false;
        await applyFresh(fresh);
        renderDesc();
        toast('Descripción guardada', 'good');
      } catch (e) {
        err.hidden = false;
        err.textContent = P().msgErr(e);
      }
    };
    host.querySelector('#poi-body-save').addEventListener('click', save);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEd(false); }
    });
  }

  // ================================================================== PASOS
  // El checklist: pasos internos del issue (los que tienen fechas salen como
  // sub-barras en el Gantt). `embedded` = pintarlo dentro de otra sección.

  function renderSteps(host, embedded) {
    if (!host) return;
    const i = ST.issue;
    const pasos = i.checklist || [];
    host.hidden = false;
    const pct = i.steps_total ? Math.round((i.steps_done / i.steps_total) * 100) : 0;
    host.innerHTML = `
      ${embedded ? `<h3 class="poi-subh">Pasos ${i.steps_total ? `<span class="kb-count">${i.steps_done}/${i.steps_total}</span>` : ''}</h3>`
        : secHead(`Pasos ${i.steps_total ? `<span class="kb-count">${i.steps_done}/${i.steps_total}</span>` : ''}`)}
      ${i.steps_total ? `<div class="poi-bar" title="${pct}%"><i style="width:${pct}%"></i></div>` : ''}
      <div class="poi-steps">${pasos.map((s, n) => `
        <label class="poi-step${s.done ? ' done' : ''}">
          <input type="checkbox" data-idx="${n}"${s.done ? ' checked' : ''}>
          <span class="poi-step-lbl">${esc(s.label)}</span>
          <em>${[s.start_date, s.due_date].filter(Boolean).map((d) => esc(fmtShortDate(d))).join(' → ')}</em>
        </label>`).join('') || '<p class="poi-hint">Sin pasos.</p>'}</div>
      <div class="poi-inline poi-step-add">
        <input type="text" class="poi-step-new" placeholder="Nuevo paso…" autocomplete="off" aria-label="Nuevo paso">
        <button type="button" class="btn btn-sm poi-step-addbtn">Añadir paso</button>
      </div>
      <div class="poi-err poi-steps-err" hidden></div>`;
    const stepsErr = (m) => { const e = host.querySelector('.poi-steps-err'); e.hidden = !m; e.textContent = m || ''; };
    host.querySelectorAll('.poi-step input[type="checkbox"]').forEach((cb) => cb.addEventListener('change', async () => {
      try {
        await P().poApi(ip(`/checklist/${cb.dataset.idx}`), 'PATCH', { done: cb.checked });
        await refetch();
      } catch (e) {
        cb.checked = !cb.checked;
        stepsErr(P().msgErr(e));
      }
    }));
    const addStep = async () => {
      const inp = host.querySelector('.poi-step-new');
      const label = inp.value.trim();
      if (!label) { inp.focus(); return; }
      try {
        await P().poApi(ip('/checklist'), 'PUT', { checklist: [...(i.checklist || []), { label, done: false }] });
        await refetch();
        const again = document.querySelector('.poi-step-new');
        if (again) again.focus();
      } catch (e) { stepsErr(P().msgErr(e)); }
    };
    host.querySelector('.poi-step-addbtn').addEventListener('click', addStep);
    host.querySelector('.poi-step-new').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addStep(); } });
  }

  // ===================================================== DEPENDENCIAS

  function renderDeps() {
    const host = el('poi-sec-deps');
    if (!host) return;
    const i = ST.issue;
    const row = (d, del) => `
      <li><a href="${pageHash(esc(d.key))}" class="poi-key" data-key="${esc(d.key)}">${esc(d.key)}</a>
        <span class="poi-dep-title" title="${esc(d.title)}">${esc(d.title)}</span>
        <span class="po-row-status" data-status="${esc(d.status)}">${esc(window.PO.STATUS_LABEL[d.status] || d.status)}</span>
        ${del ? `<button type="button" class="poi-x" data-dep="${esc(d.key)}" title="Quitar dependencia" aria-label="Quitar dependencia ${esc(d.key)}">✕</button>` : ''}
      </li>`;
    host.innerHTML = `
      ${secHead('Dependencias')}
      <div class="poi-deps-grid">
        <div>
          <h3 class="poi-subh">Depende de</h3>
          <ul class="poi-deps">${(i.depends_on || []).map((d) => row(d, true)).join('') || '<li class="poi-hint">Ninguna.</li>'}</ul>
          <div class="poi-inline">
            <input type="text" id="poi-dep-new" placeholder="WEB-12" autocomplete="off" autocapitalize="characters" aria-label="Clave del issue del que depende">
            <button type="button" class="btn btn-sm" id="poi-dep-add">Añadir</button>
          </div>
          <div class="poi-err" id="poi-dep-err" hidden></div>
        </div>
        <div>
          <h3 class="poi-subh">Bloquea a</h3>
          <ul class="poi-deps">${(i.blocks || []).map((d) => row(d, false)).join('') || '<li class="poi-hint">Nadie depende de este issue.</li>'}</ul>
        </div>
      </div>`;
    const err = (m) => { const e = host.querySelector('#poi-dep-err'); e.hidden = !m; e.textContent = m || ''; };
    host.querySelectorAll('.poi-x[data-dep]').forEach((b) => b.addEventListener('click', async () => {
      try { await applyFresh(await P().poApi(ip(`/deps/${enc(b.dataset.dep)}`), 'DELETE')); toast('Dependencia quitada', 'good'); }
      catch (e) { err(P().msgErr(e)); }
    }));
    const addDep = async () => {
      const inp = host.querySelector('#poi-dep-new');
      const v = inp.value.trim().toUpperCase();
      if (!v) { inp.focus(); return; }
      try { await applyFresh(await P().poApi(ip('/deps'), 'POST', { depends_on: v })); toast(`Ahora depende de ${v}`, 'good'); }
      catch (e) { err(e.status === 404 ? `${v} no existe` : P().msgErr(e)); }
    };
    host.querySelector('#poi-dep-add').addEventListener('click', addDep);
    host.querySelector('#poi-dep-new').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addDep(); } });
  }

  // =============================================================== ACTIVIDAD

  const FIELD_LABEL = {
    title: 'Título', gantt_name: 'Nombre corto', status: 'Estado', blocked_reason: 'Motivo del bloqueo',
    priority: 'Prioridad', start_date: 'Inicio', due_date: 'Vence', tablero: 'Tablero', repo: 'Repositorio',
    pr_url: 'PR', responsable: 'Responsable', secundarios: 'Secundarios', labels: 'Etiquetas', body_md: 'Descripción'
  };

  function labelName(ref) {
    const [t, k] = String(ref).split(':');
    for (const lts of Object.values(ST.ltByMf)) {
      const tt = lts.find((x) => x.key === t);
      const l = tt && tt.labels.find((x) => x.key === k);
      if (l) return l.name;
    }
    return ref;
  }

  function fmtVal(field, v) {
    if (v == null || v === '') return '<i>vacío</i>';
    const cut = (s) => (String(s).length > 90 ? String(s).slice(0, 90) + '…' : String(s));
    switch (field) {
      case 'status': return esc(window.PO.STATUS_LABEL[v] || v);
      case 'priority': return esc(`P${v}`);
      case 'start_date': case 'due_date': return esc(fmtShortDate(v));
      case 'tablero': {
        const m = (P().macros || []).find((x) => x.key === v);
        return esc(m ? m.name : v);
      }
      case 'responsable': return esc(personName(v));
      case 'secundarios': return esc(String(v).split(', ').map(personName).join(', '));
      case 'labels': return esc(String(v).split(', ').map(labelName).join(', '));
      default: return esc(cut(v));
    }
  }

  function histLine(h) {
    if (h.field === 'body_md') return `<b>Descripción</b> editada <span class="poi-hint">(${esc(h.to_value || 'vacía')})</span>`;
    return `<b>${esc(FIELD_LABEL[h.field] || h.field)}:</b> ${fmtVal(h.field, h.from_value)} <span class="poi-arrow">→</span> ${fmtVal(h.field, h.to_value)}`;
  }

  function activityEntries() {
    const i = ST.issue;
    const out = (i.comments || []).map((c) => ({ t: Date.parse(c.occurred_at || c.created_at) || 0, kind: 'c', c }));
    // El historial se agrupa por (instante, actor): un PATCH que cambia estado
    // y motivo a la vez es UN suceso con dos líneas, no dos sucesos.
    let g = null;
    (i.history || []).forEach((h) => {
      if (g && g.created_at === h.created_at && g.actor === h.actor) { g.rows.push(h); return; }
      g = { created_at: h.created_at, actor: h.actor, rows: [h] };
      out.push({ t: Date.parse(h.created_at) || 0, kind: 'h', g });
    });
    return out.sort((a, b) => a.t - b.t);
  }

  function renderActivity() {
    const host = el('poi-sec-act');
    if (!host) return;
    const all = activityEntries();
    const nC = all.filter((e) => e.kind === 'c').length;
    const nH = all.filter((e) => e.kind === 'h').length;
    const list = all.filter((e) => ST.actFilter === 'all' || (ST.actFilter === 'c' ? e.kind === 'c' : e.kind === 'h'));
    host.innerHTML = `
      ${secHead(`Actividad <span class="kb-count">${all.length}</span>`)}
      <div class="poi-seg" role="group" aria-label="Filtrar actividad">
        ${[['all', `Todo · ${all.length}`], ['c', `Comentarios · ${nC}`], ['h', `Historial · ${nH}`]].map(([k, l]) =>
          `<button type="button" class="${ST.actFilter === k ? 'on' : ''}" data-f="${k}">${l}</button>`).join('')}
      </div>
      <div class="poi-feed">${list.map((e) => (e.kind === 'c'
        ? P().commentHtml(e.c)
        : `<div class="poi-hist">
            <span class="poi-hist-dot" aria-hidden="true"></span>
            <div class="poi-hist-body">
              ${e.g.rows.map((h) => `<div>${histLine(h)}</div>`).join('')}
              <div class="poi-hist-meta">${esc(e.g.actor || '—')} · <span title="${esc(cuando(e.g.created_at))}">${esc(hace(e.g.created_at))}</span></div>
            </div>
          </div>`)).join('') || '<p class="poi-hint">Nada todavía.</p>'}</div>
      <div class="po-comment-new poi-composer">
        <textarea id="poi-c-body" rows="3" placeholder="Añadir un comentario… (⌘/Ctrl + Enter envía)"></textarea>
        <div class="poi-inline poi-composer-row">
          <input type="text" id="poi-c-author" placeholder="Autor (opcional)" autocomplete="off">
          <select id="poi-c-kind" class="poi-sel">
            ${P().SOURCE_KINDS.filter((k) => k !== 'sistema').map((k) => `<option value="${k}">${esc(P().SOURCE_LABEL[k])}</option>`).join('')}
          </select>
          <input type="text" id="poi-c-ref" placeholder="Fuente (opcional)" autocomplete="off">
          <button type="button" class="btn btn-primary btn-sm" id="poi-c-add">Comentar</button>
        </div>
        <div class="poi-err" id="poi-c-err" hidden></div>
      </div>`;
    host.querySelectorAll('.poi-feed .po-md').forEach(linkifyKeys);
    host.querySelectorAll('.poi-seg button').forEach((b) => b.addEventListener('click', () => {
      ST.actFilter = b.dataset.f;
      renderActivity();
    }));
    const send = async () => {
      const ta = host.querySelector('#poi-c-body');
      const text = ta.value.trim();
      if (!text) { ta.focus(); return; }
      try {
        await P().poApi(ip('/comments'), 'POST', {
          body_md: text,
          author: host.querySelector('#poi-c-author').value.trim() || null,
          source_kind: host.querySelector('#poi-c-kind').value,
          source_ref: host.querySelector('#poi-c-ref').value.trim() || null
        });
        toast('Comentario añadido', 'good');
        await refetch();
        const feed = el('poi-sec-act') && el('poi-sec-act').querySelector('.poi-feed');
        if (feed && feed.lastElementChild) feed.lastElementChild.scrollIntoView({ block: 'nearest' });
      } catch (e) {
        const err = host.querySelector('#poi-c-err');
        err.hidden = false;
        err.textContent = P().msgErr(e, 'No se pudo comentar');
      }
    };
    host.querySelector('#poi-c-add').addEventListener('click', send);
    host.querySelector('#poi-c-body').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
    });
  }

  // ---------------------------------------------------------- cierre --------

  // Al cerrar el modal (✕, Escape, clic fuera): olvidar que estaba abierto.
  const modal = el('modal');
  if (modal) {
    new MutationObserver(() => {
      if (!modal.hidden || ST.mode !== 'modal') return;
      ST.mode = null;
      ST.root = null;
    }).observe(modal, { attributes: true, attributeFilter: ['hidden'] });
  }
  // refresh repinta el issue abierto (p. ej. tras un cambio hecho fuera).
  window.PoIssue = { open, page, isOpen, refresh: () => (ST.root ? refetch() : Promise.resolve()) };

  // po.js ya llamó a renderPO en un arranque directo sobre #/po/issue/<KEY>,
  // pero entonces esta vista aún no existía: se vuelve a pedir.
  if (/^#\/po\/issue\//.test(location.hash) && typeof currentView === 'function' && currentView() === 'po') P().renderPO();
})();

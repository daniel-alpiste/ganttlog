/* ============================================================================
   po.js — Ganttlog. Vista única de la app (tableros + kanban + personas +
   Gantt + configuración).

   Se carga DESPUÉS de shell.js y reusa sus globales: api, send, el, esc, toast,
   openModal, closeModal, fmtShortDate, todayISO. Registra VIEW_RENDER.po.

   Un solo nivel: el "tema" es el issue; sus pasos internos son el checklist.
   Por encima solo hay TABLEROS. Frente / categoría / prioridad / quarter son
   ETIQUETAS — el tipo elegido en "Colorear por" es lo que pinta las tarjetas
   y agrupa el Gantt.
   ============================================================================ */

(function () {
  'use strict';

  // Orden del TABLERO, izquierda a derecha (el flujo natural del trabajo).
  const STATUSES = [
    ['backlog',     'Backlog'],
    ['in_progress', 'En curso'],
    ['blocked',     'Bloqueado'],
    ['in_review',   'En revisión'],
    ['done',        'Hecho']
  ];
  const STATUS_LABEL = Object.fromEntries(STATUSES);

  // Orden del GANTT y de la vista por persona, arriba a abajo: lo cerrado
  // primero y el backlog al final. Es el inverso del tablero a propósito —
  // en una lámina se lee antes lo hecho que lo que ni ha empezado.
  const STATUS_TOP_DOWN = ['done', 'in_review', 'blocked', 'in_progress', 'backlog'];
  const STATUS_RANK = Object.fromEntries(STATUS_TOP_DOWN.map((s, i) => [s, i]));

  // Color por estado, para los chips del filtro. Son variables del tema, así
  // que siguen al modo día/noche.
  const STATUS_COLOR = {
    done: 'var(--good)', in_review: 'var(--warn)', blocked: 'var(--bad)',
    in_progress: 'var(--accent-2)', backlog: 'var(--faint)'
  };
  const SOURCE_KINDS = ['manual', 'transcripcion', 'chat', 'correo', 'ia', 'sistema'];
  const SOURCE_LABEL = {
    manual: 'manual', transcripcion: 'transcripción', chat: 'chat',
    correo: 'correo', ia: 'IA', sistema: 'sistema'
  };
  const PRIORITIES = [[1, 'P1 · crítica'], [2, 'P2 · alta'], [3, 'P3 · normal'], [4, 'P4 · baja'], [5, 'P5 · algún día']];

  // Cache del último /board, para no re-pedir catálogos al abrir un modal.
  let BOARD = null;

  // ---------------------------------------------------------- tableros --
  // Partición de PRIMER nivel (p. ej. Web / Ops / Personal). No es un
  // filtro más — decide de qué tablero estamos hablando, y por eso su tira va
  // encima de las pestañas. Todos llegan SIEMPRE en el payload (son el
  // conmutador, no contenido filtrable), así que la tira se pinta igual aunque
  // la selección deje cero issues.
  const MF_LS = 'ganttlog.mf';            // última selección
  const CFG_MF_LS = 'ganttlog.cfg.mf';    // «Ver:» de las categorías en Configuración
  const MF_COMB_LS = 'ganttlog.mf.comb';  // modo "Combinar"
  let MACROS = [];                         // último catálogo conocido

  // localStorage puede estar capado (modo privado del iPad): nunca debe tumbar
  // la vista, así que todo acceso va envuelto.
  function lsGet(key, fb) {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fb : JSON.parse(raw);
    } catch { return fb; }
  }
  function lsSet(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* sin almacenamiento */ }
  }

  /**
   * Tableros seleccionados. El HASH manda; si no trae ninguno se recupera la
   * última selección de localStorage, que es lo que hace que volver a #/po te
   * devuelva donde estabas. Lista vacía = los cuatro (hash limpio, misma
   * doctrina que `hide`).
   *
   * Se descarta la basura igual que en `labelsValidas`: un `mf` desconocido hace
   * que la API responda 400, y un enlace viejo no puede dejar la vista en blanco.
   */
  function mfSeleccion() {
    const enHash = parseHash().params.getAll('tablero').filter((k) => /^[a-z0-9_-]+$/i.test(k));
    if (enHash.length) return [...new Set(enHash)];
    const guardado = lsGet(MF_LS, []);
    return Array.isArray(guardado)
      ? [...new Set(guardado.filter((k) => k && typeof k === 'string'))] : [];
  }

  /** Añade la selección a un query string. Vacía = no se manda `mf` = los cuatro. */
  const conMf = (q) => { mfSeleccion().forEach((k) => q.append('tablero', k)); return q; };

  /** Los tableros que de verdad están EN PANTALLA (la selección, o los activos). */
  function mfEnPantalla() {
    const sel = mfSeleccion();
    const activos = (MACROS || []).filter((m) => m.is_active);
    return sel.length ? activos.filter((m) => sel.includes(m.key)) : activos;
  }
  const mfMultiple = () => mfEnPantalla().length > 1;

  /** Fija la selección en el hash Y en localStorage (que es quien la recuerda). */
  function setMf(keys) {
    const list = [...new Set(keys)];
    lsSet(MF_LS, list);
    const antes = location.hash;
    setParams((p) => {
      p.delete('tablero');
      list.forEach((k) => p.append('tablero', k));
    });
    // Volver a "Todos" desde una selección que venía de localStorage NO cambia
    // el hash (no había `mf` que borrar) y por tanto no dispara hashchange: sin
    // esto la vista se quedaría con la selección vieja.
    if (location.hash === antes) renderPO();
  }

  /** Olvida una selección que la API ya no reconoce (tablero borrado). */
  function olvidarMf() {
    lsSet(MF_LS, []);
    if (parseHash().params.getAll('tablero').length) setParams((p) => p.delete('tablero'));
  }

  /**
   * La tira. Clic simple = ir SOLO a ese tablero (el caso normal, "ir
   * turnando según clickeo"); con "Combinar" marcada, cada clic añade o quita.
   * Es una casilla y no ctrl+clic ni pulsación larga a propósito: esto se usa
   * con el dedo desde el iPad.
   *
   * "Combinar" vive en localStorage y NO en el hash: no cambia lo que se ve,
   * solo lo que hará el próximo clic, y ensuciar con él cada URL compartida
   * sería contar algo que al que la abre no le sirve.
   */
  function renderMacroBar(macros) {
    const host = el('po-mf');
    if (!host) return;
    if (macros && macros.length) MACROS = macros;
    // Un tablero inactivo no sale en la tira (sí en Configuración).
    const lista = (MACROS || []).filter((m) => m.is_active);
    if (!lista.length) { host.innerHTML = ''; return; }

    const sel = new Set(mfSeleccion());
    const todos = !sel.size;
    const comb = lsGet(MF_COMB_LS, false) === true;

    host.innerHTML = `
      <div class="po-mf-strip" role="group" aria-label="Tablero">
        <button type="button" class="po-mf-btn po-mf-all${todos ? ' on' : ''}"
          aria-pressed="${todos}" title="Ver los ${lista.length} tableros a la vez">Todos</button>
        ${lista.map((m) => {
          const on = todos || sel.has(m.key);
          return `<button type="button" class="po-mf-btn${on ? ' on' : ''}${todos ? ' soft' : ''}"
            data-mf="${esc(m.key)}" style="--chip:${esc(m.color)}" aria-pressed="${on}"
            title="${esc(m.name)} · ${m.issue_count} issue(s)">
            ${m.emoji ? `<span class="po-mf-emo">${esc(m.emoji)}</span>` : ''}
            <span class="po-mf-name">${esc(m.name)}</span>
            <span class="po-mf-n">${m.issue_count}</span>
          </button>`;
        }).join('')}
      </div>
      <label class="po-inline-check po-mf-comb"
             title="Con esto marcado, cada clic añade o quita un tablero en vez de saltar a él">
        <input type="checkbox" id="po-mf-comb"${comb ? ' checked' : ''}>
        <span>Combinar</span>
      </label>`;

    host.querySelector('.po-mf-all').addEventListener('click', () => setMf([]));
    host.querySelectorAll('.po-mf-btn[data-mf]').forEach((b) => {
      b.addEventListener('click', () => {
        const k = b.dataset.mf;
        if (!comb) { setMf([k]); return; }
        // Combinar parte de lo que se está VIENDO (vacío = los cuatro), así
        // quitar uno desde "Todos" deja los otros tres en vez de dejar uno.
        const base = sel.size ? [...sel] : lista.map((m) => m.key);
        const next = base.includes(k) ? base.filter((x) => x !== k) : base.concat(k);
        // Quedarse con los cuatro —o con ninguno— es "Todos": hash limpio, y de
        // paso nadie acaba ante un tablero vacío sin salida evidente.
        setMf(next.length === lista.length ? [] : next);
      });
    });
    host.querySelector('#po-mf-comb').addEventListener('change', (e) => {
      lsSet(MF_COMB_LS, e.target.checked);
      renderMacroBar();   // solo cambia qué hará el próximo clic: no hace falta refetch
    });
  }

  /**
   * Distintivo de tablero para tarjetas y filas. Quien lo pinta decide
   * CUÁNDO: solo con más de uno en pantalla, porque con uno solo sería repetir
   * la misma palabra en cada tarjeta.
   */
  function macroDot(issue) {
    if (!issue.tablero) return '';
    return `<span class="po-mf-dot" style="--chip:${esc(issue.tablero_color || '')}"
      title="${esc(issue.tablero_name || issue.tablero)}">${
      esc(issue.tablero_emoji || '●')}</span>`;
  }

  /** Opciones del selector de tablero. Uno inactivo solo sale si es el suyo. */
  function mfOptions(selected) {
    return (MACROS || []).filter((m) => m.is_active || m.key === selected)
      .map((m) => `<option value="${esc(m.key)}"${m.key === selected ? ' selected' : ''}>${
        esc((m.emoji ? m.emoji + ' ' : '') + m.name)}</option>`).join('');
  }

  /** Solo http(s): un `javascript:` en el href sería ejecutable al pinchar. */
  const urlSegura = (u) => (/^https?:\/\//i.test(String(u || '')) ? String(u) : null);

  // ---------------------------------------------------------------- hash ----
  // Los filtros viven en el hash para poder compartir/volver a una vista.
  // Requiere el parche de currentView() en app.js (corta también en '?').

  function parseHash() {
    const raw = location.hash.replace(/^#\/?/, '');
    const qi = raw.indexOf('?');
    const path = qi === -1 ? raw : raw.slice(0, qi);
    const qs = qi === -1 ? '' : raw.slice(qi + 1);
    const parts = path.split('/');
    return { sub: parts[1] || 'board', params: new URLSearchParams(qs) };
  }

  const pathFor = (sub) => (sub === 'board' ? '#/po' : `#/po/${sub}`);

  /**
   * Estados ocultos, en el hash como `?hide=done&hide=backlog`. Se guarda lo
   * OCULTO y no lo visible para que "sin filtro" sea un hash limpio.
   * Se aplica en cliente: así vale igual para tablero, personas y Gantt sin
   * tocar tres endpoints.
   */
  const hiddenStatuses = () => new Set(parseHash().params.getAll('hide'));

  /**
   * Etiquetas del hash que tienen pinta de serlo. Una etiqueta desconocida hace
   * que /board devuelva 400 y el tablero no pinte, así que un enlace viejo con
   * basura no puede tumbar la vista entera: se ignora y ya.
   */
  const labelsValidas = (params) =>
    params.getAll('label').filter((l) => l && l !== 'undefined' && l.includes(':'));

  function applyHide(data) {
    const h = hiddenStatuses();
    if (!h.size) return data;
    return { ...data, issues: (data.issues || []).filter((i) => !h.has(i.status)) };
  }

  function setParams(mutate) {
    const { sub, params } = parseHash();
    mutate(params);
    const qs = params.toString();
    location.hash = pathFor(sub) + (qs ? '?' + qs : '');
  }

  // -------------------------------------------------------------- helpers ----

  const labelRef = (l) => `${l.type_key}:${l.key}`;

  // Un issue cuenta como "nuevo" sus primeros 3 días. Al enseñar el tablero
  // en una revisión, lo primero que hay que poder contestar es qué entró desde la
  // última revisión; leer treinta fechas de creación no es "de un vistazo".
  const NUEVO_MS = 3 * 86400000;
  const nuevoDesde = () => Date.now() - NUEVO_MS;

  /**
   * `cutoff` se calcula UNA vez por render y se pasa hacia abajo: si cada
   * tarjeta llamara a Date.now(), dos issues creados en el mismo lote podrían
   * caer a distinto lado del corte a mitad de pintado.
   * Sin `created_at` no se marca nada (`Date.parse` da NaN y `NaN >= x` es
   * false) — antes callar que inventar una novedad que no consta.
   */
  function isNew(issue, cutoff = nuevoDesde()) {
    return Date.parse(issue && issue.created_at) >= cutoff;
  }

  /**
   * `api()` de app.js descarta el cuerpo del error y deja solo el status. Aquí
   * hace falta el mensaje: las guardas de borrado responden 409 explicando
   * cuántos issues se verían afectados, y eso es justo lo que hay que enseñar.
   */
  async function poApi(path, method = 'GET', body) {
    const r = await fetch('/api' + path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const txt = await r.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch { /* respuesta no-JSON */ }
    if (!r.ok) {
      const err = new Error(data?.error?.message || `${path} → ${r.status}`);
      err.status = r.status;
      err.details = data?.error?.details;
      throw err;
    }
    return data;
  }

  /**
   * Mensaje LEGIBLE de un error de la API. Las validaciones contestan
   * "Validation failed" en `message` y el motivo real en `details`
   * (`{labels: '"Frente: Backend" es de Web'}`) — que es justo lo
   * que hay que enseñar al mudar un issue de tablero: sin eso, el aviso no
   * dice qué etiqueta o qué persona estorba y no hay forma de arreglarlo.
   */
  function msgErr(err, fallback) {
    const d = err && err.details;
    if (d && typeof d === 'object') {
      const partes = Object.values(d).filter((v) => typeof v === 'string' && v);
      if (partes.length) return partes.join(' · ');
    }
    return (err && err.message) || fallback || 'No se pudo guardar';
  }

  /**
   * Agrupa personas por segmento preservando el orden que ya trae la API
   * (posición del segmento, luego nombre). Los que no tienen segmento caen al
   * final porque el ORDER BY del servidor pone los NULL al final.
   */
  function bySegment(people) {
    const groups = [];
    const seen = new Map();
    (people || []).forEach((p) => {
      const k = p.segment || '';
      if (!seen.has(k)) {
        const g = { key: k, name: p.segment_name || 'Sin segmento', color: p.segment_color || null, items: [] };
        seen.set(k, g);
        groups.push(g);
      }
      seen.get(k).items.push(p);
    });
    return groups;
  }

  /**
   * Chips de etiqueta en modo RADIO dentro de su grupo: un issue lleva UNA
   * etiqueta por tipo. Encender una apaga la del mismo grupo automáticamente;
   * volver a pulsar la encendida deja el grupo vacío.
   *
   * Antes eran toggles libres, y encender la nueva sin apagar la vieja dejaba
   * DOS del mismo grupo. La tarjeta y el Gantt pintan con `.find()`, o sea la
   * primera, así que el cambio parecía no haberse guardado y había que volver a
   * entrar a apagar la vieja. Este es el arreglo de fondo.
   *
   * Solo aplica al EDITOR. Los chips de la barra de filtros siguen siendo
   * multi-selección: ahí sí tiene sentido cruzar varias.
   */
  function wireRadioChips(container) {
    const chips = [...container.querySelectorAll('.po-chip-btn[data-label]')];
    chips.forEach((b) => {
      b.addEventListener('click', () => {
        const estaba = b.classList.contains('on');
        const grupo = b.dataset.label.split(':')[0];
        chips.filter((x) => x.dataset.label.split(':')[0] === grupo)
          .forEach((x) => x.classList.remove('on'));
        if (!estaba) b.classList.add('on');
      });
    });
  }

  /** <optgroup> por segmento — es lo que separa los combos de personas. */
  function peopleOptions(people, selected) {
    return bySegment(people).map((g) =>
      `<optgroup label="${esc(g.name)}">${g.items.map((p) =>
        `<option value="${esc(p.handle)}"${p.handle === selected ? ' selected' : ''}>${esc(p.name)}</option>`
      ).join('')}</optgroup>`).join('');
  }

  /** Selector múltiple de secundarios, también partido por segmento. */
  function peoplePicker(people, checked) {
    return bySegment(people).map((g) => `
      <div class="po-pick-group">
        <span class="po-pick-lbl"${g.color ? ` style="--chip:${esc(g.color)}"` : ''}>${esc(g.name)}</span>
        <div class="po-pick-row">${g.items.map((p) =>
          `<label class="po-pick" title="${esc(p.name)}"><input type="checkbox" value="${esc(p.handle)}"${
            checked.has(p.handle) ? ' checked' : ''}><span>${esc(p.name.split(' ')[0])}</span></label>`
        ).join('')}</div>
      </div>`).join('');
  }

  /**
   * Tipo de etiqueta que pinta las tarjetas. Se prefiere `frente` (agrupa
   * issues dentro de un tablero) si existe en el catálogo; si no, el primer
   * tipo que ya esté puesto en los issues (para que el tablero no salga todo
   * gris) y, si ninguno se usa aún, el primero del catálogo.
   */
  const nameOfTypeEarly = (data, k) =>
    ((data.label_types || []).find((t) => t.key === k) || {}).name || k;

  // Criterios de agrupación/color que NO son tipos de etiqueta. Se resuelven a
  // un nombre legible para la cabecera del Gantt: la lámina tiene que decir por
  // qué está agrupada aunque el criterio no salga del catálogo de etiquetas.
  const nombreCriterio = (data, k) =>
    k === 'estado' ? 'estado' : k === 'tablero' ? 'tablero' : nameOfTypeEarly(data, k);

  function defaultColorBy(data) {
    const used = new Set();
    (data.issues || []).forEach((i) => (i.labels || []).forEach((l) => used.add(l.type_key)));
    const types = data.label_types || [];
    if (types.some((t) => t.key === 'frente')) return 'frente';
    const firstUsed = types.find((t) => used.has(t.key));
    if (firstUsed) return firstUsed.key;
    return types.length ? types[0].key : '';
  }

  /** Etiqueta del tipo activo, la que da color a la tarjeta. */
  function accentLabel(issue, typeKey) {
    // 'tablero' no es un tipo de etiqueta, pero SÍ puede ser el criterio de
    // color (el Gantt lo ofrece, y el hash viaja entre pestañas). Se devuelve
    // con la forma de una etiqueta para que el resto del render no se entere.
    if (typeKey === 'tablero') {
      return issue.tablero ? {
        key: issue.tablero,
        name: issue.tablero_name || issue.tablero,
        color: issue.tablero_color,
        type_key: 'tablero',
        type_name: 'Tablero'
      } : null;
    }
    return (issue.labels || []).find((l) => l.type_key === typeKey) || null;
  }

  function dueClass(issue) {
    if (!issue.due_date || issue.status === 'done') return '';
    const today = todayISO();
    if (issue.due_date < today) return 'overdue';
    const soon = new Date();
    soon.setDate(soon.getDate() + 3);
    return issue.due_date <= soon.toLocaleDateString('en-CA') ? 'soon' : '';
  }

  const owner = (issue) => (issue.assignees || []).find((a) => a.role === 'responsable') || null;
  const seconds = (issue) => (issue.assignees || []).filter((a) => a.role === 'secundario');

  function progressBar(done, total) {
    if (!total) return '';
    const pct = Math.round((done / total) * 100);
    return `<div class="po-prog" title="${done} de ${total} pasos">
      <div class="po-prog-bar"><i style="width:${pct}%"></i></div>
      <span>${done}/${total}</span>
    </div>`;
  }

  function labelChip(l, extraClass) {
    return `<span class="po-chip ${extraClass || ''}" style="--chip:${esc(l.color)}"
      title="${esc(l.type_name || l.type_key)}: ${esc(l.name)}">${esc(l.name)}</span>`;
  }

  // ---------------------------------------------------------------- render ---

  async function renderPO() {
    const { sub, params } = parseHash();
    const qs = params.toString();
    document.querySelectorAll('#po-tabs .po-tab').forEach((a) => {
      a.classList.toggle('active', a.dataset.sub === sub);
      // Las pestañas ARRASTRAN los filtros. Si no, saltar al Gantt y volver
      // reseteaba el "colorear por" al defecto, y parecía que no se guardaba.
      // Configuración no los necesita y quedaría con una URL sucia.
      const keep = a.dataset.sub === 'config' ? '' : qs;
      a.setAttribute('href', pathFor(a.dataset.sub) + (keep ? '?' + keep : ''));
    });
    // La tira se pinta ya desde el catálogo en memoria para que no parpadee al
    // cambiar de pestaña; cada vista la repinta con los conteos frescos en
    // cuanto llega su payload.
    renderMacroBar();
    // Enlace directo #/po/issue/<KEY>: el issue es una PÁGINA en el
    // área de contenido (portal), no un modal sobre el tablero. La cabecera,
    // la tira de tableros, las pestañas y los filtros se esconden.
    const vp = el('view-po');
    if (vp) vp.classList.toggle('poi-paging', sub === 'issue');
    if (sub === 'issue') {
      const parts = location.hash.split('?')[0].split('/');
      const key = decodeURIComponent(parts[3] || '').toUpperCase();
      if (key && window.PoIssue) return window.PoIssue.page(key);
      return renderBoard();
    }
    if (sub === 'personas') return renderPersonas();
    if (sub === 'timeline') return renderTimeline();
    if (sub === 'config') return renderConfig();
    return renderBoard();
  }

  // ============================================================
  // TABLERO
  // ============================================================

  function boardQuery() {
    const { params } = parseHash();
    const q = new URLSearchParams();
    if (params.get('person')) q.set('person', params.get('person'));
    if (params.get('q')) q.set('q', params.get('q'));
    labelsValidas(params).forEach((l) => q.append('label', l));
    conMf(q);
    return q.toString();
  }

  async function loadBoard() {
    const url = () => { const qs = boardQuery(); return '/po/board' + (qs ? '?' + qs : ''); };
    try {
      BOARD = await api(url());
    } catch (err) {
      // Un tablero borrado devuelve 400 y, como la selección se recuerda en
      // localStorage, dejaría el tablero en blanco para SIEMPRE. Se olvida y se
      // reintenta una vez con los cuatro.
      if (!mfSeleccion().length) throw err;
      olvidarMf();
      toast('Ese tablero ya no existe; se muestran todos', 'bad');
      BOARD = await api(url());
    }
    if (BOARD.tableros) MACROS = BOARD.tableros;
    return BOARD;
  }

  async function renderBoard() {
    const root = el('po-root');
    if (!root) return;
    let data;
    try {
      data = await loadBoard();
    } catch (err) {
      root.innerHTML = `<div class="chart-empty">No se pudo cargar el tablero. ${esc(err.message)}</div>`;
      return;
    }

    const { params } = parseHash();
    const colorBy = params.get('color') || defaultColorBy(data);
    renderMacroBar(data.tableros);
    renderFilters(data, colorBy, nameOfTypeEarly(data, colorBy));

    const view = applyHide(data);
    const byStatus = {};
    STATUSES.forEach(([s]) => { byStatus[s] = []; });
    view.issues.forEach((i) => { (byStatus[i.status] || (byStatus[i.status] = [])).push(i); });

    const oculto = data.issues.length - view.issues.length;
    el('po-sub').textContent = `${view.issues.length} issue${view.issues.length === 1 ? '' : 's'}`
      + (oculto ? ` · ${oculto} oculto(s) por estado` : '');

    // Una columna oculta por el filtro no se dibuja: si no, quedan huecos
    // vacíos que hacen creer que no hay nada en ese estado.
    const hidden = hiddenStatuses();
    const cols = STATUSES.filter(([s]) => !hidden.has(s));
    const cutoff = nuevoDesde();
    // El distintivo de tablero solo tiene sentido con varios en pantalla.
    const multiMf = mfMultiple();

    root.innerHTML = `<div class="po-board kanban" style="--po-cols:${cols.length}">${cols.map(([status, label]) => {
      const list = byStatus[status] || [];
      return `<div class="kb-col po-col" data-status="${status}">
        <div class="kb-col-head">
          <span class="kb-col-lbl">${esc(label)}</span><span class="kb-count">${list.length}</span>
        </div>
        <div class="kb-cards">${list.length ? list.map((i) => card(i, colorBy, cutoff, multiMf)).join('') : '<div class="kb-empty">—</div>'}</div>
      </div>`;
    }).join('')}</div>`;

    wireBoard(root, view);
  }

  function card(issue, colorBy, cutoff, conMacro) {
    const acc = accentLabel(issue, colorBy);
    const own = owner(issue);
    const sec = seconds(issue);
    const chips = (issue.labels || []).filter((l) => l.type_key !== colorBy).slice(0, 3).map((l) => labelChip(l)).join('');
    const dc = dueClass(issue);

    return `<article class="kb-card po-card" draggable="true" data-key="${esc(issue.key)}"
        ${acc ? `style="--accent-c:${esc(acc.color)}"` : ''}>
      <div class="po-card-top">
        <span class="po-key">${esc(issue.key)}</span>
        ${conMacro ? macroDot(issue) : ''}
        ${isNew(issue, cutoff) ? '<span class="po-new">nuevo</span>' : ''}
        ${acc ? labelChip(acc, 'po-chip-accent') : ''}
        ${chips}
      </div>
      <h4 class="po-card-title">${esc(issue.title)}</h4>
      ${issue.status === 'blocked' && issue.blocked_reason
        ? `<p class="po-blocked">⛔ ${esc(issue.blocked_reason)}</p>` : ''}
      ${progressBar(issue.steps_done, issue.steps_total)}
      <div class="po-card-foot">
        <span class="po-owner">${own ? `<b>${esc(own.name.split(' ')[0])}</b>` : '<i>sin responsable</i>'}${
          sec.length ? `<span class="po-sec" title="${esc(sec.map((s) => s.name).join(', '))}">+${sec.length}</span>` : ''}</span>
        <span class="po-meta">
          ${issue.comment_count ? `<span title="${issue.comment_count} comentario(s)">💬 ${issue.comment_count}</span>` : ''}
          ${issue.due_date ? `<span class="po-due ${dc}">${esc(fmtShortDate(issue.due_date))}</span>` : ''}
        </span>
      </div>
    </article>`;
  }

  function wireBoard(root, data) {
    const byKey = (k) => data.issues.find((i) => i.key === k);

    root.querySelectorAll('.po-card').forEach((c) => {
      c.addEventListener('click', () => openIssue(c.dataset.key));
      c.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', c.dataset.key);
        e.dataTransfer.effectAllowed = 'move';
        c.classList.add('dragging');
      });
      c.addEventListener('dragend', () => c.classList.remove('dragging'));
    });

    root.querySelectorAll('.po-col').forEach((col) => {
      col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('drop-hover'); });
      col.addEventListener('dragleave', (e) => {
        if (!col.contains(e.relatedTarget)) col.classList.remove('drop-hover');
      });
      col.addEventListener('drop', (e) => {
        e.preventDefault();
        col.classList.remove('drop-hover');
        const key = e.dataTransfer.getData('text/plain');
        const issue = byKey(key);
        if (!issue || issue.status === col.dataset.status) return;
        moveIssue(issue, col.dataset.status);
      });
    });
  }

  /**
   * Mover de columna. Optimista con rollback: la tarjeta salta ya, y si la API
   * falla se repinta el tablero desde el servidor.
   * Soltar en "Bloqueado" exige motivo — un bloqueo sin motivo escrito no sirve
   * para el estatus, así que se pide antes de tocar nada.
   */
  function moveIssue(issue, status) {
    if (status === 'blocked') return askBlockReason(issue);
    patchIssue(issue.key, { status }, `→ ${STATUS_LABEL[status]}`);
  }

  function askBlockReason(issue) {
    openModal(`Bloquear ${issue.key}`, `
      <p class="po-modal-hint">${esc(issue.title)}</p>
      <label class="fld">
        <span>¿Qué lo bloquea?</span>
        <textarea id="po-block-reason" rows="3" placeholder="p. ej. espera cierre de la definición de principalidad"></textarea>
      </label>
      <div class="po-modal-actions">
        <button class="btn btn-ghost" type="button" id="po-block-cancel">Cancelar</button>
        <button class="btn btn-primary" type="button" id="po-block-ok">Bloquear</button>
      </div>`, (body) => {
      const ta = body.querySelector('#po-block-reason');
      const ok = () => {
        const reason = ta.value.trim();
        if (!reason) { ta.focus(); toast('El motivo es obligatorio', 'bad'); return; }
        closeModal();
        patchIssue(issue.key, { status: 'blocked', blocked_reason: reason }, '⛔ Bloqueado');
      };
      body.querySelector('#po-block-ok').addEventListener('click', ok);
      body.querySelector('#po-block-cancel').addEventListener('click', closeModal);
      ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) ok(); });
      setTimeout(() => ta.focus(), 30);
    });
  }

  async function patchIssue(key, patch, okMsg) {
    try {
      await send(`/po/issues/${encodeURIComponent(key)}`, 'PATCH', patch);
      if (okMsg) toast(okMsg, 'good');
      await renderPO();
    } catch (err) {
      toast('No se pudo guardar', 'bad');
      await renderPO();                       // rollback: el servidor manda
      throw err;
    }
  }

  // ---------------------------------------------------------------- filtros --

  /**
   * `colorBy` es el criterio EN USO; `autoName` describe de dónde sale cuando
   * nadie lo ha fijado a mano (en el Gantt, de "Agrupado por"). El selector solo
   * aparece si el usuario marca la casilla — sin marcar, el color es automático.
   *
   * La barra es COMPARTIDA por tablero, Por Persona y Gantt: lo que solo tiene
   * sentido en una vista viaja en `extra` y lo pide quien la pinta. Hoy:
   * `mostrarSec` (casilla de Por Persona) y `secSelect` (selector del Gantt).
   */
  function renderFilters(data, colorBy, autoName, extra) {
    const host = el('po-filters');
    if (!host) return;
    const { params } = parseHash();
    const active = new Set(params.getAll('label'));
    const colorFijado = params.get('color') != null;

    // `colorExtra` son criterios que NO son tipos de etiqueta (estado,
    // tablero) y solo los ofrece quien los sabe pintar: hoy, el Gantt. En el
    // tablero el desplegable sigue listando únicamente etiquetas.
    const typeOpts = ((extra && extra.colorExtra) || [])
      .map(([k, n]) => `<option value="${esc(k)}"${k === colorBy ? ' selected' : ''}>${esc(n)}</option>`).join('')
      + data.label_types
        .map((t) => `<option value="${esc(t.key)}"${t.key === colorBy ? ' selected' : ''}>${esc(t.name)}</option>`).join('');
    const peopleOpts = peopleOptions(data.people, params.get('person'));

    const chipRows = data.label_types.filter((t) => t.labels.length).map((t) => `
      <div class="po-filter-row">
        <span class="po-filter-lbl">${esc(t.name)}</span>
        ${t.labels.map((l) => {
          const ref = `${t.key}:${l.key}`;
          return `<button type="button" class="po-chip po-chip-btn${active.has(ref) ? ' on' : ''}"
            style="--chip:${esc(l.color)}" data-label="${esc(ref)}">${esc(l.name)}</button>`;
        }).join('')}
      </div>`).join('');

    const hidden = hiddenStatuses();
    const anyFilter = active.size || params.get('person') || params.get('q') || hidden.size;

    // Estados: se pintan en el orden de arriba a abajo del Gantt.
    // Apagar uno lo quita de las tres vistas.
    const statusRow = `
      <div class="po-filter-row">
        <span class="po-filter-lbl">Estado</span>
        ${STATUS_TOP_DOWN.map((s) => `<button type="button" class="po-chip po-chip-btn po-chip-status${
          hidden.has(s) ? '' : ' on'}" style="--chip:${STATUS_COLOR[s]}" data-status="${s}"
          title="${hidden.has(s) ? 'Mostrar' : 'Ocultar'} ${esc(STATUS_LABEL[s])}">${esc(STATUS_LABEL[s])}</button>`).join('')}
      </div>`;

    host.innerHTML = `
      <div class="po-filter-row">
        <input type="search" id="po-q" class="po-search" placeholder="Buscar en título, cuerpo o código…"
               value="${esc(params.get('q') || '')}">
        <select id="po-person" class="po-select">
          <option value="">Todas las personas</option>${peopleOpts}
        </select>
        ${extra && extra.secSelect && params.get('person') ? `
          <select id="po-sec-sel" class="po-select" title="Con qué criterio se filtra por persona">
            <option value="">Solo responsable</option>
            <option value="1"${params.get('sec') === '1' ? ' selected' : ''}>Con secundarios</option>
          </select>` : ''}
        <label class="po-inline-check" title="Sin marcar, el color sale de ${esc(autoName || 'lo que haya agrupado')}">
          <input type="checkbox" id="po-color-on"${colorFijado ? ' checked' : ''}>
          <span>Colorear aparte</span>
        </label>
        ${colorFijado
          ? `<select id="po-color" class="po-select" title="Qué tipo de etiqueta pinta los elementos">${typeOpts}</select>`
          : `<span class="po-auto-note">color por ${esc(autoName || '—')}</span>`}
        ${extra && 'mostrarSec' in extra ? `
          <label class="po-inline-check" title="Muestra también los issues donde solo participa, sin responder de ellos">
            <input type="checkbox" id="po-sec-on"${extra.mostrarSec ? ' checked' : ''}>
            <span>Ver secundarios</span>
          </label>` : ''}
        ${anyFilter ? '<button type="button" class="btn btn-ghost btn-sm" id="po-clear">Limpiar</button>' : ''}
      </div>
      ${statusRow}
      ${chipRows}`;

    host.querySelectorAll('.po-chip-status').forEach((b) => {
      b.addEventListener('click', () => setParams((p) => {
        const s = b.dataset.status;
        const cur = p.getAll('hide');
        p.delete('hide');
        (cur.includes(s) ? cur.filter((x) => x !== s) : cur.concat(s)).forEach((x) => p.append('hide', x));
      }));
    });

    // [data-label] es obligatorio: los chips de estado llevan TAMBIÉN la clase
    // .po-chip-btn, así que un selector por clase les colgaba este handler y al
    // pulsar "Hecho" se disparaban los dos — el de etiquetas leía un data-label
    // inexistente y metía `label=undefined` en la URL, que el servidor rechaza
    // con 400 y deja el tablero sin pintar.
    host.querySelectorAll('.po-chip-btn[data-label]').forEach((b) => {
      b.addEventListener('click', () => setParams((p) => {
        const ref = b.dataset.label;
        const cur = p.getAll('label');
        p.delete('label');
        (cur.includes(ref) ? cur.filter((x) => x !== ref) : cur.concat(ref)).forEach((x) => p.append('label', x));
      }));
    });
    host.querySelector('#po-person').addEventListener('change', (e) => setParams((p) => {
      e.target.value ? p.set('person', e.target.value) : p.delete('person');
    }));
    // Al volver a "Todas las personas" el selector deja de pintarse, pero `sec`
    // NO se limpia: es el mismo parámetro que usa Por Persona, y borrarlo aquí
    // le tumbaría el estado a la otra pestaña. Basta con esconderlo.
    const secSel = host.querySelector('#po-sec-sel');
    if (secSel) secSel.addEventListener('change', (e) => setParams((p) => {
      e.target.value === '1' ? p.set('sec', '1') : p.delete('sec');
    }));
    // Marcar la casilla fija el criterio actual (el automático) como punto de
    // partida, así el color no salta al activarla; desmarcar vuelve al auto.
    const secOn = host.querySelector('#po-sec-on');
    if (secOn) secOn.addEventListener('change', (e) => setParams((p) => {
      e.target.checked ? p.set('sec', '1') : p.delete('sec');
    }));

    host.querySelector('#po-color-on').addEventListener('change', (e) => setParams((p) => {
      if (!e.target.checked) { p.delete('color'); return; }
      // 'estado' no es un valor del selector (que solo lista tipos de etiqueta):
      // si el automático era ese, se arranca en el primer tipo realmente en uso,
      // así lo que muestra el desplegable es lo que se está aplicando.
      const esTipo = data.label_types.some((t) => t.key === colorBy)
        || ((extra && extra.colorExtra) || []).some(([k]) => k === colorBy);
      p.set('color', esTipo ? colorBy : defaultColorBy(data));
    }));
    const colorSel = host.querySelector('#po-color');
    if (colorSel) colorSel.addEventListener('change', (e) => setParams((p) => {
      p.set('color', e.target.value);
    }));
    const clear = host.querySelector('#po-clear');
    if (clear) clear.addEventListener('click', () => setParams((p) => {
      ['label', 'person', 'q', 'hide', 'sec'].forEach((k) => p.delete(k));
    }));

    // La búsqueda se aplica con Enter o al perder foco — no en cada tecla, que
    // dispararía un request por pulsación y reescribiría el hash sin parar.
    const q = host.querySelector('#po-q');
    const applyQ = () => {
      const { params: cur } = parseHash();
      if ((cur.get('q') || '') === q.value.trim()) return;
      setParams((p) => { q.value.trim() ? p.set('q', q.value.trim()) : p.delete('q'); });
    };
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') applyQ(); });
    q.addEventListener('blur', applyQ);
  }

  // ============================================================
  // MODAL DE DETALLE
  // ============================================================

  // El modal abre SIEMPRE en modo vista. Editar es un modo aparte al que se entra
  // con el lápiz, no el estado por defecto: la mayoría de las veces se abre un
  // issue para leerlo y para ver el hilo de comentarios, no para tocarlo.
  async function openIssue(key, modo) {
    // Portal del issue (po-issue.js): propiedades editables en sitio y
    // actividad. El formulario completo de abajo sigue vivo como «Editar todo».
    if (modo !== 'editar' && window.PoIssue) return window.PoIssue.open(key);
    let issue;
    try {
      issue = await api(`/po/issues/${encodeURIComponent(key)}`);
    } catch {
      toast('No se pudo abrir el issue', 'bad');
      return;
    }
    const cat = BOARD || await loadBoard();
    pintarIssue(issue, cat, modo || 'ver');
  }

  /** Repinta el cuerpo del modal en el modo pedido, sin cerrarlo. */
  function pintarIssue(issue, cat, modo) {
    if (modo === 'editar') {
      openModal(issue.key, detailHtml(issue, cat), (body) => wireDetail(body, issue, cat));
    } else {
      openModal(issue.key, viewHtml(issue, cat), (body) => wireView(body, issue, cat));
    }
  }

  const PRIORIDAD = Object.fromEntries(PRIORITIES);

  function viewHtml(issue, cat) {
    const own = owner(issue);
    const sec = seconds(issue);
    const dc = dueClass(issue);
    const pasos = issue.checklist || [];

    const fechas = issue.start_date && issue.due_date
      ? (issue.start_date === issue.due_date
        ? `◆ ${esc(fmtShortDate(issue.start_date))}`
        : `${esc(fmtShortDate(issue.start_date))} → <b class="po-due ${dc}">${esc(fmtShortDate(issue.due_date))}</b>`)
      : issue.due_date ? `vence <b class="po-due ${dc}">${esc(fmtShortDate(issue.due_date))}</b>`
        : issue.start_date ? `desde ${esc(fmtShortDate(issue.start_date))}`
          : '<i>sin fechas</i>';

    return `
    <div class="po-view">
      <!-- Barra pegada arriba: el lápiz sigue a mano aunque bajes al hilo. -->
      <div class="po-view-bar">
        <span class="po-view-chips">${(issue.labels || []).map((l) => labelChip(l)).join('') || ''}</span>
        <button type="button" class="btn btn-primary btn-sm po-edit-btn" id="pov-edit" title="Editar este issue">✎ Editar</button>
      </div>

      <h3 class="po-view-title">${esc(issue.gantt_name || issue.title)}</h3>
      ${issue.gantt_name ? `<p class="po-view-alt">${esc(issue.title)}</p>` : ''}

      <div class="po-view-meta">
        ${issue.tablero ? `<span class="po-chip" style="--chip:${esc(issue.tablero_color || '')}"
          title="Tablero">${esc((issue.tablero_emoji ? issue.tablero_emoji + ' ' : '')
          + (issue.tablero_name || issue.tablero))}</span>` : ''}
        ${issue.repo ? `<span class="po-view-repo" title="Repositorio">${esc(issue.repo)}</span>` : ''}
        ${urlSegura(issue.pr_url)
          ? `<a class="po-view-pr" href="${esc(urlSegura(issue.pr_url))}" target="_blank"
               rel="noopener" title="${esc(issue.pr_url)}">PR ↗</a>` : ''}
        <span class="po-row-status" data-status="${issue.status}">${esc(STATUS_LABEL[issue.status])}</span>
        <span>${esc(PRIORIDAD[issue.priority] || 'P' + issue.priority)}</span>
        <span>${fechas}</span>
        <span>${own ? `👤 <b>${esc(own.name)}</b>` : '<i>sin responsable</i>'}${
          sec.length ? ` <span class="po-view-sec">· ${sec.map((s) => esc(s.name.split(' ')[0])).join(', ')}</span>` : ''}</span>
      </div>

      ${issue.status === 'blocked' && issue.blocked_reason
        ? `<p class="po-blocked po-view-block">⛔ ${esc(issue.blocked_reason)}</p>` : ''}

      ${issue.body_md
        ? `<div class="po-md po-view-body">${window.mdToHtml ? window.mdToHtml(issue.body_md) : esc(issue.body_md)}</div>`
        : '<p class="po-modal-hint">Sin descripción.</p>'}

      ${pasos.length ? `
        <div class="po-view-steps">
          <h4>Pasos <span class="kb-count">${issue.steps_done}/${issue.steps_total}</span></h4>
          ${pasos.map((s, n) => `
            <label class="po-view-step${s.done ? ' done' : ''}">
              <input type="checkbox" data-idx="${n}"${s.done ? ' checked' : ''}>
              <span>${esc(s.label)}</span>
              <em>${[s.start_date, s.due_date].filter(Boolean).map((d) => esc(fmtShortDate(d))).join(' → ')}</em>
            </label>`).join('')}
        </div>` : ''}

      ${issue.depends_on?.length ? `<p class="po-modal-hint">Depende de: ${
        issue.depends_on.map((d) => `<b>${esc(d.key)}</b>`).join(', ')}</p>` : ''}

      <div class="po-comments">
        <h4>Comentarios <span class="kb-count">${issue.comments.length}</span></h4>
        <div id="pov-thread">${issue.comments.map(commentHtml).join('') || '<p class="po-modal-hint">Sin comentarios todavía.</p>'}</div>
        <div class="po-comment-new">
          <textarea id="pov-c-body" rows="2" placeholder="Añadir un comentario…"></textarea>
          <div class="po-filter-row">
            <input type="text" id="pov-c-author" class="po-select" placeholder="Autor (p. ej. Ana Ejemplo)">
            <select id="pov-c-kind" class="po-select">
              ${SOURCE_KINDS.filter((k) => k !== 'sistema').map((k) => `<option value="${k}">${esc(SOURCE_LABEL[k])}</option>`).join('')}
            </select>
            <input type="text" id="pov-c-ref" class="po-select" placeholder="Fuente (opcional)">
            <button class="btn btn-primary btn-sm" type="button" id="pov-c-add">Comentar</button>
          </div>
        </div>
      </div>
    </div>`;
  }

  function wireView(body, issue, cat) {
    body.querySelector('#pov-edit').addEventListener('click', () => pintarIssue(issue, cat, 'editar'));

    // Marcar un paso NO exige entrar a edición: es la acción más frecuente y
    // tiene endpoint propio (PATCH del índice), así que va directa.
    body.querySelectorAll('.po-view-step input[type="checkbox"]').forEach((cb) => {
      cb.addEventListener('change', async () => {
        try {
          const r = await send(`/po/issues/${encodeURIComponent(issue.key)}/checklist/${cb.dataset.idx}`,
            'PATCH', { done: cb.checked });
          cb.closest('.po-view-step').classList.toggle('done', cb.checked);
          const c = body.querySelector('.po-view-steps .kb-count');
          if (c) c.textContent = `${r.steps_done}/${r.steps_total}`;
          renderPO();
        } catch {
          cb.checked = !cb.checked;
          toast('No se pudo actualizar el paso', 'bad');
        }
      });
    });

    // Comentar tampoco: es append-only y es para lo que se abre el issue.
    body.querySelector('#pov-c-add').addEventListener('click', async () => {
      const text = body.querySelector('#pov-c-body').value.trim();
      if (!text) { body.querySelector('#pov-c-body').focus(); return; }
      try {
        await send(`/po/issues/${encodeURIComponent(issue.key)}/comments`, 'POST', {
          body_md: text,
          author: body.querySelector('#pov-c-author').value.trim() || null,
          source_kind: body.querySelector('#pov-c-kind').value,
          source_ref: body.querySelector('#pov-c-ref').value.trim() || null
        });
        toast('Comentario añadido', 'good');
        await openIssue(issue.key);
        await renderPO();
      } catch {
        toast('No se pudo comentar', 'bad');
      }
    });
  }

  function detailHtml(issue, cat) {
    const own = owner(issue);
    const secSet = new Set(seconds(issue).map((s) => s.handle));
    const activeLabels = new Set((issue.labels || []).map(labelRef));

    return `
    <div class="po-detail">
      <label class="fld">
        <span>Título</span>
        <input type="text" id="pod-title" value="${esc(issue.title)}">
      </label>

      <label class="fld">
        <span>Nombre en el Gantt <em>(opcional)</em></span>
        <input type="text" id="pod-gantt-name" value="${esc(issue.gantt_name || '')}"
               maxlength="60" placeholder="${esc(issue.title.slice(0, 40))}">
        <small class="po-fld-hint">Se muestra en la columna izquierda del Gantt cuando el título es largo. Vacío = se usa el título.</small>
      </label>

      <div class="po-detail-grid">
        <label class="fld"><span>Tablero</span>
          <select id="pod-mf">${mfOptions(issue.tablero)}</select>
        </label>
        <label class="fld"><span>Repositorio <em>(opcional)</em></span>
          <input type="text" id="pod-repo" value="${esc(issue.repo_own || '')}" placeholder="owner/repo">
          <small class="po-fld-hint">Vacío = se hereda el del tablero${
            issue.repo && issue.repo !== issue.repo_own ? ` (${esc(issue.repo)})` : ''}.</small>
        </label>
        <label class="fld po-fld-wide"><span>PR <em>(opcional)</em></span>
          <input type="text" id="pod-pr" value="${esc(issue.pr_url || '')}"
                 placeholder="https://github.com/owner/repo/pull/12">
        </label>
      </div>

      <div class="po-detail-grid">
        <label class="fld"><span>Estado</span>
          <select id="pod-status">${STATUSES.map(([s, l]) =>
            `<option value="${s}"${s === issue.status ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>
        </label>
        <label class="fld"><span>Prioridad</span>
          <select id="pod-priority">${PRIORITIES.map(([v, l]) =>
            `<option value="${v}"${v === issue.priority ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>
        </label>
        <div class="fld po-fld-wide"><span>Fechas</span>
          <div id="pod-fechas"></div></div>
      </div>

      <div class="fld" id="pod-block-wrap"${issue.status === 'blocked' ? '' : ' hidden'}>
        <span>Motivo del bloqueo <em>(obligatorio)</em></span>
        <textarea id="pod-block" rows="2">${esc(issue.blocked_reason || '')}</textarea>
      </div>

      <div class="po-detail-grid">
        <label class="fld"><span>Responsable</span>
          <select id="pod-owner">
            <option value="">— sin responsable —</option>
            ${peopleOptions(cat.people, own ? own.handle : null)}
          </select>
        </label>
        <div class="fld"><span>Secundarios</span>
          <div class="po-people-pick" id="pod-sec">${peoplePicker(cat.people, secSet)}</div>
        </div>
      </div>

      <div class="fld"><span>Etiquetas</span>
        <div id="pod-labels">
          ${cat.label_types.filter((t) => t.labels.length).map((t) => `
            <div class="po-filter-row">
              <span class="po-filter-lbl" title="Solo una de este grupo">${esc(t.name)}</span>
              ${t.labels.map((l) => {
                const ref = `${t.key}:${l.key}`;
                return `<button type="button" class="po-chip po-chip-btn${activeLabels.has(ref) ? ' on' : ''}"
                  style="--chip:${esc(l.color)}" data-label="${esc(ref)}">${esc(l.name)}</button>`;
              }).join('')}
            </div>`).join('') || '<p class="po-modal-hint">Sin etiquetas en el catálogo.</p>'}
        </div>
      </div>

      <div class="fld">
        <span>Descripción
          <button type="button" class="po-linkbtn" id="pod-body-toggle">ver</button>
        </span>
        <textarea id="pod-body" rows="7" class="po-mono">${esc(issue.body_md || '')}</textarea>
        <div class="po-md" id="pod-body-view" hidden></div>
      </div>

      <div class="fld">
        <span>Pasos ${issue.steps_total ? `<em>(${issue.steps_done}/${issue.steps_total})</em>` : ''}</span>
        <div id="pod-checklist">${checklistHtml(issue.checklist || [])}</div>
        <button type="button" class="po-linkbtn" id="pod-step-add">+ añadir paso</button>
      </div>

      <div class="po-modal-actions">
        <button class="btn btn-ghost" type="button" id="pod-delete">Eliminar</button>
        <button class="btn btn-primary" type="button" id="pod-save">Guardar</button>
      </div>

      <div class="po-comments">
        <h4>Comentarios <span class="kb-count">${issue.comments.length}</span></h4>
        <div id="pod-thread">${issue.comments.map(commentHtml).join('') || '<p class="po-modal-hint">Sin comentarios todavía.</p>'}</div>
        <div class="po-comment-new">
          <textarea id="pod-c-body" rows="2" placeholder="Añadir un comentario…"></textarea>
          <div class="po-filter-row">
            <input type="text" id="pod-c-author" class="po-select" placeholder="Autor (p. ej. Ana Ejemplo)">
            <select id="pod-c-kind" class="po-select">
              ${SOURCE_KINDS.filter((k) => k !== 'sistema').map((k) => `<option value="${k}">${esc(SOURCE_LABEL[k])}</option>`).join('')}
            </select>
            <input type="text" id="pod-c-ref" class="po-select" placeholder="Fuente (opcional)">
            <button class="btn btn-primary btn-sm" type="button" id="pod-c-add">Comentar</button>
          </div>
        </div>
      </div>
    </div>`;
  }

  function checklistHtml(list) {
    if (!list.length) return '<p class="po-modal-hint">Sin pasos.</p>';
    return list.map((s, idx) => `
      <div class="po-step" data-idx="${idx}">
        <input type="checkbox" class="po-step-done"${s.done ? ' checked' : ''}>
        <input type="text" class="po-step-label" value="${esc(s.label)}">
        <div class="po-step-fechas" data-start="${esc(s.start_date || '')}" data-due="${esc(s.due_date || '')}"></div>
        <button type="button" class="po-step-del" title="Quitar paso">✕</button>
      </div>`).join('');
  }

  function commentHtml(c) {
    const when = c.occurred_at || c.created_at;
    const d = when ? new Date(when).toLocaleString('es', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    return `<div class="po-comment ${c.source_kind === 'sistema' ? 'sys' : ''}">
      <div class="po-comment-head">
        <b>${esc(c.author || '—')}</b>
        <span class="po-chip po-chip-src">${esc(SOURCE_LABEL[c.source_kind] || c.source_kind)}</span>
        ${c.source_ref ? `<span class="po-comment-ref" title="Fuente">${esc(c.source_ref)}</span>` : ''}
        <span class="po-comment-when">${esc(d)}</span>
      </div>
      <div class="po-md">${window.mdToHtml ? window.mdToHtml(c.body_md) : esc(c.body_md)}</div>
    </div>`;
  }

  function readChecklist(body) {
    return [...body.querySelectorAll('.po-step')].map((row) => {
      const step = {
        label: row.querySelector('.po-step-label').value.trim(),
        done: row.querySelector('.po-step-done').checked
      };
      const f = row.querySelector('.po-step-fechas');
      if (f.dataset.start) step.start_date = f.dataset.start;
      if (f.dataset.due) step.due_date = f.dataset.due;
      return step;
    }).filter((s) => s.label);
  }

  /** Monta un control de rango sobre un <div> que trae data-start/data-due. */
  function montarPasoFechas(div) {
    if (!div || div.dataset.montado) return;
    div.dataset.montado = '1';
    window.PoDateRange.mount(div, {
      start: div.dataset.start || null,
      end: div.dataset.due || null,
      compact: true,
      placeholder: 'fechas',
      onChange(a, b) { div.dataset.start = a || ''; div.dataset.due = b || ''; }
    });
  }

  function wireDetail(body, issue, cat) {
    const $ = (sel) => body.querySelector(sel);

    const fechas = window.PoDateRange.mount($('#pod-fechas'), {
      start: issue.start_date, end: issue.due_date
    });
    body.querySelectorAll('.po-step-fechas').forEach(montarPasoFechas);

    // El campo de motivo solo tiene sentido en "Bloqueado".
    $('#pod-status').addEventListener('change', (e) => {
      $('#pod-block-wrap').hidden = e.target.value !== 'blocked';
      if (e.target.value === 'blocked') $('#pod-block').focus();
    });

    // Ver / editar el markdown.
    const toggle = $('#pod-body-toggle');
    toggle.addEventListener('click', () => {
      const ta = $('#pod-body');
      const view = $('#pod-body-view');
      const showing = !view.hidden;
      if (showing) { view.hidden = true; ta.hidden = false; toggle.textContent = 'ver'; ta.focus(); }
      else {
        view.innerHTML = window.mdToHtml ? window.mdToHtml(ta.value) : esc(ta.value);
        view.hidden = false; ta.hidden = true; toggle.textContent = 'editar';
      }
    });

    // Etiquetas: una por grupo, se persisten al guardar.
    wireRadioChips($('#pod-labels'));

    // Checklist.
    const wireSteps = () => {
      body.querySelectorAll('.po-step-del').forEach((b) => {
        b.onclick = () => { b.closest('.po-step').remove(); };
      });
    };
    wireSteps();
    $('#pod-step-add').addEventListener('click', () => {
      const host = $('#pod-checklist');
      const hint = host.querySelector('.po-modal-hint');
      if (hint) hint.remove();
      host.insertAdjacentHTML('beforeend', `
        <div class="po-step" data-idx="new">
          <input type="checkbox" class="po-step-done">
          <input type="text" class="po-step-label" placeholder="Nuevo paso">
          <div class="po-step-fechas" data-start="" data-due=""></div>
          <button type="button" class="po-step-del" title="Quitar paso">✕</button>
        </div>`);
      wireSteps();
      montarPasoFechas(host.lastElementChild.querySelector('.po-step-fechas'));
      host.lastElementChild.querySelector('.po-step-label').focus();
    });

    // Guardar: un solo PATCH con todo (el backend acepta etiquetas y personas inline).
    const save = async () => {
      const status = $('#pod-status').value;
      const reason = $('#pod-block').value.trim();
      if (status === 'blocked' && !reason) {
        $('#pod-block-wrap').hidden = false;
        $('#pod-block').focus();
        toast('El motivo del bloqueo es obligatorio', 'bad');
        return;
      }
      const patch = {
        title: $('#pod-title').value.trim(),
        gantt_name: $('#pod-gantt-name').value.trim(),
        body_md: $('#pod-body').value,
        status,
        blocked_reason: status === 'blocked' ? reason : null,
        priority: Number($('#pod-priority').value),
        start_date: fechas.get().start,
        due_date: fechas.get().end,
        checklist: readChecklist(body),
        responsable: $('#pod-owner').value || null,
        secundarios: [...body.querySelectorAll('#pod-sec input:checked')].map((i) => i.value),
        labels: [...body.querySelectorAll('#pod-labels .po-chip-btn.on')].map((b) => b.dataset.label),
        tablero: $('#pod-mf').value,
        // Este campo edita `repo_own` (el propio), NO el efectivo: si no, el
        // heredado del tablero se guardaría como suyo y dejaría de seguirlo.
        repo: $('#pod-repo').value.trim() || null,
        pr_url: $('#pod-pr').value.trim() || null
      };
      if (!patch.title) { $('#pod-title').focus(); toast('El título no puede quedar vacío', 'bad'); return; }
      try {
        const fresco = await poApi(`/po/issues/${encodeURIComponent(issue.key)}`, 'PATCH', patch);
        toast('Guardado', 'good');
        // Vuelve a la VISTA con los datos ya guardados: el ciclo es
        // ver -> lápiz -> editar -> guardar -> ver, sin cerrar el modal.
        // En la página del issue (portal) se cierra el formulario y renderPO
        // repinta la página; desde el tablero se vuelve al vistazo en modal.
        if (window.PoIssue && /^#\/po\/issue\//.test(location.hash)) closeModal();
        else if (window.PoIssue) window.PoIssue.open(fresco.key);
        else pintarIssue(fresco, cat, 'ver');
        await renderPO();
      } catch (err) {
        // Mudar de tablero puede chocar con etiquetas o personas del
        // anterior; el servidor dice CUÁLES, y ese mensaje es justo lo que hace
        // falta para arreglarlo. Por eso `poApi` y no `send`, que lo descarta.
        toast(msgErr(err, 'No se pudo guardar'), 'bad');
      }
    };
    $('#pod-save').addEventListener('click', save);
    body.addEventListener('keydown', (e) => {
      if (e.key === 's' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
    });

    // Borrado: soft delete, pero se confirma igual porque desaparece del tablero.
    $('#pod-delete').addEventListener('click', () => {
      const btn = $('#pod-delete');
      if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = '¿Seguro? Pulsa otra vez';
        btn.classList.add('danger');
        setTimeout(() => {
          if (btn.isConnected) { btn.dataset.armed = ''; btn.textContent = 'Eliminar'; btn.classList.remove('danger'); }
        }, 4000);
        return;
      }
      api(`/po/issues/${encodeURIComponent(issue.key)}`, { method: 'DELETE' })
        .then(() => { closeModal(); toast('Eliminado', 'good'); return renderPO(); })
        .catch(() => toast('No se pudo eliminar', 'bad'));
    });

    // Comentario nuevo: append-only, se re-abre el modal para ver el hilo al día.
    $('#pod-c-add').addEventListener('click', async () => {
      const text = $('#pod-c-body').value.trim();
      if (!text) { $('#pod-c-body').focus(); return; }
      try {
        await send(`/po/issues/${encodeURIComponent(issue.key)}/comments`, 'POST', {
          body_md: text,
          author: $('#pod-c-author').value.trim() || null,
          source_kind: $('#pod-c-kind').value,
          source_ref: $('#pod-c-ref').value.trim() || null
        });
        closeModal();
        toast('Comentario añadido', 'good');
        await openIssue(issue.key);
      } catch {
        toast('No se pudo comentar', 'bad');
      }
    });
  }

  // ============================================================
  // ISSUE NUEVO
  // ============================================================

  async function openNew() {
    const cat = BOARD || await loadBoard();
    // Por defecto, el tablero activo de la tira; con varios, el primero.
    const mfDef = (mfEnPantalla()[0] || {}).key || null;
    openModal('Nuevo issue', `
      <div class="po-detail">
        <label class="fld"><span>Título</span>
          <input type="text" id="pon-title" placeholder="p. ej. Optimización de tiempos de Afluente"></label>
        <label class="fld"><span>Nombre en el Gantt <em>(opcional)</em></span>
          <input type="text" id="pon-gantt-name" maxlength="60" placeholder="corto, para la lámina"></label>
        <div class="po-detail-grid">
          <label class="fld"><span>Tablero</span>
            <select id="pon-mf">${mfOptions(mfDef)}</select></label>
          <label class="fld"><span>Repositorio <em>(opcional)</em></span>
            <input type="text" id="pon-repo" placeholder="owner/repo"></label>
          <label class="fld po-fld-wide"><span>PR <em>(opcional)</em></span>
            <input type="text" id="pon-pr" placeholder="https://github.com/owner/repo/pull/12"></label>
        </div>
        <div class="po-detail-grid">
          <label class="fld"><span>Estado</span>
            <select id="pon-status">${STATUSES.filter(([s]) => s !== 'blocked').map(([s, l]) =>
              `<option value="${s}">${esc(l)}</option>`).join('')}</select></label>
          <label class="fld"><span>Responsable</span>
            <select id="pon-owner"><option value="">— sin responsable —</option>
              ${peopleOptions(cat.people, null)}
            </select></label>
          <div class="fld"><span>Fechas</span><div id="pon-fechas"></div></div>
        </div>
        <div class="fld"><span>Etiquetas</span>
          <div id="pon-labels">${cat.label_types.filter((t) => t.labels.length).map((t) => `
            <div class="po-filter-row"><span class="po-filter-lbl">${esc(t.name)}</span>
              ${t.labels.map((l) => `<button type="button" class="po-chip po-chip-btn"
                style="--chip:${esc(l.color)}" data-label="${esc(t.key)}:${esc(l.key)}">${esc(l.name)}</button>`).join('')}
            </div>`).join('')}</div>
        </div>
        <label class="fld"><span>Descripción (markdown)</span>
          <textarea id="pon-body" rows="5" class="po-mono"></textarea></label>
        <div class="po-modal-actions">
          <button class="btn btn-ghost" type="button" id="pon-cancel">Cancelar</button>
          <button class="btn btn-primary" type="button" id="pon-save">Crear</button>
        </div>
      </div>`, (body) => {
      const fechasNuevo = window.PoDateRange.mount(body.querySelector('#pon-fechas'), {});
      wireRadioChips(body.querySelector('#pon-labels'));
      body.querySelector('#pon-cancel').addEventListener('click', closeModal);
      const create = async () => {
        const title = body.querySelector('#pon-title').value.trim();
        if (!title) { body.querySelector('#pon-title').focus(); toast('Falta el título', 'bad'); return; }
        try {
          const created = await poApi('/po/issues', 'POST', {
            title,
            tablero: body.querySelector('#pon-mf').value || null,
            repo: body.querySelector('#pon-repo').value.trim() || null,
            pr_url: body.querySelector('#pon-pr').value.trim() || null,
            gantt_name: body.querySelector('#pon-gantt-name').value.trim() || null,
            status: body.querySelector('#pon-status').value,
            body_md: body.querySelector('#pon-body').value || null,
            start_date: fechasNuevo.get().start,
            due_date: fechasNuevo.get().end,
            responsable: body.querySelector('#pon-owner').value || null,
            labels: [...body.querySelectorAll('#pon-labels .po-chip-btn.on')].map((b) => b.dataset.label)
          });
          closeModal();
          toast(`${created.key} creado`, 'good');
          await renderPO();
        } catch (err) {
          // El servidor explica un tablero o una etiqueta que no casan.
          toast(msgErr(err, 'No se pudo crear'), 'bad');
        }
      };
      body.querySelector('#pon-save').addEventListener('click', create);
      body.querySelector('#pon-title').addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
    });
  }

  // ============================================================
  // PLACEHOLDERS (F3 / F4)
  // ============================================================

  // ============================================================
  // VISTA POR PERSONA
  // ============================================================
  // Responde a "¿en qué está fulano?", la pregunta recurrente en los estatus.
  // Se arma desde /board (1 request) en vez de N llamadas a /workload, así los
  // filtros de la barra aplican igual que en el tablero. El endpoint
  // /people/:handle/workload existe para el CLI y el MCP.

  function groupByPerson(data, mostrarSec) {
    const groups = new Map();          // handle -> { person, items }
    const ensure = (p) => {
      if (!groups.has(p.handle)) groups.set(p.handle, { person: p, items: [] });
      return groups.get(p.handle);
    };
    const orphans = [];

    data.issues.forEach((issue) => {
      const list = issue.assignees || [];
      if (!list.length) { orphans.push(issue); return; }
      list.forEach((a) => {
        const p = data.people.find((x) => x.handle === a.handle)
          || { handle: a.handle, name: a.name, team: a.team, role_title: null };
        ensure(p).items.push({ ...issue, _role: a.role });
      });
    });

    const all = [...groups.values()];
    all.forEach((g) => { g.nSec = g.items.filter((i) => i._role === 'secundario').length; });
    all.forEach((g) => g.items.sort((a, b) =>
      (a._role === b._role ? 0 : a._role === 'responsable' ? -1 : 1) ||
      STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
      String(a.due_date || '9999').localeCompare(String(b.due_date || '9999'))
    ));
    // Por defecto la vista responde a "de qué responde cada quien", así que las
    // filas de secundario se van enteras: son participación, no responsabilidad,
    // y llenan el acordeón (alguien con 2 issues propios puede tener 14 de secundario).
    // El checkbox de arriba las trae de vuelta cuando hace falta ver la
    // participación completa.
    let out;
    let soloSecundarios = [];
    if (mostrarSec) {
      out = all;
    } else {
      all.forEach((g) => { g.items = g.items.filter((i) => i._role === 'responsable'); });
      out = all.filter((g) => g.items.length);
      // Quien se queda sin filas no desaparece en silencio: va nombrado al pie.
      soloSecundarios = all.filter((g) => !g.items.length);
    }
    // Más carga primero; a igualdad, alfabético.
    out.sort((a, b) => b.items.length - a.items.length || a.person.name.localeCompare(b.person.name));
    soloSecundarios.sort((a, b) => a.person.name.localeCompare(b.person.name));
    return { groups: out, orphans, soloSecundarios };
  }

  function personStats(items) {
    const today = todayISO();
    return {
      activas: items.filter((i) => i.status !== 'done').length,
      bloqueadas: items.filter((i) => i.status === 'blocked').length,
      vencidas: items.filter((i) => i.status !== 'done' && i.due_date && i.due_date < today).length,
      responsable: items.filter((i) => i._role === 'responsable').length
    };
  }

  function personRow(issue, colorBy, cutoff, conMacro) {
    const acc = accentLabel(issue, colorBy);
    const dc = dueClass(issue);
    // El pill va DENTRO del título, no como celda propia: `.po-row` es un grid
    // de columnas fijas y un hijo de más descuadraría toda la fila.
    return `<div class="po-row" data-key="${esc(issue.key)}" ${acc ? `style="--accent-c:${esc(acc.color)}"` : ''}>
      <span class="po-role ${issue._role}">${issue._role === 'responsable' ? 'resp.' : 'sec.'}</span>
      <span class="po-key">${esc(issue.key)}</span>
      <span class="po-row-title">${conMacro ? macroDot(issue) : ''}${
        isNew(issue, cutoff) ? '<span class="po-new">nuevo</span>' : ''}${esc(issue.title)}${
        issue.status === 'blocked' && issue.blocked_reason
          ? `<em class="po-row-block">⛔ ${esc(issue.blocked_reason)}</em>` : ''}</span>
      <span class="po-row-status" data-status="${issue.status}">${esc(STATUS_LABEL[issue.status])}</span>
      <span class="po-row-steps">${issue.steps_total ? `${issue.steps_done}/${issue.steps_total}` : ''}</span>
      <span class="po-due ${dc}">${issue.due_date ? esc(fmtShortDate(issue.due_date)) : '—'}</span>
    </div>`;
  }

  async function renderPersonas() {
    const root = el('po-root');
    if (!root) return;
    let data;
    try {
      data = await loadBoard();
    } catch (err) {
      root.innerHTML = `<div class="chart-empty">No se pudo cargar. ${esc(err.message)}</div>`;
      return;
    }

    const { params } = parseHash();
    const colorBy = params.get('color') || defaultColorBy(data);
    const mostrarSec = params.get('sec') === '1';
    renderMacroBar(data.tableros);
    renderFilters(data, colorBy, nameOfTypeEarly(data, colorBy), { mostrarSec });

    const { groups, orphans, soloSecundarios } = groupByPerson(applyHide(data), mostrarSec);
    const visibles = new Set(groups.map((g) => g.person.handle));
    const sinCarga = data.people.filter(
      (p) => !visibles.has(p.handle) && !soloSecundarios.some((g) => g.person.handle === p.handle)
    );
    el('po-sub').textContent = `${groups.length} persona${groups.length === 1 ? '' : 's'}`
      + (mostrarSec ? ' · con secundarios' : ' con responsabilidad');

    if (!groups.length && !orphans.length) {
      root.innerHTML = `<div class="chart-empty">Nadie es responsable de un issue con estos filtros.${
        soloSecundarios.length ? ` (${soloSecundarios.length} persona(s) solo como secundario)` : ''}</div>`;
      return;
    }

    // El grupo abierto se recuerda en el hash, así que un enlace lleva
    // directamente a la carga de una persona concreta.
    const open = params.get('open');
    const cutoff = nuevoDesde();
    const multiMf = mfMultiple();

    root.innerHTML = `<div class="po-people">
      ${groups.map((g) => {
        const s = personStats(g.items);
        return `<details class="po-person"${g.person.handle === open ? ' open' : ''} data-handle="${esc(g.person.handle)}">
          <summary>
            <span class="po-person-name">${esc(g.person.name)}</span>
            <span class="po-person-role">${esc(g.person.role_title || g.person.team || '')}</span>
            <span class="po-person-stats">
              <b>${s.activas}</b> activa${s.activas === 1 ? '' : 's'}
              ${s.responsable ? `<i>· ${s.responsable} como resp.</i>` : ''}
              ${s.bloqueadas ? `<i class="bad">· ${s.bloqueadas} bloqueada${s.bloqueadas === 1 ? '' : 's'}</i>` : ''}
              ${s.vencidas ? `<i class="bad">· ${s.vencidas} vencida${s.vencidas === 1 ? '' : 's'}</i>` : ''}
            </span>
          </summary>
          <div class="po-person-body">${g.items.map((i) => personRow(i, colorBy, cutoff, multiMf)).join('')}</div>
        </details>`;
      }).join('')}

      ${orphans.length ? `<details class="po-person orphan" data-handle="">
        <summary>
          <span class="po-person-name">Sin responsable</span>
          <span class="po-person-role">nadie asignado</span>
          <span class="po-person-stats"><b>${orphans.length}</b> issue${orphans.length === 1 ? '' : 's'}</span>
        </summary>
        <div class="po-person-body">${orphans.map((i) => personRow({ ...i, _role: 'secundario' }, colorBy, cutoff, multiMf)).join('')}</div>
      </details>` : ''}
    </div>
    ${soloSecundarios.length ? `<p class="po-modal-hint po-nocarga">Solo como secundario (no responden de nada): ${
      soloSecundarios.map((g) => `${esc(g.person.name)} <i>${g.nSec}</i>`).join(' · ')}</p>` : ''}
    ${sinCarga.length ? `<p class="po-modal-hint po-nocarga">Sin issues asignados: ${sinCarga.map((p) => esc(p.name)).join(' · ')}</p>` : ''}`;

    root.querySelectorAll('.po-row').forEach((r) => {
      r.addEventListener('click', () => openIssue(r.dataset.key));
    });
    // El acordeón NO escribe en el hash: hacerlo dispararía un hashchange y con
    // él un refetch completo del tablero en cada clic. `?open=` sirve solo para
    // entrar directo a la carga de alguien (enlace compartido o desde el CLI).
  }

  // ============================================================
  // GANTT
  // ============================================================
  // El SVG lo construye po-gantt.js. Aquí van los datos, los controles y la
  // exportación. Los grupos colapsados viven en memoria (no en el hash): son
  // estado de visualización, no algo que tenga sentido compartir en un enlace.

  const collapsedGroups = new Set();
  let lastSvg = null;
  // Último cambio de fechas hecho ARRASTRANDO en el Gantt, para «↶ Deshacer».
  // Uno solo: es la red para un arrastre que se fue de las manos, no un historial
  // (el historial real queda en issue_history).
  let ganttUndo = null;

  /** Guarda un arrastre del Gantt (issue, paso del checklist o hito). */
  async function saveGanttDates(ch, isUndo) {
    const fd = (v) => (v ? shortDateG(v) : '—');
    try {
      if (ch.kind === 'ms') {
        await poApi(`/po/milestones/${encodeURIComponent(ch.id)}`, 'PATCH', { date: ch.date });
        toast(`${ch.label}: ${fd(ch.date)}`, 'good');
      } else if (ch.stepIndex != null) {
        const cur = await poApi(`/po/issues/${encodeURIComponent(ch.key)}`);
        const list = (cur.checklist || []).map((s) => ({ ...s }));
        const s = list[ch.stepIndex];
        // el paso se busca por posición y se comprueba por etiqueta: si el
        // checklist cambió en otra pestaña, mejor no tocar el paso equivocado
        if (!s || s.label !== ch.stepLabel) throw new Error('El checklist cambió; recarga el Gantt');
        Object.assign(s, ch.next);
        await poApi(`/po/issues/${encodeURIComponent(ch.key)}`, 'PATCH', { checklist: list });
        toast(`${ch.key} · ${ch.stepLabel}: ${fd(ch.next.start_date)} → ${fd(ch.next.due_date)}`, 'good');
      } else {
        await poApi(`/po/issues/${encodeURIComponent(ch.key)}`, 'PATCH', ch.next);
        toast(`${ch.key}: ${fd(ch.next.start_date)} → ${fd(ch.next.due_date)}`, 'good');
      }
      ganttUndo = isUndo ? null : ch;
    } catch (err) {
      toast(msgErr(err, 'No se pudieron guardar las fechas'), 'bad');
    }
    renderTimeline();
  }
  const shortDateG = (iso) => {
    const [y, m, d] = String(iso).split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('es', { day: '2-digit', month: 'short' });
  };

  async function renderTimeline() {
    const root = el('po-root');
    if (!root) return;
    // El encuadre se conserva ENTRE re-renders (zoom, colapsar un grupo,
    // marcar un checkbox): se lee la fecha del centro del viewport antes de
    // tirar el SVG y se re-centra sobre ella. Solo si el SVG anterior sigue
    // vivo — al volver de otra pestaña `lastSvg` queda huérfano y leerle el
    // scroll daría basura; ahí se arranca de nuevo centrado en HOY.
    const prevCenter = lastSvg && lastSvg.isConnected && lastSvg.__nav
      ? lastSvg.__nav.centerDate() : null;
    if (!window.PoGantt) {
      root.innerHTML = '<div class="chart-empty">No se pudo cargar el Gantt (po-gantt.js).</div>';
      return;
    }

    const { params } = parseHash();
    const q = new URLSearchParams();
    if (params.get('person')) q.set('person', params.get('person'));
    // Sin `sec`, filtrar por persona trae solo lo que RESPONDE. Con `sec=1`
    // entra también aquello en lo que solo participa. Es el mismo parámetro
    // que usa Por Persona, así que cambiar de pestaña no cambia el criterio.
    if (params.get('sec') === '1') q.set('sec', '1');
    if (params.get('q')) q.set('q', params.get('q'));
    labelsValidas(params).forEach((l) => q.append('label', l));
    if (params.get('from')) q.set('from', params.get('from'));
    if (params.get('to')) q.set('to', params.get('to'));
    conMf(q);

    const url = () => '/po/timeline' + (q.toString() ? '?' + q : '');
    const fallo = (e) => {
      root.innerHTML = `<div class="chart-empty">No se pudo cargar el Gantt. ${esc(e.message)}</div>`;
    };
    let data;
    try {
      data = await api(url());
    } catch (err) {
      // Mismo rescate que en loadBoard: un tablero borrado que siguiera
      // guardado en localStorage dejaría el Gantt en blanco para siempre.
      if (!mfSeleccion().length) { fallo(err); return; }
      olvidarMf();
      q.delete('tablero');
      toast('Ese tablero ya no existe; se muestran todos', 'bad');
      try { data = await api(url()); } catch (err2) { fallo(err2); return; }
    }
    // El Gantt reusa la barra de filtros del tablero, que espera el shape de
    // /board (necesita `people` y `label_types`, y ambos vienen en /timeline).
    BOARD = {
      issues: data.issues, people: data.people, label_types: data.label_types,
      tableros: data.tableros
    };
    renderMacroBar(data.tableros);

    // 'estado' es la agrupación por defecto y una clave reservada: agrupar por
    // una etiqueta que casi nadie tiene puesta metía todos los issues en un
    // "Sin clasificar" gigante, que no dice nada.
    // Con VARIOS tableros en pantalla la agrupación por defecto pasa a ser
    // el tablero: mezclar dos tableros en un mismo bloque no diría nada.
    // Con uno solo se queda en 'estado', el defecto de siempre.
    const groupBy = params.get('group') || (mfMultiple() ? 'tablero' : 'estado');
    // El color SIGUE a la agrupación mientras no se fije otro a mano. Antes
    // caía siempre en el primer tipo en uso ("Tipo de trabajo"), que no tenía
    // nada que ver con cómo estaba agrupado el gráfico.
    const colorBy = params.get('color') || groupBy;
    const zoom = params.get('zoom') || 'semana';
    const showDeps = params.get('deps') !== '0';
    // Ocultas por defecto: el Gantt se usa sobre todo como lamina de estatus,
    // y ahi el detalle de cada paso es ruido. Se piden con ?steps=1.
    const showSteps = params.get('steps') === '1';
    // Hitos visibles por defecto; en el hash se guarda lo oculto (?ms=0) para
    // que la URL limpia siga siendo el defecto, igual que con `deps`.
    const showMs = params.get('ms') !== '0';

    renderFilters(BOARD, colorBy, nombreCriterio(data, groupBy),
      { secSelect: true, colorExtra: [['estado', 'Estado'], ['tablero', 'Tablero']] });
    const view = applyHide(data);
    const oculto = data.issues.length - view.issues.length;
    el('po-sub').textContent = `${view.issues.length} issue${view.issues.length === 1 ? '' : 's'}`
      + (oculto ? ` · ${oculto} oculto(s) por estado` : '');

    const typeOpts = (sel) =>
      `<option value="estado"${sel === 'estado' ? ' selected' : ''}>Estado</option>` +
      `<option value="tablero"${sel === 'tablero' ? ' selected' : ''}>Tablero</option>` +
      data.label_types
        .map((t) => `<option value="${esc(t.key)}"${t.key === sel ? ' selected' : ''}>${esc(t.name)}</option>`).join('');

    root.innerHTML = `
      <div class="po-gantt-bar">
        <label class="po-gbar-fld"><span>Agrupar por</span>
          <select id="pog-group" class="po-select">${typeOpts(groupBy)}</select></label>
        <div class="po-gbar-zoom" role="group" aria-label="Zoom">
          ${['dia', 'semana', 'mes'].map((z) =>
            `<button type="button" class="po-zoom${z === zoom ? ' on' : ''}" data-zoom="${z}">${
              z === 'dia' ? 'Día' : z === 'semana' ? 'Semana' : 'Mes'}</button>`).join('')}
        </div>
        <div class="po-gbar-zoom" role="group" aria-label="Navegar en el tiempo">
          <button type="button" class="po-zoom" id="pog-prev" title="Retroceder">◀</button>
          <button type="button" class="po-zoom" id="pog-today" title="Centrar hoy">Hoy</button>
          <button type="button" class="po-zoom" id="pog-next" title="Avanzar">▶</button>
        </div>
        <label class="po-gbar-check"><input type="checkbox" id="pog-steps"${showSteps ? ' checked' : ''}> subtareas</label>
        <label class="po-gbar-check"><input type="checkbox" id="pog-deps"${showDeps ? ' checked' : ''}> dependencias</label>
        <label class="po-gbar-check"><input type="checkbox" id="pog-ms"${showMs ? ' checked' : ''}> hitos</label>
        <button type="button" class="btn btn-ghost btn-sm po-gbar-undo" id="pog-undo"${ganttUndo ? '' : ' hidden'}
          title="Deshace el último cambio de fechas hecho arrastrando">↶ Deshacer ${esc(ganttUndo ? (ganttUndo.kind === 'ms' ? ganttUndo.label : ganttUndo.key) : '')}</button>
        <span class="po-gbar-spacer"></span>
        <button type="button" class="btn btn-ghost btn-sm" id="pog-svg"
          title="Lámina del mes anterior, el actual y el siguiente (solo las barras de ese periodo)">Exportar SVG</button>
        <button type="button" class="btn btn-ghost btn-sm" id="pog-png" title="La misma lámina que el SVG, en PNG nítido (×3)">PNG</button>
        <button type="button" class="btn btn-ghost btn-sm" id="pog-proj"
          title="Láminas 16:9 en 4K para proyectar: -2/+8 semanas alrededor de hoy, letra grande y fondo claro">Proyectar 16:9</button>
        <button type="button" class="btn btn-ghost btn-sm" id="pog-copy">Copiar</button>
      </div>
      <div id="pog-canvas"></div>
      <p class="po-gantt-note">✥ Arrastra una barra para moverla · sus bordes cambian inicio o fin · en una fila sin fechas, arrastra para dibujarla · el rótulo de un hito lo cambia de día${
        matchMedia('(pointer: coarse)').matches ? ' · con el dedo: mantén pulsado y arrastra' : ''}.</p>`;
    // La leyenda ya NO va en HTML: vive dentro del SVG, así lo que ves es
    // exactamente lo que se exporta e imprime.

    // Todo lo que hace falta para interpretar la lámina meses después: por qué
    // criterio está agrupada y coloreada, y qué filtros estaban puestos.
    const nameOfType = (k) => nameOfTypeEarly(data, k);
    // Qué tableros entran en la lámina va PRIMERO: un Gantt de "Web + Ops"
    // no se distingue de uno de "Personal" por la forma de las barras, y el
    // papel tiene que explicarse solo.
    const vistos = mfEnPantalla();
    const bits = [
      mfSeleccion().length
        ? (vistos.map((m) => m.name).join(' + ') || mfSeleccion().join(' + '))
        : 'todos los tableros',
      `Agrupado por ${nombreCriterio(data, groupBy)}`,
      `color por ${nombreCriterio(data, colorBy)}`,
      `${view.issues.length} issue${view.issues.length === 1 ? '' : 's'}`
    ];
    // Lo que la LÁMINA exportada dice de sí misma. Sin el conteo de la vista:
    // la lámina solo lleva la ventana de 3 meses y pone su propio conteo.
    const laminaBits = () => bits.filter((_, k) => k !== 3);
    if (params.get('person')) {
      const p = data.people.find((x) => x.handle === params.get('person'));
      // "Solo responsable" es el defecto y anunciarlo en cada lámina sería
      // ruido; lo que hay que dejar por escrito es cuando se abrió el criterio.
      const conSec = params.get('sec') === '1' ? ' (con secundarios)' : '';
      bits.push(`solo ${p ? p.name : params.get('person')}${conSec}`);
    }
    // labelsValidas y no getAll: una URL vieja con basura pintaba
    // "etiqueta undefined" en la lámina. Y se resuelve al nombre real —
    // "Riesgo: Alto" se lee, "riesgo:alto" es jerga interna.
    labelsValidas(params).forEach((ref) => {
      const [tk, lk] = ref.split(':');
      const t = data.label_types.find((x) => x.key === tk);
      const l = t && (t.labels || []).find((x) => x.key === lk);
      bits.push(l ? `${t.name}: ${l.name}` : `etiqueta ${ref}`);
    });
    if (params.get('q')) bits.push(`busca "${params.get('q')}"`);
    const off = [...hiddenStatuses()];
    if (off.length) bits.push(`sin ${off.map((s) => STATUS_LABEL[s].toLowerCase()).join(', ')}`);
    // Va al subtítulo del SVG solo si de verdad se está escondiendo algo: ahora
    // que ocultas es el defecto, anunciarlo siempre sería ruido en cada export.
    const pasosOcultos = view.issues.reduce((n, i) =>
      n + (i.checklist || []).filter((c) => c.start_date || c.due_date).length, 0);
    if (!showSteps && pasosOcultos) bits.push(`sin subtareas (${pasosOcultos} ocultas)`);
    // Solo se anuncia si de verdad se está escondiendo algo: la lámina debe
    // dejar constancia de que los hitos del calendario no salen en ella.
    if (!showMs && (data.milestones || []).length) bits.push('sin hitos');

    lastSvg = window.PoGantt.render(el('pog-canvas'), view, {
      groupBy, colorBy, zoom, showDeps, showSteps, showMilestones: showMs,
      collapsed: collapsedGroups,
      center: prevCenter,
      from: params.get('from'), to: params.get('to'),
      statusOrder: STATUS_TOP_DOWN,
      statusLabel: STATUS_LABEL,
      // El Gantt no reimplementa el corte de "nuevo": recibe el predicado ya
      // atado a un único cutoff, el mismo que usan tablero y personas.
      isNew: ((cutoff) => (i) => isNew(i, cutoff))(nuevoDesde()),
      meta: {
        // El título sigue al tablero cuando hay uno solo: la lámina de «Ops»
        // no puede encabezarse con el nombre de otro. Manda `lamina_title` —el
        // rótulo impreso— y solo si está vacío se cae al nombre: el botón de la
        // tira quiere algo corto ("Web") y la lámina, el nombre largo.
        title: vistos.length === 1
          ? `${window.APP_TITLE || 'Ganttlog'} · ${vistos[0].lamina_title || vistos[0].name}`
          : (window.APP_TITLE || 'Ganttlog'),
        subtitle: bits.join(' · '),
        stamp: new Date().toLocaleDateString('es', { day: '2-digit', month: 'long', year: 'numeric' })
      },
      onPick: (key) => openIssue(key),
      // Editar fechas arrastrando: 3 semanas de aire a cada lado para poder
      // llevar una barra más allá de la última fecha del tablero.
      pad: 21,
      onDates: (ch) => saveGanttDates(ch),
      onMilestoneDate: (ch) => saveGanttDates({ kind: 'ms', ...ch }),
      onToggleGroup: (key) => {
        collapsedGroups.has(key) ? collapsedGroups.delete(key) : collapsedGroups.add(key);
        renderTimeline();
      }
    });

    root.querySelector('#pog-undo').addEventListener('click', () => {
      const u = ganttUndo;
      if (!u) return;
      saveGanttDates(u.kind === 'ms'
        ? { ...u, date: u.prev, prev: u.date }
        : { ...u, next: u.prev, prev: u.next }, true);
    });
    root.querySelector('#pog-group').addEventListener('change', (e) => setParams((p) => p.set('group', e.target.value)));
    root.querySelectorAll('.po-zoom[data-zoom]').forEach((b) => {
      b.addEventListener('click', () => setParams((p) => p.set('zoom', b.dataset.zoom)));
    });
    // Navegación: pan de ~medio viewport por clic, «Hoy» re-centra. Todo es
    // scroll del contenedor — no re-renderiza ni toca el hash.
    root.querySelector('#pog-prev').addEventListener('click', () => lastSvg?.__nav?.pan(-1));
    root.querySelector('#pog-next').addEventListener('click', () => lastSvg?.__nav?.pan(1));
    root.querySelector('#pog-today').addEventListener('click', () => lastSvg?.__nav?.centerToday());
    root.querySelector('#pog-steps').addEventListener('change', (e) => setParams((p) => {
      e.target.checked ? p.set('steps', '1') : p.delete('steps');
    }));
    root.querySelector('#pog-deps').addEventListener('change', (e) => setParams((p) => {
      e.target.checked ? p.delete('deps') : p.set('deps', '0');
    }));
    root.querySelector('#pog-ms').addEventListener('change', (e) => setParams((p) => {
      e.target.checked ? p.delete('ms') : p.set('ms', '0');
    }));

    const stamp = todayISO();
    // SVG, PNG y Copiar exportan la LÁMINA: mes anterior + actual + siguiente
    // (o el `from`/`to` del hash), solo con las barras que tocan ese periodo.
    // La pantalla sigue enseñando toda la historia.
    const lamina = () => window.PoGantt.renderLamina(view, {
      groupBy, colorBy, zoom, showDeps, showSteps, showMilestones: showMs,
      from: params.get('from'), to: params.get('to'),
      statusOrder: STATUS_TOP_DOWN, statusLabel: STATUS_LABEL,
      isNew: ((cutoff) => (i) => isNew(i, cutoff))(nuevoDesde()),
      meta: {
        title: vistos.length === 1 ? `${window.APP_TITLE || 'Ganttlog'} · ${vistos[0].lamina_title || vistos[0].name}` : (window.APP_TITLE || 'Ganttlog'),
        subtitle: laminaBits().join(' · '),
        stamp: new Date().toLocaleDateString('es', { day: '2-digit', month: 'long', year: 'numeric' })
      }
    });
    const sinLamina = () => toast('No hay barras en el mes anterior, el actual ni el siguiente', 'bad');
    root.querySelector('#pog-svg').addEventListener('click', () => {
      const lam = lamina();
      if (!lam) { sinLamina(); return; }
      window.PoGantt.download(window.PoGantt.toSvgBlob(lam), `gantt-${stamp}.svg`);
      toast('SVG descargado', 'good');
    });
    root.querySelector('#pog-png').addEventListener('click', async () => {
      const lam = lamina();
      if (!lam) { sinLamina(); return; }
      try {
        window.PoGantt.download(await window.PoGantt.toPngBlob(lam, 3), `gantt-${stamp}.png`);
        toast('PNG descargado', 'good');
      } catch { toast('No se pudo generar el PNG', 'bad'); }
    });
    // Lámina para PROYECTAR: el Gantt entero (50+ filas, meses de ancho) se
    // encoge a ~7 px de letra en un 1920×1080. Esto saca varias láminas 16:9
    // en 4K con la vista y los filtros actuales, pero acotadas en el tiempo.
    root.querySelector('#pog-proj').addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      const label = btn.textContent;
      btn.textContent = 'Generando…';
      try {
        const slides = await window.PoGantt.toSlides(view, {
          groupBy, colorBy, zoom, showDeps, showSteps, showMilestones: showMs,
          from: params.get('from'), to: params.get('to'),
          statusOrder: STATUS_TOP_DOWN, statusLabel: STATUS_LABEL,
          isNew: ((cutoff) => (i) => isNew(i, cutoff))(nuevoDesde()),
          meta: {
            title: vistos.length === 1 ? `${window.APP_TITLE || 'Ganttlog'} · ${vistos[0].lamina_title || vistos[0].name}` : (window.APP_TITLE || 'Ganttlog'),
            stamp: new Date().toLocaleDateString('es', { day: '2-digit', month: 'long', year: 'numeric' })
          }
        });
        if (!slides.length) { toast('No hay nada que proyectar con estos filtros', 'bad'); return; }
        // Una descarga por lámina, espaciadas: el navegador pide permiso una
        // vez para «descargas múltiples».
        for (const sl of slides) {
          window.PoGantt.download(sl.blob, `gantt-proyeccion-${stamp}-${sl.page}de${sl.pages}.png`);
          await new Promise((r) => setTimeout(r, 350));
        }
        toast(`${slides.length} lámina${slides.length === 1 ? '' : 's'} 16:9 descargada${slides.length === 1 ? '' : 's'}`, 'good');
      } catch { toast('No se pudieron generar las láminas', 'bad'); }
      finally { btn.disabled = false; btn.textContent = label; }
    });
    root.querySelector('#pog-copy').addEventListener('click', async () => {
      const lam = lamina();
      if (!lam) { sinLamina(); return; }
      try {
        const blob = await window.PoGantt.toPngBlob(lam, 3);
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        toast('Copiado — ya puedes pegarlo en la lámina', 'good');
      } catch { toast('El navegador no dejó copiar la imagen', 'bad'); }
    });
  }

  // ============================================================
  // CONFIGURACIÓN (#/po/config)
  // ============================================================
  // Segmentos, personas y categorías. Todo se edita en sitio y se guarda al
  // salir del campo (blur) o al cambiar un select/color — sin botón "guardar",
  // que en una tabla de catálogos solo estorba.
  //
  // Borrado SIEMPRE en dos pasos, y el primero dice la consecuencia exacta
  // (cuántos issues o personas se ven afectados) porque el conteo ya viene en
  // el payload. El segundo clic manda force=true.

  /** Arma un borrado en dos pasos. `consecuencia` se enseña en el primer clic. */
  function armDelete(btn, consecuencia, run) {
    btn.addEventListener('click', async () => {
      if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.dataset.label = btn.textContent;
        btn.textContent = consecuencia;
        btn.classList.add('danger');
        clearTimeout(btn._t);
        btn._t = setTimeout(() => {
          if (!btn.isConnected) return;
          btn.dataset.armed = '';
          btn.textContent = btn.dataset.label;
          btn.classList.remove('danger');
        }, 5000);
        return;
      }
      clearTimeout(btn._t);
      try {
        await run();
        await renderConfig();
      } catch (e) {
        toast(msgErr(e), 'bad');
      }
    });
  }

  /** Guarda un campo suelto; revierte visualmente si la API lo rechaza. */
  function inlineSave(input, path, field, { transform, after } = {}) {
    const initial = input.type === 'checkbox' ? input.checked : input.value;
    const commit = async () => {
      const raw = input.type === 'checkbox' ? input.checked : input.value.trim();
      if (raw === initial) return;
      try {
        await poApi(path, 'PATCH', { [field]: transform ? transform(raw) : raw });
        toast('Guardado', 'good');
        if (after) await after();
      } catch (e) {
        if (input.type === 'checkbox') input.checked = initial; else input.value = initial;
        toast(msgErr(e), 'bad');
      }
    };
    if (input.type === 'checkbox' || input.tagName === 'SELECT' || input.type === 'color') {
      input.addEventListener('change', commit);
    } else {
      input.addEventListener('blur', commit);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
    }
  }

  async function renderConfig() {
    const root = el('po-root');
    if (!root) return;
    el('po-filters').innerHTML = '';

    // Los catálogos se piden SIN `mf`: esta pestaña administra los cuatro
    // tableros a la vez, así que filtrarla por la tira escondería justo lo
    // que se viene a cambiar.
    let segments; let people; let types; let milestones; let macros;
    try {
      [segments, people, types, milestones, macros] = await Promise.all([
        poApi('/po/segments'), poApi('/po/people?all=true'), poApi('/po/label-types'),
        poApi('/po/milestones'), poApi('/po/tableros')
      ]);
    } catch (e) {
      root.innerHTML = `<div class="chart-empty">No se pudo cargar la configuración. ${esc(e.message)}</div>`;
      return;
    }
    const nLabels = types.reduce((a, t) => a + t.labels.length, 0);
    renderMacroBar(macros);
    el('po-sub').textContent = `${macros.length} tableros · ${segments.length} segmentos · ${people.length} personas · ${types.length} categorías (${nLabels} etiquetas)`;

    const segOpts = (sel) => segments
      .map((s) => `<option value="${esc(s.key)}"${s.key === sel ? ' selected' : ''}>${esc(s.name)}</option>`).join('');

    // Alcance de un catálogo: global (vale en los cuatro) o de un tablero
    // concreto. `null` = global, que es lo que era todo antes de la partición.
    const mfOpts = (sel) => '<option value="">— global —</option>' + macros
      .map((m) => `<option value="${esc(m.key)}"${m.key === sel ? ' selected' : ''}>${esc(m.name)}</option>`).join('');

    // Filtro PROPIO de la sección de categorías (09-dic-2026). El combo de cada
    // categoría es su ALCANCE —a qué tablero pertenece—, no un filtro, y se
    // confundía con uno: elegir otro tablero en su combo la MUDABA entera. Aquí
    // se elige qué tablero se está mirando (sus categorías + las globales).
    // Arranca en el tablero de la tira si hay uno solo.
    const mfKeys = new Set(macros.map((m) => m.key));
    let cfgMf = lsGet(CFG_MF_LS, null);
    if (cfgMf === null) { const sel = mfSeleccion(); cfgMf = sel.length === 1 ? sel[0] : ''; }
    if (cfgMf && !mfKeys.has(cfgMf)) cfgMf = '';
    const cfgMacro = macros.find((m) => m.key === cfgMf) || null;
    const typesShown = types
      .filter((t) => !cfgMf || !t.tablero || t.tablero === cfgMf)
      // las del tablero primero; las globales, después
      .sort((a, b) => (!a.tablero) - (!b.tablero));
    const mfName = (k) => (macros.find((m) => m.key === k) || {}).name || k;
    // ¿Le falta un «Frente» al tablero que se mira? Es lo que más se crea.
    const sinFrente = cfgMacro && !types.some((t) => t.tablero === cfgMf && /^frente/i.test(t.name));

    root.innerHTML = `
    <div class="po-config">

      <!-- ---------------- TABLEROS ---------------- -->
      <section class="po-cfg-card">
        <header>
          <h3>Tableros</h3>
          <p>La partición de primer nivel: cada tablero numera sus issues con su propio prefijo (WEB-1, OPS-1). La tira de arriba conmuta entre ellos; segmentos, categorías e hitos pueden ser globales o de uno solo.</p>
        </header>
        <div class="po-cfg-rows po-mf-rows">
          <div class="po-cfg-row po-mf-head">
            <span>activo</span><span>emoji</span><span>clave</span><span>nombre</span>
            <span>color</span><span>prefijo</span><span>repo por defecto</span><span>lámina</span><span></span><span></span>
          </div>
          ${macros.map((m) => `
            <div class="po-cfg-row po-mf-row${m.is_active ? '' : ' off'}" data-key="${esc(m.key)}">
              <input type="checkbox" class="po-mf-active"${m.is_active ? ' checked' : ''} title="Activo (si no, sale de la tira)">
              <input type="text" class="po-mf-emoji" value="${esc(m.emoji || '')}" maxlength="4" title="Emoji">
              <span class="po-cfg-key po-mf-keyro" title="La clave no se edita: viaja en el hash, en localStorage y en el CLI">${esc(m.key)}</span>
              <input type="text" class="po-cfg-name" value="${esc(m.name)}" title="Nombre visible">
              <input type="color" class="po-cfg-color" value="${esc(m.color)}" title="Color">
              <input type="text" class="po-cfg-prefix" value="${esc(m.key_prefix || '')}" title="Prefijo de las claves NUEVAS">
              <input type="text" class="po-mf-repo" value="${esc(m.default_repo || '')}" placeholder="owner/repo" title="Repo por defecto de sus issues">
              <input type="text" class="po-mf-lamina" value="${esc(m.lamina_title || '')}" placeholder="(el nombre)" title="Rótulo del Gantt exportado. Vacío = se usa el nombre">
              <span class="po-cfg-count" title="Issues en este tablero">${m.issue_count}</span>
              <button type="button" class="po-cfg-del"${
                macros.length <= 1 ? ' disabled title="El único tablero no se borra"' : ''}>Borrar</button>
            </div>`).join('')}
          <div class="po-cfg-row po-cfg-new" data-new="tablero">
            <span></span>
            <input type="text" class="po-mf-emoji" placeholder="🏷" maxlength="4">
            <input type="text" class="po-cfg-key" placeholder="clave">
            <input type="text" class="po-cfg-name" placeholder="Nombre visible">
            <input type="color" class="po-cfg-color" value="#5b7cfa">
            <input type="text" class="po-cfg-prefix" placeholder="PRE">
            <input type="text" class="po-mf-repo" placeholder="owner/repo">
            <input type="text" class="po-mf-lamina" placeholder="rótulo de lámina">
            <button type="button" class="btn btn-primary btn-sm po-cfg-add">Añadir</button>
          </div>
        </div>
        <p class="po-modal-hint">Cambiar el prefijo NO reescribe las claves ya emitidas: WEB-31 seguirá siendo WEB-31. Solo manda sobre las siguientes. «Lámina» es el rótulo del Gantt exportado cuando miras ese tablero solo — el botón de la tira sigue diciendo el nombre corto.</p>
      </section>

      <!-- ---------------- SEGMENTOS ---------------- -->
      <section class="po-cfg-card">
        <header>
          <h3>Segmentos</h3>
          <p>Cómo se agrupa a la gente. Es lo que separa los combos de personas del tablero y del Gantt.</p>
        </header>
        <div class="po-cfg-rows">
          ${segments.map((s) => `
            <div class="po-cfg-row po-seg-row" data-id="${s.id}">
              <input type="color" class="po-cfg-color" value="${esc(s.color)}" title="Color">
              <input type="text" class="po-cfg-key" value="${esc(s.key)}" title="Clave (la usa el CLI)">
              <input type="text" class="po-cfg-name" value="${esc(s.name)}" title="Nombre visible">
              <select class="po-cfg-mf" title="Alcance">${mfOpts(s.tablero)}</select>
              <span class="po-cfg-count" title="Personas en este segmento">${s.people_count}</span>
              <button type="button" class="po-cfg-up"   title="Subir"${s.position === segments[0].position ? ' disabled' : ''}>↑</button>
              <button type="button" class="po-cfg-down" title="Bajar">↓</button>
              <button type="button" class="po-cfg-del">Borrar</button>
            </div>`).join('')}
          <div class="po-cfg-row po-cfg-new" data-new="segment">
            <input type="color" class="po-cfg-color" value="#5b7cfa">
            <input type="text" class="po-cfg-key" placeholder="clave (ej. riesgos)">
            <input type="text" class="po-cfg-name" placeholder="Nombre visible">
            <select class="po-cfg-mf" title="Alcance">${mfOpts(null)}</select>
            <button type="button" class="btn btn-primary btn-sm po-cfg-add">Añadir</button>
          </div>
        </div>
      </section>

      <!-- ---------------- PERSONAS ---------------- -->
      <section class="po-cfg-card">
        <header>
          <h3>Personas</h3>
          <p>Desactivar a alguien lo saca de los combos sin tocar su historial. Borrar solo se ofrece si no participa en nada.</p>
        </header>
        <div class="po-cfg-rows po-people-rows">
          <div class="po-cfg-row po-person-head">
            <span>activa</span><span>handle</span><span>nombre</span><span>segmento</span>
            <span>rol</span><span>correo</span><span></span><span></span>
          </div>
          ${people.map((p) => `
            <div class="po-cfg-row po-person-row${p.is_active ? '' : ' off'}" data-handle="${esc(p.handle)}">
              <input type="checkbox" class="po-p-active"${p.is_active ? ' checked' : ''} title="Activa">
              <input type="text" class="po-p-handle" value="${esc(p.handle)}" title="Handle (lo usa el CLI y la ingesta)">
              <input type="text" class="po-p-name" value="${esc(p.name)}">
              <select class="po-p-seg"><option value="">— sin segmento —</option>${segOpts(p.segment)}</select>
              <input type="text" class="po-p-role" value="${esc(p.role_title || '')}" placeholder="rol / especialidad">
              <input type="text" class="po-p-email" value="${esc(p.email || '')}" placeholder="correo">
              <span class="po-cfg-count" title="Issues en los que participa">${p.assignment_count}</span>
              <button type="button" class="po-cfg-del">Borrar</button>
              ${p.notes ? `<p class="po-p-note" title="Pendiente de confirmar">⚑ ${esc(p.notes)}</p>` : ''}
            </div>`).join('')}
          <div class="po-cfg-row po-cfg-new" data-new="person">
            <span></span>
            <input type="text" class="po-p-handle" placeholder="handle">
            <input type="text" class="po-p-name" placeholder="Nombre completo">
            <select class="po-p-seg"><option value="">— sin segmento —</option>${segOpts(null)}</select>
            <input type="text" class="po-p-role" placeholder="rol">
            <input type="text" class="po-p-email" placeholder="correo">
            <button type="button" class="btn btn-primary btn-sm po-cfg-add">Añadir</button>
          </div>
        </div>
      </section>

      <!-- ---------------- CATEGORÍAS ---------------- -->
      <section class="po-cfg-card">
        <header>
          <h3>Categorías de etiqueta</h3>
          <p>Cada categoría es un criterio independiente. La que elijas en «colorear/agrupar por» es la que pinta el tablero y ordena el Gantt. Cada tablero tiene las SUYAS (su «Frente», por ejemplo) más las globales.</p>
        </header>
        <div class="po-cfg-mfchips" role="group" aria-label="Ver categorías de">
          <span class="po-cfg-mfchips-lbl">Ver:</span>
          <button type="button" class="po-zoom${cfgMf ? '' : ' on'}" data-cfgmf="">Todas</button>
          ${macros.map((m) => {
            const nT = types.filter((t) => t.tablero === m.key).length;
            return `<button type="button" class="po-zoom${cfgMf === m.key ? ' on' : ''}" data-cfgmf="${esc(m.key)}">${
              esc((m.emoji ? m.emoji + ' ' : '') + m.name)} <small>${nT}</small></button>`;
          }).join('')}
        </div>
        ${cfgMacro ? `<p class="po-modal-hint">Categorías de <b>${esc(cfgMacro.name)}</b> y las globales (valen en todos).</p>` : ''}
        ${sinFrente ? `<div class="po-cfg-quick">
          <span>${esc(cfgMacro.name)} todavía no tiene «Frente».</span>
          <button type="button" class="btn btn-primary btn-sm" id="po-cfg-mkfrente">＋ Crear «Frente» de ${esc(cfgMacro.name)}</button>
        </div>` : ''}
        ${typesShown.map((t) => `
          <div class="po-cfg-type" data-id="${t.id}">
            <div class="po-cfg-row po-type-row">
              <input type="text" class="po-cfg-key" value="${esc(t.key)}" title="Clave (se usa como tipo:key)">
              <input type="text" class="po-cfg-name" value="${esc(t.name)}" title="Nombre visible">
              <label class="po-cfg-scope" title="A qué tablero PERTENECE esta categoría. Cambiarlo la MUDA (no es un filtro: para mirar otro tablero usa «Ver»)">
                <span>pertenece a</span>
                <select class="po-cfg-mf po-cfg-scope-sel">${mfOpts(t.tablero)}</select>
              </label>
              <span class="po-cfg-count">${t.labels.length} etiqueta(s)</span>
              <button type="button" class="po-cfg-del">Borrar categoría</button>
            </div>
            <div class="po-cfg-rows po-label-rows">
              ${t.labels.map((l) => `
                <div class="po-cfg-row po-label-row" data-id="${l.id}">
                  <input type="color" class="po-cfg-color" value="${esc(l.color)}">
                  <input type="text" class="po-cfg-key" value="${esc(l.key)}">
                  <input type="text" class="po-cfg-name" value="${esc(l.name)}">
                  <span class="po-cfg-count" title="Issues con esta etiqueta">${l.uses}</span>
                  <button type="button" class="po-cfg-del" data-uses="${l.uses}">Borrar</button>
                </div>`).join('') || '<p class="po-modal-hint">Sin etiquetas todavía.</p>'}
              <div class="po-cfg-row po-cfg-new" data-new="label" data-type="${esc(t.key)}">
                <input type="color" class="po-cfg-color" value="#5b7cfa">
                <input type="text" class="po-cfg-key" placeholder="clave (opcional)">
                <input type="text" class="po-cfg-name" placeholder="Nombre visible">
                <button type="button" class="btn btn-ghost btn-sm po-cfg-add">Añadir etiqueta</button>
              </div>
            </div>
          </div>`).join('')}
        <div class="po-cfg-row po-cfg-new po-cfg-new-type" data-new="type">
          <input type="text" class="po-cfg-key" placeholder="clave (ej. quarter)">
          <input type="text" class="po-cfg-name" placeholder="Nombre visible">
          <select class="po-cfg-mf" title="A qué tablero pertenecerá">${mfOpts(cfgMf || null)}</select>
          <button type="button" class="btn btn-primary btn-sm po-cfg-add">Añadir categoría</button>
        </div>
      </section>

      <!-- ---------------- HITOS ---------------- -->
      <section class="po-cfg-card">
        <header>
          <h3>Hitos del calendario</h3>
          <p>Fechas fijas del negocio (releases, demos, cortes) que no son trabajo de nadie.</p>
        </header>
        <div class="po-cfg-rows po-ms-rows">
          ${milestones.map((m) => `
            <div class="po-cfg-row po-ms-row" data-id="${m.id}">
              <input type="date" class="po-ms-date" value="${esc(m.date)}" title="Fecha del hito">
              <input type="text" class="po-ms-label" value="${esc(m.label)}" title="Rótulo (sale tal cual en el Gantt)">
              <input type="color" class="po-cfg-color" value="${esc(m.color)}" title="Color de la línea">
              <select class="po-cfg-mf" title="Alcance">${mfOpts(m.tablero)}</select>
              <button type="button" class="po-cfg-del">Borrar</button>
              ${m.source_ref ? `<p class="po-ms-src" title="${esc(m.source_ref)}">↳ ${esc(m.source_ref)}</p>` : ''}
            </div>`).join('') || '<p class="po-modal-hint">Sin hitos todavía.</p>'}
          <div class="po-cfg-row po-cfg-new" data-new="milestone">
            <input type="date" class="po-ms-date">
            <input type="text" class="po-ms-label" placeholder="Rótulo (ej. 🚀 Demo release)">
            <input type="color" class="po-cfg-color" value="#e05a5a">
            <select class="po-cfg-mf" title="Alcance">${mfOpts(null)}</select>
            <button type="button" class="btn btn-primary btn-sm po-cfg-add">Añadir hito</button>
          </div>
        </div>
        <p class="po-modal-hint">Se dibujan en el Gantt como líneas verticales sólidas que cruzan todo el gráfico, con su rótulo arriba. La línea discontinua ámbar sigue siendo «hoy».</p>
      </section>
    </div>`;

    wireConfig(root, { segments, people, types, milestones, macros, cfgMf, cfgMacro, mfName });
  }

  function wireConfig(root, data) {
    const $$ = (sel, ctx = root) => [...ctx.querySelectorAll(sel)];
    const { types, cfgMf, cfgMacro, mfName } = data;

    // ---------- tableros ----------
    // La clave no se edita (es lo que viaja en el hash, en localStorage y en el
    // CLI), así que no hay campo para ella: solo nombre, emoji, color, prefijo,
    // repo por defecto, rótulo de lámina y activo.
    $$('.po-mf-row').forEach((row) => {
      const p = `/po/tableros/${encodeURIComponent(row.dataset.key)}`;
      inlineSave(row.querySelector('.po-mf-active'), p, 'is_active', { after: renderConfig });
      inlineSave(row.querySelector('.po-mf-emoji'), p, 'emoji');
      inlineSave(row.querySelector('.po-cfg-name'), p, 'name', { after: renderConfig });
      inlineSave(row.querySelector('.po-cfg-color'), p, 'color', { after: renderConfig });
      inlineSave(row.querySelector('.po-cfg-prefix'), p, 'key_prefix');
      inlineSave(row.querySelector('.po-mf-repo'), p, 'default_repo', { transform: (v) => v || null });
      // Vaciarlo lo devuelve a NULL y el título del Gantt vuelve a caer al nombre.
      inlineSave(row.querySelector('.po-mf-lamina'), p, 'lamina_title', { transform: (v) => v || null });
      const del = row.querySelector('.po-cfg-del');
      if (del.disabled) return;          // el tablero por defecto no se borra
      const m = data.macros.find((x) => x.key === row.dataset.key);
      const n = m ? m.issue_count : 0;
      armDelete(del, n ? `Borrar y perder ${n} issue(s)` : '¿Seguro?',
        () => poApi(p + (n ? '?force=true' : ''), 'DELETE'));
    });

    // ---------- segmentos ----------
    $$('.po-seg-row').forEach((row, idx) => {
      const id = row.dataset.id;
      const p = `/po/segments/${id}`;
      inlineSave(row.querySelector('.po-cfg-color'), p, 'color');
      inlineSave(row.querySelector('.po-cfg-key'), p, 'key');
      inlineSave(row.querySelector('.po-cfg-name'), p, 'name');
      // Cambiar el alcance re-renderiza: el combo de personas y los chips del
      // editor se parten por tablero, así que hay que releerlos.
      inlineSave(row.querySelector('.po-cfg-mf'), p, 'tablero',
        { transform: (v) => v || null, after: renderConfig });
      // Reordenar = intercambiar posiciones con el vecino.
      const swap = async (j) => {
        const a = data.segments[idx];
        const b = data.segments[j];
        if (!b) return;
        try {
          await poApi(`/po/segments/${a.id}`, 'PATCH', { position: b.position });
          await poApi(`/po/segments/${b.id}`, 'PATCH', { position: a.position });
          await renderConfig();
        } catch (e) { toast(msgErr(e), 'bad'); }
      };
      row.querySelector('.po-cfg-up').addEventListener('click', () => swap(idx - 1));
      row.querySelector('.po-cfg-down').addEventListener('click', () => swap(idx + 1));

      const n = data.segments[idx].people_count;
      armDelete(row.querySelector('.po-cfg-del'),
        n ? `Dejar ${n} sin segmento` : '¿Seguro?',
        () => poApi(p, 'DELETE'));
    });

    // ---------- personas ----------
    $$('.po-person-row').forEach((row) => {
      const handle = row.dataset.handle;
      const p = `/po/people/${encodeURIComponent(handle)}`;
      inlineSave(row.querySelector('.po-p-active'), p, 'is_active');
      inlineSave(row.querySelector('.po-p-name'), p, 'name');
      inlineSave(row.querySelector('.po-p-role'), p, 'role_title');
      inlineSave(row.querySelector('.po-p-email'), p, 'email');
      inlineSave(row.querySelector('.po-p-seg'), p, 'segment', { after: renderConfig });
      // Cambiar el handle re-renderiza: es la clave de la fila y del CLI.
      inlineSave(row.querySelector('.po-p-handle'), p, 'handle', { after: renderConfig });

      const person = data.people.find((x) => x.handle === handle);
      const n = person ? person.assignment_count : 0;
      armDelete(row.querySelector('.po-cfg-del'),
        n ? `Borrar y perder ${n} asignación(es)` : '¿Seguro?',
        () => poApi(p + (n ? '?force=true' : ''), 'DELETE'));
    });

    // ---------- categorías ----------
    $$('.po-cfg-type').forEach((box) => {
      const id = box.dataset.id;
      const type = data.types.find((t) => String(t.id) === String(id));
      const p = `/po/label-types/${id}`;
      const head = box.querySelector('.po-type-row');
      inlineSave(head.querySelector('.po-cfg-key'), p, 'key', { after: renderConfig });
      inlineSave(head.querySelector('.po-cfg-name'), p, 'name');
      const uses = type.labels.reduce((a, l) => a + l.uses, 0);
      // Mudar una categoría EN USO no despega sus etiquetas de los issues, pero
      // deja de ofrecerse en su tablero de antes: se pide confirmación.
      const scope = head.querySelector('.po-cfg-scope-sel');
      scope.addEventListener('change', async () => {
        const from = type.tablero || '';
        const to = scope.value;
        const nameOf = (k) => (k ? mfName(k) : 'global');
        if (uses && !confirm(`¿Mudar «${type.name}» de ${nameOf(from)} a ${nameOf(to)}?\n\n`
          + `Sus ${type.labels.length} etiqueta(s) están puestas en ${uses} issue(s) y dejarán de ofrecerse en ${nameOf(from)}.\n\n`
          + `Si lo que quieres es VER las categorías de otro tablero, usa «Ver:» arriba de la lista.`)) {
          scope.value = from;
          return;
        }
        try {
          await poApi(p, 'PATCH', { tablero: to || null });
          toast(`«${type.name}» ahora es de ${nameOf(to)}`, 'good');
        } catch (e) { scope.value = from; toast(msgErr(e), 'bad'); return; }
        renderConfig();
      });
      armDelete(head.querySelector('.po-cfg-del'),
        uses ? `Quitar de ${uses} issue(s) y borrar` : '¿Seguro?',
        () => poApi(p + (uses ? '?force=true' : ''), 'DELETE'));

      $$('.po-label-row', box).forEach((row) => {
        const lp = `/po/labels/${row.dataset.id}`;
        inlineSave(row.querySelector('.po-cfg-color'), lp, 'color');
        inlineSave(row.querySelector('.po-cfg-name'), lp, 'name');
        const u = Number(row.querySelector('.po-cfg-del').dataset.uses) || 0;
        armDelete(row.querySelector('.po-cfg-del'),
          u ? `Quitar de ${u} issue(s)` : '¿Seguro?',
          () => poApi(lp + (u ? '?force=true' : ''), 'DELETE'));
      });
    });

    // ---------- hitos ----------
    // Un hito no tiene nada colgando (no es un issue ni una etiqueta), así que
    // la API no devuelve 409 ni pide force. El borrado sigue igualmente en dos
    // pasos: es la convención de toda esta pestaña.
    $$('.po-ms-row').forEach((row) => {
      const p = `/po/milestones/${row.dataset.id}`;
      inlineSave(row.querySelector('.po-ms-date'), p, 'date', { after: renderConfig });
      inlineSave(row.querySelector('.po-ms-label'), p, 'label');
      inlineSave(row.querySelector('.po-cfg-color'), p, 'color');
      inlineSave(row.querySelector('.po-cfg-mf'), p, 'tablero',
        { transform: (v) => v || null, after: renderConfig });
      armDelete(row.querySelector('.po-cfg-del'), 'Borrar hito', () => poApi(p, 'DELETE'));
    });

    // ---------- filtro de categorías + «Frente» de un toque ----------
    $$('[data-cfgmf]').forEach((b) => b.addEventListener('click', () => {
      lsSet(CFG_MF_LS, b.dataset.cfgmf);
      renderConfig();
    }));
    const mk = el('po-cfg-mkfrente');
    if (mk) mk.addEventListener('click', async () => {
      // Las claves de categoría son ÚNICAS globalmente (es lo que viaja en
      // `tipo:clave`), así que el «Frente» de cada tablero lleva sufijo,
      // como frente-web, frente-ops.
      const pref = (cfgMacro.key_prefix || cfgMf).toLowerCase();
      const cands = [`frente-${pref}`, `frente-${cfgMf}`];
      const key = cands.find((k) => !types.some((t) => t.key === k)) || `frente-${cfgMf}-${Date.now() % 1000}`;
      try {
        await poApi('/po/label-types', 'POST', { key, name: 'Frente', tablero: cfgMf });
        toast(`«Frente» de ${cfgMacro.name} creado — añade sus etiquetas`, 'good');
        await renderConfig();
        const box = [...document.querySelectorAll('.po-cfg-new[data-new="label"]')]
          .find((r) => r.dataset.type === key);
        if (box) { box.scrollIntoView({ block: 'center' }); box.querySelector('.po-cfg-name').focus(); }
      } catch (e) { toast(msgErr(e), 'bad'); }
    });

    // ---------- altas ----------
    $$('.po-cfg-new').forEach((row) => {
      const kind = row.dataset.new;
      const val = (sel) => { const n = row.querySelector(sel); return n ? n.value.trim() : ''; };
      const create = async () => {
        try {
          if (kind === 'tablero') {
            if (!val('.po-cfg-key') || !val('.po-cfg-name')) return toast('Faltan clave y nombre', 'bad');
            await poApi('/po/tableros', 'POST', {
              key: val('.po-cfg-key'), name: val('.po-cfg-name'),
              emoji: val('.po-mf-emoji') || null, color: val('.po-cfg-color'),
              key_prefix: val('.po-cfg-prefix') || null,
              default_repo: val('.po-mf-repo') || null,
              lamina_title: val('.po-mf-lamina') || null
            });
          } else if (kind === 'segment') {
            if (!val('.po-cfg-key') || !val('.po-cfg-name')) return toast('Faltan clave y nombre', 'bad');
            await poApi('/po/segments', 'POST', {
              key: val('.po-cfg-key'), name: val('.po-cfg-name'), color: val('.po-cfg-color'),
              tablero: val('.po-cfg-mf') || null
            });
          } else if (kind === 'person') {
            if (!val('.po-p-handle') || !val('.po-p-name')) return toast('Faltan handle y nombre', 'bad');
            await poApi('/po/people', 'POST', {
              handle: val('.po-p-handle'), name: val('.po-p-name'),
              segment: val('.po-p-seg') || null, role_title: val('.po-p-role') || null,
              email: val('.po-p-email') || null
            });
          } else if (kind === 'type') {
            if (!val('.po-cfg-key') || !val('.po-cfg-name')) return toast('Faltan clave y nombre', 'bad');
            await poApi('/po/label-types', 'POST', {
              key: val('.po-cfg-key'), name: val('.po-cfg-name'),
              tablero: val('.po-cfg-mf') || null
            });
          } else if (kind === 'milestone') {
            if (!val('.po-ms-date') || !val('.po-ms-label')) return toast('Faltan fecha y rótulo', 'bad');
            await poApi('/po/milestones', 'POST', {
              date: val('.po-ms-date'), label: val('.po-ms-label'), color: val('.po-cfg-color'),
              tablero: val('.po-cfg-mf') || null
            });
          } else if (kind === 'label') {
            // La clave sale sola del nombre si se deja vacía: «Data Science» → data-science.
            const lkey = val('.po-cfg-key') || val('.po-cfg-name').normalize('NFD')
              .replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            if (!lkey || !val('.po-cfg-name')) return toast('Falta el nombre', 'bad');
            await poApi('/po/labels', 'POST', {
              type_key: row.dataset.type, key: lkey,
              name: val('.po-cfg-name'), color: val('.po-cfg-color')
            });
          }
          toast('Creado', 'good');
          await renderConfig();
          // Añadir varias etiquetas seguidas: el foco vuelve a la fila nueva
          // de la MISMA categoría (antes se perdía al repintar).
          if (kind === 'label') {
            const again = [...document.querySelectorAll('.po-cfg-new[data-new="label"]')]
              .find((r) => r.dataset.type === row.dataset.type);
            if (again) again.querySelector('.po-cfg-key').focus();
          }
        } catch (e) { toast(msgErr(e), 'bad'); }
      };
      row.querySelector('.po-cfg-add').addEventListener('click', create);
      $$('input[type="text"]', row).forEach((i) =>
        i.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); }));
    });
  }

  // ============================================================
  // BOOT
  // ============================================================

  const newBtn = el('po-new-btn');
  if (newBtn) newBtn.addEventListener('click', openNew);

  // VIEW_RENDER es un const de app.js; los scripts clásicos comparten el ámbito
  // global léxico, así que se puede escribir desde aquí (mismo patrón que
  // session.js con las funciones de app.js).
  VIEW_RENDER.po = renderPO;

  // app.js llama a route() al final de SU script — es decir, ANTES de que este
  // fichero se haya parseado. En un arranque directo sobre #/po la vista se
  // mostraría vacía porque VIEW_RENDER.po aún no existía. Se repinta aquí.
  if (currentView() === 'po') renderPO();

  // Expuesto para que po-gantt.js (F4) reuse el estado y los helpers.
  window.PO = { parseHash, setParams, loadBoard, openIssue, STATUSES, STATUS_LABEL, labelRef, get board() { return BOARD; },
    // Helpers internos para po-issue.js (vista del issue v2). No es API pública.
    _: { poApi, msgErr, labelChip, owner, seconds, mfOptions, urlSegura, dueClass, commentHtml, renderPO, conMf,
      PRIORITIES, SOURCE_KINDS, SOURCE_LABEL, STATUS_COLOR,
      get macros() { return MACROS; }, set macros(v) { MACROS = v; } } };
})();

/* ============================================================================
   po-gantt.js — Gantt del PO tracker. SVG nativo, sin librerías.

   Se genera a mano porque ninguna librería de charts hace lo que hace falta:
   agrupar por un tipo de etiqueta elegible, colorear por otro, dibujar los
   pasos del checklist como sub-barras y exportar en calidad de lámina.

   El SVG sale AUTOCONTENIDO: los colores del tema se resuelven a literales al
   construirlo (nada de var(--x)) y el <style> va embebido. Así el fichero
   exportado se ve igual fuera de la página — que es el requisito real, porque
   acaba en un PPT.

   Expone window.PoGantt = { render(host, data, opts) }.
   ============================================================================ */

(function () {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const DAY = 86400000;

  // Geometría
  const PAD = 12;
  const LEFT = 250;          // columna de etiquetas
  const HEAD_H = 46;         // banda de meses + banda de días
  const TITLE_H = 40;        // cabecera del SVG: qué es, cuándo y con qué filtros
  const LEG_ROW_H = 17;      // fila de leyenda
  const LEG_SW = 16;         // ancho del swatch de la leyenda
  const ROW_H = 26;          // fila de issue
  const STEP_H = 17;         // fila de paso del checklist
  const GROUP_H = 26;        // cabecera de grupo
  const BAR_H = 13;
  const STEP_BAR_H = 7;

  const ZOOM = {
    dia:    { px: 26,  tick: 'day' },
    semana: { px: 9.5, tick: 'week' },
    mes:    { px: 3.4, tick: 'month' }
  };

  // ---------------------------------------------------------------- fechas ---
  // 'YYYY-MM-DD' se parsea como fecha LOCAL. Usar Date.parse daría medianoche
  // UTC y en Lima (-05) correría todo un día hacia atrás.
  function d(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  const iso = (dt) => dt.toLocaleDateString('en-CA');
  const addDays = (dt, n) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + n);
  const days = (a, b) => Math.round((b - a) / DAY);
  const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  function truncate(s, n) {
    s = String(s || '');
    return s.length <= n ? s : s.slice(0, n - 1) + '…';
  }

  /** Colores del tema resueltos a literales, para que el export sea fiel. */
  function theme() {
    const cs = getComputedStyle(document.documentElement);
    const v = (n, fb) => (cs.getPropertyValue(n) || '').trim() || fb;
    return {
      bg: v('--bg-2', '#ffffff'),
      card: v('--card', '#f7f7f7'),
      border: v('--border', '#dddddd'),
      borderBright: v('--border-bright', '#bbbbbb'),
      text: v('--text', '#111111'),
      muted: v('--muted', '#666666'),
      faint: v('--faint', '#999999'),
      accent: v('--accent', '#e9b04a'),
      warn: v('--warn', '#e9b04a'),
      bad: v('--bad', '#c0392b'),
      good: v('--good', '#2f9e6d'),
      neutral: v('--faint', '#999999')
    };
  }

  /**
   * Color por estado. LITERALES a propósito, no variables del tema: son colores
   * semánticos (tipo semáforo) y una lámina impresa no debería cambiar de color
   * según si el modo noche estaba puesto al exportar.
   *
   * Además `--accent-2` no sirve: es azul en el tema nocturno pero NARANJA en el
   * diurno, así que "En curso" y "En revisión" salían del mismo ámbar.
   * Elegidos para leerse tanto sobre crema como sobre navy.
   */
  const STATUS_COLOR = {
    done:        '#2f9e6d',   // verde
    in_review:   '#d9922b',   // ámbar
    blocked:     '#c0392b',   // rojo
    in_progress: '#3b7dd8',   // azul
    backlog:     '#98a5b3'    // gris
  };

  // --------------------------------------------------------------- rango ----
  /**
   * Rango a dibujar: min/max de issues, pasos e HITOS, con margen.
   *
   * Los hitos entran en el cálculo a propósito: un hito fijado tres semanas
   * después del último vencimiento tiene que salir en la lámina, no quedarse
   * fuera del lienzo porque ningún issue llega hasta ahí.
   */
  function computeRange(issues, from, to, milestones) {
    const all = [];
    issues.forEach((i) => {
      [i.start_date, i.due_date].forEach((x) => { if (x) all.push(d(x)); });
      (i.checklist || []).forEach((s) => {
        [s.start_date, s.due_date].forEach((x) => { if (x) all.push(d(x)); });
      });
    });
    (milestones || []).forEach((m) => { const dt = d(m.date); if (dt) all.push(dt); });
    const today = new Date(); today.setHours(0, 0, 0, 0);
    all.push(today);
    let min = from ? d(from) : new Date(Math.min(...all));
    let max = to ? d(to) : new Date(Math.max(...all));
    if (!from) min = addDays(min, -3);
    if (!to) max = addDays(max, 3);
    if (days(min, max) < 7) max = addDays(min, 7);
    return { min, max };
  }

  /** Barra de un issue: sin start_date se usa due-1 para que la barra exista. */
  function barRange(start, due) {
    const s = d(start);
    const e = d(due);
    if (s && e) return [s, e];
    if (e) return [addDays(e, -1), e];
    if (s) return [s, addDays(s, 1)];
    return null;
  }

  // ---------------------------------------------------------------- filas ---
  // Clave del grupo "Sin clasificar". Va en el ámbito del módulo A PROPÓSITO:
  // se crea UNA vez, así el Set de grupos colapsados sigue reconociéndolo entre
  // renders. Un Symbol nuevo por llamada nunca casaría consigo mismo.
  const NOGROUP = Symbol('sin-grupo');

  /**
   * `o.groupBy === 'estado'` (el defecto) agrupa por estado en el orden fijo de
   * `o.statusOrder`: hecho arriba, backlog abajo. Cualquier otro valor agrupa
   * por ese tipo de etiqueta.
   *
   * Dentro de CADA grupo las filas van también por estado y luego por fecha,
   * así el orden de arriba a abajo es el mismo se agrupe como se agrupe.
   */
  function buildRows(issues, o) {
    const rank = Object.fromEntries((o.statusOrder || []).map((s, i) => [s, i]));
    const rk = (i) => (rank[i.status] ?? 99);
    const buckets = new Map();
    const bucket = (k, name, color) => {
      if (!buckets.has(k)) buckets.set(k, { key: k, name, color, items: [] });
      return buckets.get(k);
    };

    const byStatus = o.groupBy === 'estado';
    issues.forEach((i) => {
      if (byStatus) {
        bucket(i.status, (o.statusLabel || {})[i.status] || i.status, null).items.push(i);
      } else {
        const l = (i.labels || []).find((x) => x.type_key === o.groupBy);
        bucket(l ? l.key : NOGROUP, l ? l.name : 'Sin clasificar', l ? l.color : null).items.push(i);
      }
    });

    const groups = [...buckets.values()];
    if (byStatus) {
      groups.sort((a, b) => (rank[a.key] ?? 99) - (rank[b.key] ?? 99));
    } else {
      groups.sort((a, b) => (a.key === NOGROUP) - (b.key === NOGROUP) || a.name.localeCompare(b.name));
    }
    // Sin fecha al final de su bloque: son las que hay que rellenar, no las que
    // se leen en la lámina.
    groups.forEach((g) => g.items.sort((a, b) =>
      rk(a) - rk(b) ||
      String(a.start_date || a.due_date || '9999').localeCompare(String(b.start_date || b.due_date || '9999'))
    ));
    return groups;
  }

  // -------------------------------------------------------------- leyenda ---
  // La leyenda va DENTRO del SVG, no en HTML al lado. Es lo que hace que el
  // fichero exportado se explique solo cuando acaba impreso o pegado en un PPT:
  // sin esto, una barra rosa no dice nada fuera de la pantalla.

  /** Coloca los items en filas, envolviendo al llegar a `maxW`. */
  function layoutLegend(items, maxW) {
    const placed = [];
    let x = 0;
    let y = 0;
    for (const it of items) {
      const w = LEG_SW + 5 + Math.ceil(String(it.text).length * 5.4) + 18;
      if (x > 0 && x + w > maxW) { x = 0; y += LEG_ROW_H; }
      placed.push({ x, y, it });
      x += w;
    }
    return { placed, height: items.length ? y + LEG_ROW_H : 0 };
  }

  /** Un swatch por tipo de relleno, con la misma pinta que la barra real. */
  function swatch(it, x, y, T) {
    const h = 10;
    const yy = y - h + 2;
    const c = it.color || T.neutral;
    switch (it.kind) {
      case 'op60':
        return `<rect x="${x}" y="${yy}" width="${LEG_SW}" height="${h}" rx="2" fill="${esc(c)}" fill-opacity=".62"/>`;
      case 'review':
        return `<rect x="${x}" y="${yy}" width="${LEG_SW}" height="${h}" rx="2" fill="url(#g-review)" color="${esc(c)}" stroke="${esc(c)}" stroke-width=".8"/>`;
      case 'outline':
        return `<rect x="${x}" y="${yy}" width="${LEG_SW}" height="${h}" rx="2" fill="${esc(c)}" fill-opacity=".14" stroke="${esc(c)}" stroke-width=".8"/>`;
      case 'blocked':
        return `<rect x="${x}" y="${yy}" width="${LEG_SW}" height="${h}" rx="2" fill="url(#g-blocked)" stroke="${T.bad}" stroke-width=".8"/>`;
      case 'overdue':
        return `<rect x="${x}" y="${yy}" width="${LEG_SW}" height="${h}" rx="2" fill="none" stroke="${T.bad}" stroke-width="1.6"/>`;
      case 'dot': {
        // Mismo puntito que precede al key en la columna izquierda.
        const cx = x + LEG_SW / 2;
        const cy = yy + h / 2;
        return `<circle cx="${cx}" cy="${cy}" r="3" fill="${esc(c)}"/>`;
      }
      case 'diamond': {
        const cx = x + LEG_SW / 2;
        const cy = yy + h / 2;
        const s = h * 0.72;
        return `<polygon points="${cx},${cy - s} ${cx + s},${cy} ${cx},${cy + s} ${cx - s},${cy}" fill="${esc(c)}"/>`;
      }
      default:
        return `<rect x="${x}" y="${yy}" width="${LEG_SW}" height="${h}" rx="2" fill="${esc(c)}"/>`;
    }
  }

  // =========================================================== RENDER =======

  /**
   * opts: { groupBy, colorBy, zoom, showDeps, collapsed:Set, onPick(key), center }
   * `center` (ISO) es la fecha a dejar en medio del viewport; sin ella se
   * centra HOY. Devuelve el <svg> ya insertado en `host`, con `svg.__nav`
   * (centerDate/centerToday/pan) para los botones de navegación de po.js.
   */
  function render(host, data, opts) {
    const T = theme();
    const o = Object.assign({ groupBy: 'estado', colorBy: 'estado', zoom: 'semana', showDeps: true, showMilestones: true, collapsed: new Set() }, opts);
    const Z = ZOOM[o.zoom] || ZOOM.semana;

    // Los issues SIN fechas también se listan: es la vista donde se ven los
    // huecos, así que hay que poder pinchar la fila y ponérselas ahí mismo.
    // Solo no se les dibuja barra.
    const issues = data.issues;
    // "Recién creado" lo decide po.js y llega ya atado a un único cutoff. Si no
    // viene (llamada vieja), simplemente no se marca nada.
    const esNuevo = typeof o.isNew === 'function' ? o.isNew : () => false;
    const undated = issues.filter((i) => !i.start_date && !i.due_date
      && !(i.checklist || []).some((s) => s.start_date || s.due_date)).length;

    // Hitos del calendario (releases, demos, cortes). No son issues ni
    // barras: son líneas verticales que cruzan todo el gráfico. El endpoint
    // viejo no los traía, así que undefined se trata como lista vacía.
    // Con `showMilestones` apagado la lista se vacía AQUÍ, antes de
    // computeRange: un hito oculto tampoco debe estirar el lienzo.
    const milestones = o.showMilestones === false ? []
      : (data.milestones || []).filter((m) => m && d(m.date));

    if (!issues.length) {
      host.innerHTML = '<div class="chart-empty">No hay issues con estos filtros.</div>';
      return null;
    }

    const { min, max } = computeRange(issues, o.from, o.to, milestones);
    const total = days(min, max);
    const plotW = Math.max(360, Math.round(total * Z.px));
    const W = LEFT + plotW + PAD * 2;
    const x = (dt) => LEFT + days(min, dt) * Z.px;

    const groups = buildRows(issues, o);

    // --- color de cada barra ---
    // Por defecto `colorBy` viene igualado a `groupBy`, así que colorear por
    // 'estado' es el caso normal, no una rareza.
    const SC = STATUS_COLOR;
    const byStatusColor = o.colorBy === 'estado';
    const colorOf = (i) => {
      if (byStatusColor) return SC[i.status] || T.neutral;
      const l = (i.labels || []).find((x) => x.type_key === o.colorBy);
      return l ? l.color : T.neutral;
    };

    // --- leyenda de color: solo las etiquetas del tipo activo QUE SE USAN ---
    const colorType = (data.label_types || []).find((t) => t.key === o.colorBy) || null;
    const usedColors = [];
    if (colorType && !byStatusColor) {
      const present = new Set();
      let anyMissing = false;
      issues.forEach((i) => {
        const l = (i.labels || []).find((x) => x.type_key === o.colorBy);
        if (l) present.add(l.key); else anyMissing = true;
      });
      (colorType.labels || []).filter((l) => present.has(l.key))
        .forEach((l) => usedColors.push({ kind: 'solid', color: l.color, text: l.name }));
      if (anyMissing) usedColors.push({ kind: 'solid', color: T.neutral, text: `Sin ${colorType.name.toLowerCase()}` });
    }

    // Cuando el color YA viene del estado, una leyenda de color aparte sería
    // decir dos veces lo mismo: se funden en una sola, con los swatches ya
    // pintados de su color.
    const sColor = (s) => (byStatusColor ? SC[s] : T.muted);
    const statusItems = [
      { kind: 'solid',   color: sColor('done'),        text: 'Hecho' },
      { kind: 'op60',    color: sColor('in_progress'), text: 'En curso' },
      { kind: 'review',  color: sColor('in_review'),   text: 'En revisión' },
      { kind: 'outline', color: sColor('backlog'),     text: 'Backlog' },
      { kind: 'blocked', color: T.bad,                 text: 'Bloqueado' },
      { kind: 'diamond', color: sColor('done'),        text: 'Hito' },
      { kind: 'overdue', color: T.bad,                 text: 'Vencido' }
    ];
    const statusLegendTitle = byStatusColor ? 'ESTADO — COLOR Y RELLENO' : 'RELLENO — ESTADO';

    // --- alto ---
    const TOP = PAD + TITLE_H;
    let y = TOP + HEAD_H;
    const rows = [];
    groups.forEach((g) => {
      const collapsed = o.collapsed.has(g.key);
      rows.push({ kind: 'group', g, y, h: GROUP_H, collapsed });
      y += GROUP_H;
      if (collapsed) return;
      g.items.forEach((i) => {
        rows.push({ kind: 'issue', issue: i, y, h: ROW_H });
        y += ROW_H;
        if (o.showSteps === false) return;                // ocultas por el filtro
        (i.checklist || []).forEach((s) => {
          if (!s.start_date && !s.due_date) return;       // sin fechas no se dibuja
          rows.push({ kind: 'step', issue: i, step: s, y, h: STEP_H });
          y += STEP_H;
        });
      });
    });
    const chartBottom = y;

    // El puntito de "nuevo" solo se anuncia si alguna fila DIBUJADA lo lleva
    // (los grupos colapsados no cuentan): una leyenda que explica un símbolo
    // que no aparece en la lámina es ruido, no ayuda.
    if (rows.some((r) => r.kind === 'issue' && esNuevo(r.issue))) {
      statusItems.push({ kind: 'dot', color: T.accent, text: 'nuevo (≤3 días)' });
    }

    const legW = W - PAD * 2;
    const legColor = layoutLegend(usedColors, legW);
    const legStatus = layoutLegend(statusItems, legW);
    // 10px de aire arriba de cada bloque de leyenda + su alto
    const legendH = (usedColors.length ? legColor.height + 14 : 0) + legStatus.height + 14;
    const H = chartBottom + legendH + PAD;

    // --- ticks ---
    const ticks = [];
    const months = [];
    let cur = new Date(min);
    while (cur <= max) {
      if (Z.tick === 'day') ticks.push(new Date(cur));
      else if (Z.tick === 'week' && cur.getDay() === 1) ticks.push(new Date(cur));
      else if (Z.tick === 'month' && cur.getDate() === 1) ticks.push(new Date(cur));
      if (cur.getDate() === 1 || days(min, cur) === 0) months.push(new Date(cur));
      cur = addDays(cur, 1);
    }

    const today = new Date(); today.setHours(0, 0, 0, 0);
    const todayX = today >= min && today <= max ? x(today) : null;

    // --- construcción ---
    const P = [];
    P.push(`<svg xmlns="${NS}" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gantt del PO tracker">`);
    P.push(`<style>
      .g-bg{fill:${T.bg}}
      text{font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;fill:${T.text}}
      .g-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
      .g-tick{font-size:9px;fill:${T.faint}}
      .g-month{font-size:10px;font-weight:700;fill:${T.muted};letter-spacing:.5px}
      .g-grid{stroke:${T.border};stroke-width:1}
      .g-grid-soft{stroke:${T.border};stroke-width:1;opacity:.45}
      .g-group{font-size:11px;font-weight:700;fill:${T.text}}
      .g-lbl{font-size:11px;fill:${T.text}}
      .g-key{font-size:9px;fill:${T.faint}}
      .g-step-lbl{font-size:9.5px;fill:${T.muted}}
      .g-who{font-size:9px;fill:${T.faint}}
      .g-today{stroke:${T.accent};stroke-width:1.5;stroke-dasharray:4 3}
      .g-today-lbl{font-size:9px;font-weight:700;fill:${T.accent}}
      .g-ms{stroke-width:1.5;opacity:.85}
      .g-ms-lbl{font-size:9px;font-weight:700}
      .g-dep{stroke:${T.faint};stroke-width:1.2;fill:none;opacity:.75}
      .g-overdue{stroke:${T.bad};stroke-width:1.5}
      .g-rowband{fill:${T.card};opacity:.5}
      .g-nodate-lbl{font-size:8.5px;fill:${T.faint};font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
      .g-title{font-size:14px;font-weight:700;fill:${T.text}}
      .g-sub{font-size:9.5px;fill:${T.muted}}
      .g-leg{font-size:9.5px;fill:${T.muted}}
      .g-leg-h{font-size:9px;font-weight:700;fill:${T.faint};letter-spacing:.8px}
    </style>`);
    P.push(`<defs>
      <pattern id="g-review" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="6" height="6" fill="${T.bg}"/><rect width="3" height="6" fill="currentColor"/>
      </pattern>
      <pattern id="g-blocked" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="5" height="5" fill="${T.bg}"/><rect width="2.5" height="5" fill="${T.bad}"/>
      </pattern>
      <marker id="g-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
        <path d="M0 0 L8 4 L0 8 z" fill="${T.faint}"/>
      </marker>
    </defs>`);
    P.push(`<rect class="g-bg" x="0" y="0" width="${W}" height="${H}"/>`);

    // cabecera: qué es, de cuándo, y bajo qué criterios y filtros. Sin esto el
    // fichero exportado no se puede interpretar seis meses después.
    const meta = o.meta || {};
    P.push(`<text class="g-title" x="${PAD}" y="${PAD + 15}">${esc(meta.title || 'PO Tracker')}</text>`);
    if (meta.subtitle) P.push(`<text class="g-sub" x="${PAD}" y="${PAD + 30}">${esc(meta.subtitle)}</text>`);
    if (meta.stamp) {
      P.push(`<text class="g-sub g-mono" x="${W - PAD}" y="${PAD + 15}" text-anchor="end">${esc(meta.stamp)}</text>`);
    }

    // bandas de mes + rejilla
    P.push('<g>');
    months.forEach((m, idx) => {
      const mx = x(m);
      const next = months[idx + 1] ? x(months[idx + 1]) : LEFT + plotW;
      P.push(`<line class="g-grid" x1="${mx}" y1="${TOP}" x2="${mx}" y2="${chartBottom}"/>`);
      if (next - mx > 34) {
        P.push(`<text class="g-month" x="${mx + 5}" y="${TOP + 13}">${esc(MONTHS[m.getMonth()])} ${m.getFullYear()}</text>`);
      }
    });
    ticks.forEach((t) => {
      const tx = x(t);
      P.push(`<line class="g-grid-soft" x1="${tx}" y1="${TOP + HEAD_H - 10}" x2="${tx}" y2="${chartBottom}"/>`);
      const lbl = Z.tick === 'month' ? MONTHS[t.getMonth()] : String(t.getDate()).padStart(2, '0');
      P.push(`<text class="g-tick g-mono" x="${tx + 2}" y="${TOP + HEAD_H - 14}">${esc(lbl)}</text>`);
    });
    P.push(`<line class="g-grid" x1="${LEFT}" y1="${TOP}" x2="${LEFT}" y2="${chartBottom}"/>`);
    P.push(`<line class="g-grid" x1="${PAD}" y1="${TOP + HEAD_H}" x2="${W - PAD}" y2="${TOP + HEAD_H}"/>`);
    P.push('</g>');

    // filas
    rows.forEach((r) => {
      if (r.kind === 'group') {
        P.push(`<rect class="g-rowband" x="${PAD}" y="${r.y}" width="${W - PAD * 2}" height="${GROUP_H}"/>`);
        P.push(`<text class="g-group" x="${PAD + 6}" y="${r.y + 17}">${esc((r.collapsed ? '▸ ' : '▾ ') + truncate(r.g.name, 32))}</text>`);
        if (r.g.color) P.push(`<rect x="${PAD}" y="${r.y}" width="3" height="${GROUP_H}" fill="${esc(r.g.color)}"/>`);
        return;
      }

      if (r.kind === 'issue') {
        const i = r.issue;
        const color = colorOf(i);
        const own = (i.assignees || []).find((a) => a.role === 'responsable');

        // `gantt_name` es el nombre corto pensado para la lámina; si
        // no lo hay se cae al título. El tooltip enseña SIEMPRE el título
        // completo, así que acortar aquí nunca pierde información.
        const shown = i.gantt_name || i.title;
        // Puntito de "recién creado" delante del key. En una lámina no cabe un
        // pill como en el tablero, pero un punto de acento sí se ve y no roba
        // sitio a la columna de nombres.
        if (esNuevo(i)) {
          P.push(`<circle cx="${PAD + 3.5}" cy="${r.y + 14}" r="3" fill="${T.accent}"><title>${
            esc(`${i.key} · nuevo (creado hace ≤3 días)`)}</title></circle>`);
        }
        P.push(`<text class="g-key g-mono" x="${PAD + 8}" y="${r.y + 17}">${esc(i.key)}</text>`);
        P.push(`<text class="g-lbl" x="${PAD + 54}" y="${r.y + 17}">${esc(truncate(shown, 30))}<title>${
          esc(i.gantt_name ? `${i.gantt_name}\n${i.title}` : i.title)}</title></text>`);

        const range = barRange(i.start_date, i.due_date);
        if (range) {
          const [bs, be] = range;
          const bx = x(bs);
          const bw = Math.max(4, x(be) - bx);
          const by = r.y + (ROW_H - BAR_H) / 2;
          const milestone = i.start_date && i.due_date && i.start_date === i.due_date;
          const overdue = i.due_date && iso(today) > i.due_date && i.status !== 'done';

          if (milestone) {
            // Un hito se dibuja como rombo, no como barra.
            const cx = bx + bw / 2;
            const cy = by + BAR_H / 2;
            const s = BAR_H * 0.72;
            P.push(`<polygon points="${cx},${cy - s} ${cx + s},${cy} ${cx},${cy + s} ${cx - s},${cy}"
              fill="${esc(color)}" ${overdue ? 'class="g-overdue"' : ''}><title>${esc(i.key + ' · hito · ' + i.title)}</title></polygon>`);
          } else {
            const fill =
              i.status === 'blocked'  ? 'url(#g-blocked)' :
              i.status === 'in_review' ? 'url(#g-review)'  :
              esc(color);
            const op = i.status === 'in_progress' ? 0.62 : i.status === 'backlog' ? 0.14 : 1;
            P.push(`<rect x="${bx}" y="${by}" width="${bw}" height="${BAR_H}" rx="4"
              fill="${fill}" fill-opacity="${op}" color="${esc(color)}"
              stroke="${overdue ? T.bad : esc(color)}" stroke-width="${overdue ? 1.6 : 1}">
              <title>${esc(`${i.key} · ${i.title}\n${i.start_date || '—'} → ${i.due_date || '—'}${
                i.blocked_reason ? `\n⛔ ${i.blocked_reason}` : ''}`)}</title></rect>`);
          }
          if (own) {
            P.push(`<text class="g-who" x="${bx + bw + 6}" y="${by + BAR_H - 2}">${esc(own.name.split(' ')[0])}</text>`);
          }
        } else {
          // Sin fechas: se dibuja un hueco punteado junto a "hoy" con una
          // llamada, para que se vea que falta y dónde pinchar. La fila ya es
          // clicable (el hitbox de la izquierda abre el modal).
          const gx = todayX != null ? todayX + 8 : LEFT + 10;
          const gy = r.y + (ROW_H - BAR_H) / 2;
          P.push(`<rect class="g-nodate" x="${gx}" y="${gy}" width="86" height="${BAR_H}" rx="4"
            fill="none" stroke="${T.faint}" stroke-width="1" stroke-dasharray="3 3"/>`);
          P.push(`<text class="g-nodate-lbl" x="${gx + 6}" y="${gy + BAR_H - 3}">sin fechas</text>`);
        }
        return;
      }

      // paso del checklist
      const s = r.step;
      const range = barRange(s.start_date, s.due_date);
      P.push(`<text class="g-step-lbl" x="${PAD + 66}" y="${r.y + 12}">${esc('└ ' + truncate(s.label, 26))}<title>${esc(s.label)}</title></text>`);
      if (range) {
        const color = colorOf(r.issue);
        const bx = x(range[0]);
        const bw = Math.max(3, x(range[1]) - bx);
        const by = r.y + (STEP_H - STEP_BAR_H) / 2;
        P.push(`<rect x="${bx}" y="${by}" width="${bw}" height="${STEP_BAR_H}" rx="2"
          fill="${esc(color)}" fill-opacity="${s.done ? 0.85 : 0.28}"
          stroke="${esc(color)}" stroke-width=".8" stroke-opacity=".6">
          <title>${esc(`${s.label}${s.done ? ' (hecho)' : ''}\n${s.start_date || '—'} → ${s.due_date || '—'}`)}</title></rect>`);
      }
    });

    // dependencias: path ortogonal del final del prerequisito al inicio del dependiente
    if (o.showDeps && data.deps && data.deps.length) {
      const yOf = new Map();
      rows.filter((r) => r.kind === 'issue').forEach((r) => yOf.set(r.issue.key, r));
      P.push('<g class="g-dep-layer">');
      data.deps.forEach((dep) => {
        const a = yOf.get(dep.issue_key);      // depende de...
        const b = yOf.get(dep.depends_on_key); // ...este
        if (!a || !b) return;
        const ra = barRange(a.issue.start_date, a.issue.due_date);
        const rb = barRange(b.issue.start_date, b.issue.due_date);
        if (!ra || !rb) return;
        const x1 = x(rb[1]);
        const y1 = b.y + ROW_H / 2;
        const x2 = x(ra[0]);
        const y2 = a.y + ROW_H / 2;
        const mid = x1 + Math.max(10, (x2 - x1) / 2);
        P.push(`<path class="g-dep" d="M${x1} ${y1} H${mid} V${y2} H${x2 - 3}" marker-end="url(#g-arrow)"/>`);
      });
      P.push('</g>');
    }

    // --- hitos del calendario ---
    // Línea vertical SÓLIDA (la de "hoy" es discontinua: así se distinguen de un
    // vistazo) del color del hito, con el rótulo DENTRO del SVG porque la lámina
    // acaba en un PPT y ahí no hay tooltip que valga.
    const msVisible = milestones
      .map((m) => ({ m, dt: d(m.date) }))
      .filter(({ dt }) => dt >= min && dt <= max)
      .sort((a, b) => a.dt - b.dt);

    if (msVisible.length) {
      // Dos alturas de rótulo alternadas: si el siguiente hito cae a menos de
      // 60px del último rotulado en esa altura, se baja a la otra y así los
      // textos no se pisan. No se resuelve el choque con "hoy" a propósito —
      // esa línea se dibuja después y va encima.
      const laneY = [TOP + HEAD_H + 10, TOP + HEAD_H + 21];
      const lastX = [-Infinity, -Infinity];
      P.push('<g class="g-ms-layer">');
      msVisible.forEach(({ m, dt }) => {
        const mx = x(dt);
        const color = esc(m.color || T.bad);
        const lane = (mx - lastX[0] >= 60) ? 0 : 1;
        lastX[lane] = mx;
        const tip = esc(`${m.label} · ${m.date}${m.source_ref ? `\n${m.source_ref}` : ''}`);

        P.push(`<line class="g-ms" x1="${mx}" y1="${TOP + HEAD_H - 6}" x2="${mx}" y2="${chartBottom}" stroke="${color}"><title>${tip}</title></line>`);

        // Cerca del borde derecho el rótulo se ancla al otro lado de la línea
        // para no salirse del lienzo. ~5.2px por carácter a 9px bold.
        const w = Math.ceil(String(m.label || '').length * 5.2) + 8;
        const toEnd = mx + w > W - PAD;
        P.push(`<text class="g-ms-lbl" x="${toEnd ? mx - 4 : mx + 4}" y="${laneY[lane]}" fill="${color}"${
          toEnd ? ' text-anchor="end"' : ''}>${esc(m.label)}<title>${tip}</title></text>`);
      });
      P.push('</g>');
    }

    // línea de hoy, siempre encima (llega hasta el gráfico, no hasta la leyenda)
    if (todayX != null) {
      P.push(`<line class="g-today" x1="${todayX}" y1="${TOP + HEAD_H - 6}" x2="${todayX}" y2="${chartBottom}"/>`);
      P.push(`<text class="g-today-lbl g-mono" x="${todayX + 4}" y="${TOP + HEAD_H + 10}">hoy</text>`);
    }

    // --- leyendas, dentro del SVG ---
    let ly = chartBottom + 14;
    if (usedColors.length) {
      P.push(`<text class="g-leg-h" x="${PAD}" y="${ly}">COLOR — ${esc((colorType.name || '').toUpperCase())}</text>`);
      ly += 4;
      legColor.placed.forEach(({ x: lx, y: lyy, it }) => {
        P.push(swatch(it, PAD + lx, ly + lyy + LEG_ROW_H - 4, T));
        P.push(`<text class="g-leg" x="${PAD + lx + LEG_SW + 5}" y="${ly + lyy + LEG_ROW_H - 5}">${esc(it.text)}</text>`);
      });
      ly += legColor.height + 14;
    }
    P.push(`<text class="g-leg-h" x="${PAD}" y="${ly}">${esc(statusLegendTitle)}</text>`);
    ly += 4;
    legStatus.placed.forEach(({ x: lx, y: lyy, it }) => {
      P.push(swatch(it, PAD + lx, ly + lyy + LEG_ROW_H - 4, T));
      P.push(`<text class="g-leg" x="${PAD + lx + LEG_SW + 5}" y="${ly + lyy + LEG_ROW_H - 5}">${esc(it.text)}</text>`);
    });

    P.push('</svg>');

    host.innerHTML = `<div class="po-gantt-scroll">${P.join('')}</div>${
      undated ? `<p class="po-modal-hint">${undated} issue(s) sin fechas — pincha la fila para ponérselas.</p>` : ''}`;

    const svg = host.querySelector('svg');

    // clic en cabecera de grupo -> colapsar / expandir
    rows.filter((r) => r.kind === 'group').forEach((r) => {
      const hit = document.createElementNS(NS, 'rect');
      hit.setAttribute('x', PAD); hit.setAttribute('y', r.y);
      hit.setAttribute('width', LEFT - PAD); hit.setAttribute('height', GROUP_H);
      hit.setAttribute('fill', 'transparent');
      hit.style.cursor = 'pointer';
      hit.addEventListener('click', () => o.onToggleGroup && o.onToggleGroup(r.g.key));
      svg.appendChild(hit);
    });
    // clic en fila de issue -> abrir el modal
    rows.filter((r) => r.kind === 'issue').forEach((r) => {
      const hit = document.createElementNS(NS, 'rect');
      hit.setAttribute('x', PAD); hit.setAttribute('y', r.y);
      hit.setAttribute('width', LEFT - PAD); hit.setAttribute('height', ROW_H);
      hit.setAttribute('fill', 'transparent');
      hit.style.cursor = 'pointer';
      hit.addEventListener('click', () => o.onPick && o.onPick(r.issue.key));
      svg.appendChild(hit);
    });

    // --- centrado y navegación ---
    // El SVG dibuja TODO el rango y suele ser más ancho que la caja: sin esto
    // el scroll arranca clavado en el borde izquierdo, que puede ser meses
    // atrás. Se centra `o.center` si viene (po.js lo usa para conservar el
    // encuadre entre re-renders) y si no, HOY. Fuera de rango se clampa; si el
    // gráfico entero cabe en la caja, scrollLeft queda en 0 y no pasa nada.
    const scroller = host.querySelector('.po-gantt-scroll');
    const centerOn = (dt) => {
      if (!dt) return;
      const c = dt < min ? min : dt > max ? max : dt;
      scroller.scrollLeft = Math.max(0, x(c) - scroller.clientWidth / 2);
    };
    centerOn(o.center ? d(o.center) : today);

    // Navegación en FECHAS, no en píxeles: así po.js puede leer el centro
    // actual antes de un re-render y re-centrarlo aunque cambie el zoom
    // (con otro px/día el mismo scrollLeft caería en otra fecha).
    svg.__nav = {
      centerDate() {
        const px = scroller.scrollLeft + scroller.clientWidth / 2;
        return iso(addDays(min, Math.round((px - LEFT) / Z.px)));
      },
      centerToday: () => centerOn(today),
      pan(dir) {
        scroller.scrollBy({ left: dir * scroller.clientWidth * 0.6, behavior: 'smooth' });
      }
    };

    return svg;
  }

  // ========================================================== EXPORT =======

  /** El SVG ya es autocontenido (estilos embebidos, colores literales). */
  function toSvgBlob(svg) {
    const clone = svg.cloneNode(true);
    // Los rects transparentes de interacción no aportan nada al fichero.
    clone.querySelectorAll('rect[fill="transparent"]').forEach((n) => n.remove());
    clone.setAttribute('xmlns', NS);
    const src = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(clone);
    return new Blob([src], { type: 'image/svg+xml;charset=utf-8' });
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** SVG -> PNG @2x vía canvas. Requiere que el SVG no cargue nada externo. */
  function toPngBlob(svg, scale) {
    scale = scale || 2;
    const w = Number(svg.getAttribute('width'));
    const h = Number(svg.getAttribute('height'));
    const blob = toSvgBlob(svg);
    const url = URL.createObjectURL(blob);
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = w * scale;
        c.height = h * scale;
        const ctx = c.getContext('2d');
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0);
        URL.revokeObjectURL(url);
        c.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas vacío'))), 'image/png');
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('no se pudo rasterizar el SVG')); };
      img.src = url;
    });
  }

  window.PoGantt = { render, toSvgBlob, toPngBlob, download };
})();

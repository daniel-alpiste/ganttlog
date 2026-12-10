/* ============================================================================
   po-gantt.js — Gantt de Ganttlog. SVG nativo, sin librerías.

   Se genera a mano porque ninguna librería de charts hace lo que hace falta:
   agrupar por un tipo de etiqueta elegible, colorear por otro, dibujar los
   pasos del checklist como sub-barras y exportar en calidad de lámina.

   El SVG sale AUTOCONTENIDO: los colores del tema se resuelven a literales al
   construirlo (nada de var(--x)) y el <style> va embebido. Así el fichero
   exportado se ve igual fuera de la página — que es el requisito real, porque
   acaba en un PPT.

   ── Pantalla vs export ─────────────────────────────────────────────────────
   En PANTALLA se pintan TRES <svg> que comparten UN ÚNICO sistema de
   coordenadas absolutas (el mismo que tendría el SVG monolítico):

     · `.po-g-names`  viewBox "0 0 LEFT H"          → columna de nombres
     · `.po-g-plot`   viewBox "LEFT 0 (W-LEFT) H"   → banda de barras
     · `.po-g-legend` viewBox "0 chartBottom boxW …" → leyendas (fija a la izq.)

   Al desplazar el viewBox en lugar de recalcular coordenadas, cada fragmento
   se emite UNA vez y sirve para los tres SVG y para el export. La columna de
   nombres se fija con `position:sticky` (nativo, sin jitter en el iPad): el
   scroll horizontal solo mueve las barras, que pasan POR DEBAJO de los
   nombres.

   El EXPORT no clona el DOM: reconcatena esos mismos fragmentos en un solo
   SVG de W×H con todas las filas presentes y sin transformaciones. Lo que se
   exporta es la lámina completa, no el recorte que hubiera en pantalla.

   ── Ventana de filas ───────────────────────────────────────────────────────
   Una fila cuya barra queda fuera del viewport se COLAPSA (altura 0 + fade):
   se va la barra y se va su nombre, y las de abajo suben. Al volver a
   deslizar, reaparece. La animación la lleva un tween propio en rAF —no
   transiciones CSS— porque en cada fotograma hay que mover las filas de los
   dos SVG, reescalar las verticales de la rejilla, recalcular los caminos de
   las dependencias y encoger el alto del lienzo, todo en el mismo reloj.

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

  // Duración del colapso/expansión de filas. Corto a propósito: es feedback de
  // scroll, y por encima de ~250ms se siente como que la vista va por detrás
  // del dedo.
  const DUR = 210;

  const ZOOM = {
    dia:    { px: 26,  tick: 'day' },
    semana: { px: 9.5, tick: 'week' },
    mes:    { px: 3.4, tick: 'month' }
  };

  // ---------------------------------------------------------------- fechas ---
  // 'YYYY-MM-DD' se parsea como fecha LOCAL. Usar Date.parse daría medianoche
  // UTC y en zonas al oeste de Greenwich correría todo un día hacia atrás.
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

  const r2 = (n) => Math.round(n * 100) / 100;

  const MES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'set', 'oct', 'nov', 'dic'];
  const corta = (dt) => `${String(dt.getDate()).padStart(2, '0')}-${MES[dt.getMonth()]}`;

  /**
   * Recorta un tramo [a, b] a la ventana [min, max] del lienzo. Devuelve
   * `{ side: 'before' | 'after' }` si cae entero fuera. Sin esto, una barra
   * anterior a `from` se dibujaba con x negativa ENCIMA de la columna de
   * nombres (pasaba con `?from=` y con la lámina para proyectar).
   */
  function clip(a, b, min, max) {
    if (b < min) return { side: 'before' };
    if (a > max) return { side: 'after' };
    return { a: a < min ? min : a, b: b > max ? max : b };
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
  function computeRange(issues, from, to, milestones, pad = 3) {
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
    if (!from) min = addDays(min, -pad);
    if (!to) max = addDays(max, pad);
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
    // El tablero NO es un tipo de etiqueta: viaja en el propio issue. Es la
    // agrupación por defecto cuando hay varios en pantalla, que es justo cuando
    // mezclar dos tableros en un mismo bloque no diría nada.
    const byMacro = o.groupBy === 'tablero';
    issues.forEach((i) => {
      if (byStatus) {
        bucket(i.status, (o.statusLabel || {})[i.status] || i.status, null).items.push(i);
      } else if (byMacro) {
        bucket(i.tablero || NOGROUP, i.tablero_name || 'Sin tablero',
          i.tablero_color || null).items.push(i);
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
  function layoutLegend(items, maxW, ty) {
    const placed = [];
    let x = 0;
    let y = 0;
    for (const it of items) {
      const w = LEG_SW + 5 + Math.ceil(String(it.text).length * 5.4 * (ty || 1)) + 18;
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
        return `<rect x="${x}" y="${yy}" width="${LEG_SW}" height="${h}" rx="2" fill="url(#g-review{{P}})" color="${esc(c)}" stroke="${esc(c)}" stroke-width=".8"/>`;
      case 'outline':
        return `<rect x="${x}" y="${yy}" width="${LEG_SW}" height="${h}" rx="2" fill="${esc(c)}" fill-opacity=".14" stroke="${esc(c)}" stroke-width=".8"/>`;
      case 'blocked':
        return `<rect x="${x}" y="${yy}" width="${LEG_SW}" height="${h}" rx="2" fill="url(#g-blocked{{P}})" stroke="${T.bad}" stroke-width=".8"/>`;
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
   * centra HOY. Devuelve el <svg> de las barras ya insertado en `host`, con
   * `svg.__nav` (centerDate/centerToday/pan) para los botones de navegación de
   * po.js y `svg.__gantt` (el texto del SVG monolítico) para el export.
   */
  function render(host, data, opts) {
    // `palette` (lámina para proyectar) fija los colores en vez de heredar el
    // tema de pantalla: un fondo oscuro o un gris claro se lavan en el proyector.
    const T = (opts && opts.palette) || theme();
    const o = Object.assign({ groupBy: 'estado', colorBy: 'estado', zoom: 'semana', showDeps: true, showMilestones: true, collapsed: new Set() }, opts);
    // `typo` agranda SOLO la letra (las filas ya tienen aire de sobra). Lo usa
    // la lámina para proyectar; en pantalla vale 1 y nada cambia.
    const TY = o.typo || 1;
    const F = (px) => r2(px * TY);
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

    // Edición de fechas arrastrando (solo en pantalla): la decide quien llama
    // pasando `onDates`. La lámina y las proyecciones no la llevan.
    const EDIT = typeof o.onDates === 'function';
    // Con edición, aire a los lados para poder estirar una barra más allá de
    // la última fecha: con 3 días de margen solo se podía alargar de 3 en 3.
    const { min, max } = computeRange(issues, o.from, o.to, milestones, o.pad || 3);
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
    const byMacroColor = o.colorBy === 'tablero';
    const colorOf = (i) => {
      if (byStatusColor) return SC[i.status] || T.neutral;
      // El color del tablero es un literal de la DB, como el de una
      // etiqueta: no se resuelve contra el tema.
      if (byMacroColor) return i.tablero_color || T.neutral;
      const l = (i.labels || []).find((x) => x.type_key === o.colorBy);
      return l ? l.color : T.neutral;
    };

    // --- leyenda de color: solo las etiquetas del tipo activo QUE SE USAN ---
    // El tablero no está en `label_types` (no es una etiqueta), así que se
    // le fabrica un tipo con el mismo shape para que la leyenda no sepa nada.
    const colorType = byMacroColor
      ? { key: 'tablero', name: 'Tablero' }
      : ((data.label_types || []).find((t) => t.key === o.colorBy) || null);
    const usedColors = [];
    if (byMacroColor) {
      // Solo los tableros PRESENTES, en el orden en que aparecen: con uno
      // solo la leyenda es una línea y no estorba.
      const vistos = new Map();
      issues.forEach((i) => {
        const k = i.tablero || '';
        if (vistos.has(k)) return;
        vistos.set(k, {
          kind: 'solid',
          color: i.tablero_color || T.neutral,
          text: i.tablero_name || 'Sin tablero'
        });
      });
      usedColors.push(...vistos.values());
    } else if (colorType && !byStatusColor) {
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
    // PIV es el pivote del escalado vertical: la línea bajo la banda de días.
    // Todo lo que cuelga de ahí hacia abajo (rejilla, hitos, hoy) se comprime
    // con el mismo factor cuando las filas se colapsan.
    const TOP = PAD + TITLE_H;
    const PIV = TOP + HEAD_H;
    let y = PIV;
    const rows = [];
    groups.forEach((g) => {
      const collapsed = o.collapsed.has(g.key);
      const gi = rows.push({ kind: 'group', g, y, h: GROUP_H, collapsed, kids: [] }) - 1;
      y += GROUP_H;
      if (collapsed) return;
      g.items.forEach((i) => {
        const ii = rows.push({ kind: 'issue', issue: i, y, h: ROW_H, parent: gi, kids: [] }) - 1;
        rows[gi].kids.push(ii);
        y += ROW_H;
        if (o.showSteps === false) return;                // ocultas por el filtro
        (i.checklist || []).forEach((s) => {
          if (!s.start_date && !s.due_date) return;       // sin fechas no se dibuja
          const si = rows.push({ kind: 'step', issue: i, step: s, y, h: STEP_H, parent: ii }) - 1;
          rows[ii].kids.push(si);
          y += STEP_H;
        });
      });
    });
    const chartBottom = y;
    const VSPAN = Math.max(1, chartBottom - PIV);
    const n = rows.length;

    // El puntito de "nuevo" solo se anuncia si alguna fila DIBUJADA lo lleva
    // (los grupos colapsados no cuentan): una leyenda que explica un símbolo
    // que no aparece en la lámina es ruido, no ayuda.
    if (rows.some((r) => r.kind === 'issue' && esNuevo(r.issue))) {
      statusItems.push({ kind: 'dot', color: T.accent, text: 'nuevo (≤3 días)' });
    }

    /**
     * Fragmentos de las leyendas para un ancho de lienzo dado. Se llama DOS
     * veces con anchos distintos: `W` para el export (la lámina, que es tan
     * ancha como el gráfico) y el ancho de la caja para la pantalla, donde la
     * leyenda va fijada a la izquierda y tiene que envolver antes.
     *
     * Cambia el envoltorio, no el contenido: los mismos items, en el mismo
     * orden y con el mismo swatch. Una leyenda que se lee gana a una leyenda
     * idéntica al byte pero fuera de la pantalla.
     */
    function legendFrags(canvasW) {
      const maxW = Math.max(160, canvasW - PAD * 2);
      const lc = layoutLegend(usedColors, maxW, TY);
      const ls = layoutLegend(statusItems, maxW, TY);
      // 10px de aire arriba de cada bloque de leyenda + su alto + margen final
      const height = (usedColors.length ? lc.height + 14 : 0) + ls.height + 14 + PAD;
      const out = [`<rect class="g-bg" x="0" y="${chartBottom}" width="${canvasW}" height="${height}"/>`];
      let ly = chartBottom + 14;
      if (usedColors.length) {
        out.push(`<text class="g-leg-h" x="${PAD}" y="${ly}">COLOR — ${esc((colorType.name || '').toUpperCase())}</text>`);
        ly += 4;
        lc.placed.forEach(({ x: lx, y: lyy, it }) => {
          out.push(swatch(it, PAD + lx, ly + lyy + LEG_ROW_H - 4, T));
          out.push(`<text class="g-leg" x="${PAD + lx + LEG_SW + 5}" y="${ly + lyy + LEG_ROW_H - 5}">${esc(it.text)}</text>`);
        });
        ly += lc.height + 14;
      }
      out.push(`<text class="g-leg-h" x="${PAD}" y="${ly}">${esc(statusLegendTitle)}</text>`);
      ly += 4;
      ls.placed.forEach(({ x: lx, y: lyy, it }) => {
        out.push(swatch(it, PAD + lx, ly + lyy + LEG_ROW_H - 4, T));
        out.push(`<text class="g-leg" x="${PAD + lx + LEG_SW + 5}" y="${ly + lyy + LEG_ROW_H - 5}">${esc(it.text)}</text>`);
      });
      return { frags: out.join(''), height };
    }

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

    // Hueco de "sin fechas": se dibuja junto a HOY, así que su ventana de
    // visibilidad es la de hoy.
    const noDateX = todayX != null ? todayX + 8 : LEFT + 10;

    // Tramo de cada fila en el eje X. Es lo que decide si la fila entra o no en
    // el viewport. Las cabeceras de grupo no tienen tramo propio: siguen a sus
    // hijas.
    rows.forEach((r) => {
      if (r.kind === 'group') { r.span = null; return; }
      const src = r.kind === 'step' ? r.step : r.issue;
      const rg = barRange(src.start_date, src.due_date);
      if (rg) {
        const a = x(rg[0]);
        r.span = [a, Math.max(a + 4, x(rg[1]))];
        return;
      }
      r.span = r.kind === 'issue' ? [noDateX, noDateX + 86] : null;
    });

    // ------------------------------------------------------- fragmentos -----
    // `HEAD` (estilos + defs) se repite en los tres SVG de pantalla y va una
    // sola vez en el export. Los ids de los paint servers llevan `{{P}}`: los
    // tres SVG viven en el MISMO documento y `url(#id)` es una referencia de
    // documento, asi que sin sufijo el patron de "bloqueado" de la leyenda
    // apuntaria al del otro SVG. Se estampan al montar.
    const HEAD = `<style>
      .g-bg{fill:${T.bg}}
      text{font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;fill:${T.text}}
      .g-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
      .g-tick{font-size:${F(9)}px;fill:${T.faint}}
      .g-month{font-size:${F(10)}px;font-weight:700;fill:${T.muted};letter-spacing:.5px}
      .g-grid{stroke:${T.border};stroke-width:1}
      .g-grid-soft{stroke:${T.border};stroke-width:1;opacity:.45}
      .g-group{font-size:${F(11)}px;font-weight:700;fill:${T.text}}
      .g-lbl{font-size:${F(11)}px;fill:${T.text}}
      .g-key{font-size:${F(9)}px;fill:${T.faint}}
      .g-step-lbl{font-size:${F(9.5)}px;fill:${T.muted}}
      .g-who{font-size:${F(9)}px;fill:${T.faint}}
      .g-today{stroke:${T.accent};stroke-width:1.5;stroke-dasharray:4 3}
      .g-today-lbl{font-size:${F(9)}px;font-weight:700;fill:${T.accent}}
      .g-ms{stroke-width:1.5;opacity:.85}
      .g-ms-lbl{font-size:${F(9)}px;font-weight:700}
      .g-dep{stroke:${T.faint};stroke-width:1.2;fill:none;opacity:.75}
      .g-overdue{stroke:${T.bad};stroke-width:1.5}
      .g-rowband{fill:${T.card};opacity:.5}
      .g-nodate-lbl{font-size:${F(8.5)}px;fill:${T.faint};font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
      .g-title{font-size:${F(14)}px;font-weight:700;fill:${T.text}}
      .g-sub{font-size:${F(9.5)}px;fill:${T.muted}}
      .g-leg{font-size:${F(9.5)}px;fill:${T.muted}}
      .g-leg-h{font-size:${F(9)}px;font-weight:700;fill:${T.faint};letter-spacing:.8px}
    </style><defs>
      <pattern id="g-review{{P}}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="6" height="6" fill="${T.bg}"/><rect width="3" height="6" fill="currentColor"/>
      </pattern>
      <pattern id="g-blocked{{P}}" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <rect width="5" height="5" fill="${T.bg}"/><rect width="2.5" height="5" fill="${T.bad}"/>
      </pattern>
      <marker id="g-arrow{{P}}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
        <path d="M0 0 L8 4 L0 8 z" fill="${T.faint}"/>
      </marker>
    </defs>`;

    const NAM = [];   // columna de nombres (fija)
    const PLT = [];   // banda de barras (scrollea)

    // Fondos. Cada uno cubre solo su banda; juntos tapan el lienzo entero, así
    // que el export sigue teniendo fondo sólido de borde a borde.
    NAM.push(`<rect class="g-bg" x="0" y="0" width="${LEFT}" height="${chartBottom + 4}"/>`);
    PLT.push(`<rect class="g-bg" x="${LEFT}" y="0" width="${W - LEFT}" height="${chartBottom + 4}"/>`);

    // cabecera: qué es, de cuándo, y bajo qué criterios y filtros. Sin esto el
    // fichero exportado no se puede interpretar seis meses después. El título
    // va en la columna fija (siempre visible); el sello, arriba a la derecha
    // del lienzo.
    const meta = o.meta || {};
    // En pantalla el título vive en la columna fija (y se recorta a su ancho);
    // en el export se vuelve a emitir DESPUÉS del fondo de las barras, que si
    // no lo tapaba a partir de x=LEFT («Ganttlog · Mi tabl»).
    const titleFrag = `<text class="g-title" x="${PAD}" y="${PAD + 15}">${esc(meta.title || window.APP_TITLE || 'Ganttlog')}</text>`
      + (meta.subtitle ? `<text class="g-sub" x="${PAD}" y="${PAD + 30}">${esc(meta.subtitle)}</text>` : '');
    NAM.push(titleFrag);
    if (meta.stamp) {
      PLT.push(`<text class="g-sub g-mono" x="${W - PAD}" y="${PAD + 15}" text-anchor="end">${esc(meta.stamp)}</text>`);
    }

    // --- rejilla ---
    // Las verticales se parten en DOS: el tramo de la banda de días (estático,
    // nunca se comprime) y el cuerpo, que vive en un grupo `.g-vscale` y se
    // escala en Y con las filas.
    const vBody = [];    // cuerpos de rejilla, bajo el pivote
    months.forEach((m, idx) => {
      const mx = r2(x(m));
      const next = months[idx + 1] ? x(months[idx + 1]) : LEFT + plotW;
      PLT.push(`<line class="g-grid" x1="${mx}" y1="${TOP}" x2="${mx}" y2="${PIV}"/>`);
      vBody.push(`<line class="g-grid" x1="${mx}" y1="${PIV}" x2="${mx}" y2="${chartBottom}"/>`);
      if (next - x(m) > 34) {
        PLT.push(`<text class="g-month" x="${mx + 5}" y="${TOP + 13}">${esc(MONTHS[m.getMonth()])} ${m.getFullYear()}</text>`);
      }
    });
    ticks.forEach((t) => {
      const tx = r2(x(t));
      PLT.push(`<line class="g-grid-soft" x1="${tx}" y1="${PIV - 10}" x2="${tx}" y2="${PIV}"/>`);
      vBody.push(`<line class="g-grid-soft" x1="${tx}" y1="${PIV}" x2="${tx}" y2="${chartBottom}"/>`);
      const lbl = Z.tick === 'month' ? MONTHS[t.getMonth()] : String(t.getDate()).padStart(2, '0');
      PLT.push(`<text class="g-tick g-mono" x="${tx + 2}" y="${PIV - 14}">${esc(lbl)}</text>`);
    });
    PLT.push(`<g class="g-vscale">${vBody.join('')}</g>`);
    // separador bajo la banda de días, partido entre las dos bandas
    NAM.push(`<line class="g-grid" x1="${PAD}" y1="${PIV}" x2="${LEFT}" y2="${PIV}"/>`);
    PLT.push(`<line class="g-grid" x1="${LEFT}" y1="${PIV}" x2="${W - PAD}" y2="${PIV}"/>`);
    // borde derecho de la columna de nombres: estático arriba, escalado abajo
    NAM.push(`<line class="g-grid" x1="${LEFT}" y1="${TOP}" x2="${LEFT}" y2="${PIV}"/>`);
    NAM.push(`<g class="g-vscale"><line class="g-grid" x1="${LEFT}" y1="${PIV}" x2="${LEFT}" y2="${chartBottom}"/></g>`);

    // --- filas ---
    // Cada fila se emite DOS veces: su mitad izquierda (nombre) y su mitad
    // derecha (barra). Las dos van en un <g> propio con el mismo índice, así el
    // tween las mueve a la par y nombre y barra nunca se descuelgan.
    const rowNam = new Array(n);
    const rowPlt = new Array(n);
    const rowHit = new Array(n);
    // Asideros de arrastre: solo en el SVG de pantalla, nunca en el export.
    // `data-mode` = move (cuerpo) · start / end (bordes) · draw (fila sin fechas).
    const rowEdit = new Array(n);
    const EDGE = 8;
    const handles = (bx, bw, by, h, clipA, clipB) => {
      if (!EDIT) return '';
      const out = [`<rect class="g-drag g-move" data-mode="move" x="${bx}" y="${by - 3}" width="${bw}" height="${h + 6}" fill="transparent"/>`];
      if (!clipA) out.push(`<rect class="g-drag g-edge" data-mode="start" x="${r2(bx - EDGE / 2)}" y="${by - 3}" width="${EDGE}" height="${h + 6}" fill="transparent"/>`);
      if (!clipB) out.push(`<rect class="g-drag g-edge" data-mode="end" x="${r2(bx + bw - EDGE / 2)}" y="${by - 3}" width="${EDGE}" height="${h + 6}" fill="transparent"/>`);
      return out.join('');
    };

    rows.forEach((r, k) => {
      const L = [];
      const R = [];

      if (r.kind === 'group') {
        L.push(`<rect class="g-rowband" x="${PAD}" y="${r.y}" width="${LEFT - PAD}" height="${GROUP_H}"/>`);
        R.push(`<rect class="g-rowband" x="${LEFT}" y="${r.y}" width="${W - PAD - LEFT}" height="${GROUP_H}"/>`);
        L.push(`<text class="g-group" x="${PAD + 6}" y="${r.y + 17}">${esc((r.collapsed ? '▸ ' : '▾ ') + truncate(r.g.name, 32))}</text>`);
        if (r.g.color) L.push(`<rect x="${PAD}" y="${r.y}" width="3" height="${GROUP_H}" fill="${esc(r.g.color)}"/>`);
        rowHit[k] = `<rect class="g-hit" x="${PAD}" y="${r.y}" width="${LEFT - PAD}" height="${GROUP_H}" fill="transparent"/>`;
        rowNam[k] = L.join('');
        rowPlt[k] = R.join('');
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
          L.push(`<circle cx="${PAD + 3.5}" cy="${r.y + 14}" r="3" fill="${T.accent}"><title>${
            esc(`${i.key} · nuevo (creado hace ≤3 días)`)}</title></circle>`);
        }
        L.push(`<text class="g-key g-mono" x="${PAD + 8}" y="${r.y + 17}">${esc(i.key)}</text>`);
        L.push(`<text class="g-lbl" x="${PAD + 54}" y="${r.y + 17}">${esc(truncate(shown, Math.floor(30 / TY)))}<title>${
          esc(i.gantt_name ? `${i.gantt_name}\n${i.title}` : i.title)}</title></text>`);
        rowHit[k] = `<rect class="g-hit" x="${PAD}" y="${r.y}" width="${LEFT - PAD}" height="${ROW_H}" fill="transparent"/>`;

        const range = barRange(i.start_date, i.due_date);
        const cut = range && clip(range[0], range[1], min, max);
        if (cut && cut.side) {
          // Fuera de la ventana: no hay barra que dibujar, pero la fila tiene
          // que decir dónde está su fecha (sobre todo si está vencida).
          const late = i.due_date && iso(today) > i.due_date && i.status !== 'done';
          const txt = cut.side === 'before'
            ? `◀ ${i.due_date ? 'vence ' + corta(range[1]) : 'terminó ' + corta(range[1])}`
            : `inicia ${corta(range[0])} ▶`;
          const tx = cut.side === 'before' ? LEFT + 6 : r2(x(max) - 6);
          R.push(`<text class="g-who" x="${tx}" y="${r.y + 17}"${cut.side === 'after' ? ' text-anchor="end"' : ''}${
            late ? ` style="fill:${T.bad};font-weight:700"` : ''}>${esc(txt)}</text>`);
        } else if (range) {
          const [bs, be] = [cut.a, cut.b];
          const bx = r2(x(bs));
          const bw = r2(Math.max(4, x(be) - x(bs)));
          const by = r.y + (ROW_H - BAR_H) / 2;
          const milestone = i.start_date && i.due_date && i.start_date === i.due_date;
          const overdue = i.due_date && iso(today) > i.due_date && i.status !== 'done';

          if (milestone) {
            // Un hito se dibuja como rombo, no como barra.
            const cx = r2(bx + bw / 2);
            const cy = by + BAR_H / 2;
            const s = BAR_H * 0.72;
            R.push(`<polygon points="${cx},${cy - s} ${cx + s},${cy} ${cx},${cy + s} ${cx - s},${cy}"
              fill="${esc(color)}" ${overdue ? 'class="g-overdue"' : ''}><title>${esc(i.key + ' · hito · ' + i.title)}</title></polygon>`);
          } else {
            const fill =
              i.status === 'blocked'  ? 'url(#g-blocked{{P}})' :
              i.status === 'in_review' ? 'url(#g-review{{P}})'  :
              esc(color);
            const op = i.status === 'in_progress' ? 0.62 : i.status === 'backlog' ? 0.14 : 1;
            R.push(`<rect x="${bx}" y="${by}" width="${bw}" height="${BAR_H}" rx="4"
              fill="${fill}" fill-opacity="${op}" color="${esc(color)}"
              stroke="${overdue ? T.bad : esc(color)}" stroke-width="${overdue ? 1.6 : 1}">
              <title>${esc(`${i.key} · ${i.title}\n${i.start_date || '—'} → ${i.due_date || '—'}${
                i.blocked_reason ? `\n⛔ ${i.blocked_reason}` : ''}`)}</title></rect>`);
          }
          if (own) {
            R.push(`<text class="g-who" x="${r2(bx + bw + 6)}" y="${by + BAR_H - 2}">${esc(own.name.split(' ')[0])}</text>`);
          }
          // El rombo de un hito es más ancho que su día: los asideros abrazan
          // el dibujo, no el día, para que se puedan agarrar.
          const hx = milestone ? r2(bx + bw / 2 - BAR_H * 0.72) : bx;
          const hw = milestone ? r2(BAR_H * 1.44) : bw;
          rowEdit[k] = handles(hx, hw, by, BAR_H, +cut.a !== +range[0], +cut.b !== +range[1]);
        } else {
          // Sin fechas: se dibuja un hueco punteado junto a "hoy" con una
          // llamada, para que se vea que falta y dónde pinchar. La fila ya es
          // clicable (el hitbox de la izquierda abre el modal).
          const gx = r2(noDateX);
          const gy = r.y + (ROW_H - BAR_H) / 2;
          R.push(`<rect class="g-nodate" x="${gx}" y="${gy}" width="${r2(86 * TY)}" height="${BAR_H}" rx="4"
            fill="none" stroke="${T.faint}" stroke-width="1" stroke-dasharray="3 3"/>`);
          R.push(`<text class="g-nodate-lbl" x="${gx + 6}" y="${gy + BAR_H - 3}">sin fechas</text>`);
          // Arrastrar en la fila DIBUJA la barra; un toque sin arrastre abre el issue.
          if (EDIT) {
            rowEdit[k] = `<rect class="g-drag g-draw" data-mode="draw" x="${LEFT}" y="${r.y}" width="${W - PAD - LEFT}" height="${ROW_H}" fill="transparent"/>`;
          }
        }
        rowNam[k] = L.join('');
        rowPlt[k] = R.join('');
        return;
      }

      // paso del checklist
      const s = r.step;
      const range0 = barRange(s.start_date, s.due_date);
      const scut = range0 && clip(range0[0], range0[1], min, max);
      const range = scut && !scut.side ? [scut.a, scut.b] : null;
      L.push(`<text class="g-step-lbl" x="${PAD + 66}" y="${r.y + 12}">${esc('└ ' + truncate(s.label, Math.floor(26 / TY)))}<title>${esc(s.label)}</title></text>`);
      if (range) {
        const color = colorOf(r.issue);
        const bx = r2(x(range[0]));
        const bw = r2(Math.max(3, x(range[1]) - x(range[0])));
        const by = r.y + (STEP_H - STEP_BAR_H) / 2;
        R.push(`<rect x="${bx}" y="${by}" width="${bw}" height="${STEP_BAR_H}" rx="2"
          fill="${esc(color)}" fill-opacity="${s.done ? 0.85 : 0.28}"
          stroke="${esc(color)}" stroke-width=".8" stroke-opacity=".6">
          <title>${esc(`${s.label}${s.done ? ' (hecho)' : ''}\n${s.start_date || '—'} → ${s.due_date || '—'}`)}</title></rect>`);
        rowEdit[k] = handles(bx, bw, by, STEP_BAR_H, +range[0] !== +range0[0], +range[1] !== +range0[1]);
      }
      rowNam[k] = L.join('');
      rowPlt[k] = R.join('');
    });

    // Los <g> por fila, con `data-r` = índice, que es el pegamento entre las
    // dos bandas y el tween.
    const wrapRows = (frag, extra) => rows.map((r, k) =>
      `<g class="grow" data-r="${k}">${frag[k]}${extra && extra[k] ? extra[k] : ''}</g>`).join('');

    // --- dependencias ---
    // Path ortogonal del final del prerequisito al inicio del dependiente. Los
    // extremos cuelgan de dos filas que se mueven por separado, así que el `d`
    // se recalcula en cada fotograma del tween; aquí solo se emite el trazado
    // del reposo (que es también el que va al export).
    const depRefs = [];
    const depFrag = [];
    if (o.showDeps && data.deps && data.deps.length) {
      const idxOf = new Map();
      rows.forEach((r, k) => { if (r.kind === 'issue') idxOf.set(r.issue.key, k); });
      data.deps.forEach((dep) => {
        const ai = idxOf.get(dep.issue_key);       // depende de...
        const bi = idxOf.get(dep.depends_on_key);  // ...este
        if (ai == null || bi == null) return;
        const ra = barRange(rows[ai].issue.start_date, rows[ai].issue.due_date);
        const rb = barRange(rows[bi].issue.start_date, rows[bi].issue.due_date);
        if (!ra || !rb) return;
        const x1 = r2(x(rb[1]));
        const y1 = rows[bi].y + ROW_H / 2;
        const x2 = r2(x(ra[0]));
        const y2 = rows[ai].y + ROW_H / 2;
        const mid = r2(x1 + Math.max(10, (x2 - x1) / 2));
        depRefs.push({ ai, bi, x1, y1, x2, y2, mid });
        depFrag.push(`<path class="g-dep" d="M${x1} ${y1} H${mid} V${y2} H${x2 - 3}" marker-end="url(#g-arrow{{P}})"/>`);
      });
    }
    const depLayer = depFrag.length ? `<g class="g-dep-layer">${depFrag.join('')}</g>` : '';

    // --- hitos del calendario ---
    // Línea vertical SÓLIDA (la de "hoy" es discontinua: así se distinguen de un
    // vistazo) del color del hito, con el rótulo DENTRO del SVG porque la lámina
    // acaba en un PPT y ahí no hay tooltip que valga.
    const msVisible = milestones
      .map((m) => ({ m, dt: d(m.date) }))
      .filter(({ dt }) => dt >= min && dt <= max)
      .sort((a, b) => a.dt - b.dt);

    const msBody = [];   // cuerpos, se escalan
    const msTop = [];    // stubs y rótulos, estáticos
    const msEdit = [];   // asideros para moverlos (solo pantalla)
    if (msVisible.length) {
      // Dos alturas de rótulo alternadas: si el siguiente hito cae a menos de
      // 60px del último rotulado en esa altura, se baja a la otra y así los
      // textos no se pisan. No se resuelve el choque con "hoy" a propósito —
      // esa línea se dibuja después y va encima.
      const laneY = [PIV + 10, PIV + 21];
      const lastX = [-Infinity, -Infinity];
      msVisible.forEach(({ m, dt }) => {
        const mx = r2(x(dt));
        const color = esc(m.color || T.bad);
        const lane = (mx - lastX[0] >= 60) ? 0 : 1;
        lastX[lane] = mx;
        const tip = esc(`${m.label} · ${m.date}${m.source_ref ? `\n${m.source_ref}` : ''}`);

        msTop.push(`<line class="g-ms" x1="${mx}" y1="${PIV - 6}" x2="${mx}" y2="${PIV}" stroke="${color}"/>`);
        msBody.push(`<line class="g-ms" x1="${mx}" y1="${PIV}" x2="${mx}" y2="${chartBottom}" stroke="${color}"><title>${tip}</title></line>`);

        // Cerca del borde derecho el rótulo se ancla al otro lado de la línea
        // para no salirse del lienzo. ~5.2px por carácter a 9px bold.
        const w = Math.ceil(String(m.label || '').length * 5.2) + 8;
        const toEnd = mx + w > W - PAD;
        msTop.push(`<text class="g-ms-lbl" x="${toEnd ? mx - 4 : mx + 4}" y="${laneY[lane]}" fill="${color}"${
          toEnd ? ' text-anchor="end"' : ''}>${esc(m.label)}<title>${tip}</title></text>`);
        if (EDIT && typeof o.onMilestoneDate === 'function' && m.id != null) {
          const hx = toEnd ? mx - w : mx - 5;
          msEdit.push(`<rect class="g-drag g-ms-drag" data-mode="ms" data-ms="${esc(m.id)}" x="${r2(hx)}" y="${PIV - 8}" width="${w + 5}" height="${laneY[lane] - PIV + 12}" fill="transparent"><title>${tip}\n(arrastra para mover la fecha)</title></rect>`);
        }
      });
    }

    // línea de hoy, siempre encima (llega hasta el gráfico, no hasta la leyenda)
    const todayBody = [];
    const todayTop = [];
    if (todayX != null) {
      const tx = r2(todayX);
      todayTop.push(`<line class="g-today" x1="${tx}" y1="${PIV - 6}" x2="${tx}" y2="${PIV}"/>`);
      todayBody.push(`<line class="g-today" x1="${tx}" y1="${PIV}" x2="${tx}" y2="${chartBottom}"/>`);
      todayTop.push(`<text class="g-today-lbl g-mono" x="${tx + 4}" y="${PIV + 10}">hoy</text>`);
    }
    const overLayer = `<g class="g-vscale">${msBody.join('')}${todayBody.join('')}</g>${msTop.join('')}${todayTop.join('')}`;

    // -------------------------------------------------------- montaje DOM ---
    const svgOpen = (cls, w, h, vb) =>
      `<svg class="${cls}" xmlns="${NS}" width="${w}" height="${h}" viewBox="${vb}" preserveAspectRatio="xMinYMin meet">`;
    // Sufija los ids de los paint servers y sus referencias. Cada SVG de
    // pantalla lleva los suyos; el export, sin sufijo, porque va solo.
    const stamp = (str, sfx) => str.replace(/\{\{P\}\}/g, sfx);

    const bodyNames = HEAD + NAM.join('') + `<g class="g-rows">${wrapRows(rowNam, rowHit)}</g>`;
    const bodyPlot = HEAD + PLT.join('') + `<g class="g-rows">${wrapRows(rowPlt, rowEdit)}</g>`
      + depLayer + overLayer + msEdit.join('');

    // La leyenda de PANTALLA se maqueta al ancho de la caja (se mide antes de
    // tocar el HTML) y va fijada a la izquierda: con el ancho del lienzo se
    // quedaba a kilómetros del viewport en cuanto se deslizaba un poco.
    const boxW = () => Math.max(360, Math.min(W, (host.clientWidth || W) - 2));
    const legScreen = legendFrags(boxW());
    // La del EXPORT usa el ancho completo del lienzo: es la lámina.
    const legPrint = legendFrags(W);
    const H = chartBottom + legPrint.height;

    host.innerHTML = `<div class="po-gantt-scroll">
      <div class="po-gantt-inner" style="width:${W}px">
        <div class="po-gantt-lane">
          ${svgOpen('po-g-names', LEFT, chartBottom, `0 0 ${LEFT} ${chartBottom}`)}${stamp(bodyNames, '-n')}</svg>
          ${svgOpen('po-g-plot', W - LEFT, chartBottom, `${LEFT} 0 ${W - LEFT} ${chartBottom}`)}${stamp(bodyPlot, '-p')}</svg>
        </div>
        ${svgOpen('po-g-legend', boxW(), legScreen.height, `0 ${chartBottom} ${boxW()} ${legScreen.height}`)}${
          stamp(HEAD + legScreen.frags, '-l')}</svg>
      </div>
    </div>
    <p class="po-gantt-note" hidden></p>${
      undated ? `<p class="po-modal-hint">${undated} issue(s) sin fechas — arrastra en su fila para dibujarle la barra, o pincha para abrirlo.</p>` : ''}`;

    const scroller = host.querySelector('.po-gantt-scroll');
    const svgNames = host.querySelector('.po-g-names');
    const svg = host.querySelector('.po-g-plot');
    const svgLeg = host.querySelector('.po-g-legend');
    const note = host.querySelector('.po-gantt-note');

    /** Re-envuelve la leyenda de pantalla al ancho actual de la caja. */
    function relayoutLegend() {
      const w = boxW();
      if (+svgLeg.getAttribute('width') === w) return;
      const lg = legendFrags(w);
      svgLeg.innerHTML = stamp(HEAD + lg.frags, '-l');
      svgLeg.setAttribute('width', w);
      svgLeg.setAttribute('height', lg.height);
      svgLeg.setAttribute('viewBox', `0 ${chartBottom} ${w} ${lg.height}`);
    }

    // El SVG monolítico para exportar se arma con los MISMOS fragmentos, en un
    // solo sistema de coordenadas y sin ninguna transformación: la lámina sale
    // completa aunque en pantalla haya filas colapsadas. Los hitboxes
    // transparentes no viajan.
    const exportText = stamp(
      `<svg xmlns="${NS}" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Gantt">`
      + HEAD + NAM.join('') + PLT.join('') + titleFrag
      + `<g class="g-rows">${wrapRows(rowNam, null)}</g>`
      + `<g class="g-rows">${wrapRows(rowPlt, null)}</g>`
      + depLayer + overLayer + legPrint.frags + '</svg>', '');
    svg.__gantt = { text: exportText, W, H };

    // clic en la fila (cabecera de grupo o issue). El hitbox vive DENTRO del <g>
    // de la fila, así viaja con ella cuando el tween la mueve.
    svgNames.querySelectorAll('.grow').forEach((g) => {
      const r = rows[+g.dataset.r];
      const hit = g.querySelector('.g-hit');
      if (!hit || !r) return;
      hit.style.cursor = 'pointer';
      hit.addEventListener('click', () => {
        if (r.kind === 'group') o.onToggleGroup && o.onToggleGroup(r.g.key);
        else o.onPick && o.onPick(r.issue.key);
      });
    });

    // ------------------------------------------------- ventana + animación ---
    const namRows = new Array(n);
    const pltRows = new Array(n);
    svgNames.querySelectorAll('.grow').forEach((g) => { namRows[+g.dataset.r] = g; });
    svg.querySelectorAll('.grow').forEach((g) => { pltRows[+g.dataset.r] = g; });
    const vscale = [...host.querySelectorAll('.g-vscale')];
    const depEls = [...svg.querySelectorAll('.g-dep')];

    /**
     * Qué filas entran en el viewport. `null` = el gráfico entero cabe en la
     * caja, así que no hay nada que esconder (ocultar filas cuando no hay
     * scroll sería quitar información sin motivo).
     *
     * La ventana útil arranca en `scrollLeft + LEFT`: los primeros LEFT píxeles
     * los tapa la columna de nombres, y una barra que pasa por debajo de ella
     * no se ve.
     */
    function windowOf() {
      const cw = scroller.clientWidth;
      if (!cw || scroller.scrollWidth <= cw + 2) return null;
      const sl = scroller.scrollLeft;
      const a = sl + LEFT;
      const b = sl + cw;
      const vis = new Array(n).fill(false);
      rows.forEach((r, k) => {
        if (r.kind === 'group') return;
        vis[k] = !!(r.span && r.span[1] > a && r.span[0] < b);
      });
      // un issue se queda si alguno de sus pasos entra: si no, el paso saldría
      // colgando sin el nombre de su issue
      rows.forEach((r, k) => { if (r.kind === 'step' && vis[k]) vis[r.parent] = true; });
      // la cabecera de grupo sigue a sus hijas; colapsada no tiene hijas
      // dibujadas, así que se queda siempre (es su único asidero para volver a
      // abrirla)
      rows.forEach((r, k) => {
        if (r.kind === 'group') vis[k] = r.collapsed || r.kids.some((i) => vis[i]);
      });
      return vis;
    }

    /** Apilado de las filas visibles + a cuánto queda el fondo del gráfico. */
    function targets() {
      const vis = windowOf();
      const dy = new Float64Array(n);
      const op = new Float64Array(n);
      let acc = PIV;
      let off = 0;
      for (let k = 0; k < n; k++) {
        const on = !vis || vis[k];
        dy[k] = acc - rows[k].y;      // las ocultas se quedan en la costura
        op[k] = on ? 1 : 0;
        if (on) acc += rows[k].h; else off++;
      }
      // Un suelo mínimo para que la banda de días y los rótulos de hitos sigan
      // legibles cuando no queda ninguna fila en la ventana.
      return { dy, op, bottom: Math.max(acc, PIV + 26), off };
    }

    let live = null;   // estado pintado ahora mismo (origen del proximo tween)
    let drag = null;   // arrastre de fechas en curso (ver bindDateDrag)

    function paint(st) {
      for (let k = 0; k < n; k++) {
        const tr = `translate(0,${r2(st.dy[k])})`;
        const op = st.op[k];
        const a = op < 0.002 ? '0' : r2(op);
        const nr = namRows[k];
        const pr = pltRows[k];
        if (nr) {
          nr.setAttribute('transform', tr);
          nr.setAttribute('opacity', a);
          // una fila desvanecida no debe seguir capturando el clic
          nr.style.pointerEvents = op < 0.2 ? 'none' : '';
        }
        if (pr) {
          pr.setAttribute('transform', tr);
          pr.setAttribute('opacity', a);
          pr.style.pointerEvents = op < 0.2 ? 'none' : '';
        }
      }
      // las verticales (rejilla, hitos, hoy, borde de la columna) se comprimen
      // con el mismo factor, pivotando en la línea de la banda de días
      const k2 = Math.max(0.001, (st.bottom - PIV) / VSPAN);
      const vt = `translate(0,${PIV}) scale(1,${r2(k2)}) translate(0,${-PIV})`;
      vscale.forEach((g) => g.setAttribute('transform', vt));
      // los dos extremos de cada dependencia cuelgan de filas distintas
      depEls.forEach((p, i) => {
        const dr = depRefs[i];
        if (!dr) return;
        const o1 = Math.min(st.op[dr.ai], st.op[dr.bi]);
        p.setAttribute('opacity', r2(o1 * 0.75));
        if (o1 < 0.002) return;   // invisible: no vale la pena recalcular
        p.setAttribute('d', `M${dr.x1} ${r2(dr.y1 + st.dy[dr.bi])} H${dr.mid} V${
          r2(dr.y2 + st.dy[dr.ai])} H${dr.x2 - 3}`);
      });
      // y el lienzo encoge: es lo que hace que la fila "desaparezca" de verdad
      // en lugar de dejar un hueco
      const hh = Math.round(st.bottom + 4);
      svgNames.setAttribute('height', hh);
      svgNames.setAttribute('viewBox', `0 0 ${LEFT} ${hh}`);
      svg.setAttribute('height', hh);
      svg.setAttribute('viewBox', `${LEFT} 0 ${W - LEFT} ${hh}`);
      live = st;
    }

    function setNote(off) {
      if (!note) return;
      note.hidden = !off;
      note.textContent = off
        ? `${off} fila(s) fuera de la ventana visible — desliza el gráfico para traerlas.`
        : '';
    }

    // Tween propio: un solo escalar 0→1 y todas las filas interpolan entre el
    // estado actual y el nuevo. Si llega otro scroll a mitad de camino se
    // re-arranca DESDE donde va la animación (no desde el reposo), así no hay
    // saltos al deslizar de forma continua.
    let raf = 0;
    let t0 = 0;
    let from = null;
    let to = null;
    let fb = 0;

    const lerp = (a, b, t) => {
      const dy = new Float64Array(n);
      const op = new Float64Array(n);
      for (let k = 0; k < n; k++) {
        dy[k] = a.dy[k] + (b.dy[k] - a.dy[k]) * t;
        op[k] = a.op[k] + (b.op[k] - a.op[k]) * t;
      }
      return { dy, op, bottom: a.bottom + (b.bottom - a.bottom) * t, off: b.off };
    };

    function tick(ts) {
      if (!t0) t0 = ts;
      const p = Math.min(1, (ts - t0) / DUR);
      const e = 1 - Math.pow(1 - p, 3);           // easeOutCubic
      paint(p >= 1 ? to : lerp(from, to, e));
      raf = p < 1 ? requestAnimationFrame(tick) : 0;
    }

    function retarget(animate) {
      const tg = targets();
      if (to && sameVis(to.op, tg.op)) return;    // nada entró ni salió
      setNote(tg.off);
      to = tg;
      if (!animate || !live) { stopTween(); paint(tg); return; }
      from = live;
      t0 = 0;
      if (!raf) raf = requestAnimationFrame(tick);
      // Red de seguridad: rAF no corre si el documento está oculto (pestaña en
      // segundo plano) ni en un headless sin composición. Sin esto el gráfico
      // se quedaría con la ventana vieja para siempre; el estado final es el
      // mismo que pinta el tween, así que llegar por aquí solo cuesta la
      // animación.
      clearTimeout(fb);
      fb = setTimeout(() => { stopTween(); paint(to); }, DUR + 120);
    }

    function stopTween() {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      clearTimeout(fb);
      fb = 0;
    }

    function sameVis(a, b) {
      for (let k = 0; k < n; k++) if ((a[k] > 0.5) !== (b[k] > 0.5)) return false;
      return true;
    }

    // --- centrado y navegación ---
    // El SVG dibuja TODO el rango y suele ser más ancho que la caja: sin esto
    // el scroll arranca clavado en el borde izquierdo, que puede ser meses
    // atrás. Se centra `o.center` si viene (po.js lo usa para conservar el
    // encuadre entre re-renders) y si no, HOY. Fuera de rango se clampa; si el
    // gráfico entero cabe en la caja, scrollLeft queda en 0 y no pasa nada.
    //
    // El centro se mide sobre la banda de barras, no sobre la caja: los
    // primeros LEFT píxeles los ocupa la columna fija de nombres.
    const bandW = () => Math.max(120, scroller.clientWidth - LEFT);
    const centerOn = (dt) => {
      if (!dt) return;
      const c = dt < min ? min : dt > max ? max : dt;
      scroller.scrollLeft = Math.max(0, x(c) - LEFT - bandW() / 2);
    };
    centerOn(o.center ? d(o.center) : today);

    // Primer pintado SIN animación: la ventana ya llega filtrada, que es el
    // estado correcto. Animar aquí sería un baile gratuito al entrar.
    retarget(false);

    // Throttle del scroll a un fotograma. `run` es idempotente (el flag lo
    // desarma), así que se lanza por rAF —lo normal, va al ritmo del scroll— y
    // por setTimeout como respaldo: sin fotogramas (pestaña oculta, headless)
    // el rAF no llega nunca y el flag se quedaría pegado, dejando el gráfico
    // sordo al scroll para siempre.
    let sraf = 0;
    scroller.addEventListener('scroll', () => {
      // Arrastrando fechas, las filas NO se colapsan: si la fila que llevas en
      // la mano saliera de la ventana, se iría con barra y todo.
      if (drag && drag.active) return;
      if (sraf) return;
      sraf = 1;
      const run = () => { if (!sraf) return; sraf = 0; retarget(true); };
      requestAnimationFrame(run);
      setTimeout(run, 80);
    }, { passive: true });

    // Al cambiar el ancho de la caja (rotar el iPad, contraer el sidebar) la
    // ventana es otra. Sin esto, las filas se quedarían con la del ancho viejo.
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => { relayoutLegend(); retarget(true); });
      ro.observe(scroller);
    }

    // Navegación en FECHAS, no en píxeles: así po.js puede leer el centro
    // actual antes de un re-render y re-centrarlo aunque cambie el zoom
    // (con otro px/día el mismo scrollLeft caería en otra fecha).
    svg.__nav = {
      centerDate() {
        const px = scroller.scrollLeft + LEFT + bandW() / 2;
        return iso(addDays(min, Math.round((px - LEFT) / Z.px)));
      },
      centerToday: () => centerOn(today),
      pan(dir) {
        scroller.scrollBy({ left: dir * bandW() * 0.6, behavior: 'smooth' });
      }
    };

    if (EDIT) bindDateDrag();
    return svg;

    // ----------------------------------------------- editar fechas (drag) ---
    /**
     * Arrastrar el CUERPO de una barra la mueve entera; sus BORDES cambian el
     * inicio o el fin; en una fila sin fechas, arrastrar dibuja la barra; el
     * rótulo de un hito del calendario lo cambia de día. Todo encaja a días.
     *
     * Ratón: arranca al mover 4 px (un clic sin mover abre el issue). Dedo:
     * mantener pulsado 300 ms y luego arrastrar (un gesto rápido sigue siendo
     * scroll, mismo criterio que las pestañas de la app).
     *
     * Mientras dura, la barra original se atenúa y encima va un fantasma con
     * las fechas nuevas y los días. Al soltar se llama a `onDates` /
     * `onMilestoneDate` con el parche y lo anterior (para deshacer); quien
     * llama guarda y re-renderiza. Escape cancela.
     */
    function bindDateDrag() {
      svg.classList.add('po-g-editable');
      const svgX = (cx) => cx - svg.getBoundingClientRect().left + LEFT;
      const dayAt = (px) => addDays(min, Math.floor((px - LEFT) / Z.px));
      const clampD = (dt) => (dt < min ? min : dt > max ? max : dt);
      const fmt = (dt) => corta(dt);

      svg.addEventListener('pointerdown', (ev) => {
        const h = ev.target.closest && ev.target.closest('.g-drag');
        if (!h || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
        const mode = h.dataset.mode;
        let st;
        if (mode === 'ms') {
          const m = milestones.find((z) => String(z.id) === h.dataset.ms);
          if (!m) return;
          st = { mode, ms: m, s0: d(m.date), e0: d(m.date) };
        } else {
          const g = h.closest('.grow');
          const r = g && rows[+g.dataset.r];
          if (!r || r.kind === 'group') return;
          const src = r.kind === 'step' ? r.step : r.issue;
          const rg = barRange(src.start_date, src.due_date);
          st = { mode, r, k: +g.dataset.r, g, src, s0: rg ? rg[0] : null, e0: rg ? rg[1] : null };
        }
        Object.assign(st, {
          id: ev.pointerId, touch: ev.pointerType === 'touch',
          cx0: ev.clientX, cy0: ev.clientY, cx: ev.clientX,
          px0: svgX(ev.clientX), active: false, ns: st.s0, ne: st.e0
        });
        drag = st;
        if (st.touch) {
          st.timer = setTimeout(() => { if (drag === st) activate(); }, 300);
        } else {
          ev.preventDefault();      // sin seleccionar texto al arrastrar
        }
      });

      function activate() {
        drag.active = true;
        stopTween();
        try { svg.setPointerCapture(drag.id); } catch { /* ya soltado */ }
        if (drag.touch && navigator.vibrate) navigator.vibrate(12);
        document.body.classList.add('po-g-dragging');
        if (drag.g) drag.g.classList.add('g-dragging');
        ghostDraw();
        autoScroll();
      }

      function compute() {
        const px = svgX(drag.cx);
        if (drag.mode === 'draw') {
          const a = clampD(dayAt(drag.px0));
          const b = clampD(dayAt(px));
          drag.ns = a < b ? a : b;
          drag.ne = a < b ? b : a;
          return;
        }
        const dd = Math.round((px - drag.px0) / Z.px);
        const { s0, e0 } = drag;
        if (drag.mode === 'move' || drag.mode === 'ms') {
          // no se sale del lienzo por ningún lado
          const lo = days(s0, min);
          const hi = days(e0, max);
          const k = Math.max(lo, Math.min(hi, dd));
          drag.ns = addDays(s0, k);
          drag.ne = addDays(e0, k);
        } else if (drag.mode === 'start') {
          const ns = clampD(addDays(s0, dd));
          drag.ns = ns > e0 ? e0 : ns;
          drag.ne = e0;
        } else {
          const ne = clampD(addDays(e0, dd));
          drag.ns = s0;
          drag.ne = ne < s0 ? s0 : ne;
        }
      }

      let ghost = null;
      function ghostDraw() {
        compute();
        if (!ghost) {
          ghost = document.createElementNS(NS, 'g');
          ghost.setAttribute('class', 'g-ghost');
          ghost.innerHTML = drag.mode === 'ms'
            ? '<line class="g-ghost-line"/><rect class="g-ghost-pill" rx="4"/><text class="g-ghost-lbl g-mono"/>'
            : '<rect class="g-ghost-bar" rx="4"/><rect class="g-ghost-pill" rx="4"/><text class="g-ghost-lbl g-mono"/>';
          (drag.g || svg).appendChild(ghost);
        }
        const lbl = ghost.querySelector('text');
        const pill = ghost.querySelector('.g-ghost-pill');
        let lx;
        let ly;
        if (drag.mode === 'ms') {
          const mx = r2(x(drag.ns));
          const ln = ghost.querySelector('line');
          ln.setAttribute('x1', mx); ln.setAttribute('x2', mx);
          ln.setAttribute('y1', PIV - 6);
          ln.setAttribute('y2', +svg.getAttribute('height') || chartBottom);
          lbl.textContent = `${drag.ms.label} → ${fmt(drag.ns)}`;
          lx = mx + 6;
          ly = PIV + 34;
        } else {
          const r = drag.r;
          const h = r.kind === 'step' ? STEP_BAR_H + 4 : BAR_H + 4;
          const bx = r2(x(drag.ns));
          // el fin es INCLUSIVO en la lectura («12 → 14» son 3 días), pero el
          // dibujo usa el mismo criterio que la barra real: de inicio a fin
          const bw = r2(Math.max(6, x(drag.ne) - x(drag.ns)));
          const by = r.y + (r.h - h) / 2;
          const bar = ghost.querySelector('.g-ghost-bar');
          bar.setAttribute('x', bx); bar.setAttribute('y', by);
          bar.setAttribute('width', bw); bar.setAttribute('height', h);
          const n0 = days(drag.ns, drag.ne) + 1;
          lbl.textContent = +drag.ns === +drag.ne
            ? `${fmt(drag.ns)} · 1 día`
            : `${fmt(drag.ns)} → ${fmt(drag.ne)} · ${n0} días`;
          lx = bx + bw + 8;
          ly = r.y + r.h / 2 + 4;
        }
        // El rótulo se queda dentro de lo visible aunque la barra se salga.
        const right = scroller.scrollLeft + scroller.clientWidth - 8;
        const tw = lbl.textContent.length * 7.2 + 12;
        if (lx + tw > right) lx = Math.max(LEFT + scroller.scrollLeft + 4, right - tw);
        lbl.setAttribute('x', r2(lx + 5));
        lbl.setAttribute('y', r2(ly));
        pill.setAttribute('x', r2(lx)); pill.setAttribute('y', r2(ly - 12));
        pill.setAttribute('width', r2(tw)); pill.setAttribute('height', 17);
      }

      // Cerca de los bordes de la caja el gráfico se desliza solo: así se
      // puede llevar una barra a una semana que todavía no se ve.
      let asRaf = 0;
      function autoScroll() {
        cancelAnimationFrame(asRaf);
        const step = () => {
          if (!drag || !drag.active) return;
          const rc = scroller.getBoundingClientRect();
          const lEdge = rc.left + LEFT + 36;
          const rEdge = rc.right - 36;
          let v = 0;
          if (drag.cx > rEdge) v = Math.min(18, (drag.cx - rEdge) / 2);
          else if (drag.cx < lEdge) v = -Math.min(18, (lEdge - drag.cx) / 2);
          if (v) { scroller.scrollLeft += v; ghostDraw(); }
          asRaf = requestAnimationFrame(step);
        };
        asRaf = requestAnimationFrame(step);
      }

      svg.addEventListener('pointermove', (ev) => {
        if (!drag || ev.pointerId !== drag.id) return;
        drag.cx = ev.clientX;
        if (!drag.active) {
          const moved = Math.hypot(ev.clientX - drag.cx0, ev.clientY - drag.cy0);
          if (drag.touch) {
            // se movió antes de cumplir la pulsación larga: es un scroll
            if (moved > 8) { clearTimeout(drag.timer); drag = null; }
            return;
          }
          if (moved < 4) return;
          activate();
        }
        ghostDraw();
      });

      // Con el dedo, una vez activo el arrastre, el navegador no debe
      // desplazar la página: el touchmove no pasivo es lo único que lo frena.
      scroller.addEventListener('touchmove', (ev) => {
        if (drag && drag.active) ev.preventDefault();
      }, { passive: false });

      function cleanup() {
        cancelAnimationFrame(asRaf);
        if (ghost) { ghost.remove(); ghost = null; }
        if (drag && drag.g) drag.g.classList.remove('g-dragging');
        if (drag) clearTimeout(drag.timer);
        document.body.classList.remove('po-g-dragging');
        drag = null;
      }

      const finish = (ev) => {
        if (!drag || ev.pointerId !== drag.id) return;
        const st = drag;
        if (!st.active) {
          cleanup();
          // un toque/clic sin arrastre abre el issue, como en la columna
          if (ev.type === 'pointerup' && st.r && o.onPick) o.onPick(st.r.issue.key);
          return;
        }
        compute();
        cleanup();
        commit(st);
      };
      svg.addEventListener('pointerup', finish);
      svg.addEventListener('pointercancel', (ev) => {
        if (drag && ev.pointerId === drag.id) cleanup();
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && drag && drag.active && svg.isConnected) cleanup();
      });

      function commit(st) {
        const ns = iso(st.ns);
        const ne = iso(st.ne);
        if (st.mode === 'ms') {
          if (ns === st.ms.date) return;
          o.onMilestoneDate({ id: st.ms.id, label: st.ms.label, date: ns, prev: st.ms.date });
          return;
        }
        const src = st.src;
        let next;
        if (st.mode === 'move') {
          // mover respeta los campos que existen: un issue con solo
          // vencimiento sigue teniendo solo vencimiento
          next = {
            start_date: src.start_date ? ns : null,
            due_date: src.due_date ? ne : null
          };
          if (!src.start_date && !src.due_date) return;
        } else {
          // estirar o dibujar fija las DOS: si no, una barra de solo
          // vencimiento no podría crecer hacia atrás
          next = { start_date: ns, due_date: ne };
        }
        const prev = { start_date: src.start_date || null, due_date: src.due_date || null };
        if (next.start_date === prev.start_date && next.due_date === prev.due_date) return;
        const ev = { key: st.r.issue.key, title: st.r.issue.title, next, prev };
        if (st.r.kind === 'step') {
          ev.stepIndex = (st.r.issue.checklist || []).indexOf(st.src);
          ev.stepLabel = st.src.label;
        }
        o.onDates(ev);
      }
    }
  }

  // ========================================================== EXPORT =======

  /**
   * El SVG ya es autocontenido (estilos embebidos, colores literales).
   *
   * No se clona el DOM: `render` deja en `svg.__gantt.text` el SVG monolítico
   * armado con los mismos fragmentos que la pantalla, pero completo y sin las
   * transformaciones del colapso de filas. Así el fichero exportado lleva
   * SIEMPRE la lámina entera, independientemente de por dónde estuviera el
   * scroll. La rama del clon queda para llamadas viejas.
   */
  function toSvgBlob(svg) {
    const head = '<?xml version="1.0" encoding="UTF-8"?>\n';
    if (svg && svg.__gantt) return new Blob([head + svg.__gantt.text], { type: 'image/svg+xml;charset=utf-8' });
    const clone = svg.cloneNode(true);
    clone.querySelectorAll('rect[fill="transparent"]').forEach((n) => n.remove());
    clone.setAttribute('xmlns', NS);
    return new Blob([head + new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml;charset=utf-8' });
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

  // Tope del lienzo. Chrome y Safari rechazan (o devuelven en blanco) un canvas
  // de más de ~16k px de lado o de demasiada área; el iPad aún menos.
  const MAX_SIDE = 16000;
  const MAX_AREA = 100e6;

  function fitScale(w, h, scale) {
    let s = scale;
    while (s > 1 && (w * s > MAX_SIDE || h * s > MAX_SIDE || w * s * h * s > MAX_AREA)) s -= 0.5;
    return Math.max(1, s);
  }

  /**
   * Rasteriza el texto de un SVG a `scale`. La clave de la nitidez: se le
   * reescriben `width`/`height` al tamaño FINAL (el viewBox no cambia) y se
   * dibuja 1:1. Antes se dibujaba al tamaño nativo con `ctx.scale(2)`, y
   * Safari y Firefox rasterizan el <img> a su tamaño intrínseco y LUEGO
   * estiran el mapa de bits: el «@2x» salía con la nitidez de 1x.
   */
  function rasterize(text, w, h, scale, canvasH) {
    const W2 = Math.round(w * scale);
    const H2 = Math.round(h * scale);
    const sized = text.replace(/^(<svg[^>]*?)\swidth="[^"]*"\sheight="[^"]*"/,
      `$1 width="${W2}" height="${H2}"`);
    const head = '<?xml version="1.0" encoding="UTF-8"?>\n';
    const url = URL.createObjectURL(new Blob([head + sized], { type: 'image/svg+xml;charset=utf-8' }));
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = W2;
        c.height = Math.round((canvasH || h) * scale);
        const ctx = c.getContext('2d');
        // Fondo sólido: la lámina 16:9 es más alta que el SVG y el sobrante
        // no puede quedar transparente (en un PPT oscuro se vería negro).
        const bg = (text.match(/\.g-bg\{fill:([^}]+)\}/) || [])[1] || '#ffffff';
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, W2, H2);
        URL.revokeObjectURL(url);
        c.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas vacío'))), 'image/png');
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('no se pudo rasterizar el SVG')); };
      img.src = url;
    });
  }

  /** SVG -> PNG nítido a `scale` (3 por defecto; baja solo si el lienzo no cabe). */
  function toPngBlob(svg, scale) {
    // Las medidas del lienzo COMPLETO, no las del recorte en pantalla (que
    // encoge cuando hay filas colapsadas).
    const w = svg.__gantt ? svg.__gantt.W : Number(svg.getAttribute('width'));
    const h = svg.__gantt ? svg.__gantt.H : Number(svg.getAttribute('height'));
    const text = svg.__gantt ? svg.__gantt.text
      : new XMLSerializer().serializeToString(svg);
    return rasterize(text, w, h, fitScale(w, h, scale || 3));
  }

  // ------------------------------------------------------- lámina (export) ---

  /**
   * Ventana de la lámina: mes ANTERIOR + mes ACTUAL + mes SIGUIENTE, con hoy
   * más o menos al centro. La lámina es para el status, y la historia entera
   * (desde el primer issue) solo la achicaba.
   */
  function monthWindow(ref) {
    const t = ref || new Date();
    return {
      from: iso(new Date(t.getFullYear(), t.getMonth() - 1, 1)),
      to: iso(new Date(t.getFullYear(), t.getMonth() + 2, 0))
    };
  }

  /**
   * La lámina que se exporta (SVG, PNG, Copiar). Solo entran los issues cuya
   * barra TOCA la ventana; lo demás no se dibuja, pero la cabecera dice
   * cuántos quedaron fuera y por qué. Una lámina que esconde vencidos sin
   * decirlo miente en el status. Si la vista trae `from`/`to` en el hash,
   * mandan esos.
   * Devuelve el <svg> (con `__gantt`) listo para toSvgBlob/toPngBlob, o null.
   */
  function renderLamina(data, opts) {
    const mw = monthWindow();
    const from = opts.from || mw.from;
    const to = opts.to || mw.to;
    const fromD = d(from);
    const toD = d(to);
    let before = 0;
    let after = 0;
    let undated = 0;
    const issues = (data.issues || []).filter((i) => {
      const r = barRange(i.start_date, i.due_date);
      if (!r) { undated++; return false; }
      if (r[1] < fromD) { if (i.status !== 'done') before++; return false; }
      if (r[0] > toD) { after++; return false; }
      return true;
    });
    if (!issues.length) return null;

    const fuera = [];
    if (before) fuera.push(`${before} abierto${before === 1 ? '' : 's'} que vencía${before === 1 ? '' : 'n'} antes`);
    if (after) fuera.push(`${after} que empieza${after === 1 ? '' : 'n'} después`);
    if (undated) fuera.push(`${undated} sin fechas`);
    const meta0 = opts.meta || {};
    const sub = [meta0.subtitle, `${corta(fromD)} → ${corta(toD)}`,
      `${issues.length} issue${issues.length === 1 ? '' : 's'}`,
      fuera.length ? `fuera de la lámina: ${fuera.join(', ')}` : ''].filter(Boolean).join(' · ');

    const host = document.createElement('div');
    return render(host, Object.assign({}, data, { issues }), Object.assign({}, opts, {
      from, to, collapsed: new Set(), center: null, onPick: null, onToggleGroup: null,
      meta: Object.assign({}, meta0, { subtitle: sub })
    }));
  }

  // ------------------------------------------------- lámina para proyectar ---

  /**
   * Paleta fija para proyectar: fondo blanco, texto casi negro y grises
   * OSCUROS. El `--faint` de los temas (#999 o menos) desaparece en un
   * proyector; aquí lo más claro es #5b6470.
   */
  const PROJ_PALETTE = {
    bg: '#ffffff', card: '#f4f5f7', border: '#cfd4da', borderBright: '#9aa3ad',
    text: '#111418', muted: '#39414a', faint: '#5b6470',
    accent: '#c2410c', warn: '#b45309', bad: '#c0392b', good: '#2f9e6d', neutral: '#5b6470'
  };

  /**
   * Láminas 16:9 listas para proyectar o pegar en un PPT.
   *
   * El Gantt entero no se puede proyectar: con 50+ filas y seis meses de
   * ancho, al encajarlo en 1920×1080 la letra queda en ~7 px. Aquí se decide
   * QUÉ cabe en una lámina legible:
   *   · ventana de tiempo alrededor de HOY (-2 / +8 semanas, salvo que la
   *     vista ya traiga `from`/`to`); lo que cae fuera se rotula «◀ vence…»;
   *   · lo terminado antes de la ventana no entra (no hay nada que contar);
   *   · letra ×`typo` y paleta clara;
   *   · las filas se reparten en varias láminas, cortando entre issues y
   *     repitiendo la cabecera de su grupo, hasta llenar el 16:9.
   * Devuelve [{ blob, page, pages }].
   */
  async function toSlides(data, opts, cfg) {
    cfg = Object.assign({ width: 3840, typo: 1.3, before: 14, after: 56 }, cfg);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const from = opts.from || iso(addDays(today, -cfg.before));
    const to = opts.to || iso(addDays(today, cfg.after));
    const fromD = d(from);

    const issues = (data.issues || []).filter((i) => {
      if (i.status !== 'done') return true;
      const r = barRange(i.start_date, i.due_date);
      return r && r[1] >= fromD;
    });
    if (!issues.length) return [];

    const base = Object.assign({}, opts, {
      from, to, typo: cfg.typo, palette: PROJ_PALETTE,
      collapsed: new Set(), center: null, onPick: null, onToggleGroup: null
    });
    const meta0 = opts.meta || {};
    const renderOff = (list, page, pages) => {
      const host = document.createElement('div');
      const svg = render(host, Object.assign({}, data, { issues: list }), Object.assign({}, base, {
        meta: Object.assign({}, meta0, {
          subtitle: `${corta(fromD)} → ${corta(d(to))}${pages > 1 ? ` · lámina ${page}/${pages}` : ''}`
        })
      }));
      return svg && svg.__gantt;
    };

    // Medida de una lámina con una sola fila: lo que no son filas (título,
    // banda de días, leyenda). El resto del 16:9 es presupuesto de filas.
    const order = buildRows(issues, base);
    const probe = renderOff([order[0].items[0]], 1, 1);
    const W = probe.W;
    const slideH = Math.round(W * 9 / 16);
    const budget = Math.max(ROW_H * 4, slideH - (probe.H - GROUP_H - ROW_H));

    const chunks = [];
    let cur = [];
    let used = 0;
    let lastGroup = null;
    order.forEach((g) => {
      g.items.forEach((i) => {
        const cost = ROW_H + (lastGroup !== g.key || !cur.length ? GROUP_H : 0);
        if (cur.length && used + cost > budget) {
          chunks.push(cur); cur = []; used = 0;
        }
        used += ROW_H + (lastGroup !== g.key || !cur.length ? GROUP_H : 0);
        lastGroup = g.key;
        cur.push(i);
      });
    });
    if (cur.length) chunks.push(cur);

    const out = [];
    for (let k = 0; k < chunks.length; k++) {
      const g = renderOff(chunks[k], k + 1, chunks.length);
      const h = Math.max(g.H, slideH);
      // Ancho final fijo (4K por defecto): nítido en cualquier proyector o en un
      // PPT a pantalla completa, y Teams no lo reescala hacia arriba.
      const s = fitScale(g.W, h, cfg.scale || cfg.width / g.W);
      out.push({ blob: await rasterize(g.text, g.W, g.H, s, h), page: k + 1, pages: chunks.length,
        svg: g.text });
    }
    return out;
  }

  window.PoGantt = { render, renderLamina, monthWindow, toSvgBlob, toPngBlob, toSlides, download };
})();

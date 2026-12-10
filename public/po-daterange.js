/* ============================================================================
   po-daterange.js — selector de RANGO en un solo control.

   Un `<input type="date">` por extremo obliga a pensar dos veces y no deja ver
   la duración. Aquí se abre un calendario: el primer clic fija el inicio, el
   segundo el fin. Si el segundo cae antes del primero, se reinicia desde ahí.

   HTML no tiene control de rango nativo, así que va a mano. Sin dependencias,
   como el resto del módulo.

   El popover se cuelga de <body> con position:fixed a propósito: dentro del
   modal quedaría recortado por su overflow.

   Uso:
     const ctl = PoDateRange.mount(host, { start, end, onChange(s,e){} });
     ctl.get()            -> { start, end }   ('YYYY-MM-DD' o null)
     ctl.set(start, end)
   ============================================================================ */

(function () {
  'use strict';

  const DOW = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];        // 0=Lunes, como la DB
  const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
    'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const MES_CORTO = ['ene', 'feb', 'mar', 'abr', 'may', 'jun',
    'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

  // 'YYYY-MM-DD' como fecha LOCAL: Date.parse daría medianoche UTC y en zonas
  // al oeste de Greenwich todo correría un día hacia atrás.
  function parse(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  const fmt = (dt) => (dt ? dt.toLocaleDateString('en-CA') : null);
  const corto = (s) => {
    const dt = parse(s);
    return dt ? `${String(dt.getDate()).padStart(2, '0')} ${MES_CORTO[dt.getMonth()]}` : null;
  };
  const mismoDia = (a, b) => a && b && fmt(a) === fmt(b);
  const hoy = () => { const t = new Date(); t.setHours(0, 0, 0, 0); return t; };

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function mount(host, opts) {
    const o = opts || {};
    let start = o.start || null;
    let end = o.end || null;
    let cursor = parse(start) || parse(o.end) || hoy();   // mes visible
    let pendiente = null;                                  // inicio a medio elegir

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'podr-btn' + (o.compact ? ' podr-compact' : '');
    host.appendChild(btn);

    let pop = null;

    function etiqueta() {
      if (start && end) {
        return mismoDia(parse(start), parse(end))
          ? `◆ ${corto(start)}`                            // hito
          : `${corto(start)} → ${corto(end)}`;
      }
      if (end) return `hasta ${corto(end)}`;
      if (start) return `desde ${corto(start)}`;
      return o.placeholder || 'Sin fechas';
    }

    function pintarBoton() {
      btn.textContent = etiqueta();
      btn.classList.toggle('vacio', !start && !end);
      btn.title = start || end ? 'Cambiar fechas' : 'Poner fechas';
    }

    function celdas() {
      const y = cursor.getFullYear();
      const m = cursor.getMonth();
      const primero = new Date(y, m, 1);
      // (getDay()+6)%7 -> 0=Lunes, la convención de la app
      const hueco = (primero.getDay() + 6) % 7;
      const dias = new Date(y, m + 1, 0).getDate();
      const s = parse(pendiente || start);
      const e = pendiente ? null : parse(end);
      const t = hoy();

      const out = [];
      for (let i = 0; i < hueco; i++) out.push('<span class="podr-d vacia"></span>');
      for (let dia = 1; dia <= dias; dia++) {
        const cur = new Date(y, m, dia);
        const cls = ['podr-d'];
        if (mismoDia(cur, t)) cls.push('hoy');
        if (s && e && cur > s && cur < e) cls.push('dentro');
        if (mismoDia(cur, s)) cls.push('extremo', 'ini');
        if (mismoDia(cur, e)) cls.push('extremo', 'fin');
        out.push(`<button type="button" class="${cls.join(' ')}" data-d="${fmt(cur)}">${dia}</button>`);
      }
      return out.join('');
    }

    function pintarPop() {
      if (!pop) return;
      pop.querySelector('.podr-mes').textContent = `${MESES[cursor.getMonth()]} ${cursor.getFullYear()}`;
      pop.querySelector('.podr-grid').innerHTML = celdas();
      pop.querySelector('.podr-hint').textContent = pendiente
        ? `Inicio ${corto(pendiente)} — elige el fin`
        : 'Un clic: inicio · otro clic: fin';
    }

    function elegir(isoDia) {
      if (!pendiente) {
        // Primer clic (o reinicio): arranca un rango nuevo.
        pendiente = isoDia;
        pintarPop();
        return;
      }
      // Segundo clic: si cae antes, se toma como nuevo inicio en vez de
      // producir un rango invertido.
      if (isoDia < pendiente) { pendiente = isoDia; pintarPop(); return; }
      start = pendiente;
      end = isoDia;
      pendiente = null;
      aplicar();
      cerrar();
    }

    function aplicar() {
      pintarBoton();
      if (o.onChange) o.onChange(start, end);
    }

    function abrir() {
      if (pop) return cerrar();
      pendiente = null;
      cursor = parse(start) || parse(end) || hoy();
      pop = document.createElement('div');
      pop.className = 'podr-pop';
      pop.innerHTML = `
        <div class="podr-head">
          <button type="button" class="podr-nav" data-m="-1" aria-label="Mes anterior">‹</button>
          <span class="podr-mes"></span>
          <button type="button" class="podr-nav" data-m="1" aria-label="Mes siguiente">›</button>
        </div>
        <div class="podr-dow">${DOW.map((d) => `<span>${d}</span>`).join('')}</div>
        <div class="podr-grid"></div>
        <p class="podr-hint"></p>
        <div class="podr-acts">
          <button type="button" class="podr-act" data-act="hito">Un solo día</button>
          <button type="button" class="podr-act" data-act="clear">Quitar fechas</button>
        </div>`;
      document.body.appendChild(pop);
      colocar();
      pintarPop();

      pop.addEventListener('click', (ev) => {
        const nav = ev.target.closest('.podr-nav');
        if (nav) { cursor = new Date(cursor.getFullYear(), cursor.getMonth() + Number(nav.dataset.m), 1); pintarPop(); return; }
        const dia = ev.target.closest('.podr-d[data-d]');
        if (dia) { elegir(dia.dataset.d); return; }
        const act = ev.target.closest('.podr-act');
        if (!act) return;
        if (act.dataset.act === 'clear') { start = null; end = null; }
        // "Un solo día" convierte lo elegido en hito: el Gantt lo dibuja como rombo.
        if (act.dataset.act === 'hito') {
          const base = pendiente || start || end || fmt(hoy());
          start = base; end = base;
        }
        pendiente = null;
        aplicar();
        cerrar();
      });

      setTimeout(() => {
        document.addEventListener('mousedown', fuera);
        document.addEventListener('keydown', escape);
      }, 0);
    }

    function colocar() {
      const r = btn.getBoundingClientRect();
      const ancho = 250;
      const alto = 300;
      // Se abre hacia arriba si abajo no cabe, y se pega al borde si se sale.
      const arriba = r.bottom + alto > window.innerHeight && r.top > alto;
      pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - ancho - 8)) + 'px';
      pop.style.top = (arriba ? r.top - alto - 6 : r.bottom + 6) + 'px';
    }

    const fuera = (ev) => { if (pop && !pop.contains(ev.target) && ev.target !== btn) cerrar(); };
    const escape = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); cerrar(); } };

    function cerrar() {
      if (!pop) return;
      pop.remove();
      pop = null;
      pendiente = null;
      document.removeEventListener('mousedown', fuera);
      document.removeEventListener('keydown', escape);
    }

    btn.addEventListener('click', abrir);
    pintarBoton();

    return {
      el: btn,
      get: () => ({ start, end }),
      set(s, e) { start = s || null; end = e || null; pintarBoton(); },
      destroy: cerrar
    };
  }

  window.PoDateRange = { mount, corto, esc };
})();

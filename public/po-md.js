/* ============================================================================
   po-md.js — renderer markdown mínimo de Ganttlog.

   Función pura `mdToHtml(src) -> string`. ESCAPA EL HTML PRIMERO y después
   aplica las reglas, así que nada de lo que se pegue desde una transcripción
   puede inyectar markup. Sin HTML crudo embebido, sin imágenes remotas.

   Subset deliberadamente corto:
     # … ######   **negrita** / __negrita__   *cursiva* / _cursiva_   ~~tachado~~
     `código`   ```fences``` y ~~~fences~~~ (con lenguaje: c++, shell-session…)
     listas - y 1. anidadas, con líneas de continuación y número inicial
     > cita   [texto](url) y URLs sueltas   ---   tablas pipe   párrafos

   `mdToHtml(src, { breaks: true })` respeta los saltos de línea simples
   dentro de un párrafo (como GitHub en comentarios), útil para comentarios
   escritos como «**A:** …⏎**B:** …» que esperan dos líneas.

   Los estilos cuelgan de .po-md en styles.css.
   ============================================================================ */

(function () {
  'use strict';

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Solo http(s) y anclas. Un javascript: o data: se degrada a texto plano.
  function safeHref(url) {
    const u = String(url || '').trim();
    return /^(https?:\/\/|#|\/)/i.test(u) ? u : null;
  }

  /** Reglas inline. Se aplica sobre texto YA escapado. */
  function inline(text) {
    let s = text;

    // `código` y enlaces se aparcan en placeholders: su contenido no debe
    // sufrir el resto de reglas (un `*` en una URL no es cursiva).
    const parked = [];
    const park = (html) => { parked.push(html); return `\u0000${parked.length - 1}\u0000`; };

    s = s.replace(/`([^`\n]+)`/g, (_m, code) => park(`<code>${code}</code>`));

    // [texto](url)
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
      const href = safeHref(url);
      return href
        ? park(`<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`)
        : m;
    });

    // URL suelta (la puntuación final no es parte del enlace, ni los
    // marcadores de énfasis que la envuelven: en «**http://x/y**» el `**`
    // cierra la negrita; antes entraba en el href y rompía el enlace).
    s = s.replace(/(?<![A-Za-z0-9])https?:\/\/[^\s<]+/g, (m) => {
      const tail = (m.match(/(?:[.,;:!?)\]*_~]|&quot;|&#39;)+$/) || [''])[0];
      const url = m.slice(0, m.length - tail.length);
      return url ? park(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`) + tail : m;
    });

    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^\w])__([^_\n]+)__(?!\w)/g, '$1<strong>$2</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    // _cursiva_ con la misma guarda que __negrita__: snake_case no la dispara.
    s = s.replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    s = s.replace(/\u0000(\d+)\u0000/g, (_m, i) => parked[Number(i)]);
    return s;
  }

  /** Celdas de una fila pipe. Un `|` dentro de `código` o escapado como
   *  `\\|` no parte la celda. */
  function splitRow(line) {
    const src = line.replace(/^\s*\|/, '').replace(/\|\s*$/, '');
    const cells = [];
    let cur = '';
    let inCode = false;
    for (let k = 0; k < src.length; k++) {
      const ch = src[k];
      if (ch === '\\' && src[k + 1] === '|') { cur += '|'; k++; continue; }
      if (ch === '`') inCode = !inCode;
      if (ch === '|' && !inCode) { cells.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  const isTableSep = (line) => /^\s*\|?[\s:-]*-[-\s:|]*\|?\s*$/.test(line) && line.includes('-');

  // El '>' de la cita ya viene escapado como '&gt;' cuando se evalúan las reglas.
  const QUOTE_RE = /^\s*&gt;\s?/;

  const FENCE_OPEN = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
  const BULLET = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const HEADING = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/;
  const HR = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
  const indentOf = (l) => l.replace(/\t/g, '    ').match(/^ */)[0].length;
  const isTableStart = (lines, i) => lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]);

  function listItemContent(raw) {
    const task = raw.match(/^\[([ xX])\]\s+(.*)$/);
    if (!task) return null;
    const done = task[1].toLowerCase() === 'x';
    return `<span class="po-md-task${done ? ' done' : ''}">${done ? '☑' : '☐'} ${inline(task[2])}</span>`;
  }

  function mdToHtml(src, opts) {
    const breaks = Boolean(opts && opts.breaks);
    const joinLines = (arr) => arr.map((l) => l.trim()).join(breaks ? '<br>' : ' ');
    const lines = escapeHtml(src == null ? '' : src).split(/\r?\n/);

    function blocks(from, to) {
      const out = [];
      let i = from;
      while (i < to) {
        const line = lines[i];

        // ``` / ~~~ fenced code (cierra con la misma valla, igual o más larga)
        const fence = line.match(FENCE_OPEN);
        if (fence) {
          const ind = fence[1].length;
          const mark = fence[2];
          const close = new RegExp(`^\\s*${mark[0] === '`' ? '`' : '~'}{${mark.length},}\\s*$`);
          const body = [];
          i++;
          while (i < to && !close.test(lines[i])) {
            // Dentro de una lista la valla va sangrada: se quita ESE sangrado.
            body.push(lines[i].replace(new RegExp(`^ {0,${ind}}`), ''));
            i++;
          }
          i++; // cierra la valla
          const lang = fence[3].replace(/[^\w+#.-]/g, '');
          out.push(`<pre${lang ? ` data-lang="${lang}"` : ''}><code>${body.join('\n')}</code></pre>`);
          continue;
        }

        if (/^\s*$/.test(line)) { i++; continue; }

        if (HR.test(line)) { out.push('<hr>'); i++; continue; }

        // # headings (bajan dos niveles para no competir con los h1/h2 de la app)
        const h = line.match(HEADING);
        if (h) {
          const lvl = Math.min(h[1].length + 2, 6);
          out.push(`<h${lvl}>${inline(h[2])}</h${lvl}>`);
          i++;
          continue;
        }

        // tabla pipe: cabecera + separador + filas
        if (isTableStart(lines, i)) {
          const head = splitRow(line);
          i += 2;
          const body = [];
          while (i < to && lines[i].includes('|') && !/^\s*$/.test(lines[i])) body.push(splitRow(lines[i++]));
          out.push(
            '<div class="po-md-table"><table><thead><tr>' +
            head.map((c) => `<th>${inline(c)}</th>`).join('') +
            '</tr></thead><tbody>' +
            body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('') +
            '</tbody></table></div>'
          );
          continue;
        }

        // > cita (varias líneas). El '>' ya viene escapado como '&gt;'.
        if (QUOTE_RE.test(line)) {
          const body = [];
          while (i < to && QUOTE_RE.test(lines[i])) body.push(lines[i++].replace(QUOTE_RE, ''));
          out.push(`<blockquote>${joinLines(body.filter((l) => l.trim()))}</blockquote>`);
          continue;
        }

        if (BULLET.test(line)) { i = list(i, to, out); continue; }

        // párrafo: hasta la línea en blanco o el siguiente bloque
        const para = [];
        while (
          i < to &&
          !/^\s*$/.test(lines[i]) &&
          !FENCE_OPEN.test(lines[i]) && !HEADING.test(lines[i]) && !HR.test(lines[i]) &&
          !QUOTE_RE.test(lines[i]) && !BULLET.test(lines[i]) && !isTableStart(lines, i)
        ) para.push(lines[i++]);
        if (para.length) out.push(`<p>${inline(joinLines(para))}</p>`);
      }
      return out;
    }

    /** Una lista desde `i`. Cada ítem se lleva las líneas sangradas que le
     *  siguen (continuación, sublistas, código) y se procesan como bloques:
     *  así «1. Título⏎   explicación⏎2. …» no reinicia la numeración. */
    function list(i, to, out) {
      const first = lines[i].match(BULLET);
      const base = indentOf(first[1]);
      const ordered = /\d/.test(first[2]);
      const startNum = ordered ? parseInt(first[2], 10) : 1;
      const items = [];
      while (i < to) {
        const m = lines[i].match(BULLET);
        if (!m || indentOf(m[1]) !== base || /\d/.test(m[2]) !== ordered) break;
        const contentIndent = indentOf(m[1]) + m[2].length + 1;
        const head = m[3];
        let j = i + 1;
        let blankRun = 0;
        while (j < to) {
          const l = lines[j];
          if (/^\s*$/.test(l)) { blankRun++; j++; continue; }
          const ind = indentOf(l);
          // Pertenece al ítem si está sangrado más que el marcador.
          if (ind > base && (ind >= Math.min(contentIndent, base + 2))) { blankRun = 0; j++; continue; }
          // Una línea pegada sin sangrar es continuación perezosa del texto.
          if (blankRun === 0 && !BULLET.test(l) && !FENCE_OPEN.test(l) && !HEADING.test(l) && !QUOTE_RE.test(l) && !HR.test(l) && !isTableStart(lines, j)) { j++; continue; }
          break;
        }
        // Retrocede las líneas en blanco del final: separan, no pertenecen.
        let end = j;
        while (end > i + 1 && /^\s*$/.test(lines[end - 1])) end--;
        const task = listItemContent(head);
        const firstHtml = task || inline(head);
        const restLines = lines.slice(i + 1, end);
        let inner = '';
        if (restLines.length) {
          // Texto pegado al marcador + continuaciones → mismo párrafo.
          const sub = blocksOf(restLines.map((l) => l.replace(new RegExp(`^ {0,${contentIndent}}`), '')));
          const startsText = !/^\s*$/.test(restLines[0]) && !BULLET.test(restLines[0].trim()) && !FENCE_OPEN.test(restLines[0]) && !QUOTE_RE.test(restLines[0].trim()) && !isTableStart(restLines.map((l) => l.trim()), 0);
          if (startsText && sub.length && sub[0].startsWith('<p>')) {
            inner = `${firstHtml}${breaks ? '<br>' : ' '}${sub[0].slice(3, -4)}${sub.slice(1).join('')}`;
          } else {
            inner = firstHtml + sub.join('');
          }
        } else {
          inner = firstHtml;
        }
        items.push(`<li>${inner}</li>`);
        i = j;
        // Una línea en blanco entre ítems no corta la lista si sigue otro igual.
        while (i < to && /^\s*$/.test(lines[i])) {
          const n = lines.slice(i).find((l) => !/^\s*$/.test(l));
          const nm = n && n.match(BULLET);
          if (nm && indentOf(nm[1]) === base && /\d/.test(nm[2]) === ordered) i++;
          else break;
        }
      }
      const tag = ordered ? 'ol' : 'ul';
      const start = ordered && startNum !== 1 ? ` start="${startNum}"` : '';
      out.push(`<${tag}${start}>${items.join('')}</${tag}>`);
      return i;
    }

    // Sub-documento (el interior de un ítem): mismas reglas, otras líneas.
    function blocksOf(subLines) {
      const saved = lines.splice(0, lines.length, ...subLines);
      try { return blocks(0, lines.length); }
      finally { lines.splice(0, lines.length, ...saved); }
    }

    return blocks(0, lines.length).join('\n');
  }

  window.mdToHtml = mdToHtml;
})();

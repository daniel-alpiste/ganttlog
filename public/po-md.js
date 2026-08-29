/* ============================================================================
   po-md.js — renderer markdown mínimo para el PO tracker.

   Función pura `mdToHtml(src) -> string`. ESCAPA EL HTML PRIMERO y después
   aplica las reglas, así que nada de lo que se pegue desde una transcripción
   puede inyectar markup. Sin HTML crudo embebido, sin imágenes remotas.

   Subset deliberadamente corto:
     # ## ###   **negrita**   *cursiva*   `código`   ```fences```
     listas - y 1.   > cita   [texto](url)   ---   tablas pipe   párrafos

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

    // `código` primero: su contenido no debe sufrir el resto de reglas. Se
    // aparca en placeholders y se restituye al final.
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (_m, code) => {
      codes.push(code);
      return `<%CODE${codes.length - 1}%>`;
    });

    // [texto](url)
    s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
      const href = safeHref(url);
      return href
        ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : m;
    });

    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    s = s.replace(/<%CODE(\d+)%>/g, (_m, i) => `<code>${codes[Number(i)]}</code>`);
    return s;
  }

  function splitRow(line) {
    return line
      .replace(/^\s*\|/, '')
      .replace(/\|\s*$/, '')
      .split('|')
      .map((c) => c.trim());
  }

  const isTableSep = (line) => /^\s*\|?[\s:-]*-[-\s:|]*\|?\s*$/.test(line) && line.includes('-');

  // El '>' de la cita ya viene escapado como '&gt;' cuando se evalúan las reglas.
  const QUOTE_RE = /^\s*&gt;\s?/;

  function mdToHtml(src) {
    const lines = escapeHtml(src == null ? '' : src).split(/\r?\n/);
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // ``` fenced code ```
      const fence = line.match(/^\s*```(\w*)\s*$/);
      if (fence) {
        const body = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++]);
        i++; // cierra la valla
        const lang = fence[1] ? ` data-lang="${fence[1]}"` : '';
        out.push(`<pre${lang}><code>${body.join('\n')}</code></pre>`);
        continue;
      }

      if (/^\s*$/.test(line)) { i++; continue; }

      // --- separador
      if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) { out.push('<hr>'); i++; continue; }

      // # headings
      const h = line.match(/^\s*(#{1,4})\s+(.*)$/);
      if (h) {
        const lvl = h[1].length + 2;   // # -> h3, para no competir con los h1/h2 de la app
        out.push(`<h${lvl}>${inline(h[2].trim())}</h${lvl}>`);
        i++;
        continue;
      }

      // tabla pipe: cabecera + separador + filas
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const head = splitRow(line);
        i += 2;
        const body = [];
        while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
          body.push(splitRow(lines[i++]));
        }
        out.push(
          '<div class="po-md-table"><table><thead><tr>' +
          head.map((c) => `<th>${inline(c)}</th>`).join('') +
          '</tr></thead><tbody>' +
          body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('') +
          '</tbody></table></div>'
        );
        continue;
      }

      // > cita (puede abarcar varias líneas).
      // Ojo: el escapado corre ANTES que las reglas, así que aquí el '>' ya es
      // '&gt;'. Buscar '>' a secas no matchearía nunca.
      if (QUOTE_RE.test(line)) {
        const body = [];
        while (i < lines.length && QUOTE_RE.test(lines[i])) {
          body.push(lines[i].replace(QUOTE_RE, ''));
          i++;
        }
        out.push(`<blockquote>${inline(body.join(' '))}</blockquote>`);
        continue;
      }

      // listas - / * / 1.  — un nivel de anidación (2+ espacios)
      const bullet = /^(\s*)([-*+]|\d+\.)\s+(.*)$/;
      if (bullet.test(line)) {
        const ordered = /^\s*\d+\./.test(line);
        const tag = ordered ? 'ol' : 'ul';
        const items = [];
        let nested = null;                     // sublista abierta
        while (i < lines.length && bullet.test(lines[i])) {
          const m = lines[i].match(bullet);
          const deep = m[1].length >= 2;
          let content = m[3];

          // - [ ] / - [x]  -> checkbox de solo lectura
          const task = content.match(/^\[([ xX])\]\s+(.*)$/);
          if (task) {
            const done = task[1].toLowerCase() === 'x';
            content = `<span class="po-md-task${done ? ' done' : ''}">${done ? '☑' : '☐'} ${inline(task[2])}</span>`;
          } else {
            content = inline(content);
          }

          if (deep) {
            if (!nested) nested = [];
            nested.push(`<li>${content}</li>`);
          } else {
            if (nested) { items.push(`<ul>${nested.join('')}</ul>`); nested = null; }
            items.push(`<li>${content}</li>`);
          }
          i++;
        }
        if (nested) items.push(`<ul>${nested.join('')}</ul>`);
        out.push(`<${tag}>${items.join('')}</${tag}>`);
        continue;
      }

      // párrafo: acumula hasta la línea en blanco o el siguiente bloque
      const para = [];
      while (
        i < lines.length &&
        !/^\s*$/.test(lines[i]) &&
        !/^\s*(#{1,4}\s|```|---+\s*$|\*\*\*+\s*$)/.test(lines[i]) &&
        !QUOTE_RE.test(lines[i]) &&
        !bullet.test(lines[i]) &&
        !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))
      ) {
        para.push(lines[i++]);
      }
      if (para.length) out.push(`<p>${inline(para.join(' '))}</p>`);
    }

    return out.join('\n');
  }

  window.mdToHtml = mdToHtml;
})();

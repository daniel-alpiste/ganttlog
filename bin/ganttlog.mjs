#!/usr/bin/env node
/* ============================================================================
   ganttlog — CLI de Ganttlog.

   Node puro, CERO dependencias: `parseArgs` es stdlib desde Node 18. Habla con
   la API por HTTP, así que no toca Postgres ni necesita credenciales.

   Instalar:  ln -sf "$PWD/bin/ganttlog.mjs" ~/.local/bin/ganttlog
   Apuntar a otro host:  GANTTLOG_API=http://mi-host:8080 ganttlog ls

   Pensado a dos manos: salida legible en terminal para una persona, y `--json`
   para que un agente la parsee. El exit code es ≠0 cuando la API falla, para
   que reviente dentro de un script en vez de seguir en silencio.
   ============================================================================ */

import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';

const API = process.env.GANTTLOG_API || 'http://localhost:8080';

// --- opciones. Todas se declaran con tipo: sin esto parseArgs trataría
// `--due 2026-08-20` como booleano y dejaría la fecha suelta en positionals.
const OPTIONS = {
  api:      { type: 'string' },
  // Tablero(s). Repetible (-b web -b ops) o con comas. Sin él se ve TODO:
  // un agente que no sepa que esto existe no se queda callado sobre la mayor
  // parte del trabajo.
  board:    { type: 'string', short: 'b', multiple: true },
  repo:     { type: 'string' },
  pr:       { type: 'string' },
  json:     { type: 'boolean', short: 'j' },
  help:     { type: 'boolean', short: 'h' },
  status:   { type: 'string', short: 's' },
  label:    { type: 'string', short: 'l', multiple: true },
  person:   { type: 'string', short: 'p' },
  q:        { type: 'string' },
  resp:     { type: 'string' },
  sec:      { type: 'string' },
  due:      { type: 'string' },
  start:    { type: 'string' },
  body:     { type: 'string' },
  title:    { type: 'string' },
  gantt:    { type: 'string' },
  priority: { type: 'string' },
  reason:   { type: 'string', short: 'r' },
  author:   { type: 'string', short: 'a' },
  kind:     { type: 'string', short: 'k' },
  src:      { type: 'string' },
  at:       { type: 'string' },
  add:      { type: 'string' },
  done:     { type: 'string' },
  undone:   { type: 'string' },
  list:     { type: 'boolean' },
  comments: { type: 'string' },
  all:      { type: 'boolean' }
};

const HELP = `ganttlog — CLI de Ganttlog

  ganttlog ls [-s estado] [-l tipo:key]... [-p handle] [--q texto] [-b tablero]... [-j]
  ganttlog show WEB-3 [-j]
  ganttlog new "Titulo" [-b tablero] [--resp handle] [--sec h1,h2] [--due YYYY-MM-DD] [--start …]
                        [-l tipo:key]... [-s estado] [--body -] [--gantt "nombre corto"]
                        [--repo owner/repo]
  ganttlog edit WEB-3 [--title …] [--due …] [--start …] [--priority 1-5] [--body -] [--gantt …]
                      [-b tablero] [--repo owner/repo] [--pr https://…]
  ganttlog mv WEB-3 blocked --reason "qué lo bloquea"
  ganttlog check WEB-3 [--list] [--add "Nuevo paso"] [--done N] [--undone N]
  ganttlog comment WEB-3 "texto" [-a Autor] [-k transcripcion] [--src "reunión 12-dic"] [--at ISO]
  ganttlog label WEB-3 frente:backend prioridad:alta   (reemplaza el set completo)
  ganttlog who ana [-j]
  ganttlog ctx [-j] [-b tablero]... [-p handle] [-l tipo:key]... [--comments N]
  ganttlog ingest reunion.json
  ganttlog boards [-j]                # tableros: clave, prefijo, repo, nº de issues
  ganttlog people [--all] [-j]        # agrupadas por segmento
  ganttlog segments [-b tablero] [-j]
  ganttlog labels [-j]

Estados: backlog · in_progress · blocked · in_review · done
  '--body -' lee el cuerpo markdown de stdin.

Tableros: -b acota a uno o varios (-b web -b ops, o -b web,ops). Sin -b se ve
  todo. Al crear, ausente = el tablero por defecto. Mudar de tablero con
  'ganttlog edit -b' NO reescribe la clave ya emitida.

Entorno:
  GANTTLOG_API=${API}${process.env.GANTTLOG_API ? '' : '  (por defecto; override con --api o la variable)'}`;

// ---------------------------------------------------------------- salida ---
const TTY = process.stdout.isTTY;
const c = (code, s) => (TTY ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = (s) => c(2, s);
const bold = (s) => c(1, s);
const red = (s) => c(31, s);
const yellow = (s) => c(33, s);
const green = (s) => c(32, s);
const cyan = (s) => c(36, s);

const GLYPH = { backlog: '·', in_progress: '▶', blocked: '⛔', in_review: '◐', done: '✓' };
const paint = { blocked: red, in_review: yellow, in_progress: cyan, done: green, backlog: dim };

function die(msg, code = 1) {
  process.stderr.write(String(msg).replace(/\n?$/, '\n'));
  process.exit(code);
}

/** Ancho visible: las secuencias ANSI no ocupan columnas. */
const width = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '').length;
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));
const cut = (s, n) => (String(s ?? '').length <= n ? String(s ?? '') : String(s).slice(0, n - 1) + '…');

const shortDate = (d) => (d
  ? new Date(`${d}T12:00:00`).toLocaleDateString('es-PE', { day: '2-digit', month: 'short' })
  : '');
const todayISO = () => new Date().toLocaleDateString('en-CA');

// ------------------------------------------------------------------ http ---
async function call(path, method = 'GET', body) {
  const base = values.api || API;
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  // Lo que cambie el CLI queda en el historial del issue como 'cli'.
  headers['x-actor'] = 'cli';
  let r;
  try {
    r = await fetch(base + '/api/po' + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (e) {
    die(`No se pudo hablar con la API en ${base}\n  ${e.message}\n  ¿Está levantada? (docker compose up)`);
  }
  const text = await r.text();
  if (!r.ok) {
    let msg = text;
    try {
      const j = JSON.parse(text);
      msg = j.error?.message || msg;
      if (j.error?.details) msg += '\n  ' + Object.entries(j.error.details).map(([k, v]) => `${k}: ${v}`).join('\n  ');
    } catch { /* respuesta no-JSON: se muestra cruda */ }
    die(`${r.status} — ${msg}`);
  }
  try { return JSON.parse(text); } catch { return text; }
}

/** Lee stdin cuando el usuario pasa '-' como valor. */
async function stdin() {
  const chunks = [];
  for await (const ch of process.stdin) chunks.push(ch);
  return Buffer.concat(chunks).toString('utf8');
}
const maybeStdin = async (v) => (v === '-' ? (await stdin()).trim() : v);

const splitList = (v) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : []);

function issueQuery() {
  const q = new URLSearchParams();
  if (values.status) q.set('status', values.status);
  if (values.person) q.set('person', values.person);
  if (values.q) q.set('q', values.q);
  (values.label || []).forEach((l) => q.append('label', l));
  mfParams(q);
  return q.toString() ? '?' + q : '';
}

/** Mete los tableros pedidos en una query. Ninguno = todos. */
function mfParams(q) {
  (values.board || []).flatMap(splitList).forEach((m) => q.append('tablero', m));
  return q;
}
const mfQuery = () => { const q = mfParams(new URLSearchParams()); return q.toString() ? '?' + q : ''; };

// --------------------------------------------------------------- pintado ---
function printIssues(list) {
  if (!list.length) return console.log(dim('sin resultados'));
  const today = todayISO();
  // El tablero solo sale como columna cuando la lista mezcla varios: en un
  // listado de un solo tablero sería la misma palabra repetida en cada fila.
  const varios = new Set(list.map((i) => i.tablero)).size > 1;
  for (const i of list) {
    const own = (i.assignees || []).find((a) => a.role === 'responsable');
    const sec = (i.assignees || []).filter((a) => a.role === 'secundario').length;
    const overdue = i.due_date && i.status !== 'done' && i.due_date < today;
    const steps = i.steps_total ? `${i.steps_done}/${i.steps_total}` : '';
    console.log(
      pad(bold(i.key), 9) +
      (paint[i.status] || String)(GLYPH[i.status] || '?') + ' ' +
      (varios ? dim(pad(cut(i.tablero || '—', 9), 10)) : '') +
      pad(cut(i.title, 52), 53) +
      pad(own ? own.name.split(' ')[0] + (sec ? dim(`+${sec}`) : '') : dim('—'), 14) +
      pad(overdue ? red(shortDate(i.due_date)) : dim(shortDate(i.due_date) || '—'), 10) +
      dim(steps)
    );
    if (i.status === 'blocked' && i.blocked_reason) console.log('       ' + red('⛔ ' + i.blocked_reason));
  }
  console.log(dim(`\n${list.length} issue(s)`));
}

function printIssue(i) {
  const own = (i.assignees || []).find((a) => a.role === 'responsable');
  const sec = (i.assignees || []).filter((a) => a.role === 'secundario');
  console.log(bold(i.key) + '  ' + bold(i.title));
  console.log(dim('tablero  ') + (i.tablero_name || i.tablero || '—'));
  if (i.gantt_name) console.log(dim('gantt    ') + i.gantt_name);
  // Solo si consta: sin repo no se dice nada.
  if (i.repo) console.log(dim('repo     ') + i.repo + (i.pr_url ? dim('  ·  ') + i.pr_url : ''));
  console.log(dim('estado   ') + (paint[i.status] || String)(i.status) + dim(`  ·  prioridad P${i.priority}`));
  if (i.blocked_reason) console.log(dim('bloqueo  ') + red(i.blocked_reason));
  console.log(dim('fechas   ') + `${i.start_date || '—'} → ${i.due_date || '—'}` + (i.done_date ? dim(`  (cerrado ${i.done_date})`) : ''));
  console.log(dim('personas ') + (own ? own.name : '—') + (sec.length ? dim(`  · sec: ${sec.map((s) => s.name).join(', ')}`) : ''));
  if (i.labels?.length) console.log(dim('etiquetas') + ' ' + i.labels.map((l) => `${l.type_key}:${l.key}`).join(' '));
  if (i.depends_on?.length) console.log(dim('depende  ') + i.depends_on.map((d) => d.key).join(', '));

  if (i.checklist?.length) {
    console.log(dim(`\npasos (${i.steps_done}/${i.steps_total})`));
    i.checklist.forEach((s, n) => {
      const when = [s.start_date, s.due_date].filter(Boolean).join(' → ');
      console.log(`  ${dim(String(n).padStart(2))} ${s.done ? green('[x]') : '[ ]'} ${pad(cut(s.label, 50), 51)}${dim(when)}`);
    });
  }
  if (i.body_md) console.log('\n' + i.body_md);
  if (i.comments?.length) {
    console.log(dim(`\ncomentarios (${i.comments.length})`));
    for (const cm of i.comments) {
      const when = cm.occurred_at || cm.created_at;
      console.log(dim('  ─ ') + bold(cm.author || '—') + dim(` (${cm.source_kind}${cm.source_ref ? ', ' + cm.source_ref : ''}) ${String(when).slice(0, 10)}`));
      console.log('    ' + String(cm.body_md).replace(/\n/g, '\n    '));
    }
  }
}

// ------------------------------------------------------------------ main ---
let values;
let positionals;
try {
  ({ values, positionals } = parseArgs({ options: OPTIONS, allowPositionals: true, strict: true }));
} catch (e) {
  die(e.message + '\n\n' + HELP);
}

const cmd = positionals[0] || 'ls';
const args = positionals.slice(1);
if (values.help) { console.log(HELP); process.exit(0); }

const out = (data, printer) => (values.json ? console.log(JSON.stringify(data, null, 2)) : printer(data));
const need = (n, what) => { if (args.length < n) die(`Falta ${what}\n\n${HELP}`); };

switch (cmd) {
  case 'ls': {
    const list = await call('/issues' + issueQuery());
    out(list, printIssues);
    break;
  }

  case 'show': {
    need(1, 'el código del issue (p. ej. WEB-3)');
    out(await call(`/issues/${encodeURIComponent(args[0])}`), printIssue);
    break;
  }

  case 'new': {
    need(1, 'el título');
    const body = {
      title: args.join(' '),
      gantt_name: values.gantt || null,
      status: values.status || 'backlog',
      responsable: values.resp || null,
      secundarios: splitList(values.sec),
      labels: values.label || [],
      due_date: values.due || null,
      start_date: values.start || null,
      blocked_reason: values.reason || null,
      body_md: values.body ? await maybeStdin(values.body) : null,
      // Ausente = el tablero por defecto del servidor.
      tablero: (values.board || [])[0] || null,
      repo: values.repo || null
    };
    if (values.priority) body.priority = Number(values.priority);
    const created = await call('/issues', 'POST', body);
    values.json ? console.log(JSON.stringify(created, null, 2))
      : console.log(green('✓ ') + bold(created.key) + ' ' + created.title);
    break;
  }

  case 'edit': {
    need(1, 'el código del issue');
    const patch = {};
    if (values.title) patch.title = values.title;
    if (values.gantt !== undefined) patch.gantt_name = values.gantt;
    if (values.due !== undefined) patch.due_date = values.due || null;
    if (values.start !== undefined) patch.start_date = values.start || null;
    if (values.priority) patch.priority = Number(values.priority);
    if (values.body !== undefined) patch.body_md = await maybeStdin(values.body);
    if (values.resp !== undefined) patch.responsable = values.resp || null;
    if (values.sec !== undefined) patch.secundarios = splitList(values.sec);
    // Mudar de tablero NO reescribe la clave: 'WEB-31' se cita en notas y
    // en ramas, y renombrarla rompería esas referencias.
    if (values.board?.length) patch.tablero = values.board[0];
    if (values.repo !== undefined) patch.repo = values.repo;
    if (values.pr !== undefined) patch.pr_url = values.pr;
    if (!Object.keys(patch).length) die('Nada que cambiar. Usa --title/--gantt/--due/--start/--priority/--body/--resp/--sec/-b/--repo/--pr');
    const r = await call(`/issues/${encodeURIComponent(args[0])}`, 'PATCH', patch);
    values.json ? console.log(JSON.stringify(r, null, 2)) : console.log(green('✓ ') + bold(r.key) + ' actualizado');
    break;
  }

  case 'mv': {
    need(2, 'el issue y el estado destino (p. ej. ganttlog mv WEB-3 blocked)');
    const patch = { status: args[1] };
    if (args[1] === 'blocked') {
      if (!values.reason) die('Mover a "blocked" exige --reason: un bloqueo sin motivo escrito no sirve para el estatus.');
      patch.blocked_reason = values.reason;
    }
    const r = await call(`/issues/${encodeURIComponent(args[0])}`, 'PATCH', patch);
    values.json ? console.log(JSON.stringify(r, null, 2))
      : console.log(green('✓ ') + bold(r.key) + ' → ' + (paint[r.status] || String)(r.status));
    break;
  }

  case 'check': {
    need(1, 'el código del issue');
    const ref = encodeURIComponent(args[0]);
    if (values.add) {
      const cur = await call(`/issues/${ref}`);
      const list = (cur.checklist || []).concat([{ label: values.add, done: false }]);
      const r = await call(`/issues/${ref}/checklist`, 'PUT', { checklist: list });
      values.json ? console.log(JSON.stringify(r, null, 2)) : console.log(green('✓ ') + `paso ${list.length - 1} añadido (${r.steps_done}/${r.steps_total})`);
      break;
    }
    if (values.done !== undefined || values.undone !== undefined) {
      const idx = Number(values.done ?? values.undone);
      if (!Number.isInteger(idx) || idx < 0) die('El índice del paso debe ser un entero >= 0 (míralos con: ganttlog check WEB-3 --list)');
      const r = await call(`/issues/${ref}/checklist/${idx}`, 'PATCH', { done: values.done !== undefined });
      values.json ? console.log(JSON.stringify(r, null, 2)) : console.log(green('✓ ') + `${r.steps_done}/${r.steps_total} pasos`);
      break;
    }
    const i = await call(`/issues/${ref}`);
    if (values.json) { console.log(JSON.stringify(i.checklist, null, 2)); break; }
    if (!i.checklist?.length) { console.log(dim('sin pasos')); break; }
    console.log(bold(i.key) + '  ' + dim(`${i.steps_done}/${i.steps_total}`));
    i.checklist.forEach((s, n) => {
      const when = [s.start_date, s.due_date].filter(Boolean).join(' → ');
      console.log(`  ${dim(String(n).padStart(2))} ${s.done ? green('[x]') : '[ ]'} ${pad(cut(s.label, 50), 51)}${dim(when)}`);
    });
    break;
  }

  case 'comment': {
    need(2, 'el issue y el texto');
    const r = await call(`/issues/${encodeURIComponent(args[0])}/comments`, 'POST', {
      body_md: args[1] === '-' ? await stdin() : args.slice(1).join(' '),
      author: values.author || null,
      source_kind: values.kind || 'manual',
      source_ref: values.src || null,
      occurred_at: values.at || null
    });
    values.json ? console.log(JSON.stringify(r, null, 2)) : console.log(green('✓ ') + 'comentario añadido');
    break;
  }

  case 'label': {
    need(2, 'el issue y al menos una etiqueta (tipo:key)');
    const r = await call(`/issues/${encodeURIComponent(args[0])}/labels`, 'PUT', { label_ids: args.slice(1) });
    values.json ? console.log(JSON.stringify(r, null, 2))
      : console.log(green('✓ ') + r.labels.map((l) => `${l.type_key}:${l.key}`).join(' '));
    break;
  }

  case 'who': {
    need(1, 'el handle de la persona');
    const w = await call(`/people/${encodeURIComponent(args[0])}/workload`);
    if (values.json) { console.log(JSON.stringify(w, null, 2)); break; }
    const today = todayISO();
    const open = w.items.filter((i) => i.status !== 'done');
    console.log(bold(w.name) + dim(`  ${w.role_title || w.team || ''}`));
    console.log(dim(`${open.length} abierto(s) · ${open.filter((i) => i.status === 'blocked').length} bloqueado(s) · ` +
      `${open.filter((i) => i.due_date && i.due_date < today).length} vencido(s)\n`));
    for (const i of w.items) {
      console.log(
        pad(i.role === 'responsable' ? cyan('resp') : dim('sec '), 10) +
        pad(bold(i.key), 7) + pad(cut(i.title, 46), 47) +
        pad((paint[i.status] || String)(i.status), 20) +
        (i.due_date && i.status !== 'done' && i.due_date < today ? red(shortDate(i.due_date)) : dim(shortDate(i.due_date)))
      );
    }
    break;
  }

  case 'ctx': {
    const q = new URLSearchParams();
    q.set('format', values.json ? 'json' : 'md');
    if (values.person) q.set('person', values.person);
    if (values.comments) q.set('comments', values.comments);
    (values.label || []).forEach((l) => q.append('label', l));
    mfParams(q);
    const r = await call('/context?' + q);
    console.log(typeof r === 'string' ? r : JSON.stringify(r, null, 2));
    break;
  }

  case 'ingest': {
    need(1, 'la ruta del JSON');
    let payload;
    try {
      payload = JSON.parse(args[0] === '-' ? await stdin() : await readFile(args[0], 'utf8'));
    } catch (e) {
      die(`No se pudo leer el JSON: ${e.message}`);
    }
    const r = await call('/ingest', 'POST', payload);
    if (values.json) { console.log(JSON.stringify(r, null, 2)); break; }
    console.log(green('✓ ') + `${r.created.length} creado(s)${r.created.length ? ': ' + r.created.join(' ') : ''}`);
    console.log(dim(`  ${r.updated.length} actualizado(s)${r.updated.length ? ': ' + r.updated.join(' ') : ''}`));
    console.log(dim(`  ${r.comments_added} comentario(s) nuevos, ${r.comments_skipped} ya estaban`));
    break;
  }

  case 'boards': {
    const list = await call('/tableros');
    out(list, (l) => l.forEach((m) => console.log(
      pad(bold(m.key), 12) + pad((m.emoji ? m.emoji + ' ' : '') + m.name, 16) +
      pad(dim(`${m.key_prefix}-…`), 10) +
      pad(dim(cut(m.default_repo || '—', 28)), 29) +
      dim(`${m.issue_count} issue(s)`) + (m.is_active ? '' : dim('  · inactivo'))
    )));
    break;
  }

  case 'people': {
    const list = await call('/people' + (values.all ? '?all=true' : ''));
    // La API ya devuelve la lista ordenada por segmento, así que basta con
    // imprimir una cabecera cuando cambia.
    out(list, (l) => {
      let seg = Symbol('inicio');
      for (const p of l) {
        const s = p.segment_name || 'Sin segmento';
        if (s !== seg) { seg = s; console.log(cyan(`\n${s}`)); }
        console.log(
          '  ' + pad(bold(p.handle), 12) + pad(cut(p.name, 32), 33) +
          pad(dim(cut(p.role_title || '', 40)), 41) +
          (p.is_active ? '' : dim('inactiva ')) +
          (p.assignment_count ? dim(`${p.assignment_count} issue(s)`) : '') +
          (p.notes ? yellow(' ⚑') : '')
        );
      }
    });
    break;
  }

  case 'segments': {
    const list = await call('/segments' + mfQuery());
    out(list, (l) => l.forEach((s) => console.log(
      pad(bold(s.key), 20) + pad(s.name, 24) + pad(dim(s.color), 12) +
      pad(dim(s.tablero || 'global'), 12) +
      dim(`${s.people_count} persona(s)`)
    )));
    break;
  }

  case 'labels': {
    const list = await call('/labels');
    out(list, (l) => l.forEach((x) => console.log(
      pad(bold(`${x.type_key}:${x.key}`), 30) + pad(x.name, 22) + dim(x.color)
    )));
    break;
  }

  case 'help':
    console.log(HELP);
    break;

  default:
    die(`Comando desconocido: ${cmd}\n\n${HELP}`);
}

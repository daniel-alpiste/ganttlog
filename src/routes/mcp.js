import { Router, json } from 'express';

// MCP de Ganttlog — el tablero como herramientas para CUALQUIER agente
// (Claude Code, Claude Desktop, Cursor…). Se sirve en `/mcp`.
//
// Streamable HTTP SIN estado y solo JSON (sin SSE): cada POST es un mensaje
// JSON-RPC y su respuesta. Escrito a mano, sin SDK: el protocolo que hace
// falta aquí es initialize + tools/list + tools/call.
//
// Las herramientas NO tocan Postgres: llaman a la API `/api/po` de este mismo
// proceso por HTTP. Así valen las MISMAS reglas que en la UI y el CLI (alcance
// de etiquetas y personas por tablero, motivo de bloqueo obligatorio,
// done_date derivado…), sin un segundo camino que pueda saltárselas.
//
// Sin auth, como /api/po: la app publica en 127.0.0.1 por defecto (APP_BIND).

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'ganttlog', version: '2.0.0' };
const STATUSES = ['backlog', 'in_progress', 'blocked', 'in_review', 'done'];
const MAX_TEXT = 60_000; // lo que devuelve una herramienta: no comerse el contexto del agente

const INSTRUCTIONS = `Ganttlog: a local Kanban + Gantt. Work is split into BOARDS (list_boards); each board has \
its own key prefix, so issues are keyed like WEB-12 or OPS-3. Inside a board, issues are grouped by labels \
(type:key, e.g. frente:backend); one label per type. Statuses: ${STATUSES.join(', ')}; moving to blocked \
REQUIRES a reason. Start with context (markdown snapshot) or search_issues. Comments are append-only and are \
stored with source_kind='ia' and your author name: write facts, never invent dates, people or numbers.`;

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const boardsProp = { type: 'array', items: { type: 'string' },
  description: 'Board keys to include (see list_boards). Omit = all boards.' };
const refProp = str('Issue key, e.g. WEB-12.');

/** Catálogo. `run(args, api)` devuelve texto o un objeto (se serializa a JSON). */
export const TOOLS = [
  {
    name: 'context',
    description: 'Markdown snapshot of the board: open issues by status, blockers with reason, pending checklist steps, dependencies and load per person. Best first call.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {
      boards: boardsProp,
      person: str('Only issues of this person handle.'),
      comments: { type: 'integer', minimum: 0, maximum: 10, description: 'Last N comments per issue (default server-side).' },
    } },
    run: (a, api) => api('GET', '/context' + qs({ format: 'md', tablero: a.boards, person: a.person, comments: a.comments })),
  },
  {
    name: 'search_issues',
    description: 'Search issues (flat list). Filters combine with AND. Returns key, title, status, dates, people, labels, repo.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {
      q: str('Text in key, title or body.'),
      status: str('One status.', { enum: STATUSES }),
      boards: boardsProp,
      person: str('Person handle (responsible or secondary).'),
      label: { type: 'array', items: { type: 'string' }, description: 'Labels as type:key, e.g. frente:backend.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
    } },
    run: async (a, api) => {
      const rows = await api('GET', '/issues' + qs({ q: a.q, status: a.status, tablero: a.boards, person: a.person, label: a.label }));
      const limit = a.limit || 50;
      return { total: rows.length, shown: Math.min(rows.length, limit), issues: rows.slice(0, limit).map(slim) };
    },
  },
  {
    name: 'get_issue',
    description: 'One issue in full: body, checklist (with indexes), people, labels, dependencies, repo, PR and its comment thread.',
    readOnly: true,
    inputSchema: { type: 'object', required: ['ref'], properties: { ref: refProp } },
    run: (a, api) => api('GET', `/issues/${enc(a.ref)}`),
  },
  {
    name: 'list_people',
    description: 'People of the board (handles to assign), grouped by segment.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: (_a, api) => api('GET', '/people'),
  },
  {
    name: 'list_boards',
    description: 'Boards (top-level partitions): key, name, key prefix, default repo, open issue count.',
    readOnly: true,
    inputSchema: { type: 'object', properties: {} },
    run: async (_a, api) => (await api('GET', '/tableros')).map((t) => ({
      key: t.key, name: t.name, key_prefix: t.key_prefix, default_repo: t.default_repo,
      active: t.is_active, issues: t.issue_count })),
  },
  {
    name: 'list_labels',
    description: 'Label types and their labels (use them as type:key). Scoped: global ones plus those of the given boards.',
    readOnly: true,
    inputSchema: { type: 'object', properties: { boards: boardsProp } },
    run: async (a, api) => (await api('GET', '/label-types' + qs({ tablero: a.boards }))).map((t) => ({
      type: t.key, name: t.name, board: t.tablero || 'global', labels: (t.labels || []).map((l) => `${t.key}:${l.key}`) })),
  },
  {
    name: 'create_issue',
    description: 'Create an issue. Without board it goes to the default board — pass board when there are several.',
    inputSchema: { type: 'object', required: ['title'], properties: {
      title: str('Short, actionable title.'),
      board: str('Board key (see list_boards).'),
      body_md: str('Description in markdown.'),
      status: str('Default backlog.', { enum: STATUSES }),
      blocked_reason: str('Required when status=blocked.'),
      responsable: str('Person handle.'),
      secundarios: { type: 'array', items: { type: 'string' } },
      labels: { type: 'array', items: { type: 'string' }, description: 'type:key, one per type.' },
      priority: { type: 'integer', minimum: 1, maximum: 5 },
      start_date: str('YYYY-MM-DD'), due_date: str('YYYY-MM-DD'),
      repo: str('owner/name, only if it differs from the board default.'),
    } },
    run: (a, api) => api('POST', '/issues', pick(a, ['title', 'body_md', 'status', 'blocked_reason', 'responsable',
      'secundarios', 'labels', 'priority', 'start_date', 'due_date', 'repo'], a.board ? { tablero: a.board } : {})).then(slim),
  },
  {
    name: 'update_issue',
    description: 'Edit fields of an issue. Only the fields you pass change. To change status use move_issue. Moving to another board keeps the key.',
    inputSchema: { type: 'object', required: ['ref'], properties: {
      ref: refProp,
      title: str('New title.'), body_md: str('Replaces the whole description.'),
      responsable: str('Person handle; empty string removes it.'),
      secundarios: { type: 'array', items: { type: 'string' }, description: 'Replaces the whole set.' },
      priority: { type: 'integer', minimum: 1, maximum: 5 },
      start_date: str('YYYY-MM-DD or empty to clear.'), due_date: str('YYYY-MM-DD or empty to clear.'),
      labels: { type: 'array', items: { type: 'string' }, description: 'type:key, one per type. Replaces the whole set.' },
      board: str('Move to this board (key).'),
      repo: str('owner/name'), pr_url: str('Pull request URL.'),
      author: str('Who changes it (goes to the issue history).'),
    } },
    run: (a, api) => {
      const patch = pick(a, ['title', 'body_md', 'responsable', 'secundarios', 'priority', 'start_date', 'due_date',
        'labels', 'repo', 'pr_url'], a.board ? { tablero: a.board } : {});
      for (const k of ['responsable', 'start_date', 'due_date']) if (patch[k] === '') patch[k] = null;
      if (!Object.keys(patch).length) throw new ToolError('Nothing to change: pass at least one field.');
      return api('PATCH', `/issues/${enc(a.ref)}`, patch, actorOf(a)).then(slim);
    },
  },
  {
    name: 'move_issue',
    description: 'Change the status of an issue. blocked requires a reason (the server rejects it otherwise).',
    inputSchema: { type: 'object', required: ['ref', 'status'], properties: {
      ref: refProp, status: str('Target status.', { enum: STATUSES }), reason: str('Why it is blocked.'),
      author: str('Who changes it (goes to the issue history).'),
    } },
    run: (a, api) => {
      if (a.status === 'blocked' && !a.reason) throw new ToolError('Moving to blocked requires reason.');
      const patch = { status: a.status };
      if (a.status === 'blocked') patch.blocked_reason = a.reason;
      return api('PATCH', `/issues/${enc(a.ref)}`, patch, actorOf(a)).then(slim);
    },
  },
  {
    name: 'comment',
    description: "Add a comment to an issue's thread (append-only). Stored as source_kind='ia' with your author name.",
    inputSchema: { type: 'object', required: ['ref', 'body_md', 'author'], properties: {
      ref: refProp, body_md: str('Markdown.'),
      author: str('Who writes: your name, e.g. "claude".'),
      source_ref: str('Where it comes from (session, file, URL), optional.'),
    } },
    run: (a, api) => api('POST', `/issues/${enc(a.ref)}/comments`, {
      body_md: a.body_md, author: a.author, source_kind: 'ia', source_ref: a.source_ref || null,
    }),
  },
  {
    name: 'checklist_add',
    description: 'Append steps to the checklist of an issue. Never rewrites or reorders existing steps.',
    inputSchema: { type: 'object', required: ['ref', 'steps'], properties: {
      ref: refProp,
      steps: { type: 'array', minItems: 1, maxItems: 30, items: { type: 'object', required: ['label'], properties: {
        label: str('Step text.'), start_date: str('YYYY-MM-DD'), due_date: str('YYYY-MM-DD'),
      } } },
    } },
    run: async (a, api) => {
      const cur = await api('GET', `/issues/${enc(a.ref)}`);
      const add = a.steps.map((s) => ({ label: String(s.label), done: false,
        ...(s.start_date ? { start_date: s.start_date } : {}), ...(s.due_date ? { due_date: s.due_date } : {}) }));
      const r = await api('PUT', `/issues/${enc(a.ref)}/checklist`, { checklist: (cur.checklist || []).concat(add) });
      return { key: r.key, steps_done: r.steps_done, steps_total: r.steps_total };
    },
  },
  {
    name: 'checklist_set',
    description: 'Mark (or unmark) one checklist step as done, by its 0-based index (see get_issue).',
    inputSchema: { type: 'object', required: ['ref', 'index', 'done'], properties: {
      ref: refProp, index: { type: 'integer', minimum: 0 }, done: { type: 'boolean' },
    } },
    run: (a, api) => api('PATCH', `/issues/${enc(a.ref)}/checklist/${a.index}`, { done: !!a.done })
      .then((r) => ({ key: r.key, steps_done: r.steps_done, steps_total: r.steps_total })),
  },
];

/** Actor del historial: 'mcp' o 'mcp:<author>'. */
const actorOf = (a) => (a.author ? `mcp:${String(a.author).slice(0, 60)}` : 'mcp');

const BY_NAME = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

export class ToolError extends Error {}

function enc(ref) {
  const s = String(ref || '').trim();
  if (!s) throw new ToolError('ref is required');
  return encodeURIComponent(s);
}

function qs(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    for (const item of [].concat(v)) q.append(k, String(item));
  }
  const s = q.toString();
  return s ? '?' + s : '';
}

function pick(src, keys, extra = {}) {
  const out = {};
  for (const k of keys) if (src[k] !== undefined) out[k] = src[k];
  return { ...out, ...extra };
}

/** Lo justo de un issue para una lista: el detalle completo está en get_issue. */
function slim(i) {
  if (!i || typeof i !== 'object') return i;
  const out = {};
  for (const k of ['key', 'title', 'status', 'blocked_reason', 'priority', 'start_date', 'due_date', 'done_date',
    'tablero', 'repo', 'pr_url', 'steps_done', 'steps_total']) if (i[k] !== undefined && i[k] !== null) out[k] = i[k];
  const people = (i.assignees || []).map((p) => `${p.handle || p.name}${p.role === 'secundario' ? ' (sec)' : ''}`);
  if (people.length) out.people = people;
  const labels = (i.labels || []).map((l) => (l.type_key ? `${l.type_key}:${l.key}` : l.key || l));
  if (labels.length) out.labels = labels;
  return out;
}

function toText(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v, null, 1);
  return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + `\n… [truncated: ${s.length - MAX_TEXT} more chars]` : s;
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });

/**
 * Un mensaje JSON-RPC → su respuesta (o null si es una notificación).
 * `api(method, path, body, actor)` = llamada HTTP a /api/po. Inyectable para
 * los tests.
 */
export async function handleRpc(msg, api) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcError(msg?.id, -32600, 'Invalid Request');
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const { id, method, params = {} } = msg;
  if (isNotification) return null; // notifications/initialized, cancelled…: nada que responder

  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: TOOLS.map((t) => ({
        name: t.name, description: t.description, inputSchema: t.inputSchema,
        annotations: { readOnlyHint: !!t.readOnly, destructiveHint: false, idempotentHint: !!t.readOnly,
          openWorldHint: false },
      })) });
    case 'tools/call': {
      const tool = BY_NAME[params.name];
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
      try {
        const out = await tool.run(params.arguments || {}, api);
        return rpcResult(id, { content: [{ type: 'text', text: toText(out) }], isError: false });
      } catch (e) {
        // Error de la herramienta (validación, 4xx de la API): el agente lo LEE y corrige.
        return rpcResult(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

/** Llamada real a la API de este mismo proceso. */
export function makeApi(base = `http://127.0.0.1:${Number(process.env.PORT) || 3000}`) {
  return async (method, path, body, actor = null) => {
    const url = base + '/api/po' + path;
    let r;
    try {
      r = await fetch(url, {
        method,
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), 'x-actor': actor || 'mcp' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      throw new ToolError(`Ganttlog API unreachable: ${e.message}`);
    }
    const type = r.headers.get('content-type') || '';
    const data = type.includes('json') ? await r.json().catch(() => null) : await r.text();
    if (!r.ok) {
      const err = data?.error || data;
      const detail = err?.details ? ' ' + JSON.stringify(err.details) : '';
      throw new ToolError(`${r.status} ${err?.message || (typeof data === 'string' ? data.slice(0, 300) : r.statusText)}${detail}`);
    }
    return data;
  };
}

const router = Router();
const api = makeApi();

router.post('/', json({ limit: '2mb' }), async (req, res) => {
  const body = req.body;
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleRpc(m, api)))).filter(Boolean);
    return out.length ? res.json(out) : res.status(202).end();
  }
  const out = await handleRpc(body, api);
  return out ? res.json(out) : res.status(202).end();
});

// Sin estado y sin SSE: no hay stream que abrir ni sesión que cerrar.
router.all('/', (_req, res) => res.set('Allow', 'POST').status(405).json(rpcError(null, -32000, 'Method not allowed')));

export default router;

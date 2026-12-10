import { Router } from 'express';
import { pool } from '../db.js';
import { validate, asyncHandler, badRequest, HttpError, ENUMS } from '../validate.js';

// API de Ganttlog — schema gantt.
//
// UN SOLO NIVEL: el "tema" es el issue. Los pasos internos van en `checklist`
// (jsonb) y las categorías (prioridad, quarter, frente…) son ETIQUETAS, no
// tablas. Por encima solo hay TABLEROS: la partición de primer nivel, con su
// propio prefijo de clave (WEB-1, OPS-1) y sus catálogos.
//
// Todas las rutas de issue aceptan la clave (`WEB-3`) o el id numérico
// (`resolveIssueId`).

const router = Router();

// ============================================================
// HELPERS
// ============================================================

const nullify = (v) => (v === '' || v === null ? null : v);
/** Como nullify, pero recorta y trata "solo espacios" como ausencia. */
const blankToNull = (v) => {
  const s = v == null ? '' : String(v).trim();
  return s === '' ? null : s;
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDate(v) {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Ejecuta `fn` en una transacción y traduce los errores de constraint a 4xx. */
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw mapPgError(err);
  } finally {
    client.release();
  }
}

/**
 * Un CHECK o un UNIQUE que salta es un error del cliente, no del servidor: sin
 * esto llegarían al middleware central como 500.
 */
function mapPgError(err) {
  if (err instanceof HttpError) return err;
  if (err.code === '23514' && /blocked_needs_reason/.test(err.constraint || '')) {
    return badRequest('Validation failed', {
      blocked_reason: 'es obligatorio cuando status = blocked'
    });
  }
  if (err.code === '23505' && err.constraint === 'assignments_one_owner') {
    return new HttpError(409, 'El issue ya tiene un responsable');
  }
  if (err.code === '23514') return badRequest('El valor rompe una restricción de la tabla');
  if (err.code === '23505') return new HttpError(409, 'Registro duplicado');
  if (err.code === '23503') return badRequest('Referencia inexistente');
  return err;
}

/** `WEB-3` o `3` -> id. Lanza 404 si no existe o está soft-deleted. */
async function resolveIssueId(client, ref) {
  const raw = String(ref || '').trim();
  const byId = /^\d+$/.test(raw);
  const { rows } = await client.query(
    byId
      ? 'SELECT id FROM gantt.issues WHERE id = $1 AND deleted_at IS NULL'
      : 'SELECT id FROM gantt.issues WHERE upper(key) = upper($1) AND deleted_at IS NULL',
    [raw]
  );
  if (!rows.length) throw new HttpError(404, `Issue ${raw} no encontrado`);
  return rows[0].id;
}

async function resolvePersonId(client, handle) {
  const { rows } = await client.query(
    'SELECT id FROM gantt.people WHERE handle = $1',
    [String(handle || '').trim()]
  );
  if (!rows.length) throw badRequest('Validation failed', { person: `handle desconocido: ${handle}` });
  return rows[0].id;
}

/**
 * Acepta ids numéricos o cadenas `"tipo:key"` (p. ej. `"riesgo:alto"`), que es
 * lo que usan el CLI y el MCP — no tienen por qué conocer los ids.
 */
async function resolveLabelIds(client, list) {
  if (!Array.isArray(list)) throw badRequest('Validation failed', { labels: 'must be an array' });
  const ids = [];
  for (const item of list) {
    if (typeof item === 'number' && Number.isInteger(item)) { ids.push(item); continue; }
    const s = String(item ?? '').trim();
    if (/^\d+$/.test(s)) { ids.push(Number(s)); continue; }
    const parts = s.split(':');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
      throw badRequest('Validation failed', { labels: `'${s}' debe ser "tipo:key" o un id` });
    }
    const { rows } = await client.query(
      `SELECT l.id FROM gantt.labels l
         JOIN gantt.label_types lt ON lt.id = l.type_id
        WHERE lt.key = $1 AND l.key = $2`,
      [parts[0].trim(), parts[1].trim()]
    );
    if (!rows.length) throw badRequest('Validation failed', { labels: `etiqueta desconocida: ${s}` });
    ids.push(rows[0].id);
  }
  const uniq = [...new Set(ids)];
  if (uniq.length) {
    const { rows } = await client.query('SELECT id FROM gantt.labels WHERE id = ANY($1::int[])', [uniq]);
    if (rows.length !== uniq.length) {
      const found = new Set(rows.map((r) => r.id));
      throw badRequest('Validation failed', { labels: `id inexistente: ${uniq.filter((i) => !found.has(i)).join(', ')}` });
    }
  }
  return uniq;
}

// ------------------------------------------------------------ tableros

/**
 * Partición de primer nivel (p. ej. Web · Ops · Personal). NO es una
 * etiqueta — manda sobre el prefijo de la clave, sobre qué catálogos se ven y
 * sobre el repo por defecto de sus issues.
 */
const MACRO_SQL = `
  SELECT m.id, m.key, m.name, m.emoji, m.color, m.key_prefix, m.default_repo,
         -- Rótulo del Gantt exportado. Vacío = cae al nombre: el botón de la
         -- tira quiere algo corto ("Web") y la lámina impresa, el nombre largo.
         m.lamina_title, m.position, m.is_active,
         (SELECT count(*)::int FROM gantt.issues i
           WHERE i.tablero_id = m.id AND i.deleted_at IS NULL) AS issue_count
    FROM gantt.tableros m ORDER BY m.position, m.name`;

/**
 * `?tablero=web&tablero=ops` (o `?tablero=web,ops`) -> ids.
 *
 * Devuelve null cuando no se pide ninguno, y null significa TODOS: un agente o
 * un CLI que no sepa que esto existe sigue viendo todo en vez de quedarse
 * callado sobre la mayor parte.
 */
async function resolveMacroIds(client, raw) {
  const keys = [...new Set([].concat(raw || [])
    .flatMap((s) => String(s).split(','))
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== 'todos' && s !== 'all'))];
  if (!keys.length) return null;
  const { rows } = await client.query(
    'SELECT id, key FROM gantt.tableros WHERE key = ANY($1::text[])', [keys]
  );
  const found = new Set(rows.map((r) => r.key));
  const missing = keys.filter((k) => !found.has(k));
  if (missing.length) {
    throw badRequest('Validation failed', { tablero: `tablero desconocido: ${missing.join(', ')}` });
  }
  return rows.map((r) => r.id);
}

/** key -> id. Ausente = el tablero por defecto (el primero activo por posición). */
async function resolveMacroId(client, key) {
  const k = blankToNull(key);
  const { rows } = await client.query(
    k ? 'SELECT id FROM gantt.tableros WHERE key = $1'
      : 'SELECT gantt.tablero_default() AS id',
    k ? [String(k).toLowerCase()] : []
  );
  if (!rows.length || rows[0].id == null) {
    throw badRequest('Validation failed', { tablero: `tablero desconocido: ${key}` });
  }
  return rows[0].id;
}

/**
 * Condición de ALCANCE de un catálogo: NULL = global (se ve en todos).
 * Sin tableros pedidos no filtra nada. Empuja el parámetro en `params` y
 * devuelve el SQL, para poder componerla con los WHERE que ya trae cada query.
 */
function scopeCond(alias, ids, params) {
  if (!ids) return 'TRUE';
  params.push(ids);
  return `(${alias}.tablero_id IS NULL OR ${alias}.tablero_id = ANY($${params.length}::int[]))`;
}

// Los catálogos se leen desde varias rutas y SIEMPRE con alcance, así que son
// constructores y no constantes: la condición entra donde toca en vez de
// pegarse detrás de un ORDER BY.
const labelTypesSql = (cond = 'TRUE') => `
  SELECT lt.id, lt.key, lt.name, lt.position,
         m.key AS tablero, m.name AS tablero_name,
         COALESCE((SELECT jsonb_agg(jsonb_build_object(
                     'id', l.id, 'key', l.key, 'name', l.name, 'color', l.color)
                     ORDER BY l.position, l.name)
             FROM gantt.labels l WHERE l.type_id = lt.id), '[]'::jsonb) AS labels
    FROM gantt.label_types lt
    LEFT JOIN gantt.tableros m ON m.id = lt.tablero_id
   WHERE ${cond} ORDER BY lt.position, lt.id`;

const segmentsSql = (cond = 'TRUE') => `
  SELECT s.id, s.key, s.name, s.color, s.position,
         m.key AS tablero, m.name AS tablero_name,
         (SELECT count(*)::int FROM gantt.people p WHERE p.segment_id = s.id) AS people_count
    FROM gantt.segments s
    LEFT JOIN gantt.tableros m ON m.id = s.tablero_id
   WHERE ${cond} ORDER BY s.position, s.name`;

// Alias `ms` para el hito: `m` es siempre el tablero en este fichero.
const milestonesSql = (cond = 'TRUE') => `
  SELECT ms.id, ms.date::text AS date, ms.label, ms.color, ms.source_ref,
         m.key AS tablero, m.name AS tablero_name
    FROM gantt.milestones ms
    LEFT JOIN gantt.tableros m ON m.id = ms.tablero_id
   WHERE ms.deleted_at IS NULL AND ${cond}
   ORDER BY ms.date, ms.id`;

/**
 * Una etiqueta o una persona de OTRO tablero no se pega a este issue.
 * Sin esto los catálogos se filtran entre sí: una etiqueta del tablero «Web» acabaría
 * puesta en un issue de «Ops» y el reparto dejaría de significar nada.
 */
async function assertLabelScope(client, macroId, labelIds) {
  if (!labelIds.length) return;
  const { rows } = await client.query(
    `SELECT l.name, lt.name AS type_name, m.name AS macro_name
       FROM gantt.labels l
       JOIN gantt.label_types lt ON lt.id = l.type_id
       JOIN gantt.tableros m ON m.id = lt.tablero_id
      WHERE l.id = ANY($1::int[]) AND lt.tablero_id <> $2`,
    [labelIds, macroId]
  );
  if (rows.length) {
    throw badRequest('Validation failed', {
      labels: rows.map((r) => `"${r.type_name}: ${r.name}" es de ${r.macro_name}`).join('; ')
    });
  }
}

async function assertPeopleScope(client, macroId, personIds) {
  if (!personIds.length) return;
  const { rows } = await client.query(
    `SELECT p.name, m.name AS macro_name
       FROM gantt.people p
       JOIN gantt.segments s   ON s.id = p.segment_id
       JOIN gantt.tableros m ON m.id = s.tablero_id
      WHERE p.id = ANY($1::int[]) AND s.tablero_id <> $2`,
    [personIds, macroId]
  );
  if (rows.length) {
    throw badRequest('Validation failed', {
      person: rows.map((r) => `${r.name} pertenece a ${r.macro_name}`).join('; ')
    });
  }
}

/**
 * Normaliza el checklist, con fechas
 * opcionales por paso — son las que el Gantt dibuja como sub-barras.
 */
function normalizeChecklist(v) {
  if (v === undefined) return undefined;                    // ausente -> no tocar
  if (!Array.isArray(v)) throw badRequest('Validation failed', { checklist: 'must be an array' });
  if (v.length > 50) throw badRequest('Validation failed', { checklist: 'max 50 items' });
  const out = [];
  for (const it of v) {
    if (it === null || typeof it !== 'object' || Array.isArray(it)) {
      throw badRequest('Validation failed', { checklist: 'cada item es un objeto {label, done, start_date?, due_date?}' });
    }
    if (typeof it.label !== 'string') throw badRequest('Validation failed', { checklist: 'item.label must be a string' });
    if (it.done !== undefined && typeof it.done !== 'boolean') {
      throw badRequest('Validation failed', { checklist: 'item.done must be a boolean' });
    }
    const label = it.label.trim();
    if (!label) continue;                                   // fila vacía del editor -> se descarta
    if (label.length > 200) throw badRequest('Validation failed', { checklist: 'item.label max 200 chars' });
    const step = { label, done: it.done === true };
    for (const f of ['start_date', 'due_date']) {
      const raw = nullify(it[f]);
      if (raw == null) continue;
      if (!isValidDate(raw)) throw badRequest('Validation failed', { checklist: `item.${f} must be a date (YYYY-MM-DD)` });
      step[f] = raw;
    }
    if (step.start_date && step.due_date && step.start_date > step.due_date) {
      throw badRequest('Validation failed', { checklist: 'item.start_date debe ser <= item.due_date' });
    }
    out.push(step);
  }
  return out;
}

// --- Fragmentos SQL reutilizados ---------------------------------------------

// Síntesis del checklist calculada en SQL: qué se ha hecho, qué falta y cuál es
// la próxima fecha pendiente. Es lo que un agente lee sin abrir el issue.
const CHECKLIST_SYNTHESIS = `
  jsonb_array_length(i.checklist) AS steps_total,
  (SELECT count(*)::int FROM jsonb_array_elements(i.checklist) e
    WHERE COALESCE((e->>'done')::boolean, false)) AS steps_done,
  (SELECT min((e->>'due_date')::date)::text FROM jsonb_array_elements(i.checklist) e
    WHERE e->>'due_date' IS NOT NULL
      AND NOT COALESCE((e->>'done')::boolean, false)) AS next_step_due`;

const LABELS_AGG = `
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
             'id', l.id, 'key', l.key, 'name', l.name, 'color', l.color,
             'type_id', l.type_id, 'type_key', lt.key, 'type_name', lt.name)
             ORDER BY lt.position, l.position)
      FROM gantt.issue_labels il
      JOIN gantt.labels l       ON l.id = il.label_id
      JOIN gantt.label_types lt ON lt.id = l.type_id
     WHERE il.issue_id = i.id), '[]'::jsonb) AS labels`;

// 'responsable' < 'secundario' alfabéticamente, así el responsable va primero.
const ASSIGNEES_AGG = `
  COALESCE((SELECT jsonb_agg(jsonb_build_object(
             'handle', p.handle, 'name', p.name, 'role', a.role,
             'segment', sg.key, 'segment_name', sg.name, 'segment_color', sg.color)
             ORDER BY a.role, p.name)
      FROM gantt.assignments a
      JOIN gantt.people p ON p.id = a.person_id
      LEFT JOIN gantt.segments sg ON sg.id = p.segment_id
     WHERE a.issue_id = i.id), '[]'::jsonb) AS assignees`;

const ISSUE_COLS = `
  i.id, i.key, i.title, i.gantt_name, i.body_md, i.status, i.blocked_reason, i.priority,
  i.start_date::text AS start_date, i.due_date::text AS due_date,
  i.done_date::text  AS done_date, i.position, i.checklist, i.source_ref,
  i.created_at, i.updated_at,
  i.tablero_id, mf.key AS tablero, mf.name AS tablero_name,
  mf.emoji AS tablero_emoji, mf.color AS tablero_color,
  -- El repo del issue si lo tiene, si no el del tablero. La columna repo a
  -- secas es la ya resuelta.
  i.repo AS repo_own, COALESCE(i.repo, mf.default_repo) AS repo, i.pr_url,
  ${CHECKLIST_SYNTHESIS},
  ${LABELS_AGG},
  ${ASSIGNEES_AGG},
  (SELECT count(*)::int FROM gantt.comments c WHERE c.issue_id = i.id) AS comment_count`;

// El tablero entra en CADA lectura de issue, así que el JOIN va con las
// columnas y no suelto en cada ruta.
const ISSUE_FROM = `FROM gantt.issues i
  JOIN gantt.tableros mf ON mf.id = i.tablero_id`;

/**
 * Reemplaza el set completo de etiquetas del issue.
 *
 * UNA por grupo: un issue es de UN tipo de trabajo, de UN frente, de UN periodo.
 * Se rechaza en vez de quedarse con la última en silencio — si el CLI o una
 * ingesta mandan dos del mismo grupo es un error de quien llama, y tragárselo
 * dejaría al que llama creyendo que se guardaron las dos.
 */
async function syncLabels(client, issueId, labelIds) {
  // El tablero se lee del PROPIO issue en vez de pedirlo por parámetro: así
  // ninguna de las rutas que pegan etiquetas puede olvidarse de validarlo.
  if (labelIds.length) {
    const { rows: mf } = await client.query(
      'SELECT tablero_id FROM gantt.issues WHERE id = $1', [issueId]
    );
    if (mf.length) await assertLabelScope(client, mf[0].tablero_id, labelIds);
  }
  if (labelIds.length) {
    const { rows: dup } = await client.query(
      `SELECT lt.name AS type_name, string_agg(l.name, ', ' ORDER BY l.name) AS labels
         FROM gantt.labels l
         JOIN gantt.label_types lt ON lt.id = l.type_id
        WHERE l.id = ANY($1::int[])
        GROUP BY lt.id, lt.name
       HAVING count(*) > 1`,
      [labelIds]
    );
    if (dup.length) {
      throw badRequest('Validation failed', {
        labels: dup.map((d) => `solo se admite una etiqueta de "${d.type_name}" (llegaron: ${d.labels})`).join('; ')
      });
    }
  }
  await client.query('DELETE FROM gantt.issue_labels WHERE issue_id = $1', [issueId]);
  if (labelIds.length) {
    // type_id sale del propio catálogo: nunca lo pone quien llama.
    await client.query(
      `INSERT INTO gantt.issue_labels (issue_id, label_id, type_id)
       SELECT $1, l.id, l.type_id FROM gantt.labels l WHERE l.id = ANY($2::int[])`,
      [issueId, labelIds]
    );
  }
}

/**
 * Reemplaza el set completo de asignaciones. Dos roles y nada más: un
 * responsable (opcional) y N secundarios.
 */
async function syncAssignments(client, issueId, { responsable, secundarios }) {
  // Se resuelve TODO antes de borrar nada: si alguien es de otro tablero,
  // la petición muere sin haber dejado el issue sin asignaciones.
  const ownerId = responsable ? await resolvePersonId(client, responsable) : null;
  const secIds = [];
  for (const h of secundarios || []) {
    const pid = await resolvePersonId(client, h);
    if (pid !== ownerId && !secIds.includes(pid)) secIds.push(pid);
  }
  const todos = ownerId ? [ownerId, ...secIds] : secIds;
  if (todos.length) {
    const { rows: mf } = await client.query(
      'SELECT tablero_id FROM gantt.issues WHERE id = $1', [issueId]
    );
    if (mf.length) await assertPeopleScope(client, mf[0].tablero_id, todos);
  }

  await client.query('DELETE FROM gantt.assignments WHERE issue_id = $1', [issueId]);
  if (ownerId) {
    await client.query(
      `INSERT INTO gantt.assignments (issue_id, person_id, role) VALUES ($1,$2,'responsable')`,
      [issueId, ownerId]
    );
  }
  for (const pid of secIds) {
    await client.query(
      `INSERT INTO gantt.assignments (issue_id, person_id, role) VALUES ($1,$2,'secundario')`,
      [issueId, pid]
    );
  }
}

/** Comentario automático del sistema. Es lo que deja rastro de los bloqueos. */
function sysComment(client, issueId, body) {
  return client.query(
    `INSERT INTO gantt.comments (issue_id, body_md, author, source_kind)
     VALUES ($1, $2, 'sistema', 'sistema')`,
    [issueId, body]
  );
}

// ------------------------------------------------------------ historial
// Lo que se compara entre el antes y el después de un cambio (06-dic-2026).
// La descripción solo deja constancia de que cambió: el texto entero ya está
// en el issue y duplicarlo en cada edición inflaría la tabla sin aportar.
function historySnapshot(i) {
  if (!i) return {};
  const ass = i.assignees || [];
  const d = (v) => (v == null ? null : String(v).slice(0, 10));
  return {
    title: i.title,
    gantt_name: i.gantt_name,
    status: i.status,
    blocked_reason: i.blocked_reason,
    priority: i.priority == null ? null : String(i.priority),
    start_date: d(i.start_date),
    due_date: d(i.due_date),
    tablero: i.tablero,
    repo: i.repo_own,
    pr_url: i.pr_url,
    responsable: ass.find((a) => a.role === 'responsable')?.handle ?? null,
    secundarios: ass.filter((a) => a.role === 'secundario').map((a) => a.handle).sort().join(', ') || null,
    labels: (i.labels || []).map((l) => `${l.type_key}:${l.key}`).sort().join(', ') || null,
    body_md: i.body_md ? `${i.body_md.length} caracteres` : null
  };
}

/** Quién hizo el cambio: cabecera X-Actor (el MCP manda 'mcp'; la web, nada). */
function actorOf(req) {
  const a = String(req.get('x-actor') || req.get('x-po-actor') || '').trim().slice(0, 80);
  return a || 'web';
}

async function recordHistory(client, issueId, before, after, actor) {
  const a = historySnapshot(before);
  const b = historySnapshot(after);
  const rows = Object.keys(b).filter((k) => (a[k] ?? null) !== (b[k] ?? null));
  for (const field of rows) {
    await client.query(
      `INSERT INTO gantt.issue_history (issue_id, field, from_value, to_value, actor)
       VALUES ($1, $2, $3, $4, $5)`,
      [issueId, field, a[field] ?? null, b[field] ?? null, actor]
    );
  }
}

async function loadIssue(client, id) {
  const { rows } = await client.query(
    `SELECT ${ISSUE_COLS} ${ISSUE_FROM} WHERE i.id = $1`,
    [id]
  );
  return rows[0] || null;
}

/** Issue + comentarios + dependencias, para el modal de detalle. */
async function loadIssueDetail(client, id) {
  const issue = await loadIssue(client, id);
  if (!issue) throw new HttpError(404, 'Issue no encontrado');
  // En serie a propósito: `client` puede ser el de una transacción, y pg no
  // admite consultas simultáneas sobre un mismo cliente.
  const q = (sql) => client.query(sql, [id]);
  const comments = await q(
      `SELECT id, body_md, author, source_kind, source_ref, occurred_at, created_at
         FROM gantt.comments WHERE issue_id = $1 ORDER BY created_at, id`);
  const deps = await q(
      `SELECT i.key, i.title, i.status FROM gantt.deps d
         JOIN gantt.issues i ON i.id = d.depends_on_id AND i.deleted_at IS NULL
        WHERE d.issue_id = $1 ORDER BY i.key`);
  const blocking = await q(
      `SELECT i.key, i.title, i.status FROM gantt.deps d
         JOIN gantt.issues i ON i.id = d.issue_id AND i.deleted_at IS NULL
        WHERE d.depends_on_id = $1 ORDER BY i.key`);
  issue.comments = comments.rows;
  issue.depends_on = deps.rows;
  issue.blocks = blocking.rows;
  const { rows: history } = await client.query(
    `SELECT field, from_value, to_value, actor, created_at
       FROM gantt.issue_history WHERE issue_id = $1 ORDER BY created_at, id`,
    [id]
  );
  issue.history = history;
  return issue;
}

// ============================================================
// BOARD — payload completo del Kanban en 1 request
// ============================================================

// Los filtros por etiqueta se combinan en AND (el issue debe llevarlas todas),
// que es el comportamiento predecible al ir marcando chips.
router.get('/board', asyncHandler(async (req, res) => {
  let doneDays = Number(req.query.done_days);
  if (!Number.isFinite(doneDays) || doneDays < 0) doneDays = 30;

  const params = [];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  const where = ['i.deleted_at IS NULL'];

  where.push(`(i.status <> 'done' OR i.done_date IS NULL OR i.done_date >= CURRENT_DATE - ${push(doneDays)}::int)`);

  // Tablero(s) pedidos. Sin ninguno = todos, que es lo que ve el CLI
  // cuando no dice nada.
  const macroIds = await resolveMacroIds(pool, req.query.tablero);
  if (macroIds) where.push(`i.tablero_id = ANY(${push(macroIds)}::int[])`);

  if (req.query.status) {
    const st = String(req.query.status);
    if (!ENUMS.po_status.includes(st)) {
      throw badRequest('Validation failed', { status: `must be one of: ${ENUMS.po_status.join(', ')}` });
    }
    where.push(`i.status = ${push(st)}`);
  }
  if (req.query.person) {
    where.push(`EXISTS (SELECT 1 FROM gantt.assignments a JOIN gantt.people p ON p.id = a.person_id
                         WHERE a.issue_id = i.id AND p.handle = ${push(String(req.query.person))})`);
  }
  if (req.query.q) {
    const p = push(`%${String(req.query.q)}%`);
    where.push(`(i.title ILIKE ${p} OR i.body_md ILIKE ${p} OR i.key ILIKE ${p})`);
  }
  const rawLabels = [].concat(req.query.label || []).filter(Boolean);
  if (rawLabels.length) {
    const ids = await resolveLabelIds(pool, rawLabels);
    for (const id of ids) {
      where.push(`EXISTS (SELECT 1 FROM gantt.issue_labels il WHERE il.issue_id = i.id AND il.label_id = ${push(id)})`);
    }
  }

  // Cada catálogo lleva su propia lista de parámetros: son queries distintas.
  // Una persona SIN segmento se ve en todos los tableros (no hay nada que
  // diga lo contrario, y esconderla sería inventarse un reparto).
  const pP = [];
  const pCond = scopeCond('s', macroIds, pP);
  const ltP = [];
  const ltCond = scopeCond('lt', macroIds, ltP);
  const sP = [];
  const sCond = scopeCond('s', macroIds, sP);

  const [issues, people, labelTypes, segments, macros] = await Promise.all([
    pool.query(
      `SELECT ${ISSUE_COLS} ${ISSUE_FROM}
        WHERE ${where.join(' AND ')}
        ORDER BY i.status, i.position, i.id`,
      params
    ),
    pool.query(
      `SELECT ${PERSON_COLS} ${PERSON_FROM}
        WHERE p.is_active AND (p.segment_id IS NULL OR ${pCond}) ${PERSON_ORDER}`, pP
    ),
    pool.query(labelTypesSql(ltCond), ltP),
    pool.query(segmentsSql(sCond), sP),
    // Los tableros van SIEMPRE completos y sin filtrar: son el conmutador de la
    // vista, no contenido filtrable por sí mismos.
    pool.query(MACRO_SQL)
  ]);

  res.json({
    columns: ENUMS.po_status,
    issues: issues.rows,
    people: people.rows,
    label_types: labelTypes.rows,
    segments: segments.rows,
    tableros: macros.rows
  });
}));

// ============================================================
// PUENTE CON EL AGENTE — /context y /ingest
// ============================================================
// Que el tablero sea consultable y escribible por IA (CLI, MCP, skill) sin
// depender de una plataforma de terceros.

const CTX_ORDER = ['blocked', 'in_review', 'in_progress', 'backlog', 'done'];
const CTX_TITLE = {
  blocked: 'Bloqueados', in_review: 'En revisión', in_progress: 'En curso',
  backlog: 'Backlog', done: 'Cerrados recientemente'
};

/** Fecha corta en es. El servidor corre en la TZ del contenedor. */
const shortDate = (d) => (d
  ? new Date(`${d}T12:00:00`).toLocaleDateString('es', { day: '2-digit', month: 'short' })
  : null);

function contextMarkdown(snap) {
  const L = [];
  L.push(`# Ganttlog — snapshot ${snap.generated_at}`);
  L.push('');
  L.push(`${snap.totals.open} abierto(s) · ${snap.totals.blocked} bloqueado(s) · ${snap.totals.overdue} vencido(s)`);

  // Con un solo tablero en el snapshot, nombrarlo en cada línea sería
  // ruido; con varios, es lo primero que hay que poder distinguir.
  const macros = snap.by_tablero || [];
  const variosMacro = macros.length > 1;
  if (variosMacro) {
    L.push(macros.map((m) => `${m.name}: ${m.open}/${m.total}`).join(' · '));
  }

  for (const status of CTX_ORDER) {
    const list = snap.issues.filter((i) => i.status === status);
    if (!list.length) continue;
    L.push('');
    L.push(`## ${CTX_TITLE[status]} (${list.length})`);
    for (const i of list) {
      const bits = [];
      if (variosMacro && i.tablero_name) bits.push(i.tablero_name);
      if (i.responsable) bits.push(i.responsable);
      if (i.due_date) bits.push(`vence ${shortDate(i.due_date)}${i.overdue ? ' ⚠ VENCIDO' : ''}`);
      if (i.steps_total) bits.push(`pasos ${i.steps_done}/${i.steps_total}`);
      if (i.labels.length) bits.push(i.labels.join(' '));
      L.push(`- **${i.key}** ${i.title}${bits.length ? ` — ${bits.join(' · ')}` : ''}`);
      if (i.blocked_reason) L.push(`  - ⛔ ${i.blocked_reason}`);
      // Solo cuando consta: sin repo no se dice nada (cero alucinaciones).
      if (i.repo) L.push(`  - repo: ${i.repo}${i.pr_url ? ` · PR: ${i.pr_url}` : ''}`);
      // La síntesis del checklist es lo que evita tener que abrir el issue.
      if (i.steps_pending.length) {
        L.push(`  - falta: ${i.steps_pending.map((s) => s.label + (s.due_date ? ` (vence ${shortDate(s.due_date)})` : '')).join(' · ')}`);
      }
      if (i.depends_on.length) L.push(`  - depende de: ${i.depends_on.join(', ')}`);
    }
  }

  if (snap.recent_comments.length) {
    L.push('');
    L.push(`## Últimos comentarios (${snap.recent_comments.length})`);
    for (const c of snap.recent_comments) {
      const meta = [c.author, c.source_kind, c.source_ref].filter(Boolean).join(', ');
      L.push(`- **${c.issue_key}** — ${meta}`);
      L.push(`  > ${String(c.body_md).replace(/\s*\n\s*/g, ' ').trim()}`);
    }
  }

  if (snap.people_load.length) {
    L.push('');
    L.push('## Carga por persona');
    for (const p of snap.people_load) {
      L.push(`- ${p.name}: ${p.open} abierto(s)${p.blocked ? `, ${p.blocked} bloqueado(s)` : ''}${p.overdue ? `, ${p.overdue} vencido(s)` : ''}`);
    }
  }
  return L.join('\n');
}

router.get('/context', asyncHandler(async (req, res) => {
  let doneDays = Number(req.query.done_days);
  if (!Number.isFinite(doneDays) || doneDays < 0) doneDays = 7;
  let nComments = Number(req.query.comments);
  if (!Number.isFinite(nComments) || nComments < 0) nComments = 10;
  if (nComments > 100) nComments = 100;

  const params = [doneDays];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  const where = [
    'i.deleted_at IS NULL',
    `(i.status <> 'done' OR i.done_date IS NULL OR i.done_date >= CURRENT_DATE - $1::int)`
  ];
  const macroIds = await resolveMacroIds(pool, req.query.tablero);
  if (macroIds) where.push(`i.tablero_id = ANY(${push(macroIds)}::int[])`);
  if (req.query.person) {
    where.push(`EXISTS (SELECT 1 FROM gantt.assignments a JOIN gantt.people p ON p.id = a.person_id
                         WHERE a.issue_id = i.id AND p.handle = ${push(String(req.query.person))})`);
  }
  const rawLabels = [].concat(req.query.label || []).filter(Boolean);
  if (rawLabels.length) {
    const ids = await resolveLabelIds(pool, rawLabels);
    for (const id of ids) {
      where.push(`EXISTS (SELECT 1 FROM gantt.issue_labels il WHERE il.issue_id = i.id AND il.label_id = ${push(id)})`);
    }
  }

  const { rows } = await pool.query(
    `SELECT ${ISSUE_COLS},
            COALESCE((SELECT jsonb_agg(b.key ORDER BY b.key) FROM gantt.deps dp
                        JOIN gantt.issues b ON b.id = dp.depends_on_id AND b.deleted_at IS NULL
                       WHERE dp.issue_id = i.id), '[]'::jsonb) AS depends_on
       ${ISSUE_FROM}
      WHERE ${where.join(' AND ')}
      ORDER BY i.status, i.priority, i.due_date NULLS LAST, i.id`,
    params
  );

  const today = new Date().toLocaleDateString('en-CA');
  const issues = rows.map((r) => {
    const own = (r.assignees || []).find((a) => a.role === 'responsable');
    return {
      key: r.key,
      title: r.title,
      // Partición + dónde vive el código (repo y PR del issue).
      tablero: r.tablero,
      tablero_name: r.tablero_name,
      repo: r.repo,
      pr_url: r.pr_url,
      status: r.status,
      priority: r.priority,
      responsable: own ? own.name : null,
      secundarios: (r.assignees || []).filter((a) => a.role === 'secundario').map((a) => a.name),
      start_date: r.start_date,
      due_date: r.due_date,
      overdue: !!(r.due_date && r.status !== 'done' && r.due_date < today),
      blocked_reason: r.blocked_reason,
      labels: (r.labels || []).map((l) => `${l.type_key}:${l.key}`),
      steps_done: r.steps_done,
      steps_total: r.steps_total,
      steps_pending: (r.checklist || []).filter((s) => !s.done)
        .map((s) => ({ label: s.label, due_date: s.due_date || null })),
      depends_on: r.depends_on || [],
      comment_count: r.comment_count
    };
  });

  const { rows: comments } = nComments
    ? await pool.query(
      `SELECT i.key AS issue_key, c.body_md, c.author, c.source_kind, c.source_ref,
              c.occurred_at, c.created_at
         FROM gantt.comments c
         JOIN gantt.issues i ON i.id = c.issue_id AND i.deleted_at IS NULL
        WHERE c.source_kind <> 'sistema'
        ORDER BY COALESCE(c.occurred_at, c.created_at) DESC, c.id DESC
        LIMIT $1`, [nComments])
    : { rows: [] };

  const load = new Map();
  rows.forEach((r) => {
    (r.assignees || []).filter((a) => a.role === 'responsable').forEach((a) => {
      if (!load.has(a.handle)) load.set(a.handle, { handle: a.handle, name: a.name, open: 0, blocked: 0, overdue: 0 });
      const e = load.get(a.handle);
      if (r.status !== 'done') e.open++;
      if (r.status === 'blocked') e.blocked++;
      if (r.due_date && r.status !== 'done' && r.due_date < today) e.overdue++;
    });
  });

  // Reparto por tablero, en el orden en que aparecen los issues (ya vienen
  // ordenados por estado y prioridad). Se calcula sobre lo que de verdad hay en
  // el snapshot: si el filtro dejó fuera un tablero, no se nombra.
  const porMacro = [];
  const macroIdx = new Map();
  issues.forEach((i) => {
    const k = i.tablero || '—';
    if (!macroIdx.has(k)) {
      macroIdx.set(k, porMacro.length);
      porMacro.push({ key: k, name: i.tablero_name || k, open: 0, total: 0 });
    }
    const e = porMacro[macroIdx.get(k)];
    e.total++;
    if (i.status !== 'done') e.open++;
    // Aquí NO va ningún repo: el de un issue es suyo, no del tablero.
    // Tomar el del primero que pase haría que el snapshot afirmara que el repo
    // del tablero es el de ese issue. El repo por defecto de cada tablero vive
    // en /tableros, y el de cada issue viaja en el propio issue.
  });

  const snap = {
    generated_at: today,
    totals: {
      open: issues.filter((i) => i.status !== 'done').length,
      blocked: issues.filter((i) => i.status === 'blocked').length,
      overdue: issues.filter((i) => i.overdue).length,
      total: issues.length
    },
    by_tablero: porMacro,
    issues,
    recent_comments: comments,
    people_load: [...load.values()].filter((p) => p.open).sort((a, b) => b.open - a.open)
  };

  if (String(req.query.format || 'md') === 'json') return res.json(snap);
  res.type('text/plain; charset=utf-8').send(contextMarkdown(snap));
}));

/**
 * Volcado en bloque tras procesar una reunión.
 * IDEMPOTENTE por (source_ref, title): re-correr el mismo JSON actualiza en vez
 * de duplicar. Los comentarios se deduplican por (issue, source_ref, cuerpo),
 * que es lo que hace que reprocesar una transcripción sea seguro.
 */
router.post('/ingest', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, {
    source_ref:  { type: 'string', required: true },
    source_kind: { type: 'enum', values: ENUMS.po_source_kind }
  });
  if (!Array.isArray(b.items) || !b.items.length) {
    throw badRequest('Validation failed', { items: 'must be a non-empty array' });
  }
  if (b.items.length > 100) throw badRequest('Validation failed', { items: 'max 100 items' });
  if (b.occurred_at && Number.isNaN(new Date(b.occurred_at).getTime())) {
    throw badRequest('Validation failed', { occurred_at: 'must be a valid timestamp' });
  }
  const kind = b.source_kind || 'transcripcion';

  const out = await withTx(async (client) => {
    const created = [];
    const updated = [];
    let commentsAdded = 0;
    let commentsSkipped = 0;

    for (const [n, item] of b.items.entries()) {
      const where = { item: n };
      if (!item || typeof item !== 'object') throw badRequest('Validation failed', { ...where, item: 'must be an object' });
      validate(item, ISSUE_SCHEMA, { partial: true });
      if (!item.title || !String(item.title).trim()) {
        throw badRequest('Validation failed', { ...where, title: 'is required' });
      }
      const title = String(item.title).trim();
      const sourceRef = item.source_ref || b.source_ref;
      const checklist = normalizeChecklist(item.checklist);
      const status = item.status ?? 'backlog';
      if (status === 'blocked' && !String(item.blocked_reason || '').trim()) {
        throw badRequest('Validation failed', { ...where, blocked_reason: 'es obligatorio cuando status = blocked' });
      }
      const reason = status === 'blocked' ? String(item.blocked_reason).trim() : null;

      const { rows: found } = await client.query(
        `SELECT id, key, status FROM gantt.issues
          WHERE deleted_at IS NULL AND source_ref = $1 AND lower(btrim(title)) = lower($2)
          LIMIT 1 FOR UPDATE`,
        [sourceRef, title]
      );

      let id;
      let key;
      if (found.length) {
        id = found[0].id;
        key = found[0].key;
        // Solo se pisan los campos que vengan en el item: un ingest no debe
        // borrar lo que alguien haya ajustado a mano en el tablero.
        const sets = ['updated_at = now()'];
        const p = [];
        const pp = (v) => { p.push(v); return `$${p.length}`; };
        if (item.gantt_name !== undefined) sets.push(`gantt_name = ${pp(blankToNull(item.gantt_name))}`);
        if (item.repo !== undefined)       sets.push(`repo = ${pp(blankToNull(item.repo))}`);
        if (item.pr_url !== undefined)     sets.push(`pr_url = ${pp(blankToNull(item.pr_url))}`);
        // El tablero de un issue que ya existe NO se cambia desde una
        // ingesta: mover de tablero es una decisión humana, no de una
        // transcripción reprocesada. La clave tampoco se reescribe nunca.
        if (item.body_md !== undefined)    sets.push(`body_md = ${pp(nullify(item.body_md))}`);
        if (item.start_date !== undefined) sets.push(`start_date = ${pp(nullify(item.start_date))}`);
        if (item.due_date !== undefined)   sets.push(`due_date = ${pp(nullify(item.due_date))}`);
        if (item.priority !== undefined)   sets.push(`priority = ${pp(item.priority)}`);
        if (checklist !== undefined)       sets.push(`checklist = ${pp(JSON.stringify(checklist))}::jsonb`);
        if (item.status !== undefined) {
          const sp = pp(status);
          sets.push(`status = ${sp}`);
          sets.push(`blocked_reason = ${pp(reason)}`);
          sets.push(`done_date = CASE WHEN ${sp} = 'done' AND status <> 'done' THEN CURRENT_DATE
                                      WHEN ${sp} <> 'done' THEN NULL ELSE done_date END`);
        }
        await client.query(`UPDATE gantt.issues SET ${sets.join(', ')} WHERE id = ${pp(id)}`, p);
        updated.push(key);
      } else {
        // `tablero` por item, si no el del volcado entero, si no el por
        // defecto: una transcripción no tiene por qué saber que esto existe.
        const macroId = await resolveMacroId(client, item.tablero ?? b.tablero);
        const { rows } = await client.query(
          `INSERT INTO gantt.issues
             (key, tablero_id, title, gantt_name, body_md, status, blocked_reason, priority,
              start_date, due_date, checklist, source_ref, repo, pr_url, done_date, position)
           VALUES (gantt.next_issue_key($11), $11, $1,$10,$2,$3,$4,COALESCE($5,3),$6,$7,$8::jsonb,$9,
                   $12,$13,
                   CASE WHEN $3 = 'done' THEN CURRENT_DATE END,
                   (SELECT COALESCE(MAX(position),0)+1 FROM gantt.issues
                     WHERE status = $3 AND deleted_at IS NULL))
           RETURNING id, key`,
          [title, nullify(item.body_md), status, reason, item.priority ?? null,
           nullify(item.start_date), nullify(item.due_date),
           JSON.stringify(checklist ?? []), sourceRef, blankToNull(item.gantt_name),
           macroId, blankToNull(item.repo), blankToNull(item.pr_url)]
        );
        id = rows[0].id;
        key = rows[0].key;
        created.push(key);
        if (reason) await sysComment(client, id, `⛔ **Bloqueado:** ${reason}`);
      }

      if (item.labels !== undefined) await syncLabels(client, id, await resolveLabelIds(client, item.labels));
      if (item.responsable !== undefined || item.secundarios !== undefined) {
        await syncAssignments(client, id, {
          responsable: nullify(item.responsable),
          secundarios: readSecundarios(item) ?? []
        });
      }

      for (const c of item.comments || []) {
        if (!c || !String(c.body_md || '').trim()) continue;
        const cRef = c.ref || c.source_ref || sourceRef;
        const body = String(c.body_md).trim();
        const { rowCount } = await client.query(
          `INSERT INTO gantt.comments (issue_id, body_md, author, source_kind, source_ref, occurred_at)
           SELECT $1,$2,$3,$4,$5,$6
            WHERE NOT EXISTS (SELECT 1 FROM gantt.comments
                               WHERE issue_id = $1 AND body_md = $2
                                 AND source_ref IS NOT DISTINCT FROM $5)`,
          [id, body, nullify(c.author), c.source_kind || kind, cRef,
           nullify(c.occurred_at || b.occurred_at)]
        );
        rowCount ? commentsAdded++ : commentsSkipped++;
      }
    }
    return { created, updated, comments_added: commentsAdded, comments_skipped: commentsSkipped };
  });

  res.status(201).json({ ok: true, ...out });
}));

// ============================================================
// TIMELINE — payload del Gantt
// ============================================================

// Mismos filtros que /board (los comparte vía el hash), más una ventana
// opcional ?from/?to que deja fuera lo que no la solapa. El rango que
// finalmente se dibuja lo calcula el cliente, que también conoce las fechas de
// los pasos del checklist.
router.get('/timeline', asyncHandler(async (req, res) => {
  const params = [];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  const where = ['i.deleted_at IS NULL'];

  const macroIds = await resolveMacroIds(pool, req.query.tablero);
  if (macroIds) where.push(`i.tablero_id = ANY(${push(macroIds)}::int[])`);

  for (const f of ['from', 'to']) {
    const v = req.query[f];
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) {
      throw badRequest('Validation failed', { [f]: 'must be a date (YYYY-MM-DD)' });
    }
  }
  // Solapa la ventana si termina después de `from` y empieza antes de `to`.
  // COALESCE porque una de las dos fechas puede faltar.
  if (req.query.from) {
    where.push(`COALESCE(i.due_date, i.start_date) >= ${push(String(req.query.from))}::date`);
  }
  if (req.query.to) {
    where.push(`COALESCE(i.start_date, i.due_date) <= ${push(String(req.query.to))}::date`);
  }
  if (req.query.person) {
    // Mismo criterio que la vista Por Persona: por defecto solo lo que la
    // persona RESPONDE. `?sec=1` trae también sus filas de secundario, que son
    // participación, no responsabilidad, y ensucian la lámina de estatus.
    const roleCond = req.query.sec === '1' ? '' : ` AND a.role = 'responsable'`;
    where.push(`EXISTS (SELECT 1 FROM gantt.assignments a JOIN gantt.people p ON p.id = a.person_id
                         WHERE a.issue_id = i.id AND p.handle = ${push(String(req.query.person))}${roleCond})`);
  }
  if (req.query.q) {
    const p = push(`%${String(req.query.q)}%`);
    where.push(`(i.title ILIKE ${p} OR i.body_md ILIKE ${p} OR i.key ILIKE ${p})`);
  }
  const rawLabels = [].concat(req.query.label || []).filter(Boolean);
  if (rawLabels.length) {
    const ids = await resolveLabelIds(pool, rawLabels);
    for (const id of ids) {
      where.push(`EXISTS (SELECT 1 FROM gantt.issue_labels il WHERE il.issue_id = i.id AND il.label_id = ${push(id)})`);
    }
  }

  const pP = [];
  const pCond = scopeCond('s', macroIds, pP);
  const ltP = [];
  const ltCond = scopeCond('lt', macroIds, ltP);
  const sP = [];
  const sCond = scopeCond('s', macroIds, sP);
  const msP = [];
  const msCond = scopeCond('ms', macroIds, msP);

  const [issues, deps, labelTypes, people, segments, milestones, macros] = await Promise.all([
    pool.query(
      `SELECT ${ISSUE_COLS} ${ISSUE_FROM}
        WHERE ${where.join(' AND ')}
        ORDER BY i.start_date NULLS LAST, i.due_date NULLS LAST, i.id`,
      params
    ),
    pool.query(
      `SELECT a.key AS issue_key, b.key AS depends_on_key
         FROM gantt.deps d
         JOIN gantt.issues a ON a.id = d.issue_id      AND a.deleted_at IS NULL
         JOIN gantt.issues b ON b.id = d.depends_on_id AND b.deleted_at IS NULL`
    ),
    pool.query(labelTypesSql(ltCond), ltP),
    pool.query(
      `SELECT ${PERSON_COLS} ${PERSON_FROM}
        WHERE p.is_active AND (p.segment_id IS NULL OR ${pCond}) ${PERSON_ORDER}`, pP
    ),
    pool.query(segmentsSql(sCond), sP),
    // Los hitos van SIEMPRE completos, sin la ventana ?from/?to: el rango final
    // lo decide el cliente (conoce las fechas de los pasos) y él descarta los
    // que caigan fuera de lo que dibuja. El alcance por tablero sí aplica:
    // la demo de «Web» no cruza el Gantt de «Ops».
    pool.query(milestonesSql(msCond), msP),
    pool.query(MACRO_SQL)
  ]);

  res.json({
    issues: issues.rows,
    deps: deps.rows,
    label_types: labelTypes.rows,
    people: people.rows,
    segments: segments.rows,
    milestones: milestones.rows,
    tableros: macros.rows
  });
}));

// ============================================================
// TABLEROS — el conmutador del tablero
// ============================================================
// No se borran a la ligera: el tablero es lo que da la clave a sus issues,
// así que perderlo dejaría 'WEB-72' hablando de un sitio que ya no existe.

const MACRO_SCHEMA = {
  key:          { type: 'string', required: true },
  name:         { type: 'string', required: true },
  emoji:        { type: 'string' },
  color:        { type: 'string' },
  key_prefix:   { type: 'string', required: true },
  default_repo: { type: 'string' },
  lamina_title: { type: 'string' },
  position:     { type: 'int' },
  is_active:    { type: 'bool' }
};

router.get('/tableros', asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(MACRO_SQL);
  res.json(rows);
}));

router.post('/tableros', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, MACRO_SCHEMA);
  const { rows } = await pool.query(
    `INSERT INTO gantt.tableros (key, name, emoji, color, key_prefix, default_repo,
                                     lamina_title, position)
     VALUES ($1,$2,$3,COALESCE($4,'#5b7cfa'),upper($5),$6,$8,
             COALESCE($7,(SELECT COALESCE(MAX(position),-1)+1 FROM gantt.tableros)))
     ON CONFLICT (key) DO NOTHING
     RETURNING id, key, name, emoji, color, key_prefix, default_repo, lamina_title,
               position, is_active, 0 AS issue_count`,
    [b.key.trim().toLowerCase(), b.name.trim(), blankToNull(b.emoji), nullify(b.color),
     b.key_prefix.trim(), blankToNull(b.default_repo), b.position ?? null,
     blankToNull(b.lamina_title)]
  ).catch((e) => { throw mapPgError(e); });
  if (!rows.length) throw new HttpError(409, `Ya existe el tablero '${b.key}'`);
  res.status(201).json(rows[0]);
}));

router.patch('/tableros/:key', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, MACRO_SCHEMA, { partial: true });
  const sets = [];
  const params = [];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  for (const f of ['name', 'color']) if (f in b && b[f]) sets.push(`${f} = ${push(String(b[f]).trim())}`);
  // Vacío -> NULL a propósito: así se "quita" el rótulo de lámina y vuelve a
  // caer al nombre, igual que el gantt_name de un issue.
  for (const f of ['emoji', 'default_repo', 'lamina_title']) {
    if (f in b) sets.push(`${f} = ${push(blankToNull(b[f]))}`);
  }
  // Cambiar el prefijo NO reescribe las claves ya emitidas: solo manda sobre
  // las siguientes. Dos tableros con el mismo prefijo los para el índice
  // único de la base, que mapPgError traduce a 409.
  if ('key_prefix' in b && b.key_prefix) sets.push(`key_prefix = upper(${push(String(b.key_prefix).trim())})`);
  if ('position' in b && typeof b.position === 'number') sets.push(`position = ${push(b.position)}`);
  if ('is_active' in b && typeof b.is_active === 'boolean') sets.push(`is_active = ${push(b.is_active)}`);
  if (!sets.length) throw badRequest('Nada que actualizar');
  const { rows } = await pool.query(
    `UPDATE gantt.tableros SET ${sets.join(', ')}
      WHERE key = ${push(String(req.params.key).toLowerCase())} RETURNING id`,
    params
  ).catch((e) => { throw mapPgError(e); });
  if (!rows.length) throw new HttpError(404, 'Tablero no encontrado');
  const { rows: all } = await pool.query(MACRO_SQL);
  res.json(all.find((m) => m.id === rows[0].id));
}));

// Sin ?force=true no se borra nada que tenga catálogos propios, nunca uno con
// issues dentro, y nunca el ÚLTIMO tablero: crear un issue sin decir dónde
// cae en el tablero por defecto, y tiene que existir alguno.
router.delete('/tableros/:key', asyncHandler(async (req, res) => {
  const force = req.query.force === 'true';
  const out = await withTx(async (client) => {
    const key = String(req.params.key).toLowerCase();
    const { rows: total } = await client.query('SELECT count(*)::int AS n FROM gantt.tableros');
    if (total[0].n <= 1) {
      throw new HttpError(409, 'Es el único tablero: no se puede borrar. Crea otro antes, o renómbralo.');
    }
    const { rows } = await client.query(
      `SELECT m.id, m.name,
              (SELECT count(*)::int FROM gantt.issues i
                WHERE i.tablero_id = m.id AND i.deleted_at IS NULL) AS issues,
              (SELECT count(*)::int FROM gantt.label_types lt WHERE lt.tablero_id = m.id) AS label_types,
              (SELECT count(*)::int FROM gantt.segments s WHERE s.tablero_id = m.id) AS segments
         FROM gantt.tableros m WHERE m.key = $1`,
      [key]
    );
    if (!rows.length) throw new HttpError(404, 'Tablero no encontrado');
    const { id, name, issues, label_types, segments } = rows[0];
    if (issues > 0) {
      throw new HttpError(409,
        `"${name}" tiene ${issues} issue(s) dentro. Muévelos a otro tablero antes de borrarlo, o desactívalo para sacarlo del conmutador sin perder nada.`);
    }
    if ((label_types || segments) && !force) {
      throw new HttpError(409,
        `"${name}" no tiene issues, pero sí ${label_types} categoría(s) de etiqueta y ${segments} segmento(s) propios. Borrarlo se los lleva por delante.`);
    }
    await client.query('DELETE FROM gantt.tableros WHERE id = $1', [id]);
    return { id, removed_label_types: label_types, removed_segments: segments };
  });
  res.json({ ok: true, ...out });
}));

// ============================================================
// HITOS — líneas verticales del Gantt
// ============================================================
// Releases, demos, cortes y fechas clave del negocio. No son issues: solo fecha + rótulo (+ color). Cruzan el calendario de
// arriba a abajo en el Gantt y se administran desde #/po/config.

const MILESTONE_SCHEMA = {
  date:        { type: 'date', required: true },
  label:       { type: 'string', required: true },
  color:       { type: 'string' },
  source_ref:  { type: 'string' },
  // Vacío o null = GLOBAL: la línea cruza el Gantt de todos los tableros.
  tablero: { type: 'string' }
};

router.get('/milestones', asyncHandler(async (req, res) => {
  const macroIds = await resolveMacroIds(pool, req.query.tablero);
  const params = [];
  const cond = scopeCond('ms', macroIds, params);
  const { rows } = await pool.query(milestonesSql(cond), params);
  res.json(rows);
}));

router.post('/milestones', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, MILESTONE_SCHEMA);
  const out = await withTx(async (client) => {
    // A diferencia del issue, aquí ausente = GLOBAL, no el por defecto: un hito sin
    // tablero es una fecha que vale para todo.
    const macroId = blankToNull(b.tablero) ? await resolveMacroId(client, b.tablero) : null;
    const { rows } = await client.query(
      `INSERT INTO gantt.milestones (date, label, color, source_ref, tablero_id)
       VALUES ($1, $2, COALESCE($3, '#e05a5a'), $4, $5) RETURNING id`,
      [b.date, b.label.trim(), blankToNull(b.color), blankToNull(b.source_ref), macroId]
    );
    const { rows: full } = await client.query(milestonesSql(`ms.id = $1`), [rows[0].id]);
    return full[0];
  });
  res.status(201).json(out);
}));

router.patch('/milestones/:id', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, MILESTONE_SCHEMA, { partial: true });
  const sets = [];
  const params = [];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  if ('date' in b && b.date) sets.push(`date = ${push(b.date)}`);
  if ('label' in b && String(b.label).trim()) sets.push(`label = ${push(String(b.label).trim())}`);
  if ('color' in b && b.color) sets.push(`color = ${push(String(b.color).trim())}`);
  if ('source_ref' in b) sets.push(`source_ref = ${push(blankToNull(b.source_ref))}`);
  if ('tablero' in b) {
    const macroId = blankToNull(b.tablero) ? await resolveMacroId(pool, b.tablero) : null;
    sets.push(`tablero_id = ${push(macroId)}`);
  }
  if (!sets.length) throw badRequest('Nada que actualizar');
  const { rows } = await pool.query(
    `UPDATE gantt.milestones SET ${sets.join(', ')}
      WHERE id = ${push(req.params.id)} AND deleted_at IS NULL
      RETURNING id`,
    params
  );
  if (!rows.length) throw new HttpError(404, 'Hito no encontrado');
  const { rows: full } = await pool.query(milestonesSql('ms.id = $1'), [rows[0].id]);
  res.json(full[0]);
}));

// Soft delete, como issues. Un hito no tiene nada colgando, así que no hace
// falta el baile 409+force de los catálogos.
router.delete('/milestones/:id', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE gantt.milestones SET deleted_at = now()
      WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
    [req.params.id]
  );
  if (!rows.length) throw new HttpError(404, 'Hito no encontrado');
  res.json({ ok: true, id: rows[0].id });
}));

// ============================================================
// SEGMENTOS — cómo se agrupa a la gente
// ============================================================
// Es lo que separa los combos de personas en la UI. Se administra desde
// #/po/config. `people.team` se mantiene como espejo de `segments.key` solo
// por compatibilidad; la verdad es `people.segment_id`.

const SEGMENT_SCHEMA = {
  key:         { type: 'string', required: true },
  name:        { type: 'string', required: true },
  color:       { type: 'string' },
  position:    { type: 'int' },
  // Vacío o null = GLOBAL: su gente sale en los combos de todos.
  tablero: { type: 'string' }
};

router.get('/segments', asyncHandler(async (req, res) => {
  const macroIds = await resolveMacroIds(pool, req.query.tablero);
  const params = [];
  const cond = scopeCond('s', macroIds, params);
  const { rows } = await pool.query(segmentsSql(cond), params);
  res.json(rows);
}));

router.post('/segments', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, SEGMENT_SCHEMA);
  const out = await withTx(async (client) => {
    const macroId = blankToNull(b.tablero) ? await resolveMacroId(client, b.tablero) : null;
    const { rows } = await client.query(
      `INSERT INTO gantt.segments (key, name, color, position, tablero_id)
       VALUES ($1,$2,COALESCE($3,'#5b7cfa'),
               COALESCE($4,(SELECT COALESCE(MAX(position),-1)+1 FROM gantt.segments)), $5)
       ON CONFLICT (key) DO NOTHING
       RETURNING id`,
      [b.key.trim(), b.name.trim(), nullify(b.color), b.position ?? null, macroId]
    );
    if (!rows.length) throw new HttpError(409, `Ya existe el segmento '${b.key}'`);
    const { rows: full } = await client.query(segmentsSql('s.id = $1'), [rows[0].id]);
    return full[0];
  });
  res.status(201).json(out);
}));

router.patch('/segments/:id', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, SEGMENT_SCHEMA, { partial: true });
  const out = await withTx(async (client) => {
    const sets = [];
    const params = [];
    const push = (v) => { params.push(v); return `$${params.length}`; };
    for (const f of ['key', 'name', 'color']) {
      if (f in b && b[f]) sets.push(`${f} = ${push(String(b[f]).trim())}`);
    }
    if ('position' in b && typeof b.position === 'number') sets.push(`position = ${push(b.position)}`);
    if ('tablero' in b) {
      const macroId = blankToNull(b.tablero) ? await resolveMacroId(client, b.tablero) : null;
      sets.push(`tablero_id = ${push(macroId)}`);
    }
    if (!sets.length) throw badRequest('Nada que actualizar');
    const { rows } = await client.query(
      `UPDATE gantt.segments SET ${sets.join(', ')} WHERE id = ${push(req.params.id)}
       RETURNING id, key, name, color, position`,
      params
    );
    if (!rows.length) throw new HttpError(404, 'Segmento no encontrado');
    // Renombrar la key no huerfana a nadie (la relación va por id), pero hay
    // que refrescar el espejo `team`.
    if ('key' in b && b.key) {
      await client.query('UPDATE gantt.people SET team = $2 WHERE segment_id = $1', [rows[0].id, rows[0].key]);
    }
    return rows[0];
  });
  const { rows } = await pool.query(segmentsSql());
  res.json(rows.find((s) => s.id === out.id) || out);
}));

// Borrar un segmento NO borra gente: las personas quedan sin segmento
// (ON DELETE SET NULL) y salen en el grupo "Sin segmento" de los combos.
router.delete('/segments/:id', asyncHandler(async (req, res) => {
  const out = await withTx(async (client) => {
    const { rows } = await client.query(
      'DELETE FROM gantt.segments WHERE id = $1 RETURNING id, key',
      [req.params.id]
    );
    if (!rows.length) throw new HttpError(404, 'Segmento no encontrado');
    await client.query('UPDATE gantt.people SET team = NULL WHERE segment_id IS NULL AND team = $1', [rows[0].key]);
    return rows[0];
  });
  res.json({ ok: true, id: out.id });
}));

// ============================================================
// PERSONAS
// ============================================================

const PERSON_SCHEMA = {
  handle:     { type: 'string', required: true },
  name:       { type: 'string', required: true },
  email:      { type: 'string' },
  segment:    { type: 'string' },            // key del segmento; '' o null lo quita
  role_title: { type: 'string' },
  notes:      { type: 'string' },
  is_active:  { type: 'bool' }
};

const PERSON_COLS = `
  p.id, p.handle, p.name, p.email, p.role_title, p.is_active, p.notes,
  s.key AS segment, s.name AS segment_name, s.color AS segment_color,
  s.position AS segment_position,
  -- El tablero de una persona es el de SU segmento: sin segmento, se ve en
  -- todos. No hay columna propia que pueda contradecir a la otra.
  (SELECT m.key FROM gantt.tableros m WHERE m.id = s.tablero_id) AS tablero,
  (SELECT count(*)::int FROM gantt.assignments a WHERE a.person_id = p.id) AS assignment_count`;

const PERSON_FROM = 'FROM gantt.people p LEFT JOIN gantt.segments s ON s.id = p.segment_id';
// Orden canónico: por segmento y luego alfabético. Es el que usan los combos.
const PERSON_ORDER = 'ORDER BY s.position NULLS LAST, s.name NULLS LAST, p.name';

/** key de segmento -> id. Cadena vacía o null = quitar el segmento. */
async function resolveSegmentId(client, key) {
  const k = nullify(key);
  if (k == null) return null;
  const { rows } = await client.query('SELECT id FROM gantt.segments WHERE key = $1', [String(k).trim()]);
  if (!rows.length) throw badRequest('Validation failed', { segment: `segmento desconocido: ${k}` });
  return rows[0].id;
}

router.get('/people', asyncHandler(async (req, res) => {
  const all = req.query.all === 'true';
  const { rows } = await pool.query(
    `SELECT ${PERSON_COLS} ${PERSON_FROM} ${all ? '' : 'WHERE p.is_active'} ${PERSON_ORDER}`
  );
  res.json(rows);
}));

router.post('/people', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, PERSON_SCHEMA);
  const out = await withTx(async (client) => {
    const segId = await resolveSegmentId(client, b.segment);
    const { rows } = await client.query(
      `INSERT INTO gantt.people (handle, name, email, segment_id, team, role_title, notes)
       VALUES ($1,$2,$3,$4,(SELECT key FROM gantt.segments WHERE id = $4),$5,$6)
       ON CONFLICT (handle) DO NOTHING
       RETURNING id`,
      [b.handle.trim(), b.name.trim(), nullify(b.email), segId,
       nullify(b.role_title), nullify(b.notes)]
    );
    if (!rows.length) throw new HttpError(409, `Ya existe una persona con handle '${b.handle}'`);
    const { rows: full } = await client.query(`SELECT ${PERSON_COLS} ${PERSON_FROM} WHERE p.id = $1`, [rows[0].id]);
    return full[0];
  });
  res.status(201).json(out);
}));

router.patch('/people/:handle', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, PERSON_SCHEMA, { partial: true });
  const out = await withTx(async (client) => {
    const sets = [];
    const params = [];
    const push = (v) => { params.push(v); return `$${params.length}`; };
    for (const f of ['name', 'email', 'role_title', 'notes']) {
      if (f in b) sets.push(`${f} = ${push(nullify(b[f]))}`);
    }
    if ('handle' in b && b.handle) sets.push(`handle = ${push(String(b.handle).trim())}`);
    if ('is_active' in b && typeof b.is_active === 'boolean') sets.push(`is_active = ${push(b.is_active)}`);
    if ('segment' in b) {
      const segId = await resolveSegmentId(client, b.segment);
      sets.push(`segment_id = ${push(segId)}`);
      sets.push(`team = (SELECT key FROM gantt.segments WHERE id = ${push(segId)})`);
    }
    if (!sets.length) throw badRequest('Nada que actualizar');
    const { rows } = await client.query(
      `UPDATE gantt.people SET ${sets.join(', ')} WHERE handle = ${push(req.params.handle)} RETURNING id`,
      params
    );
    if (!rows.length) throw new HttpError(404, 'Persona no encontrada');
    const { rows: full } = await client.query(`SELECT ${PERSON_COLS} ${PERSON_FROM} WHERE p.id = $1`, [rows[0].id]);
    return full[0];
  });
  res.json(out);
}));

// Borrar una persona borraría en cascada sus asignaciones, que es historia del
// tablero. Por defecto se niega y se sugiere desactivarla; el borrado real
// exige ?force=true, que es la autorización explícita.
router.delete('/people/:handle', asyncHandler(async (req, res) => {
  const force = req.query.force === 'true';
  const out = await withTx(async (client) => {
    const { rows } = await client.query(
      `SELECT p.id, p.name,
              (SELECT count(*)::int FROM gantt.assignments a WHERE a.person_id = p.id) AS n
         FROM gantt.people p WHERE p.handle = $1`,
      [req.params.handle]
    );
    if (!rows.length) throw new HttpError(404, 'Persona no encontrada');
    const { id, name, n } = rows[0];
    if (n > 0 && !force) {
      throw new HttpError(409,
        `${name} participa en ${n} issue(s). Desactiva a la persona para sacarla de los combos sin perder el historial, o repite con force=true.`);
    }
    await client.query('DELETE FROM gantt.people WHERE id = $1', [id]);
    return { id, removed_assignments: n };
  });
  res.json({ ok: true, ...out });
}));

// Todo donde participa, con cualquier rol. Alimenta la vista "por persona".
router.get('/people/:handle/workload', asyncHandler(async (req, res) => {
  const { rows: person } = await pool.query(
    'SELECT handle, name, team, role_title FROM gantt.people WHERE handle = $1',
    [req.params.handle]
  );
  if (!person.length) throw new HttpError(404, 'Persona no encontrada');
  const { rows } = await pool.query(
    `SELECT a.role, i.key, i.title, i.status, i.priority, i.blocked_reason,
            i.due_date::text AS due_date, i.start_date::text AS start_date,
            ${CHECKLIST_SYNTHESIS},
            ${LABELS_AGG}
       FROM gantt.assignments a
       JOIN gantt.issues i ON i.id = a.issue_id AND i.deleted_at IS NULL
       JOIN gantt.people p ON p.id = a.person_id
      WHERE p.handle = $1
      ORDER BY a.role, i.status, i.position, i.id`,
    [req.params.handle]
  );
  res.json({ ...person[0], items: rows });
}));

// ============================================================
// ADMINISTRACIÓN DE CATÁLOGOS (pestaña #/po/config)
// ============================================================
// El borrado es NO destructivo por defecto: si el catálogo está en uso se
// devuelve 409 con el conteo, y solo ?force=true lo elimina de verdad. Ese
// force es la autorización explícita, y la UI lo pide en dos pasos.

router.patch('/label-types/:id', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, {
    key: { type: 'string' }, name: { type: 'string' }, position: { type: 'int' },
    tablero: { type: 'string' }
  });
  const sets = [];
  const params = [];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  for (const f of ['key', 'name']) if (f in b && b[f]) sets.push(`${f} = ${push(String(b[f]).trim())}`);
  if ('position' in b && typeof b.position === 'number') sets.push(`position = ${push(b.position)}`);
  // Vacío o null = GLOBAL. Acotar a un tablero una categoría ya usada en
  // otro NO despega las etiquetas puestas: solo deja de ofrecerse fuera.
  if ('tablero' in b) {
    const macroId = blankToNull(b.tablero) ? await resolveMacroId(pool, b.tablero) : null;
    sets.push(`tablero_id = ${push(macroId)}`);
  }
  if (!sets.length) throw badRequest('Nada que actualizar');
  const { rows } = await pool.query(
    `UPDATE gantt.label_types SET ${sets.join(', ')} WHERE id = ${push(req.params.id)}
     RETURNING id, key, name, position`,
    params
  ).catch((e) => { throw mapPgError(e); });
  if (!rows.length) throw new HttpError(404, 'Tipo de etiqueta no encontrado');
  res.json(rows[0]);
}));

// Borrar un tipo arrastra sus etiquetas y las quita de los issues (CASCADE).
router.delete('/label-types/:id', asyncHandler(async (req, res) => {
  const force = req.query.force === 'true';
  const out = await withTx(async (client) => {
    const { rows } = await client.query(
      `SELECT lt.id, lt.name,
              (SELECT count(*)::int FROM gantt.labels l WHERE l.type_id = lt.id) AS labels,
              (SELECT count(*)::int FROM gantt.issue_labels il
                 JOIN gantt.labels l ON l.id = il.label_id WHERE l.type_id = lt.id) AS uses
         FROM gantt.label_types lt WHERE lt.id = $1`,
      [req.params.id]
    );
    if (!rows.length) throw new HttpError(404, 'Tipo de etiqueta no encontrado');
    const { id, name, labels, uses } = rows[0];
    if (uses > 0 && !force) {
      throw new HttpError(409,
        `"${name}" tiene ${labels} etiqueta(s) puestas en ${uses} issue(s). Borrarlo las quita de todos ellos.`);
    }
    await client.query('DELETE FROM gantt.label_types WHERE id = $1', [id]);
    return { id, removed_labels: labels, removed_uses: uses };
  });
  res.json({ ok: true, ...out });
}));


// ============================================================
// ETIQUETAS
// ============================================================

// Con conteo de uso por etiqueta: es lo que la pestaña de configuración
// necesita para avisar antes de borrar algo que está puesto en issues.
router.get('/label-types', asyncHandler(async (req, res) => {
  const macroIds = await resolveMacroIds(pool, req.query.tablero);
  const ltParams = [];
  const ltCond = scopeCond('lt', macroIds, ltParams);
  const { rows } = await pool.query(
    `SELECT lt.id, lt.key, lt.name, lt.position,
            m.key AS tablero, m.name AS tablero_name,
            COALESCE((SELECT jsonb_agg(jsonb_build_object(
                        'id', l.id, 'key', l.key, 'name', l.name, 'color', l.color,
                        'position', l.position,
                        'uses', (SELECT count(*)::int FROM gantt.issue_labels il WHERE il.label_id = l.id))
                        ORDER BY l.position, l.name)
                FROM gantt.labels l WHERE l.type_id = lt.id), '[]'::jsonb) AS labels
       FROM gantt.label_types lt
       LEFT JOIN gantt.tableros m ON m.id = lt.tablero_id
      WHERE ${ltCond} ORDER BY lt.position, lt.id`,
    ltParams
  );
  res.json(rows);
}));

router.post('/label-types', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, {
    key: { type: 'string', required: true }, name: { type: 'string', required: true },
    position: { type: 'int' }, tablero: { type: 'string' }
  });
  // Sin posición explícita va al FINAL. Con 0 se colaría al principio, que no
  // es lo que espera nadie al añadir una categoría.
  const out = await withTx(async (client) => {
    const macroId = blankToNull(b.tablero) ? await resolveMacroId(client, b.tablero) : null;
    const { rows } = await client.query(
      `INSERT INTO gantt.label_types (key, name, position, tablero_id)
       VALUES ($1,$2,COALESCE($3,(SELECT COALESCE(MAX(position),-1)+1 FROM gantt.label_types)),$4)
       ON CONFLICT (key) DO NOTHING RETURNING id`,
      [b.key.trim(), b.name.trim(), b.position ?? null, macroId]
    );
    if (!rows.length) throw new HttpError(409, `Ya existe el tipo '${b.key}'`);
    const { rows: full } = await client.query(labelTypesSql('lt.id = $1'), [rows[0].id]);
    return full[0];
  });
  res.status(201).json(out);
}));

router.get('/labels', asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT l.id, l.key, l.name, l.color, l.position, lt.key AS type_key, lt.name AS type_name
       FROM gantt.labels l JOIN gantt.label_types lt ON lt.id = l.type_id
      ORDER BY lt.position, l.position, l.name`
  );
  res.json(rows);
}));

const LABEL_SCHEMA = {
  type_key: { type: 'string', required: true },
  key:      { type: 'string', required: true },
  name:     { type: 'string', required: true },
  color:    { type: 'string' },
  position: { type: 'int' }
};

router.post('/labels', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, LABEL_SCHEMA);
  // Igual que los tipos: al final de SU categoría, no al principio.
  const { rows } = await pool.query(
    `INSERT INTO gantt.labels (type_id, key, name, color, position)
     SELECT lt.id, $2, $3, COALESCE($4,'#5b7cfa'),
            COALESCE($5,(SELECT COALESCE(MAX(l2.position),-1)+1
                           FROM gantt.labels l2 WHERE l2.type_id = lt.id))
       FROM gantt.label_types lt WHERE lt.key = $1
     ON CONFLICT (type_id, key) DO NOTHING
     RETURNING id, key, name, color, position`,
    [b.type_key.trim(), b.key.trim(), b.name.trim(), nullify(b.color), b.position ?? null]
  );
  if (!rows.length) {
    const { rows: t } = await pool.query('SELECT 1 FROM gantt.label_types WHERE key = $1', [b.type_key.trim()]);
    if (!t.length) throw badRequest('Validation failed', { type_key: `tipo desconocido: ${b.type_key}` });
    throw new HttpError(409, `Ya existe la etiqueta '${b.type_key}:${b.key}'`);
  }
  res.status(201).json(rows[0]);
}));

router.patch('/labels/:id', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, { name: { type: 'string' }, color: { type: 'string' }, position: { type: 'int' } });
  const sets = [];
  const params = [];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  for (const f of ['name', 'color']) if (f in b && b[f]) sets.push(`${f} = ${push(String(b[f]).trim())}`);
  if ('position' in b && typeof b.position === 'number') sets.push(`position = ${push(b.position)}`);
  if (!sets.length) throw badRequest('Nada que actualizar');
  const { rows } = await pool.query(
    `UPDATE gantt.labels SET ${sets.join(', ')} WHERE id = ${push(req.params.id)}
     RETURNING id, key, name, color, position`,
    params
  );
  if (!rows.length) throw new HttpError(404, 'Etiqueta no encontrada');
  res.json(rows[0]);
}));

// Misma guarda que los tipos: si la etiqueta está puesta en algún issue, 409
// con el conteo. Borrarla de verdad exige ?force=true.
router.delete('/labels/:id', asyncHandler(async (req, res) => {
  const force = req.query.force === 'true';
  const out = await withTx(async (client) => {
    const { rows } = await client.query(
      `SELECT l.id, l.name,
              (SELECT count(*)::int FROM gantt.issue_labels il WHERE il.label_id = l.id) AS uses
         FROM gantt.labels l WHERE l.id = $1`,
      [req.params.id]
    );
    if (!rows.length) throw new HttpError(404, 'Etiqueta no encontrada');
    const { id, name, uses } = rows[0];
    if (uses > 0 && !force) {
      throw new HttpError(409, `"${name}" está puesta en ${uses} issue(s). Borrarla la quita de todos ellos.`);
    }
    await client.query('DELETE FROM gantt.labels WHERE id = $1', [id]);
    return { id, removed_uses: uses };
  });
  res.json({ ok: true, ...out });
}));

// ============================================================
// ISSUES
// ============================================================

const ISSUE_SCHEMA = {
  title:          { type: 'string', required: true },
  // Nombre corto para la columna izquierda del Gantt. Vacío -> se usa `title`.
  gantt_name:     { type: 'string' },
  body_md:        { type: 'string' },
  status:         { type: 'enum', values: ENUMS.po_status },
  blocked_reason: { type: 'string' },
  priority:       { type: 'int', min: 1, max: 5 },
  start_date:     { type: 'date' },
  due_date:       { type: 'date' },
  position:       { type: 'number' },
  source_ref:     { type: 'string' },
  // Partición de primer nivel. Al crear, ausente = el tablero por defecto.
  tablero:    { type: 'string' },
  // Repo propio de este issue (si no, el `default_repo` del tablero) y la PR
  // que salió de él.
  repo:           { type: 'string' },
  pr_url:         { type: 'string' }
};

function readSecundarios(b) {
  if (b.secundarios === undefined) return undefined;
  if (!Array.isArray(b.secundarios)) throw badRequest('Validation failed', { secundarios: 'must be an array of handles' });
  return b.secundarios.map((h) => String(h).trim()).filter(Boolean);
}

/**
 * Estado de bloqueo. Es la única transición con efecto lateral, y existe porque
 * el historial de bloqueos es justo lo que hay que leer antes de un estatus.
 * Devuelve el `blocked_reason` que toca persistir y el comentario a dejar.
 */
function resolveBlockTransition(prevStatus, prevReason, nextStatus, hasReasonField, nextReasonRaw) {
  const wasBlocked = prevStatus === 'blocked';
  const willBlock = nextStatus === 'blocked';
  let reason = hasReasonField ? nullify(nextReasonRaw) : prevReason;

  if (willBlock) {
    if (!reason || !String(reason).trim()) {
      throw badRequest('Validation failed', { blocked_reason: 'es obligatorio para mover a "blocked"' });
    }
    reason = String(reason).trim();
  } else {
    reason = null;                                  // salir de blocked limpia el motivo
  }

  let comment = null;
  if (!wasBlocked && willBlock) comment = `⛔ **Bloqueado:** ${reason}`;
  else if (wasBlocked && !willBlock) comment = `✅ **Desbloqueado**${prevReason ? ` (motivo previo: ${prevReason})` : ''}`;
  else if (wasBlocked && willBlock && prevReason !== reason) comment = `⛔ **Motivo de bloqueo actualizado:** ${reason}`;

  return { reason, comment };
}

router.get('/issues', asyncHandler(async (req, res) => {
  // Lista plana para el CLI; el frontend usa /board (que trae además catálogos).
  const params = [];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  const where = ['i.deleted_at IS NULL'];
  const macroIds = await resolveMacroIds(pool, req.query.tablero);
  if (macroIds) where.push(`i.tablero_id = ANY(${push(macroIds)}::int[])`);
  if (req.query.status) {
    const st = String(req.query.status);
    if (!ENUMS.po_status.includes(st)) {
      throw badRequest('Validation failed', { status: `must be one of: ${ENUMS.po_status.join(', ')}` });
    }
    where.push(`i.status = ${push(st)}`);
  }
  if (req.query.person) {
    where.push(`EXISTS (SELECT 1 FROM gantt.assignments a JOIN gantt.people p ON p.id = a.person_id
                         WHERE a.issue_id = i.id AND p.handle = ${push(String(req.query.person))})`);
  }
  if (req.query.q) {
    const p = push(`%${String(req.query.q)}%`);
    where.push(`(i.title ILIKE ${p} OR i.body_md ILIKE ${p} OR i.key ILIKE ${p})`);
  }
  const rawLabels = [].concat(req.query.label || []).filter(Boolean);
  if (rawLabels.length) {
    const ids = await resolveLabelIds(pool, rawLabels);
    for (const id of ids) {
      where.push(`EXISTS (SELECT 1 FROM gantt.issue_labels il WHERE il.issue_id = i.id AND il.label_id = ${push(id)})`);
    }
  }
  const { rows } = await pool.query(
    `SELECT ${ISSUE_COLS} ${ISSUE_FROM}
      WHERE ${where.join(' AND ')} ORDER BY i.status, i.position, i.id`,
    params
  );
  res.json(rows);
}));

router.post('/issues', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, ISSUE_SCHEMA);
  const checklist = normalizeChecklist(b.checklist) ?? [];
  const secundarios = readSecundarios(b) ?? [];
  const status = b.status ?? 'backlog';
  if (b.start_date && b.due_date && b.start_date > b.due_date) {
    throw badRequest('Validation failed', { due_date: 'debe ser >= start_date' });
  }
  const { reason, comment } = resolveBlockTransition(null, null, status, true, b.blocked_reason);

  const out = await withTx(async (client) => {
    const labelIds = b.labels === undefined ? [] : await resolveLabelIds(client, b.labels);
    const macroId = await resolveMacroId(client, b.tablero);
    // La clave se compone con el prefijo del tablero y SU contador
    // (WEB-1, WEB-2, OPS-1): gantt.next_issue_key() lo incrementa en la base.
    const { rows } = await client.query(
      `INSERT INTO gantt.issues
         (key, tablero_id, title, gantt_name, body_md, status, blocked_reason, priority,
          start_date, due_date, checklist, source_ref, repo, pr_url, done_date, position)
       VALUES (gantt.next_issue_key($11), $11, $1,$10,$2,$3,$4,COALESCE($5,3),$6,$7,$8::jsonb,$9,
               $12,$13,
               CASE WHEN $3 = 'done' THEN CURRENT_DATE END,
               (SELECT COALESCE(MAX(position),0)+1 FROM gantt.issues
                 WHERE status = $3 AND deleted_at IS NULL))
       RETURNING id`,
      [b.title.trim(), nullify(b.body_md), status, reason, b.priority ?? null,
       nullify(b.start_date), nullify(b.due_date), JSON.stringify(checklist), nullify(b.source_ref),
       nullify(b.gantt_name), macroId, blankToNull(b.repo), blankToNull(b.pr_url)]
    );
    const id = rows[0].id;
    await syncLabels(client, id, labelIds);
    await syncAssignments(client, id, { responsable: nullify(b.responsable), secundarios });
    if (comment) await sysComment(client, id, comment);
    return loadIssueDetail(client, id);
  });
  res.status(201).json(out);
}));

router.get('/issues/:ref', asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    const id = await resolveIssueId(client, req.params.ref);
    res.json(await loadIssueDetail(client, id));
  } finally {
    client.release();
  }
}));

router.patch('/issues/:ref', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, ISSUE_SCHEMA, { partial: true });
  const checklist = normalizeChecklist(b.checklist);

  const out = await withTx(async (client) => {
    const id = await resolveIssueId(client, req.params.ref);
    const before = await loadIssue(client, id);
    const { rows: cur } = await client.query(
      `SELECT status, blocked_reason, tablero_id,
              start_date::text AS start_date, due_date::text AS due_date
         FROM gantt.issues WHERE id = $1 FOR UPDATE`,
      [id]
    );
    const prev = cur[0];
    const nextStatus = ('status' in b && b.status) ? b.status : prev.status;

    const start = 'start_date' in b ? nullify(b.start_date) : prev.start_date;
    const due   = 'due_date'   in b ? nullify(b.due_date)   : prev.due_date;
    if (start && due && start > due) throw badRequest('Validation failed', { due_date: 'debe ser >= start_date' });

    const { reason, comment } = resolveBlockTransition(
      prev.status, prev.blocked_reason, nextStatus, 'blocked_reason' in b, b.blocked_reason
    );

    const sets = [];
    const params = [];
    const push = (v) => { params.push(v); return `$${params.length}`; };

    if ('title' in b && b.title != null && b.title !== '') sets.push(`title = ${push(b.title.trim())}`);
    // Vacío o solo espacios -> NULL: así se "quita" el nombre corto y el Gantt
    // vuelve a mostrar el título.
    if ('gantt_name' in b) sets.push(`gantt_name = ${push(blankToNull(b.gantt_name))}`);
    if ('body_md' in b)    sets.push(`body_md = ${push(nullify(b.body_md))}`);
    if ('source_ref' in b) sets.push(`source_ref = ${push(nullify(b.source_ref))}`);
    if ('repo' in b)       sets.push(`repo = ${push(blankToNull(b.repo))}`);
    if ('pr_url' in b)     sets.push(`pr_url = ${push(blankToNull(b.pr_url))}`);

    // Mudanza de tablero. La CLAVE no se reescribe: 'WEB-31' se cita en
    // notas, en ramas y en PRs, y renombrarla rompería esas referencias. Lo que
    // sí se exige es que no arrastre catálogo ajeno al destino — en vez de
    // desasignar por su cuenta, se dice qué estorba y lo decide una persona.
    if ('tablero' in b && blankToNull(b.tablero)) {
      const destino = await resolveMacroId(client, b.tablero);
      if (destino !== prev.tablero_id) {
        const { rows: ls } = await client.query(
          'SELECT label_id FROM gantt.issue_labels WHERE issue_id = $1', [id]
        );
        await assertLabelScope(client, destino, ls.map((r) => r.label_id));
        const { rows: as } = await client.query(
          'SELECT person_id FROM gantt.assignments WHERE issue_id = $1', [id]
        );
        await assertPeopleScope(client, destino, as.map((r) => r.person_id));
        sets.push(`tablero_id = ${push(destino)}`);
      }
    }
    if ('start_date' in b) sets.push(`start_date = ${push(nullify(b.start_date))}`);
    if ('due_date' in b)   sets.push(`due_date = ${push(nullify(b.due_date))}`);
    if ('priority' in b && typeof b.priority === 'number') sets.push(`priority = ${push(b.priority)}`);
    if ('position' in b && typeof b.position === 'number') sets.push(`position = ${push(b.position)}`);
    if (checklist !== undefined) sets.push(`checklist = ${push(JSON.stringify(checklist))}::jsonb`);

    // blocked_reason se recalcula siempre que cambie el status o venga en el body.
    if ('status' in b || 'blocked_reason' in b) sets.push(`blocked_reason = ${push(reason)}`);

    if ('status' in b && b.status) {
      const p = push(b.status);
      sets.push(`status = ${p}`);
      // Dentro de un UPDATE, `status` (la columna) es todavía el valor viejo.
      sets.push(`done_date = CASE WHEN ${p} = 'done' AND status <> 'done' THEN CURRENT_DATE
                                  WHEN ${p} <> 'done' THEN NULL
                                  ELSE done_date END`);
    }
    sets.push('updated_at = now()');

    await client.query(
      `UPDATE gantt.issues SET ${sets.join(', ')} WHERE id = ${push(id)}`,
      params
    );

    if (b.labels !== undefined) await syncLabels(client, id, await resolveLabelIds(client, b.labels));
    if (b.responsable !== undefined || b.secundarios !== undefined) {
      const { rows: existing } = await client.query(
        `SELECT p.handle, a.role FROM gantt.assignments a
           JOIN gantt.people p ON p.id = a.person_id WHERE a.issue_id = $1`,
        [id]
      );
      const curResp = existing.find((r) => r.role === 'responsable')?.handle ?? null;
      const curSec  = existing.filter((r) => r.role === 'secundario').map((r) => r.handle);
      await syncAssignments(client, id, {
        responsable: b.responsable !== undefined ? nullify(b.responsable) : curResp,
        secundarios: readSecundarios(b) ?? curSec
      });
    }
    if (comment) await sysComment(client, id, comment);
    await recordHistory(client, id, before, await loadIssue(client, id), actorOf(req));
    return loadIssueDetail(client, id);
  });
  res.json(out);
}));

router.delete('/issues/:ref', asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    const id = await resolveIssueId(client, req.params.ref);
    const { rows } = await client.query(
      'UPDATE gantt.issues SET deleted_at = now(), updated_at = now() WHERE id = $1 RETURNING key',
      [id]
    );
    res.json({ ok: true, key: rows[0].key });
  } finally {
    client.release();
  }
}));

// ------------------------------------------------------------ checklist

router.put('/issues/:ref/checklist', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const checklist = normalizeChecklist(Array.isArray(b) ? b : b.checklist);
  if (checklist === undefined) throw badRequest('Validation failed', { checklist: 'is required' });
  const out = await withTx(async (client) => {
    const id = await resolveIssueId(client, req.params.ref);
    await client.query(
      'UPDATE gantt.issues SET checklist = $2::jsonb, updated_at = now() WHERE id = $1',
      [id, JSON.stringify(checklist)]
    );
    return loadIssue(client, id);
  });
  res.json(out);
}));

// Marcar/desmarcar un paso suelto — el atajo que usa `po check --done N`.
router.patch('/issues/:ref/checklist/:idx', asyncHandler(async (req, res) => {
  const b = req.body || {};
  if (typeof b.done !== 'boolean') throw badRequest('Validation failed', { done: 'must be a boolean' });
  const idx = Number(req.params.idx);
  if (!Number.isInteger(idx) || idx < 0) throw badRequest('Validation failed', { idx: 'must be a non-negative integer' });

  const out = await withTx(async (client) => {
    const id = await resolveIssueId(client, req.params.ref);
    const { rows } = await client.query('SELECT checklist FROM gantt.issues WHERE id = $1 FOR UPDATE', [id]);
    const list = rows[0].checklist;
    if (idx >= list.length) throw new HttpError(404, `El checklist solo tiene ${list.length} paso(s)`);
    list[idx] = { ...list[idx], done: b.done };
    await client.query(
      'UPDATE gantt.issues SET checklist = $2::jsonb, updated_at = now() WHERE id = $1',
      [id, JSON.stringify(list)]
    );
    return loadIssue(client, id);
  });
  res.json(out);
}));

// ------------------------------------------------------------ asignaciones

router.put('/issues/:ref/assignments', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const secundarios = readSecundarios(b) ?? [];
  const out = await withTx(async (client) => {
    const id = await resolveIssueId(client, req.params.ref);
    const before = await loadIssue(client, id);
    await syncAssignments(client, id, { responsable: nullify(b.responsable), secundarios });
    await client.query('UPDATE gantt.issues SET updated_at = now() WHERE id = $1', [id]);
    const after = await loadIssue(client, id);
    await recordHistory(client, id, before, after, actorOf(req));
    return after;
  });
  res.json(out);
}));

// ------------------------------------------------------------ etiquetas

router.put('/issues/:ref/labels', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const list = b.label_ids ?? b.labels;
  if (list === undefined) throw badRequest('Validation failed', { label_ids: 'is required' });
  const out = await withTx(async (client) => {
    const id = await resolveIssueId(client, req.params.ref);
    const before = await loadIssue(client, id);
    await syncLabels(client, id, await resolveLabelIds(client, list));
    await client.query('UPDATE gantt.issues SET updated_at = now() WHERE id = $1', [id]);
    const after = await loadIssue(client, id);
    await recordHistory(client, id, before, after, actorOf(req));
    return after;
  });
  res.json(out);
}));

// ------------------------------------------------------------ comentarios

router.get('/issues/:ref/comments', asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    const id = await resolveIssueId(client, req.params.ref);
    const { rows } = await client.query(
      `SELECT id, body_md, author, source_kind, source_ref, occurred_at, created_at
         FROM gantt.comments WHERE issue_id = $1 ORDER BY created_at, id`,
      [id]
    );
    res.json(rows);
  } finally {
    client.release();
  }
}));

router.post('/issues/:ref/comments', asyncHandler(async (req, res) => {
  const b = req.body || {};
  validate(b, {
    body_md:     { type: 'string', required: true },
    author:      { type: 'string' },
    source_kind: { type: 'enum', values: ENUMS.po_source_kind },
    source_ref:  { type: 'string' }
  });
  if (b.occurred_at !== undefined && b.occurred_at !== null && b.occurred_at !== '') {
    if (Number.isNaN(new Date(b.occurred_at).getTime())) {
      throw badRequest('Validation failed', { occurred_at: 'must be a valid timestamp' });
    }
  }
  const client = await pool.connect();
  try {
    const id = await resolveIssueId(client, req.params.ref);
    const { rows } = await client.query(
      `INSERT INTO gantt.comments (issue_id, body_md, author, source_kind, source_ref, occurred_at)
       VALUES ($1,$2,$3,COALESCE($4,'manual'),$5,$6)
       RETURNING id, body_md, author, source_kind, source_ref, occurred_at, created_at`,
      [id, b.body_md, nullify(b.author), nullify(b.source_kind),
       nullify(b.source_ref), nullify(b.occurred_at)]
    );
    res.status(201).json(rows[0]);
  } finally {
    client.release();
  }
}));

// ------------------------------------------------------------ dependencias

router.post('/issues/:ref/deps', asyncHandler(async (req, res) => {
  const b = req.body || {};
  if (!b.depends_on) throw badRequest('Validation failed', { depends_on: 'is required' });
  const out = await withTx(async (client) => {
    const id = await resolveIssueId(client, req.params.ref);
    const depId = await resolveIssueId(client, b.depends_on);
    if (id === depId) throw badRequest('Un issue no puede depender de sí mismo');
    await client.query(
      'INSERT INTO gantt.deps (issue_id, depends_on_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [id, depId]
    );
    return loadIssueDetail(client, id);
  });
  res.json(out);
}));

router.delete('/issues/:ref/deps/:depRef', asyncHandler(async (req, res) => {
  const out = await withTx(async (client) => {
    const id = await resolveIssueId(client, req.params.ref);
    const depId = await resolveIssueId(client, req.params.depRef);
    await client.query('DELETE FROM gantt.deps WHERE issue_id = $1 AND depends_on_id = $2', [id, depId]);
    return loadIssueDetail(client, id);
  });
  res.json(out);
}));

export { withTx, resolveIssueId, actorOf };
export default router;

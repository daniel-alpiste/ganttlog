// Tiny hand-rolled request-body validator. No deps.
//
// Each route describes the shape it expects via a small schema and calls
// `validate(body, schema)`. On failure it throws an `HttpError` (400) that the
// central error middleware renders as `{error: {message, details}}`.

/** Error carrying an HTTP status; thrown by validators and route guards. */
export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    if (details) this.details = details;
  }
}

/** Shortcut for a 400 with field-level details. */
export function badRequest(message, details) {
  return new HttpError(400, message, details);
}

// --- Enum vocabularies (mirror the DB CHECK constraints) ---
export const ENUMS = {
  // Espejo de los CHECK de sql/schema.sql. Las claves conservan el prefijo
  // po_ (nombre histórico del módulo) para no tocar routes/po.js.
  po_status: ['backlog', 'in_progress', 'blocked', 'in_review', 'done'],
  po_role: ['responsable', 'secundario'],
  po_source_kind: ['manual', 'transcripcion', 'chat', 'correo', 'ia', 'sistema']
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;            // YYYY-MM-DD
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/; // HH:MM or HH:MM:SS

// --- Primitive checkers. Each returns an error string or null. ---

function isMissing(v) {
  return v === undefined || v === null || v === '';
}

function checkString(v) {
  return typeof v === 'string' ? null : 'must be a string';
}

function checkBool(v) {
  return typeof v === 'boolean' ? null : 'must be a boolean';
}

function checkEnum(v, values) {
  return values.includes(v) ? null : `must be one of: ${values.join(', ')}`;
}

function checkDate(v) {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return 'must be a date (YYYY-MM-DD)';
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    return 'is not a valid calendar date';
  }
  return null;
}

function checkTime(v) {
  return (typeof v === 'string' && TIME_RE.test(v)) ? null : 'must be a time (HH:MM[:SS])';
}

function checkInt(v, { min, max } = {}) {
  if (typeof v !== 'number' || !Number.isInteger(v)) return 'must be an integer';
  if (min !== undefined && v < min) return `must be >= ${min}`;
  if (max !== undefined && v > max) return `must be <= ${max}`;
  return null;
}

function checkNumber(v, { min, max } = {}) {
  if (typeof v !== 'number' || Number.isNaN(v)) return 'must be a number';
  if (min !== undefined && v < min) return `must be >= ${min}`;
  if (max !== undefined && v > max) return `must be <= ${max}`;
  return null;
}

/**
 * Validate `body` against `schema`.
 *
 * schema = { field: { type, required?, values?, min?, max? } }
 * Supported types: string, bool, enum, date, time, int, number.
 *
 * - `required: true`  -> field must be present and non-empty.
 * - Absent optional fields are skipped (a route may treat them as null).
 * - Unknown/extra fields are ignored (routes only read whitelisted columns).
 *
 * Throws `badRequest` collecting every failing field. Returns nothing.
 */
export function validate(body, schema, { partial = false } = {}) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('Request body must be a JSON object');
  }
  const details = {};

  for (const [field, rule] of Object.entries(schema)) {
    const present = !isMissing(body[field]);
    const required = rule.required && !partial;

    if (!present) {
      if (required) details[field] = 'is required';
      continue;
    }

    const v = body[field];
    let err = null;
    switch (rule.type) {
      case 'string': err = checkString(v); break;
      case 'bool':   err = checkBool(v); break;
      case 'enum':   err = checkEnum(v, rule.values); break;
      case 'date':   err = checkDate(v); break;
      case 'time':   err = checkTime(v); break;
      case 'int':    err = checkInt(v, rule); break;
      case 'number': err = checkNumber(v, rule); break;
      default:       err = `unknown type ${rule.type}`;
    }
    if (err) details[field] = err;
  }

  if (Object.keys(details).length > 0) {
    throw badRequest('Validation failed', details);
  }
}

/** Wraps an async route handler so rejections flow to the error middleware. */
export function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

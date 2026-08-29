import pg from 'pg';
import 'dotenv/config';

const { Pool } = pg;

const SCHEMA = process.env.PG_SCHEMA || 'gantt';

// pg picks up PGHOST / PGPORT / PGUSER / PGPASSWORD / PGDATABASE from env
// automatically, but we pass them explicitly for clarity and override safety.
export const pool = new Pool({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT) || 5432,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  database: process.env.PGDATABASE,
  max: 10,
  idleTimeoutMillis: 30_000,
  // Resolve unqualified names against our schema first. Queries still qualify
  // with `gantt.` for safety; this is set at connection time via libpq
  // options to avoid racing an extra query on each new client.
  options: `-c search_path=${SCHEMA},public`
});

pool.on('error', (err) => {
  console.error('Unexpected idle pg client error', err);
});

/** Thin helper so routes don't import the pool directly. */
export function query(text, params) {
  return pool.query(text, params);
}

/** Returns true if the DB is reachable. */
export async function ping() {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

/**
 * Waits for the DB to accept connections (compose puede arrancar la app antes
 * de que Postgres esté listo aunque haya healthcheck — cinturón y tirantes).
 */
export async function waitForDb({ retries = 30, delayMs = 1000 } = {}) {
  for (let i = 0; i < retries; i++) {
    if (await ping()) return true;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

export { SCHEMA };

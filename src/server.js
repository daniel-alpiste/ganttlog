import express from 'express';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import 'dotenv/config';

import { ping, waitForDb, applySchema } from './db.js';
import { HttpError, asyncHandler } from './validate.js';
import po from './routes/po.js';
import mcp from './routes/mcp.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const APP_TITLE = process.env.APP_TITLE || 'Ganttlog';

// MCP (Streamable HTTP, sin estado, solo JSON): el tablero como herramientas
// para cualquier agente. Va ANTES de express.json(): trae su propio parser.
app.use('/mcp', mcp);

app.use(express.json());

// --- Static frontend ---
app.use(express.static(join(__dirname, '..', 'public')));

// --- Health ---
app.get('/api/health', asyncHandler(async (_req, res) => {
  const db = await ping();
  res.status(db ? 200 : 503).json({ ok: true, db });
}));

// --- Meta (título configurable vía APP_TITLE) ---
app.get('/api/meta', (_req, res) => {
  res.json({ title: APP_TITLE });
});

// --- API routes ---
app.use('/api/po', po);

// --- 404 for unknown API routes ---
app.use('/api', (_req, res) => res.status(404).json({ error: { message: 'Not found' } }));

// --- Central error handler -> always {error:{message, details?}} ---
app.use((err, _req, res, _next) => {
  // Malformed JSON from express.json() arrives as a SyntaxError with .status 400.
  const isBodyParse = err.type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in err);
  const status = err instanceof HttpError ? err.status
    : isBodyParse ? 400
    : err.status && Number.isInteger(err.status) ? err.status
    : 500;

  if (status >= 500) console.error(err);

  const body = {
    error: {
      message: status >= 500 ? 'Internal server error'
        : isBodyParse ? 'Malformed JSON body'
        : err.message || 'Request error'
    }
  };
  if (err.details) body.error.details = err.details;
  res.status(status).json(body);
});

const dbReady = await waitForDb();
if (!dbReady) {
  console.error('DB not reachable after retries — starting anyway (health will report db:false)');
} else {
  try {
    await applySchema();
  } catch (err) {
    // Sin schema la API no sirve de nada, pero se arranca igual para que
    // /api/health y los logs digan qué pasó en vez de un contenedor en bucle.
    console.error('applySchema failed:', err.message);
  }
}

app.listen(PORT, () => {
  console.log(`${APP_TITLE} listening on http://localhost:${PORT}`);
});

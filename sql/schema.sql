-- ============================================================================
-- gantt — schema de Ganttlog.
--
-- Idempotente: CREATE ... IF NOT EXISTS + seed ON CONFLICT DO NOTHING.
-- La app lo aplica sola en CADA arranque (src/db.js → applySchema), así que
-- actualizar la imagen migra la base sin pasos a mano. A mano también vale:
--   docker compose exec -T db psql -U gantt -d ganttlog < sql/schema.sql
--
-- Modelo: TABLEROS → ISSUES, y nada más. El tablero es la partición de primer
-- nivel (con su prefijo de clave y sus catálogos); dentro, el "tema" es el
-- issue; sus pasos internos viven en el checklist jsonb; las categorías
-- (frente, prioridad, quarter…) son etiquetas, no tablas.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS gantt;

-- ----------------------------------------------------------------- segmentos
-- Cómo se agrupa a la gente (equipo / stakeholders / rol organizativo). Es lo
-- que separa los combos de personas en la UI, y se administra desde la
-- pestaña de Configuración.
CREATE TABLE IF NOT EXISTS gantt.segments (
  id       serial PRIMARY KEY,
  key      text UNIQUE NOT NULL,
  name     text NOT NULL,
  color    text NOT NULL DEFAULT '#5b7cfa',
  position int NOT NULL DEFAULT 0
);

-- ------------------------------------------------------------------ personas
CREATE TABLE IF NOT EXISTS gantt.people (
  id         serial PRIMARY KEY,
  handle     text UNIQUE NOT NULL,          -- 'ana', 'bruno' — identificador corto
  name       text NOT NULL,
  email      text,
  team       text,                          -- LEGACY: lo mantiene el servidor como espejo
                                            -- de segments.key. La verdad es segment_id.
  role_title text,
  is_active  boolean NOT NULL DEFAULT true,
  notes      text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- El segmento va por FK (no por el texto de `team`) para que renombrarlo no
-- huerfane a nadie. ADD COLUMN IF NOT EXISTS mantiene el fichero idempotente
-- sobre instalaciones que ya existían.
ALTER TABLE gantt.people
  ADD COLUMN IF NOT EXISTS segment_id int REFERENCES gantt.segments(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS people_segment_idx ON gantt.people (segment_id);

-- -------------------------------------------------------------------- issues
-- La secuencia va antes de la tabla porque el DEFAULT de `key` la referencia.
-- Generar el key con nextval (y no con MAX+1) lo hace atómico y libre de carreras.
CREATE SEQUENCE IF NOT EXISTS gantt.issue_key_seq;

CREATE TABLE IF NOT EXISTS gantt.issues (
  id             bigserial PRIMARY KEY,
  key            text UNIQUE NOT NULL
                 DEFAULT ('PG-' || nextval('gantt.issue_key_seq')),
  title          text NOT NULL,
  gantt_name     text,                      -- nombre corto para la columna izquierda
                                            -- del Gantt; si es NULL se usa `title`
  body_md        text,
  status         text NOT NULL DEFAULT 'backlog'
                 CHECK (status IN ('backlog','in_progress','blocked','in_review','done')),
  blocked_reason text,
  priority       smallint NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
  start_date     date,
  due_date       date,
  done_date      date,                      -- lo deriva el servidor del cambio de status
  position       double precision NOT NULL DEFAULT 0,
                 -- float a propósito: reordenar = punto medio entre vecinos,
                 -- sin reescribir el resto de la columna
  checklist      jsonb NOT NULL DEFAULT '[]'::jsonb,
                 -- [{label:text, done:bool, start_date:date?, due_date:date?}]
  source_ref     text,                      -- 'reunión 2026-08-28', 'correo kickoff'…
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  deleted_at     timestamptz,               -- soft delete (nunca DROP/DELETE físico)
  -- El motivo de bloqueo se exige en la BASE, no solo en la UI: un bloqueo sin
  -- motivo escrito no sirve para el estatus.
  CONSTRAINT issues_blocked_needs_reason
    CHECK (status <> 'blocked' OR (blocked_reason IS NOT NULL AND btrim(blocked_reason) <> ''))
);

-- Para instalaciones anteriores a que existiera el nombre corto del Gantt.
ALTER TABLE gantt.issues ADD COLUMN IF NOT EXISTS gantt_name text;

CREATE INDEX IF NOT EXISTS issues_board_idx  ON gantt.issues (status, position) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS issues_due_idx    ON gantt.issues (due_date)         WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS issues_source_idx ON gantt.issues (source_ref)       WHERE deleted_at IS NULL;

-- --------------------------------------------------------------- asignaciones
-- Dos roles y nada más: un `responsable` (el principal, va grande en la tarjeta)
-- y N `secundario` (miembros relacionados, van en chiquito).
CREATE TABLE IF NOT EXISTS gantt.assignments (
  issue_id  bigint NOT NULL REFERENCES gantt.issues(id) ON DELETE CASCADE,
  person_id int    NOT NULL REFERENCES gantt.people(id) ON DELETE CASCADE,
  role      text   NOT NULL CHECK (role IN ('responsable','secundario')),
  PRIMARY KEY (issue_id, person_id)         -- una persona = un rol por issue
);
-- Como máximo un responsable por issue.
CREATE UNIQUE INDEX IF NOT EXISTS assignments_one_owner
  ON gantt.assignments (issue_id) WHERE role = 'responsable';
CREATE INDEX IF NOT EXISTS assignments_person_idx ON gantt.assignments (person_id);

-- ---------------------------------------------------------- etiquetas tipadas
-- El label_type es la CATEGORÍA. Es lo que permite elegir por qué criterio se
-- agrupa y se pinta el Gantt: por categoría, por prioridad, por quarter…
CREATE TABLE IF NOT EXISTS gantt.label_types (
  id       serial PRIMARY KEY,
  key      text UNIQUE NOT NULL,
  name     text NOT NULL,
  position int NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS gantt.labels (
  id       serial PRIMARY KEY,
  type_id  int NOT NULL REFERENCES gantt.label_types(id) ON DELETE CASCADE,
  key      text NOT NULL,
  name     text NOT NULL,
  color    text NOT NULL DEFAULT '#5b7cfa', -- hex; pinta el chip y la barra del Gantt
  position int NOT NULL DEFAULT 0,
  UNIQUE (type_id, key)
);

CREATE TABLE IF NOT EXISTS gantt.issue_labels (
  issue_id bigint REFERENCES gantt.issues(id) ON DELETE CASCADE,
  label_id int    REFERENCES gantt.labels(id) ON DELETE CASCADE,
  PRIMARY KEY (issue_id, label_id)
);
CREATE INDEX IF NOT EXISTS issue_labels_label_idx ON gantt.issue_labels (label_id);

-- UNA etiqueta por grupo, garantizado en la base.
-- Es una regla de negocio: un issue es de UN tipo de trabajo, de UNA prioridad,
-- de UN periodo. Sin esto, dos etiquetas del mismo grupo conviven y la UI enseña
-- solo la primera que encuentra (`.find()`), así que el cambio "parece" no
-- haberse guardado.
-- El type_id va denormalizado porque un UNIQUE no puede atravesar el JOIN a labels;
-- es estable (una etiqueta no cambia de grupo) y lo rellena siempre el servidor.
ALTER TABLE gantt.issue_labels
  ADD COLUMN IF NOT EXISTS type_id int REFERENCES gantt.label_types(id) ON DELETE CASCADE;
UPDATE gantt.issue_labels il
   SET type_id = l.type_id
  FROM gantt.labels l
 WHERE l.id = il.label_id AND il.type_id IS DISTINCT FROM l.type_id;
ALTER TABLE gantt.issue_labels ALTER COLUMN type_id SET NOT NULL;

-- Si esta línea falla al aplicar el fichero, hay datos que violan la regla. NO se
-- borran solos: míralos y decide cuál se queda.
--   SELECT i.key, lt.name, string_agg(l.name, ', ')
--     FROM gantt.issue_labels il
--     JOIN gantt.labels l       ON l.id  = il.label_id
--     JOIN gantt.label_types lt ON lt.id = l.type_id
--     JOIN gantt.issues i       ON i.id  = il.issue_id
--    GROUP BY i.key, lt.name HAVING count(*) > 1;
CREATE UNIQUE INDEX IF NOT EXISTS issue_labels_one_per_type
  ON gantt.issue_labels (issue_id, type_id);

-- --------------------------------------------------------------------- hitos
-- Líneas VERTICALES del Gantt: releases, demos y fechas clave que se van
-- incorporando mes a mes. NO son issues — no tienen estado, responsable ni
-- checklist; solo una fecha y un rótulo que cruzan el calendario de arriba a
-- abajo. Se administran desde la pestaña de Configuración.
CREATE TABLE IF NOT EXISTS gantt.milestones (
  id         serial PRIMARY KEY,
  date       date NOT NULL,
  label      text NOT NULL,                   -- '🚀 Demo release' — el emoji va aquí
  color      text NOT NULL DEFAULT '#e05a5a', -- hex; pinta la línea y el rótulo
  source_ref text,                            -- de qué reunión/documento salió
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz                      -- soft delete, como issues
);
CREATE INDEX IF NOT EXISTS milestones_date_idx
  ON gantt.milestones (date) WHERE deleted_at IS NULL;

-- ---------------------------------------------------------------- comentarios
-- Append-only. Es el corazón de la herramienta: el historial completo de cada
-- issue — qué se dijo, cuándo y de dónde salió — vive aquí y nunca se pisa.
CREATE TABLE IF NOT EXISTS gantt.comments (
  id          bigserial PRIMARY KEY,
  issue_id    bigint NOT NULL REFERENCES gantt.issues(id) ON DELETE CASCADE,
  body_md     text NOT NULL,
  author      text,                         -- texto libre: 'Ana Ejemplo'
  source_kind text NOT NULL DEFAULT 'manual'
              CHECK (source_kind IN ('manual','transcripcion','chat','correo','ia','sistema')),
  source_ref  text,                         -- puntero a la fuente + nº de entrada
  occurred_at timestamptz,                  -- cuándo se DIJO (≠ cuándo se registró)
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comments_issue_idx ON gantt.comments (issue_id, created_at);

-- ------------------------------------------------------ dependencias (flechas)
CREATE TABLE IF NOT EXISTS gantt.deps (
  issue_id      bigint REFERENCES gantt.issues(id) ON DELETE CASCADE,
  depends_on_id bigint REFERENCES gantt.issues(id) ON DELETE CASCADE,
  PRIMARY KEY (issue_id, depends_on_id),
  CHECK (issue_id <> depends_on_id)
);

-- ------------------------------------------------------------------ tableros
-- Partición de PRIMER nivel. No es una etiqueta: manda sobre el prefijo de la
-- clave de sus issues (WEB-1, OPS-1…), sobre qué catálogos se ven (segmentos,
-- categorías de etiqueta e hitos pueden ser de un tablero o globales) y sobre
-- el repo por defecto de sus issues.
CREATE TABLE IF NOT EXISTS gantt.tableros (
  id           serial PRIMARY KEY,
  key          text UNIQUE NOT NULL,          -- 'web' — viaja en ?tablero= y en el CLI
  name         text NOT NULL,
  emoji        text,                          -- va delante del nombre en la UI
  color        text NOT NULL DEFAULT '#5b7cfa',
  key_prefix   text NOT NULL,                 -- 'WEB' → WEB-1, WEB-2…
  next_seq     int  NOT NULL DEFAULT 1,       -- contador PROPIO del tablero
  default_repo text,                          -- 'owner/repo' por defecto de sus issues
  lamina_title text,                          -- rótulo del Gantt exportado (vacío = name)
  position     int NOT NULL DEFAULT 0,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now()
);
-- Dos tableros no pueden compartir prefijo: la clave tiene que decir de dónde es.
CREATE UNIQUE INDEX IF NOT EXISTS tableros_prefix_uniq ON gantt.tableros (upper(key_prefix));

-- Bandera de migraciones/seed de UNA sola vez (re-aplicar el fichero no las repite).
CREATE TABLE IF NOT EXISTS gantt.schema_flags (
  key        text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- Siempre existe al menos un tablero: el por defecto de las instalaciones
-- anteriores (que numeraban PG-N) y de una base nueva.
INSERT INTO gantt.tableros (key, name, emoji, color, key_prefix, position)
SELECT 'general', 'General', '📋', '#6ba8ff', 'PG', 0
 WHERE NOT EXISTS (SELECT 1 FROM gantt.tableros);

-- Tablero por defecto = el primero ACTIVO por posición (si no hay activos, el
-- primero a secas). Es donde cae un issue creado sin decir dónde.
CREATE OR REPLACE FUNCTION gantt.tablero_default() RETURNS int
LANGUAGE sql STABLE AS $$
  SELECT id FROM gantt.tableros ORDER BY is_active DESC, position, id LIMIT 1
$$;

-- Siguiente clave del tablero: prefijo + su contador. El UPDATE bloquea la fila
-- del tablero, así dos altas simultáneas no sacan el mismo número. Si la clave
-- ya existe (p. ej. se cambió un prefijo a uno usado antes) se salta.
CREATE OR REPLACE FUNCTION gantt.next_issue_key(t int) RETURNS text
LANGUAGE plpgsql VOLATILE AS $$
DECLARE k text;
BEGIN
  LOOP
    UPDATE gantt.tableros SET next_seq = next_seq + 1 WHERE id = t
    RETURNING key_prefix || '-' || (next_seq - 1) INTO k;
    IF k IS NULL THEN
      RAISE EXCEPTION 'tablero % no existe', t USING ERRCODE = '23503';
    END IF;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM gantt.issues WHERE upper(key) = upper(k));
  END LOOP;
  RETURN k;
END $$;

ALTER TABLE gantt.issues
  ADD COLUMN IF NOT EXISTS tablero_id int REFERENCES gantt.tableros(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS repo   text,      -- override del default_repo del tablero
  ADD COLUMN IF NOT EXISTS pr_url text;
UPDATE gantt.issues SET tablero_id = gantt.tablero_default() WHERE tablero_id IS NULL;
ALTER TABLE gantt.issues ALTER COLUMN tablero_id SET NOT NULL;
ALTER TABLE gantt.issues ALTER COLUMN tablero_id SET DEFAULT gantt.tablero_default();
-- La clave la pone siempre gantt.next_issue_key(): sin default global.
ALTER TABLE gantt.issues ALTER COLUMN key DROP DEFAULT;
CREATE INDEX IF NOT EXISTS issues_tablero_idx
  ON gantt.issues (tablero_id, status, position) WHERE deleted_at IS NULL;

-- El contador de cada tablero nunca queda por detrás de las claves que ya
-- emitió (instalaciones que numeraban con la secuencia global PG-N).
UPDATE gantt.tableros t
   SET next_seq = GREATEST(t.next_seq, x.mx + 1)
  FROM (SELECT tablero_id, max(substring(key from '[0-9]+$')::int) AS mx
          FROM gantt.issues WHERE key ~ '-[0-9]+$' GROUP BY tablero_id) x
 WHERE x.tablero_id = t.id;

-- Catálogos con ALCANCE: NULL = global (se ve en todos los tableros).
ALTER TABLE gantt.segments
  ADD COLUMN IF NOT EXISTS tablero_id int REFERENCES gantt.tableros(id) ON DELETE CASCADE;
ALTER TABLE gantt.label_types
  ADD COLUMN IF NOT EXISTS tablero_id int REFERENCES gantt.tableros(id) ON DELETE CASCADE;
ALTER TABLE gantt.milestones
  ADD COLUMN IF NOT EXISTS tablero_id int REFERENCES gantt.tableros(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS segments_tablero_idx    ON gantt.segments (tablero_id);
CREATE INDEX IF NOT EXISTS label_types_tablero_idx ON gantt.label_types (tablero_id);
CREATE INDEX IF NOT EXISTS milestones_tablero_idx  ON gantt.milestones (tablero_id);

-- --------------------------------------------------- historial por campo
-- Append-only: cada cambio de un campo del issue (estado, fechas, personas,
-- etiquetas, tablero…) con su antes y después. Junto a los comentarios forma
-- la «Actividad» del issue. La descripción solo deja constancia de que cambió.
CREATE TABLE IF NOT EXISTS gantt.issue_history (
  id          bigserial PRIMARY KEY,
  issue_id    bigint NOT NULL REFERENCES gantt.issues(id) ON DELETE CASCADE,
  field       text NOT NULL,
  from_value  text,
  to_value    text,
  actor       text NOT NULL DEFAULT 'web',   -- cabecera X-Actor: 'web', 'cli', 'mcp'…
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS issue_history_issue_idx ON gantt.issue_history (issue_id, created_at);

-- ============================================================================
-- SEED — demo neutral, SOLO CATÁLOGOS de ejemplo. Ningún issue: el tablero
-- nace vacío. Edita o borra todo esto desde la pestaña ⚙ Configuración.
--
-- Corre UNA vez (bandera 'seed-v1'): como la app re-aplica este fichero en cada
-- arranque, sin la bandera lo que borraste del ejemplo volvería a aparecer.
-- Las instalaciones que ya tenían datos cuentan como sembradas.
-- ============================================================================
INSERT INTO gantt.schema_flags (key)
SELECT 'seed-v1' WHERE EXISTS (SELECT 1 FROM gantt.people)
                     OR EXISTS (SELECT 1 FROM gantt.label_types)
ON CONFLICT (key) DO NOTHING;

DO $seed$
BEGIN
IF NOT EXISTS (SELECT 1 FROM gantt.schema_flags WHERE key = 'seed-v1') THEN

-- --------------------------------------------------------------- segmentos ---
INSERT INTO gantt.segments (key, name, color, position) VALUES
  ('equipo',       'Equipo',       '#6ba8ff', 0),
  ('stakeholders', 'Stakeholders', '#e9b04a', 1)
ON CONFLICT (key) DO NOTHING;

-- ---------------------------------------------------------------- personas ---
-- Personas ficticias de ejemplo. Reemplázalas por tu equipo real desde la UI.
INSERT INTO gantt.people (handle, name, email, team, role_title) VALUES
  ('ana',  'Ana Ejemplo',  NULL, 'equipo',       'Desarrolladora'),
  ('bruno', 'Bruno Ejemplo', NULL, 'equipo',      'Analista'),
  ('mar',  'Mar Ejemplo',  NULL, 'stakeholders', 'Sponsor')
ON CONFLICT (handle) DO NOTHING;

-- Enlaza cada persona con su segmento a partir del `team` que ya tenía. Solo
-- toca las que aún no lo tienen, así una reasignación hecha desde la UI no se
-- revierte si el fichero se vuelve a correr.
UPDATE gantt.people p
   SET segment_id = s.id
  FROM gantt.segments s
 WHERE p.segment_id IS NULL AND p.team = s.key;

-- ------------------------------------------------------------- label_types ---
-- `frente` agrupa issues DENTRO de un tablero (el área o equipo dueño): es la
-- categoría que el Gantt usa por defecto para agrupar y colorear.
INSERT INTO gantt.label_types (key, name, position) VALUES
  ('frente',    'Frente',    0),
  ('categoria', 'Categoría', 1),
  ('prioridad', 'Prioridad', 2),
  ('quarter',   'Quarter',   3)
ON CONFLICT (key) DO NOTHING;

-- `quarter` nace SIN etiquetas a propósito (regla de sistema vacío): cada
-- equipo crea las suyas con su propio formato ('26Q3', 'Q1-2027', sprints…).
INSERT INTO gantt.labels (type_id, key, name, color, position)
SELECT lt.id, v.key, v.name, v.color, v.position
  FROM gantt.label_types lt
  JOIN (VALUES
    ('frente', 'producto',   'Producto',   '#f08fb0', 0),
    ('frente', 'backend',    'Backend',    '#3fbfd0', 1),
    ('frente', 'operacion',  'Operación',  '#e9b04a', 2),

    ('categoria', 'analisis',   'Análisis',   '#6ba8ff', 0),
    ('categoria', 'desarrollo', 'Desarrollo', '#4fd58a', 1),
    ('categoria', 'gestion',    'Gestión',    '#b98cf0', 2),

    ('prioridad', 'alta',  'Alta',  '#e05a5a', 0),
    ('prioridad', 'media', 'Media', '#e9b04a', 1),
    ('prioridad', 'baja',  'Baja',  '#4fd58a', 2)
  ) AS v(type_key, key, name, color, position) ON v.type_key = lt.key
ON CONFLICT (type_id, key) DO NOTHING;

-- -------------------------------------------------------------------- hitos ---
-- Un hito de ejemplo para que el Gantt enseñe una línea vertical desde el
-- primer arranque. Bórralo desde Configuración cuando cargues los tuyos.
INSERT INTO gantt.milestones (date, label, color)
SELECT (date_trunc('month', now()) + interval '20 days')::date, '🚀 Demo release', '#e05a5a'
WHERE NOT EXISTS (SELECT 1 FROM gantt.milestones);

INSERT INTO gantt.schema_flags (key) VALUES ('seed-v1');
END IF;
END $seed$;

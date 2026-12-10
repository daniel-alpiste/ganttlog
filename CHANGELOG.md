# Changelog

## 2.0.0 — 2026-12-10

### Nuevo

- **Tableros**: partición de primer nivel con su propio prefijo y numeración
  (`WEB-1`, `OPS-1`), conmutador en la cabecera (uno, varios o todos), repo por
  defecto y rótulo propio de lámina. Segmentos, categorías de etiqueta e hitos
  pueden ser de un tablero o globales; el servidor rechaza mezclar catálogos de
  tableros distintos. Mudar un issue de tablero conserva su clave.
- **Frente** como categoría de etiqueta sembrada por defecto para agrupar dentro
  de un tablero.
- **Portal del issue**: modal o página propia (`#/po/issue/<KEY>`), propiedades
  editables en sitio, descripción Ver/Editar y **Actividad** = comentarios +
  **historial por campo** (`issue_history`, con actor `web` / `cli` / `mcp`).
- **Gantt editable arrastrando**: mover, estirar o dibujar barras, pasos del
  checklist e hitos; encaje a días, fantasma con fechas, autoscroll, Escape y
  Deshacer. Columna de nombres fija y filas que se pliegan al salir de la vista.
- **Export refinado**: lámina con ventana de tres meses y conteo de lo que quedó
  fuera, recorte de barras a la ventana, PNG nítido a ×3 y **Proyectar 16:9**.
- **MCP** Streamable HTTP en `/mcp` (contexto, búsqueda, issues, comentarios,
  checklist, catálogos).
- **CLI** `ganttlog` (Node sin dependencias) y **skill** de Claude Code en
  `skill/ganttlog/`.
- `GET /api/po/context` (snapshot en markdown) y `POST /api/po/ingest`
  (volcado idempotente de una reunión).

### Cambios

- La app aplica `sql/schema.sql` en cada arranque: actualizar la imagen migra la
  base. El seed de ejemplo corre una sola vez (`schema_flags`).
- La vista kanban se llama **Kanban** (antes «Tablero»).
- Las instalaciones 1.x conservan sus claves `PG-N` en el tablero «General».

## 1.0.0 — 2026-08-29

Primera versión pública: Kanban, Por persona, Gantt con export SVG/PNG,
etiquetas por categoría, personas y segmentos, hitos y comentarios append-only.

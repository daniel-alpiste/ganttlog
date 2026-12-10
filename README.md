# Ganttlog

Kanban + Gantt **local y autocontenido** para Product Owners y líderes de equipo.
La idea central: cada issue guarda su **historial completo** —comentarios
append-only (qué se dijo, cuándo y de dónde salió) y cada cambio de campo con su
antes y después— y con esos mismos issues armas un Gantt que **editas arrastrando**
y exportas como lámina lista para el status o para proyectar.

Sin cuentas, sin SaaS, sin telemetría: un `docker compose up` y todo corre en tu
máquina. Y como el tablero también es un **CLI** y un **MCP**, un agente (Claude
Code, Claude Desktop, Cursor…) puede leerlo, comentarlo y actualizarlo con las
mismas reglas que la web.

<!-- TODO: screenshot / GIF del tablero y del gantt -->

## Quickstart

```bash
git clone https://github.com/daniel-alpiste/ganttlog.git
cd ganttlog
docker compose up --build
```

Abre **http://localhost:8080** (solo accesible desde tu máquina; ver `APP_BIND`
en `.env.example` para abrirla a tu red). La base se crea y se migra sola en cada
arranque, con un ejemplo mínimo (un tablero «General», 3 personas ficticias,
categorías Frente/Categoría/Prioridad/Quarter y un hito demo) que puedes editar o
borrar desde **⚙ Configuración**.

**¿Vienes de la v1?** Basta con `git pull && docker compose up --build`: la app
aplica `sql/schema.sql` (idempotente) al arrancar. Tus issues `PG-N` quedan en el
tablero «General», que sigue numerando desde el último.

## Conceptos

- **Tablero** — la partición de primer nivel (un producto, un cliente, un área).
  Cada tablero tiene **su prefijo y su propia numeración**: `WEB-1`, `WEB-2`,
  `OPS-1`. La tira de arriba conmuta entre tableros (uno, varios combinados o
  todos). Segmentos, categorías de etiqueta e hitos pueden ser **de un tablero o
  globales**, y el servidor rechaza (400) pegarle a un issue una etiqueta o una
  persona de otro tablero. Mudar un issue de tablero **no cambia su clave**: ya
  puede estar citada en notas, ramas o PRs. Cada tablero puede tener un repo por
  defecto y un rótulo propio para la lámina exportada.
- **Frente** — agrupa issues *dentro* de un tablero (el área o equipo dueño). Es
  una categoría de etiqueta más, la que el Gantt usa por defecto para agrupar y
  colorear.
- **Issue** — la unidad de trabajo. Un solo nivel: sin épicas ni subtareas. Los
  pasos internos viven en su **checklist**, y los pasos con fechas se dibujan
  como sub-barras en el Gantt. Tiene título, descripción en Markdown, fechas,
  prioridad, repo y PR opcionales, y un nombre corto para la columna del Gantt.
- **Comentarios** — append-only, el corazón de la herramienta. Cada comentario
  registra autor, fuente (`manual`, `transcripcion`, `chat`, `correo`, `ia`,
  `sistema`) y cuándo ocurrió. Entrar y salir de `blocked` deja un comentario de
  sistema automático.
- **Historial** — cada cambio de campo (estado, fechas, personas, etiquetas,
  tablero…) queda con su antes, su después y quién lo hizo (`web`, `cli`,
  `mcp:<autor>`). Junto a los comentarios forma la **Actividad** del issue.
- **Etiquetas** — categorías configurables. **Una etiqueta por categoría**
  (garantizado en la base). La categoría elegida en «Agrupar por» agrupa y colorea
  el Gantt y filtra el tablero.
- **Personas y segmentos** — tu equipo y tus stakeholders. Cada issue tiene como
  máximo un **responsable** y N **secundarios**.
- **Hitos** — líneas verticales que cruzan el Gantt (releases, demos, cortes). No
  son issues: fecha, rótulo con emoji y color.

## Vistas

| Vista | Qué hace |
|---|---|
| **Kanban** | `backlog · in_progress · blocked · in_review · done` con drag & drop. Bloquear exige motivo (lo exige la base, no solo la UI). |
| **Por persona** | Acordeón por responsable; secundarios opcionales. |
| **Gantt** | Zoom día/semana/mes, sub-barras del checklist, dependencias, hitos. **Editable arrastrando** (ver abajo). La columna de nombres queda fija al desplazarte y las filas que salen de la vista se pliegan. |
| **Issue** | Modal de vistazo o **página propia** `#/po/issue/WEB-3` (recargable y compartible, ⧉ copia el enlace). Todas las propiedades se editan en sitio; descripción en Ver/Editar; checklist; dependencias; Actividad (comentarios + historial). |
| **⚙ Configuración** | Tableros, segmentos, personas, categorías de etiqueta e hitos. Borrados en dos pasos: si algo está en uso, la API responde 409 con el conteo y solo un segundo clic (forzar) elimina. |

### Gantt editable

- **Arrastra el cuerpo** de una barra para moverla, **sus bordes** para cambiar
  inicio o fin, y **dibuja** la barra en una fila sin fechas. Vale también para los
  pasos del checklist y para el rótulo de un **hito** (lo cambia de día).
- Encaja a días y enseña el fantasma («13-dic → 17-dic · 5 días»); autoscroll en
  los bordes; **Escape** cancela; **↶ Deshacer** revierte el último cambio.
- Con ratón arranca al mover 4 px (un clic sin mover abre el issue); con el dedo,
  manteniendo pulsado 300 ms.

### Exportar sin que la lámina se descuadre

- **SVG / PNG / Copiar** exportan la **lámina**, no toda la historia: mes
  anterior + actual + siguiente (o el rango `from`/`to` que tengas en la URL) y
  solo los issues cuya barra toca ese periodo. La cabecera dice lo que quedó fuera
  («3 abiertos que vencían antes, 2 que empiezan después, 24 sin fechas»): esconder
  vencidos sin decirlo mentiría en el status.
- Las barras se **recortan** a la ventana (una barra anterior ya no se pinta
  encima de la columna de nombres) y el rango deja solo 3 días de aire, contando
  los hitos.
- El PNG se dibuja a **×3** de verdad, con tope de lienzo: nítido en Safari y en
  un proyector.
- **Proyectar 16:9** reparte las filas en láminas 3840 px (−2 / +8 semanas
  alrededor de hoy, letra ×1.3, paleta clara fija, cabecera de grupo repetida).
- Cabecera y leyendas van **dentro** de la imagen: lo que se ve es lo que se
  exporta.

## Para agentes: CLI, MCP y skill

Todo pasa por la misma API (`/api/po/*`), así que valen las mismas reglas
(alcance por tablero, motivo de bloqueo obligatorio, una etiqueta por categoría).

### CLI

Node puro, sin dependencias:

```bash
ln -sf "$PWD/bin/ganttlog.mjs" ~/.local/bin/ganttlog     # o: npm link
ganttlog boards
ganttlog ctx -b web                  # snapshot en markdown para meter en un prompt
ganttlog new "Migrar login" -b web --resp ana -l frente:backend --due 2026-12-20
ganttlog mv WEB-3 blocked --reason "falta el dominio"
ganttlog comment WEB-3 "Acordado con legal" -a Ana -k chat
ganttlog ingest reunion.json         # volcado idempotente de una reunión
```

`-j` da JSON. `GANTTLOG_API` apunta a otro host (por defecto
`http://localhost:8080`). `ganttlog --help` lista todo.

### MCP

El servidor publica un MCP **Streamable HTTP** (sin estado, solo JSON) en `/mcp`:

```bash
claude mcp add --transport http ganttlog http://localhost:8080/mcp
```

| Herramienta | Qué hace |
|---|---|
| `context` | Snapshot en markdown: abiertos por estado, bloqueos, pasos pendientes, dependencias, carga por persona. La mejor primera llamada. |
| `search_issues` / `get_issue` | Buscar (texto, estado, tablero, persona, etiquetas) y leer un issue entero con su hilo. |
| `list_boards` / `list_labels` / `list_people` | Catálogos. |
| `create_issue` / `update_issue` / `move_issue` | Crear, editar (incluye mudar de tablero) y cambiar de estado (`blocked` exige motivo). |
| `comment` | Comentar en el hilo (se guarda como `source_kind='ia'` con tu autor). |
| `checklist_add` / `checklist_set` | Añadir pasos y marcarlos. |

### Skill

`skill/ganttlog/` es una skill de Claude Code (protocolo de lectura/escritura,
formato de ingesta y el CLI dentro). Instálala copiando la carpeta y resolviendo
el enlace del CLI:

```bash
cp -rL skill/ganttlog ~/.claude/skills/
```

### API REST

| Ruta | Qué |
|---|---|
| `GET /api/po/board` · `GET /api/po/timeline` | Payload del Kanban / del Gantt (filtros: `tablero`, `label`, `person`, `q`, `status`, `from`, `to`). |
| `GET /api/po/context?format=md\|json` | Snapshot para agentes. |
| `POST /api/po/ingest` | Volcado en bloque, **idempotente por `(source_ref, title)`**; solo pisa los campos enviados. |
| `/api/po/issues[/:ref]` | CRUD; `:ref` es la clave (`WEB-3`) o el id. Subrutas `checklist`, `assignments`, `labels`, `comments`, `deps`. |
| `/api/po/tableros` · `segments` · `people` · `label-types` · `labels` · `milestones` | Catálogos. |

La cabecera `X-Actor` firma los cambios en el historial.

## Configuración

Todo tiene default — `.env` es opcional (`cp .env.example .env` para cambiar):

| Variable | Default | Qué es |
|---|---|---|
| `APP_PORT` | `8080` | Puerto publicado en tu máquina |
| `APP_BIND` | `127.0.0.1` | Interfaz publicada (`0.0.0.0` = abierta a tu red; **la app no tiene auth**, tampoco el MCP) |
| `APP_TITLE` | `Ganttlog` | Título de la app y de la lámina exportada |
| `POSTGRES_USER/PASSWORD/DB` | `gantt`/`gantt`/`ganttlog` | Postgres interno (no expuesto fuera de Docker) |
| `TZ` | `UTC` | Zona horaria del backend (línea de «hoy» del Gantt) |

- Datos en el volumen `pgdata`. Backup:
  `docker compose exec db pg_dump -U gantt ganttlog > backup.sql`.
  Reset total: `docker compose down -v && docker compose up`.
- Tests: `npm test` (protocolo y herramientas del MCP, sin base).

## Stack

Node 22 + Express + Postgres 16. Frontend vanilla (sin build step, sin
framework): el Gantt es SVG dibujado a mano. Tema día/noche.

---

## English quickstart

Local, self-contained Kanban + Gantt for POs. Work is split into **boards**, each
with its own key prefix and numbering (`WEB-1`, `OPS-1`). Issues keep their full
history as **append-only comments plus a per-field change log**, and those same
issues become a Gantt you **edit by dragging** (bars, edges, checklist steps,
milestones, with undo) and export as SVG/PNG or 16:9 projector slides with
in-image legends. A zero-dependency **CLI**, a **Streamable HTTP MCP server** at
`/mcp` and a **Claude Code skill** let agents read, comment and update the board
under the same rules as the UI.

```bash
git clone https://github.com/daniel-alpiste/ganttlog.git && cd ganttlog && docker compose up --build
# open http://localhost:8080  (UI is in Spanish)
claude mcp add --transport http ganttlog http://localhost:8080/mcp
```

Everything runs locally via Docker Compose (app + its own Postgres). No
accounts, no telemetry. MIT licensed.

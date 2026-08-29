# Ganttlog

Kanban + Gantt **local y autocontenido** para Product Owners y líderes de equipo.
La idea central: cada issue guarda su **historial completo en comentarios
append-only** (qué se dijo, cuándo y de dónde salió — nunca se pisa nada), y con
esos mismos issues armas tu Gantt en segundos y lo exportas como lámina SVG/PNG
lista para compartir.

Sin cuentas, sin SaaS, sin telemetría: un `docker compose up` y todo corre en tu
máquina.

<!-- TODO: screenshot / GIF del tablero y del gantt -->

## Quickstart

```bash
git clone https://github.com/daniel-alpiste/ganttlog.git
cd ganttlog
docker compose up --build
```

Abre **http://localhost:8080** (solo accesible desde tu máquina; ver `APP_BIND` en `.env.example` para abrirla a tu red). Listo — la base de datos se crea sola en el
primer arranque, con un seed de ejemplo (2 segmentos, 3 personas ficticias,
etiquetas de categoría/prioridad y un hito demo) que puedes editar o borrar
desde **⚙ Configuración**.

## Conceptos

- **Issue** — la unidad de trabajo. Un solo nivel: sin épicas ni subtareas. Los
  pasos internos viven en su **checklist**, y los pasos con fechas se dibujan
  como sub-barras en el Gantt. Tiene título, descripción en Markdown, fechas
  inicio/fin (se eligen como rango en un calendario propio), prioridad y un
  nombre corto opcional para la columna izquierda del Gantt.
- **Comentarios** — append-only, el corazón de la herramienta. Cada comentario
  registra autor, fuente (`manual`, `transcripcion`, `chat`, `correo`, `ia`,
  `sistema`) y cuándo ocurrió. Entrar y salir de `blocked` deja un comentario
  de sistema automático, así el historial de bloqueos se lee en el hilo.
- **Etiquetas** — categorías configurables (el seed trae Categoría, Prioridad y
  Quarter; crea las tuyas). Cada issue lleva **una etiqueta por categoría**
  (garantizado en la base), y la categoría elegida en «Agrupar por» es la que
  agrupa y colorea el Gantt y filtra el tablero.
- **Personas y segmentos** — tu equipo y tus stakeholders, agrupados en
  segmentos. Cada issue tiene como máximo un **responsable** y N
  **secundarios**. La vista *Por persona* muestra por defecto solo lo que cada
  uno responde (los secundarios se activan con un checkbox).
- **Hitos** — líneas verticales que cruzan el Gantt (releases, demos, fechas
  clave). No son issues: solo fecha, rótulo (con emoji) y color.

## Vistas

| Vista | Qué hace |
|---|---|
| **Tablero** | Kanban `backlog · in_progress · blocked · in_review · done` con drag & drop. Bloquear exige motivo (lo exige la base, no solo la UI). |
| **Por persona** | Acordeón por responsable; secundarios opcionales. |
| **Gantt** | Zoom día/semana/mes, navegación ‹ hoy ›, sub-barras del checklist, dependencias, hitos. **Export SVG / PNG / portapapeles** con cabecera y leyendas dentro de la imagen: lo que se ve es lo que se exporta. |
| **⚙ Configuración** | CRUD de segmentos, personas, categorías de etiqueta y hitos. Borrados en dos pasos: si algo está en uso, la API responde 409 con el conteo afectado y solo un segundo clic (forzar) elimina. |

El modal de issue abre en **lectura** (Markdown renderizado, checklist y el hilo
de comentarios); marcar un paso y comentar no exigen entrar a edición.

## Configuración

Todo tiene default — `.env` es opcional (`cp .env.example .env` para cambiar):

| Variable | Default | Qué es |
|---|---|---|
| `APP_PORT` | `8080` | Puerto publicado en tu máquina |
| `APP_BIND` | `127.0.0.1` | Interfaz publicada (`0.0.0.0` = abierta a tu red; la app no tiene auth) |
| `APP_TITLE` | `Ganttlog` | Título de la app y del SVG exportado |
| `POSTGRES_USER/PASSWORD/DB` | `gantt`/`gantt`/`ganttlog` | Postgres interno (no expuesto fuera de Docker) |
| `TZ` | `UTC` | Zona horaria del backend (línea de «hoy» del Gantt) |

- El schema se aplica solo en el **primer** arranque del volumen. Reset total:
  `docker compose down -v && docker compose up`.
- La API REST vive en `/api/po/*` (issues, comentarios, etiquetas, personas,
  hitos, timeline). Todo lo que hace la UI se puede hacer por `curl` — útil
  para integraciones o agentes.
- Los datos persisten en el volumen `pgdata`. Backup rápido:
  `docker compose exec db pg_dump -U gantt ganttlog > backup.sql`.

## Stack

Node 22 + Express + Postgres 16. Frontend vanilla (sin build step, sin
framework): el Gantt es SVG dibujado a mano. Tema día/noche.

---

## English quickstart

Local, self-contained Kanban + Gantt for POs. Issues keep their full history as
**append-only comments**, and those same issues become an exportable Gantt
(SVG/PNG with in-image legends). Configurable label categories drive grouping,
coloring and filtering; people/segments, one responsible + N secondary
assignees per issue, and vertical milestone lines complete the picture.

```bash
git clone https://github.com/daniel-alpiste/ganttlog.git && cd ganttlog && docker compose up --build
# open http://localhost:8080  (UI is in Spanish)
```

Everything runs locally via Docker Compose (app + its own Postgres). No
accounts, no telemetry. MIT licensed.

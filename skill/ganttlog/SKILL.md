---
name: ganttlog
description: Leer y escribir un tablero de Ganttlog (Kanban + Gantt local) desde la terminal o un agente — tableros con su propio prefijo de clave (WEB-12, OPS-3), issues con checklist, personas, etiquetas por categoría (frente, prioridad…), hitos y un hilo de comentarios append-only. Úsala cuando pregunten por el estado del trabajo ("¿qué está bloqueado?", "¿en qué está Ana?", "dame el contexto del tablero"), cuando haya que registrar lo que salió de una reunión o transcripción, o cuando haya que crear, mover, comentar o reprogramar issues.
---

# Ganttlog

Kanban + Gantt local. Se opera con el CLI `ganttlog` (Node puro, sin dependencias,
viaja junto a este fichero como `ganttlog.mjs`) o con el MCP del propio servidor
(`/mcp`). Las dos vías llaman a la misma API REST (`/api/po`), así que valen las
mismas reglas.

## Modelo mental

**Tableros → issues.** Nada más.

- **Tablero** = la partición de primer nivel (un producto, un cliente, un área). Cada
  uno tiene **su prefijo y su propia numeración**: `WEB-1`, `WEB-2`, `OPS-1`.
  `ganttlog boards` los lista. Sin `-b` se ve TODO; `-b web` (repetible, o con comas)
  acota. **Al crear, sin `-b` el issue cae en el tablero por defecto** (el primero
  activo): si hay varios, di siempre cuál.
- **Mudar un issue de tablero NO reescribe su clave**: un `WEB-31` puede estar hoy en
  `ops`. Fíate del campo `tablero`, no del prefijo.
- **Frente** (y prioridad, quarter, categoría…) son **etiquetas** `tipo:key`, no
  jerarquía: el frente agrupa issues DENTRO de un tablero. **Una sola por tipo**:
  mandar `["frente:backend","frente:producto"]` devuelve 400. Para cambiarla, manda la
  nueva.
- **Los catálogos tienen alcance**: un segmento, una categoría de etiqueta o un hito
  pueden ser de un tablero o globales. Pegarle a un issue una etiqueta o una persona de
  OTRO tablero devuelve **400** — es la regla, no un fallo tuyo.
- **Un solo nivel de issue**: sin épicas ni subtareas. Los pasos internos van en el
  `checklist` (con fechas opcionales, que el Gantt dibuja como sub-barras).
  `gantt_name` (`--gantt`) es un nombre corto para la columna del Gantt.
- **Dos roles**: un `responsable` (como máximo) y N `secundarios`.
- **Los comentarios son el corazón**: append-only, con autor, fuente y cuándo se dijo.
- **Hitos**: líneas verticales del Gantt (releases, demos). No son issues; se
  administran en ⚙ Configuración.

Estados: `backlog` · `in_progress` · `blocked` · `in_review` · `done`.

## Comandos

```bash
ganttlog boards [-j]
ganttlog ls [-s estado] [-l tipo:key]... [-p handle] [--q texto] [-b tablero]... [-j]
ganttlog show WEB-3 [-j]
ganttlog new "Título" [-b tablero] [--resp handle] [--sec h1,h2] [--due YYYY-MM-DD] [--start …]
                      [-l tipo:key]... [-s estado] [--body -] [--gantt "nombre corto"] [--repo owner/repo]
ganttlog edit WEB-3 [--title …] [--gantt …] [--due …] [--start …] [--priority 1-5] [--body -]
                    [--resp …] [--sec …] [-b tablero] [--repo owner/repo] [--pr https://…]
ganttlog mv WEB-3 blocked --reason "qué lo bloquea"
ganttlog check WEB-3 [--list] [--add "Nuevo paso"] [--done N] [--undone N]
ganttlog comment WEB-3 "texto" [-a Autor] [-k transcripcion] [--src "reunión 12-dic"] [--at ISO]
ganttlog label WEB-3 frente:backend prioridad:alta      # reemplaza el set completo
ganttlog who ana [-j]
ganttlog ctx [-j] [-b tablero]... [-p handle] [-l tipo:key]... [--comments N]
ganttlog ingest reunion.json                              # o `-` para stdin
ganttlog people [--all] [-j]
ganttlog segments [-b tablero] [-j]
ganttlog labels [-j]
```

`-j` da JSON crudo para parsear. El exit code es ≠0 si la API falla.

## Protocolo de lectura

1. **Empieza por `ganttlog ctx`**: snapshot en markdown pensado para un prompt
   (abiertos por estado, bloqueos con motivo, qué falta de cada checklist,
   dependencias, últimos comentarios y carga por persona).
2. **Nunca inventes una clave.** Si no sale en `ctx` o en `ls`, no existe.
3. "¿En qué está X?" → `ganttlog who <handle>`. Los handles salen de `ganttlog people`.

## Protocolo de escritura

- **Crear** issues y comentarios: permitido.
- **Modificar** un issue existente (`edit`, `mv`, `label`, `check --done`): solo con
  autorización explícita del usuario.
- **`mv … blocked` exige `--reason`** (es un CHECK de la base). Entrar y salir de
  `blocked` deja un comentario de sistema en el hilo.
- No hay borrado desde el CLI, a propósito.
- **Los catálogos (tableros, segmentos, personas, categorías, hitos) se administran en
  ⚙ Configuración** de la web. Si falta una etiqueta, dilo; no la inventes en un
  `ingest` (una etiqueta desconocida hace fallar la ingesta entera con 400).
- Todo cambio queda en el **historial** del issue con su actor (`cli`, `mcp`, `web`).

## Reunión → tablero (ingesta)

1. `ganttlog ctx` para saber qué existe y no duplicar.
2. Redacta el JSON de ingesta (abajo). Títulos cortos y accionables; cuerpo conciso
   (decisiones > riesgos > alcance); cada comentario con `ref` a la parte exacta de la
   fuente.
3. **Enséñaselo al usuario y espera su OK.**
4. `ganttlog ingest fichero.json` y resume qué se creó y qué se actualizó.

```jsonc
{
  "source_ref":  "Reunión de producto 2026-12-10",
  "source_kind": "transcripcion",          // manual | transcripcion | chat | correo | ia
  "occurred_at": "2026-12-10T10:00:00-05:00",
  "tablero": "web",                        // por defecto para todos los items
  "items": [
    {
      "title": "Migrar el login a OAuth",
      "gantt_name": "Login OAuth",
      "body_md": "Contexto…",
      "status": "backlog",
      "start_date": "2026-12-12", "due_date": "2026-12-20",
      "responsable": "ana", "secundarios": ["bruno"],
      "labels": ["frente:backend", "prioridad:alta"],
      "checklist": [{ "label": "Elegir proveedor" }, { "label": "Probar en staging", "due_date": "2026-12-18" }],
      "comments": [{ "author": "Mar Ejemplo", "body_md": "…", "ref": "min 12-15" }]
    }
  ]
}
```

**Idempotente por `(source_ref, title)`**: re-correrlo actualiza en vez de duplicar, y
los comentarios se deduplican por cuerpo + fuente. Solo pisa los campos que mandes, y
no muda de tablero un issue que ya existe.

## Cómo invocar

```bash
ganttlog ls                                   # si está en el PATH (npm link / symlink)
node ~/.claude/skills/ganttlog/ganttlog.mjs ls   # el que viaja con la skill
```

`GANTTLOG_API` apunta al servidor (por defecto `http://localhost:8080`). Si responde
*"No se pudo hablar con la API"*, levántalo con `docker compose up -d` en el repo.
**Nunca vayas a Postgres directo**: la API es la única que escribe.

### MCP (alternativa al CLI)

El servidor expone un MCP Streamable HTTP en `http://localhost:8080/mcp`:

```bash
claude mcp add --transport http ganttlog http://localhost:8080/mcp
```

Herramientas: `context`, `search_issues`, `get_issue`, `list_boards`, `list_labels`,
`list_people`, `create_issue`, `update_issue`, `move_issue`, `comment`,
`checklist_add`, `checklist_set`. Los comentarios del MCP se guardan con
`source_kind='ia'`.

### Enlaces a la UI

Los filtros viven en el hash, así que puedes dar enlaces directos:
`http://localhost:8080/#/po?tablero=web&label=prioridad:alta` · issue:
`#/po/issue/WEB-3` · Gantt: `#/po/timeline?tablero=web`.

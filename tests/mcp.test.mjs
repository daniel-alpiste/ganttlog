// MCP de Ganttlog (src/routes/mcp.js): protocolo y herramientas con una API
// FALSA inyectada. No levanta servidores ni toca la base.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleRpc, TOOLS } from '../src/routes/mcp.js';

function fakeApi(responses = {}) {
  const calls = [];
  const api = async (method, path, body, actor) => {
    calls.push({ method, path, body, actor });
    const r = responses[`${method} ${path.split('?')[0]}`];
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r(body, path) : r;
  };
  return { api, calls };
}
const call = (name, args, api) => handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, api);

test('initialize negocia la versión y anuncia tools', async () => {
  const r = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(r.result.protocolVersion, '2025-03-26');
  assert.equal(r.result.serverInfo.name, 'ganttlog');
  assert.ok(r.result.capabilities.tools);
  const r2 = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
  assert.equal(r2.result.protocolVersion, '2025-06-18');
});

test('las notificaciones no tienen respuesta y lo desconocido da error JSON-RPC', async () => {
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 3, method: 'nope' })).error.code, -32601);
  assert.equal((await handleRpc({ foo: 1 })).error.code, -32600);
});

test('tools/list: solo lectura marcadas, nombres válidos y nada de agentes', async () => {
  const r = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const byName = Object.fromEntries(r.result.tools.map((t) => [t.name, t]));
  assert.equal(r.result.tools.length, TOOLS.length);
  assert.equal(byName.context.annotations.readOnlyHint, true);
  assert.equal(byName.comment.annotations.readOnlyHint, false);
  for (const t of r.result.tools) assert.match(t.name, /^[a-z_]+$/);
  assert.deepEqual(Object.keys(byName).sort(), ['checklist_add', 'checklist_set', 'comment', 'context',
    'create_issue', 'get_issue', 'list_boards', 'list_labels', 'list_people', 'move_issue', 'search_issues',
    'update_issue']);
});

test('context pide markdown con los tableros repetidos', async () => {
  const { api, calls } = fakeApi({ 'GET /context': '# Contexto' });
  const r = await call('context', { boards: ['web', 'ops'] }, api);
  assert.equal(r.result.content[0].text, '# Contexto');
  assert.equal(calls[0].path, '/context?format=md&tablero=web&tablero=ops');
});

test('move_issue a blocked sin motivo no llama a la API', async () => {
  const { api, calls } = fakeApi();
  const r = await call('move_issue', { ref: 'WEB-1', status: 'blocked' }, api);
  assert.equal(r.result.isError, true);
  assert.equal(calls.length, 0);
});

test('move_issue manda el motivo y el autor como actor del historial', async () => {
  const { api, calls } = fakeApi({ 'PATCH /issues/WEB-1': { key: 'WEB-1', status: 'blocked' } });
  await call('move_issue', { ref: 'WEB-1', status: 'blocked', reason: 'falta acceso', author: 'claude' }, api);
  assert.deepEqual(calls[0].body, { status: 'blocked', blocked_reason: 'falta acceso' });
  assert.equal(calls[0].actor, 'mcp:claude');
});

test('comment siempre se guarda como source_kind=ia', async () => {
  const { api, calls } = fakeApi({ 'POST /issues/OPS-9/comments': { id: 1 } });
  await call('comment', { ref: 'OPS-9', body_md: 'hola', author: 'claude', source_kind: 'manual' }, api);
  assert.deepEqual(calls[0].body, { body_md: 'hola', author: 'claude', source_kind: 'ia', source_ref: null });
});

test('checklist_add añade al final sin tocar lo que había', async () => {
  const { api, calls } = fakeApi({
    'GET /issues/WEB-2': { key: 'WEB-2', checklist: [{ label: 'viejo', done: true }] },
    'PUT /issues/WEB-2/checklist': (b) => ({ key: 'WEB-2', steps_done: 1, steps_total: b.checklist.length }),
  });
  const r = await call('checklist_add', { ref: 'WEB-2', steps: [{ label: 'nuevo' }] }, api);
  assert.deepEqual(calls[1].body.checklist, [{ label: 'viejo', done: true }, { label: 'nuevo', done: false }]);
  assert.match(r.result.content[0].text, /"steps_total": 2/);
});

test('create_issue manda el tablero y devuelve la ficha corta', async () => {
  const { api, calls } = fakeApi({ 'POST /issues': { key: 'OPS-1', title: 'x', status: 'backlog', body_md: 'largo',
    assignees: [{ handle: 'ana', role: 'responsable' }], labels: [{ type_key: 'frente', key: 'backend' }] } });
  const r = await call('create_issue', { title: 'x', board: 'ops' }, api);
  assert.equal(calls[0].body.tablero, 'ops');
  assert.deepEqual(JSON.parse(r.result.content[0].text),
    { key: 'OPS-1', title: 'x', status: 'backlog', people: ['ana'], labels: ['frente:backend'] });
});

test('create_issue sin tablero deja que el servidor elija el por defecto', async () => {
  const { api, calls } = fakeApi({ 'POST /issues': { key: 'PG-1', title: 'x' } });
  await call('create_issue', { title: 'x' }, api);
  assert.equal('tablero' in calls[0].body, false);
});

test('update_issue mueve de tablero y no manda campos ausentes', async () => {
  const { api, calls } = fakeApi({ 'PATCH /issues/WEB-3': { key: 'WEB-3' } });
  await call('update_issue', { ref: 'WEB-3', board: 'ops', due_date: '' }, api);
  assert.deepEqual(calls[0].body, { due_date: null, tablero: 'ops' });
  assert.equal(calls[0].actor, 'mcp');
});

test('un 4xx de la API vuelve como isError legible, no como excepción', async () => {
  const { api } = fakeApi({ 'PATCH /issues/WEB-404': new Error('404 Issue not found') });
  const r = await call('update_issue', { ref: 'WEB-404', title: 'y' }, api);
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /404/);
});

const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { activate } = require('../main.cjs');

async function terminal(test) {
  const dataDirectory = mkdtempSync(join(tmpdir(), 'wangcai-terminal-lifecycle-'));
  const handlers = new Map();
  const sessions = new Map();
  let connections = 0;
  let nextId = 0;
  const node = {
    pty: {
      create: async (_size, { cwd }) => {
        const id = String(++nextId);
        sessions.set(id, cwd);
        return { id };
      },
      list: async () => [...sessions.keys()].map((id) => ({ id, exit_code: null })),
      cwd: async (id) => sessions.get(id),
      close: async (id) => { sessions.delete(id); },
    },
    subprocess: { exec: async () => ({ code: 0, stdout: Buffer.from('/home') }) },
    disconnect() {},
  };
  const stop = await activate({
    host: { dataDirectory },
    connect: async () => { connections++; return node; },
    request: async (_alias, _method, { workspaceId }) => `/work/${workspaceId}`,
    ui: { handle: (method, handler) => { handlers.set(method, handler); return () => handlers.delete(method); } },
  });
  test.after(async () => { await stop(); rmSync(dataDirectory, { recursive: true, force: true }); });
  return {
    stop,
    call: (method, args) => handlers.get(method)(args),
    active: (workspaceId) => ({ workspaceId, machine: { id: 'local' }, name: workspaceId }),
    stored: () => JSON.parse(readFileSync(join(dataDirectory, 'sessions.json'), 'utf8')),
    connections: () => connections,
    sessions,
    node,
  };
}

function delayCreate(node) {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const create = node.pty.create;
  node.pty.create = async (...args) => {
    entered.resolve();
    await resume.promise;
    return create(...args);
  };
  return { entered, resume };
}

test('concurrent requests to open the same tab share its first shell', async (test) => {
  const app = await terminal(test);
  const workspace = app.active('first');
  const [first, second] = await Promise.all([app.call('open', workspace), app.call('open', workspace)]);
  assert.deepEqual(first, second);
  assert.deepEqual(first.sessions.map((session) => session.title), ['t1']);
  assert.equal(app.sessions.size, 1);
});

test('unloading while a replacement starts leaves no unclaimed shell or late session write', { timeout: 10000 }, async (test) => {
  const app = await terminal(test);
  const view = await app.call('open', app.active('first'));
  app.sessions.delete(view.sessions[0].sessionId);
  const original = app.stored();
  const { entered, resume } = delayCreate(app.node);
  const restore = app.call('describe', 'first');
  await entered.promise;
  const stopped = app.stop();
  resume.resolve();
  await Promise.all([assert.rejects(restore, { name: 'AbortError' }), stopped]);
  assert.deepEqual(app.stored(), original);
  assert.equal(app.sessions.size, 0);
});

test('tabs on the same machine share the connection and close only their own shells', async (test) => {
  const app = await terminal(test);
  const [first, second] = await Promise.all([app.call('open', app.active('first')), app.call('open', app.active('second'))]);
  const firstId = first.sessions[0].sessionId;
  const secondId = second.sessions[0].sessionId;
  await app.call('kill', { workspaceId: 'first', sessionId: secondId });
  assert.deepEqual([...app.sessions.keys()], [firstId, secondId]);
  assert.equal(app.connections(), 1);
  await app.call('close', 'first');
  assert.deepEqual([...app.sessions.keys()], [secondId]);
});

test('closing a tab during recovery also closes its replacement shell', { timeout: 10000 }, async (test) => {
  const app = await terminal(test);
  const first = await app.call('open', app.active('first'));
  app.sessions.delete(first.sessions[0].sessionId);
  const { entered, resume } = delayCreate(app.node);
  const restored = app.call('describe', 'first');
  await entered.promise;
  const closed = app.call('close', 'first');
  await new Promise((resolve) => setImmediate(resolve));
  resume.resolve();
  await Promise.all([restored, closed]);
  assert.equal(app.sessions.size, 0);
  assert.deepEqual(app.stored(), {});
});

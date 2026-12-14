// Run with the installed Desktop Electron in Node mode. No live profile or HTTP server.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const root = path.dirname(process.env.DSH_INSTALL_DIR);
const load = name => require(path.join(root, name, 'lib/index.js'));
const { Context } = load('cordis');
const plugin = require('../index.js');

async function main() {
  const tmp = path.resolve(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(tmp, 'sesdel-host-'));
  const ctx = new Context();
  const fibers = [];
  async function mount(mod, config) {
    const fiber = ctx.plugin(mod, config);
    fibers.push(fiber);
    await fiber.await();
    assert.equal(fiber.state, 2, fiber.name);
  }
  try {
    const routes = new Map(), pending = new Map(), archived = new Set();
    const services = {
      llm: {}, tools: {}, systemPrompt: { variable() {} },
      agentDefaultModel: { currentSelection: () => ({provider: 'test', model: 'test'}) },
      attachments: { imageLimits: {} }, fileUploads: { registerAgentResolver: () => () => {} },
      remoteAccess: { allows: () => true }, typertGateway: {},
      typert: { resources: {register() {}}, lookups: {configure() {}}, contexts: {configureHost() {}} },
      sessionQuery: {
        getListMetadata: () => ({blank: true}),
        async observeSession(id) {
          const {header} = await ctx.get('sessionPersistence').stat(id);
          return {header, projections: {values: {}}, [Symbol.dispose]() {}};
        },
      },
      workspaceRegistry: {
        list: () => [], get archivedSessionIds() { return [...archived]; },
        async archiveSession(sessionId) {
          archived.add(sessionId);
          await ctx.parallel('workspace/session-archived', { sessionId });
        },
        async unarchiveSession(sessionId) {
          await ctx.parallel('workspace/session-unarchiving', { sessionId });
          archived.delete(sessionId);
        },
      },
      storageDomain: { open: async () => ({ table: () => ({ get: id => pending.get(id), keys: () => pending.keys(), put: (id, v) => pending.set(id, v), delete: id => pending.delete(id) }), close() {} }) },
      webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    };
    for (const [name, value] of Object.entries(services)) ctx.provide(name, value);
    await mount(load('dsh-session-persistence-jsonl'), { root: dir, compression: 'zstd' });
    for (const name of ['dsh-session-data-persisted','dsh-session-store','dsh-session-projection','dsh-agent','dsh-agent-loop']) await mount(load(name).default, {});
    await mount(load('dsh-api-session-controller').default, {});
    const owner = fibers.at(-1).ctx;
    const controller = ctx.get('sessionController');
    const removed = [];
    ctx.on('api-session/removed', id => { removed.push(id); });
    const create = async () => ctx.get('agents').get((await controller.create({cwd: dir})).sessionId);
    const target = await create(), neighbor = await create();
    const store = ctx.get('sessionPersistence');
    for (const agent of [target, neighbor]) await ctx.get('sessions').flush(agent.session);
    const initial = await store.stat(target.id);
    assert.equal(path.relative(dir, initial.location.path).startsWith('..'), false);
    await assert.rejects(store.open(target.id, 'write'), { name: 'SessionAlreadyOwnedError' });
    await mount(plugin);
    async function remove(sessionId) {
      const payload = { sessionId, workspaceId: null, wasArchived: archived.has(sessionId) };
      const req = { method: 'POST', headers: {'content-type': 'application/json'},
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(payload)); } };
      const res = { writeHead(status) { this.status = status; }, end(data) { this.body = JSON.parse(data); } };
      await routes.get('/dsh-session-delete/delete').handler(req, res, {principal: {kind: 'owner'}});
      return res;
    }
    const maintenance = await target.runMaintenance(() => remove(target.id));
    assert.equal(maintenance.status, 409);
    assert.deepEqual(maintenance.body.activity, ['maintenance']);
    assert.equal(archived.size, 0);
    const res = await remove(target.id);
    console.log('HTTP', res.status, 'deleted', res.body.deleted, 'pending', res.body.pending);
    assert.equal(ctx.get('agents').get(neighbor.id), neighbor);
    const before = await store.stat(neighbor.id);
    const message = { id: randomUUID(), role: 'user', source: {kind: 'user'}, content: [{type: 'text', text: 'temporary queued input'}] };
    neighbor.inbox.append('next-turn', message);
    await ctx.get('sessions').flush(neighbor.session);
    assert.ok((await store.stat(neighbor.id)).sizeBytes > before.sizeBytes);
    const blocked = await remove(neighbor.id);
    assert.equal(blocked.status, 409);
    assert.deepEqual(blocked.body.activity, ['inbox']);
    assert.equal(neighbor.inbox.nextTurn[0].id, message.id);
    assert.equal(archived.has(neighbor.id), false);
    assert.equal(res.status, 200);
    assert.equal(res.body.deleted, 1);
    assert.equal(ctx.get('agents').get(target.id), undefined);
    assert.equal(ctx.get('sessions').get(target.id), undefined);
    assert.equal(await store.stat(target.id), undefined);
    await assert.rejects(fs.stat(initial.location.path), {code:'ENOENT'});
    assert.equal(pending.size, 0);
    console.log('PASS: target removed, neighbor appended to disk, maintenance and inbox protected');
    const id = `session-${randomUUID()}`;
    const first = await owner.agents.create({sessionId: id, meta: {cwd: dir}, agentOptions: {}});
    first.agent.inbox.append('next-turn', {...message, id: randomUUID()});
    first.agent.inbox.clear();
    await ctx.get('sessions').flush(first.agent.session);
    await first.dispose();
    const reopened = await controller.resolveAgent(id);
    assert.ok(reopened.agent, String(reopened.error));
    assert.equal(reopened.agent.status, 'idle');
    const snapshot = await store.stat(id);
    archived.add(id);
    pending.set(id, {revision: snapshot.revision, workspaceId: null});
    const retried = await remove(id);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.deleted, 1);
    assert.equal(pending.size, 0);
    assert.equal(ctx.get('agents').get(id), undefined);
    assert.equal(await store.stat(id), undefined);
    assert.equal(ctx.get('agents').get(neighbor.id), neighbor);
    assert.deepEqual(removed, [target.id, id, id]);
    console.log('PASS: reopened archived session deleted on explicit retry in same process');

    // Keep the JSONL writer open without a registered agent, as during a
    // handoff. Neither case should need a restart or another delete request.
    const done = Promise.withResolvers();
    const locks = [];
    const [cancelled, retry] = [randomUUID(), randomUUID()].map(key => `session-${key}`);
    try {
      for (const sessionId of [cancelled, retry]) {
        const handle = await owner.agents.create({sessionId, meta: {cwd: dir}, agentOptions: {}});
        await ctx.get('sessions').flush(handle.agent.session);
        await handle.dispose();
        locks.push(await store.open(sessionId, 'write'));
        const queued = await remove(sessionId);
        assert.equal(queued.status, 202, JSON.stringify(queued.body));
        assert.deepEqual(queued.body.pendingIds, [sessionId]);
        assert.ok(await store.stat(sessionId));
      }
      await services.workspaceRegistry.unarchiveSession(cancelled);
      await services.workspaceRegistry.archiveSession(cancelled);
      ctx.on('workspace/session-unarchiving', ({sessionId}) => {
        if (sessionId === retry) done.resolve();
      });
    } finally {
      await Promise.all(locks.map(lock => lock.close()));
    }
    const timeout = setTimeout(() => done.reject(new Error('writer retry timed out')), 6000);
    try { await done.promise; } finally { clearTimeout(timeout); }
    assert.equal(await store.stat(retry), undefined);
    assert.ok(await store.stat(cancelled));
    assert.equal(pending.size, 0);
    console.log('PASS: JSONL lock released, automatic retry removed only the uncancelled session');
  } finally {
    for (const fiber of fibers.reverse()) await fiber.dispose();
    assert.equal(path.dirname(path.resolve(dir)), tmp);
    assert.match(path.basename(dir), /^sesdel-host-[\w-]{6}$/);
    await fs.rm(dir, {recursive:true, force:true});
  }
}
main().catch(err => { console.error(err); process.exitCode = 1; });

/** 离线回归：node test/run.mjs。仅使用临时会话目录和本地服务桩。 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { apply, inject } from '../index.js';

const actions = ['archive-all', 'delete-archived', 'delete-all'];
const project = (...sessionIds) => ({ workspaceId: 'a', sessionIds });
const namedError = name => Object.assign(new Error(name), { name });

function report(response, counts = {}, status = 200) {
  assert.deepEqual(response, { status, json: {
    ok: true, archived: 0, deleted: 0, pending: 0, active: 0, missing: 0, changed: 0,
    pendingIds: [], failed: [], warnings: [], ...counts,
  } });
}

function refused(response, status, code, extra = {}) {
  assert.deepEqual(response, { status, json: { ok: false, code, ...extra } });
}

// 夹具每例独立。仅 pending、项目归属、归档集合、持久化记录跨插件重启保留。
async function fixture(t) {
  const parent = path.resolve(tmpdir());
  const root = await mkdtemp(path.join(parent, 'sesdel-'));
  const pending = new Map(), records = new Map(), archived = new Set();
  const sessions = new Map(), agents = new Map(), activities = new Map();
  const routes = new Map(), listeners = new Map(), disposers = [];
  const opened = [], closed = [], reads = [], flushed = [], hooks = {};
  let domainOpen = false, domainName;

  async function shutdown() {
    for (const dispose of disposers.splice(0).reverse()) await dispose();
    listeners.clear();
    assert.equal(routes.size, 0);
    assert.equal(domainOpen, false);
  }
  t.after(async () => {
    try { await shutdown(); }
    finally {
      assert.ok(path.isAbsolute(root));
      assert.equal(path.dirname(path.resolve(root)), parent);
      assert.match(path.basename(root), /^sesdel-[\w-]{6}$/);
      await rm(root, { recursive: true, force: true });
    }
  });

  const workspaces = new Map(['a', 'b'].map(id => [id, {
    id, members: new Set(),
    get sessionIds() { return [...this.members]; },
    async detachSession(id) { this.members.delete(id); },
  }]));
  const dir = id => {
    const target = path.resolve(root, id);
    assert.equal(path.dirname(target), root);
    return target;
  };
  const file = id => path.join(dir(id), 'session.v4.jsonl.zstd');
  async function seed(id, ws = 'a') {
    await mkdir(dir(id));
    await writeFile(file(id), id);
    if (ws !== null) workspaces.get(ws).members.add(id);
    const entry = { header: { id }, revision: 'v1', location: { kind: 'jsonl', path: file(id) } };
    records.set(id, entry);
    return entry;
  }
  async function kept(...ids) {
    for (const id of ids) assert.equal(await readFile(file(id), 'utf8'), id);
  }
  async function deleted(...ids) {
    for (const id of ids) {
      await assert.rejects(stat(dir(id)), { code: 'ENOENT' });
      assert.equal(archived.has(id), false);
      assert.equal(pending.has(id), false);
      for (const ws of workspaces.values()) assert.ok(!ws.members.has(id));
    }
    assert.ok(!(await readdir(root)).some(name => name.startsWith('.sesdel-')));
  }

  async function emit(event, payload) {
    await Promise.all((listeners.get(event) ?? []).map(fn => fn(payload)));
  }
  async function release(id) {
    const session = sessions.get(id);
    sessions.delete(id);
    agents.delete(id);
    // 测试等待监听器启动的异步工作完成，以便确定性地检查磁盘。
    await emit('session/disposed', session ?? { id });
  }
  async function waterfall(event, { sessionId }, next) {
    assert.equal(event, 'workspace/session-activity');
    await hooks.activity?.(sessionId);
    return [...(activities.get(sessionId) ?? []), ...await next()];
  }
  const registry = {
    get: id => workspaces.get(id), list: () => [...workspaces.values()],
    get archivedSessionIds() { return [...archived]; },
    async archiveSession(sessionId, options) {
      assert.ok(!options?.stopActivity, '不能强制停止会话');
      if (archived.has(sessionId)) return;
      if (!sessions.has(sessionId) && !records.has(sessionId)) throw namedError('WorkspaceUnknownSessionError');
      const activity = await waterfall('workspace/session-activity', { sessionId }, async () => []);
      if (activity.length) throw Object.assign(namedError('WorkspaceActiveSessionError'), { activity });
      archived.add(sessionId);
      await emit('workspace/session-archived', { sessionId });
    },
    async unarchiveSession(sessionId) {
      if (!archived.has(sessionId)) return;
      await emit('workspace/session-unarchiving', { sessionId });
      archived.delete(sessionId);
    },
  };
  const ctx = {
    effect(setup) { disposers.push(setup()); },
    on(event, fn, options) {
      if (event === 'session/disposed') assert.equal(options?.global, true);
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    waterfall, workspaceRegistry: registry,
    webServer: { register(route) {
      assert.ok(!routes.has(route.path));
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    } },
    sessions: {
      get: id => sessions.get(id),
      async flush(session) {
        assert.equal(session, sessions.get(session.id));
        flushed.push(session.id);
        await hooks.flush?.(session.id);
      },
    },
    agents: { get: id => agents.get(id) },
    sessionPersistence: {
      async stat(id) { return structuredClone(records.get(id)); },
      async open(id, mode) {
        if (mode === 'read') {
          reads.push(`open:${id}`);
          return { async close() { reads.push(`close:${id}`); } };
        }
        assert.equal(mode, 'write');
        await hooks.open?.(id);
        opened.push(id);
        return { async close() { closed.push(id); } };
      },
    },
    storageDomain: { async open(spec) {
      assert.equal(domainOpen, false);
      domainName = spec.name;
      domainOpen = true;
      const schema = spec.tables.pending.valueSchema;
      for (const value of pending.values()) schema.parse(value);
      return {
        table(name) {
          assert.equal(name, 'pending');
          return {
            get: id => pending.get(id), keys: () => pending.keys(),
            async put(id, value) {
              await hooks.put?.(id);
              pending.set(id, schema.parse(value));
            },
            async delete(id) { return pending.delete(id); },
          };
        },
        async close() { domainOpen = false; },
      };
    } },
  };
  async function restart() {
    await shutdown();
    sessions.clear(); agents.clear(); activities.clear();
    await apply(ctx);
  }
  async function request(action, body, { method = 'POST', raw, headers, principal = { kind: 'owner' } } = {}) {
    if (action === 'delete-all' && Array.isArray(body?.sessionIds)) {
      body = { archivedSessionIds: body.sessionIds.filter(id => archived.has(id)), ...body };
    }
    if (action === 'delete' && typeof body?.sessionId === 'string') {
      const workspaceId = registry.list().find(ws => ws.members.has(body.sessionId))?.id ?? null;
      body = { workspaceId, wasArchived: archived.has(body.sessionId), ...body };
    }
    const req = {
      method, headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
      async *[Symbol.asyncIterator]() {
        const bytes = Buffer.from(raw ?? JSON.stringify(body));
        yield bytes.subarray(0, 4);
        yield bytes.subarray(4);
      },
    };
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; },
      end(data) { this.json = JSON.parse(data); },
    };
    await routes.get(`/dsh-session-delete/${action}`).handler(req, res, { principal });
    assert.match(res.headers['content-type'], /^application\/json/);
    return { status: res.status, json: res.json };
  }
  await apply(ctx);
  return {
    routes, domainName, registry, archived, sessions, agents, activities, pending, opened, closed, reads, flushed, hooks,
    dir, file, seed, kept, deleted, restart, release, request, single: sessionId => request('delete', { sessionId }),
  };
}

function host(name, fn) {
  test(name, async t => fn(await fixture(t)));
}

host('四条路由均要求认证，使用精确路径与有效存储域名', async ({ routes, domainName }) => {
  assert.deepEqual(new Set(inject), new Set(['webServer', 'sessionPersistence', 'workspaceRegistry', 'sessions', 'agents', 'storageDomain']));
  assert.equal(routes.size, 4);
  for (const action of ['delete', ...actions]) {
    const route = routes.get(`/dsh-session-delete/${action}`);
    assert.equal(route.kind, 'exact');
    assert.equal(route.auth, 'required');
  }
  assert.match(domainName, /^[a-z][a-z0-9_]*$/);
});

host('四条路由拒绝非 owner 请求，保留文件', async f => {
  await f.seed('one');
  for (const action of ['delete', ...actions]) {
    const body = action === 'delete' ? { sessionId: 'one' } : project('one');
    const result = await f.request(action, body, { principal: { kind: 'guest' } });
    assert.equal(result.status, 403);
    assert.equal(result.json.ok, false);
  }
  assert.equal(f.archived.size, 0);
  await f.kept('one');
});

host('校验方法、请求来源、类型、长度、JSON 和确认快照，非法请求无副作用', async f => {
  await f.seed('one');
  const body = { sessionId: 'one' };
  refused(await f.request('delete', body, { method: 'GET' }), 405, 'method');
  for (const headers of [{ 'content-type': 'text/plain' }, { 'content-type': undefined }, { 'sec-fetch-site': 'cross-site' }]) {
    refused(await f.request('delete', body, { headers }), 403, 'request');
  }
  for (const raw of ['', '{', ' '.repeat(1024 * 1024) + JSON.stringify(body)]) {
    refused(await f.request('delete', body, { raw }), 400, 'bad-args');
  }
  for (const invalid of [null, {}, { sessionId: ' ' }, { sessionId: 4 }]) {
    refused(await f.request('delete', invalid), 400, 'bad-args');
  }
  for (const action of actions) {
    for (const invalid of [{ workspaceId: 'a' }, { sessionIds: ['one'] }, project('one', ''), project('one', null)]) {
      refused(await f.request(action, invalid), 400, 'bad-args');
    }
    refused(await f.request(action, { ...project('one'), workspaceId: 'unknown' }), 404, 'unknown-workspace');
    report(await f.request(action, project()));
  }
  refused(await f.single('unknown'), 404, 'missing');
  assert.equal(f.archived.size, 0);
  assert.deepEqual(f.opened, []);
  await f.kept('one');
});

host('单删未加载和无项目会话，允许版本日志与锁文件，关闭 writer 并清理归档和归属', async f => {
  await f.seed('one');
  await f.seed('orphan', null);
  for (const name of ['session.lock', 'session.v3.jsonl']) await writeFile(path.join(f.dir('one'), name), 'ok');
  for (const id of ['one', 'orphan']) report(await f.single(id), { deleted: 1 });
  assert.deepEqual(f.opened, ['one', 'orphan']);
  assert.deepEqual(f.closed, f.opened);
  await f.deleted('one', 'orphan');
});

host('运行中的 agent 或活动提供者阻止单删，返回 409 和活动类别', async f => {
  await f.seed('one');
  f.sessions.set('one', { id: 'one' });
  f.agents.set('one', { status: 'running' });
  refused(await f.single('one'), 409, 'active', { activity: ['turn'] });
  f.agents.set('one', { status: 'idle' });
  f.activities.set('one', [{ kind: 'job' }, { kind: 'schedule' }, { kind: 'subagent' }]);
  refused(await f.single('one'), 409, 'active', { activity: ['job', 'schedule', 'subagent'] });
  assert.deepEqual(f.flushed, []);
  assert.equal(f.archived.size, 0);
  assert.equal(f.pending.size, 0);
  await f.kept('one');
});

host('已加载的空闲会话先 flush 后记录版本，202 待删除，释放后清理', async f => {
  const entry = await f.seed('one');
  f.sessions.set('one', { id: 'one' });
  f.agents.set('one', { status: 'idle' });
  f.hooks.flush = () => { entry.revision = 'flushed'; };
  report(await f.single('one'), { pending: 1, pendingIds: ['one'] }, 202);
  assert.deepEqual(f.flushed, ['one']);
  assert.deepEqual(f.pending.get('one'), { revision: 'flushed', workspaceId: 'a' });
  assert.ok(f.archived.has('one'));
  assert.deepEqual(f.opened, []);
  await f.kept('one');
  let readsBeforeWriter;
  f.hooks.open = () => { readsBeforeWriter = [...f.reads]; };
  await f.release('one');
  assert.deepEqual(readsBeforeWriter, ['open:one', 'close:one']);
  await f.deleted('one');
  assert.deepEqual(f.closed, ['one']);
});

host('重启恢复多条待删除项，包括只有空闲 agent 的无项目会话', async f => {
  await f.seed('loaded');
  await f.seed('orphan', null);
  f.sessions.set('loaded', { id: 'loaded' });
  f.agents.set('orphan', { status: 'idle' });
  for (const id of ['loaded', 'orphan']) report(await f.single(id), { pending: 1, pendingIds: [id] }, 202);
  assert.equal(f.pending.get('orphan').workspaceId, null);
  await f.kept('loaded', 'orphan');
  await f.restart();
  await f.deleted('loaded', 'orphan');
});

host('取消归档即撤销，重新归档、释放和重启都不会重新触发旧请求', async f => {
  await f.seed('one');
  f.sessions.set('one', { id: 'one' });
  report(await f.single('one'), { pending: 1, pendingIds: ['one'] }, 202);
  await f.registry.unarchiveSession('one');
  assert.equal(f.pending.size, 0);
  await f.registry.archiveSession('one');
  await f.release('one');
  await f.restart();
  await f.kept('one');
  assert.deepEqual(f.opened, []);
});

host('释放前写入新内容或重启前改变归属，保留文件并撤销旧队列项', async f => {
  const entry = await f.seed('edited');
  await f.seed('moved');
  for (const id of ['edited', 'moved']) {
    f.sessions.set(id, { id });
    report(await f.single(id), { pending: 1, pendingIds: [id] }, 202);
  }
  entry.revision = 'v2';
  await writeFile(f.file('edited'), 'new content');
  await f.release('edited');
  assert.equal(f.pending.has('edited'), false);
  await f.registry.get('a').detachSession('moved');
  f.registry.get('b').members.add('moved');
  await f.restart();
  assert.equal(f.pending.size, 0);
  assert.equal(await readFile(f.file('edited'), 'utf8'), 'new content');
  await f.kept('moved');
});

host('批量归档仅处理快照内的空闲成员，跳过运行、已归档、其他项目和新增项', async f => {
  for (const id of ['idle', 'running', 'old', 'new']) await f.seed(id);
  await f.seed('other', 'b');
  f.archived.add('old');
  f.agents.set('running', { status: 'running' });
  f.sessions.set('idle', { id: 'idle' });
  report(await f.request('archive-all', project('idle', 'idle', 'running', 'old', 'other')),
    { archived: 1, active: 1, changed: 2 });
  assert.deepEqual(f.archived, new Set(['idle', 'old']));
  assert.equal(f.pending.size, 0);
  await f.kept('idle', 'running', 'old', 'new', 'other');
});

host('确认后归属或归档状态变化，单删与批量删除都保留文件', async f => {
  await f.seed('one');
  await f.seed('two');
  f.archived.add('two');
  refused(await f.request('delete', { sessionId: 'one', workspaceId: 'b' }), 409, 'changed');
  refused(await f.request('delete', { sessionId: 'two', wasArchived: false }), 409, 'changed');
  report(await f.request('delete-all', { ...project('one', 'two'), archivedSessionIds: ['one'] }), { changed: 2 });
  await f.kept('one', 'two');
  assert.deepEqual(f.opened, []);
});

host('仅删已归档严格限制项目与确认范围，保留未归档、后来归档和其他项目', async f => {
  for (const id of ['old', 'visible', 'later']) await f.seed(id);
  await f.seed('other', 'b');
  for (const id of ['old', 'later', 'other']) f.archived.add(id);
  report(await f.request('delete-archived', project('old', 'old', 'visible', 'other')), { deleted: 1, changed: 2 });
  await f.deleted('old');
  await f.kept('visible', 'later', 'other');
  assert.deepEqual(f.archived, new Set(['later', 'other']));
});

host('删除全部按确认快照去重，分别汇总已归档、待删除、活动、缺失、越界和失败', async f => {
  for (const id of ['old', 'visible', 'loaded', 'active', 'bad', 'new']) await f.seed(id);
  await f.seed('other', 'b');
  f.registry.get('a').members.add('missing');
  f.archived.add('old');
  f.activities.set('active', [{ kind: 'job' }]);
  f.sessions.set('loaded', { id: 'loaded' });
  await writeFile(path.join(f.dir('bad'), 'note.txt'), 'keep');
  report(await f.request('delete-all', project('old', 'visible', 'visible', 'bad', 'loaded', 'active', 'missing', 'other')),
    { deleted: 2, pending: 1, pendingIds: ['loaded'], active: 1, missing: 1, changed: 1, failed: [{ id: 'bad', code: 'unsafe-path', archived: false }] });
  await f.deleted('old', 'visible');
  await f.kept('loaded', 'active', 'bad', 'new', 'other');
  assert.deepEqual([...f.pending.keys()], ['loaded']);
});

host('拒绝相对路径、错误目录、错误头、错误日志名、缺失位置及混合目录', async f => {
  const wrong = await f.seed('wrong');
  await f.seed('neighbor');
  wrong.location.path = f.file('neighbor');
  (await f.seed('relative')).location.path = path.join('relative', 'session.v4.jsonl.zstd');
  (await f.seed('header')).header.id = 'neighbor';
  (await f.seed('db')).location.path = path.join(f.dir('db'), 'index.db');
  await writeFile(path.join(f.dir('db'), 'index.db'), 'db');
  await f.seed('folder');
  await mkdir(path.join(f.dir('folder'), 'session.v1.jsonl'));
  (await f.seed('no-path')).location = undefined;
  refused(await f.single('no-path'), 500, 'no-location');
  for (const id of ['relative', 'wrong', 'header', 'db', 'folder']) refused(await f.single(id), 500, 'unsafe-path');
  await f.kept('wrong', 'neighbor', 'relative', 'header', 'db', 'folder', 'no-path');
  assert.equal(f.archived.size, 0);
  assert.deepEqual(f.opened, []);
});

host('独占写锁冲突时保留待办，允许手动重试', async f => {
  await f.seed('one');
  f.hooks.open = () => { throw namedError('SessionAlreadyOwnedError'); };
  report(await f.single('one'), { pending: 1, pendingIds: ['one'] }, 202);
  await f.kept('one');
  assert.deepEqual(f.registry.get('a').sessionIds, ['one']);
  assert.deepEqual(f.closed, []);
  f.hooks.open = undefined;
  report(await f.single('one'), { deleted: 1 });
  await f.deleted('one');
});

test('后台重试遵守撤销和版本变化，写锁释放后不重启即可删除', { timeout: 6000 }, async t => {
  const f = await fixture(t);
  const ids = ['edited', 'cancelled', 'retry'];
  const edited = await f.seed('edited');
  await f.seed('cancelled');
  await f.seed('retry');
  f.hooks.open = () => { throw namedError('SessionAlreadyOwnedError'); };
  report(await f.request('delete-all', project(...ids)), {pending: 3, pendingIds: ids});
  edited.revision = 'v2';
  await f.registry.unarchiveSession('cancelled');
  await f.registry.archiveSession('cancelled');
  const done = Promise.withResolvers();
  const unarchive = f.registry.unarchiveSession;
  f.registry.unarchiveSession = async id => {
    await unarchive(id);
    if (id === 'retry') done.resolve();
  };
  f.hooks.open = undefined;
  const timeout = setTimeout(() => done.reject(new Error('retry timed out')), 5000);
  try { await done.promise; } finally { clearTimeout(timeout); }
  await f.deleted('retry');
  await f.kept('edited', 'cancelled');
  assert.deepEqual(f.opened, ['retry']);
  assert.equal(f.pending.has('cancelled'), false);
});

host('已排队会话遇到 writer 冲突仍保留待办，可取消或重启重试', async f => {
  f.hooks.open = () => { throw namedError('SessionAlreadyOwnedError'); };
  for (const id of ['retry', 'cancel']) {
    await f.seed(id);
    f.sessions.set(id, { id });
    report(await f.single(id), { pending: 1, pendingIds: [id] }, 202);
    await f.release(id);
    assert.deepEqual(f.pending.get(id), { revision: 'v1', workspaceId: 'a' });
    assert.ok(f.archived.has(id));
  }
  await f.kept('retry', 'cancel');
  await f.registry.unarchiveSession('cancel');
  assert.equal(f.pending.has('cancel'), false);
  f.hooks.open = undefined;
  await f.restart();
  await f.deleted('retry');
  await f.kept('cancel');
});

host('活动检查、归档、打开 writer 或写入待删除队列失败都保留文件', async f => {
  const fail = () => { throw new Error('模拟服务故障'); };
  for (const [hook, code] of [['activity', 'activity-failed'], ['open', 'open-failed'], ['put', 'queue-failed']]) {
    await f.seed(hook);
    if (hook === 'put') f.sessions.set(hook, { id: hook });
    f.hooks[hook] = fail;
    refused(await f.single(hook), 500, code, hook === 'activity' ? {} : { archived: true });
    delete f.hooks[hook];
  }
  await f.seed('archive');
  f.registry.archiveSession = fail;
  refused(await f.single('archive'), 500, 'archive-failed');
  await f.kept('activity', 'archive', 'open', 'put');
  assert.equal(f.pending.size, 0);
});

host('批量删除时写锁冲突的会话仍在归档中，其他会话正常处理', async f => {
  await f.seed('locked');
  await f.seed('free');
  f.hooks.open = id => { if (id === 'locked') throw namedError('SessionAlreadyOwnedError'); };
  report(await f.request('delete-all', project('locked', 'free')), {
    deleted: 1, pending: 1, pendingIds: ['locked'],
  });
  assert.ok(f.archived.has('locked'));
  await f.kept('locked');
  await f.deleted('free');
});

host('归档时出现新活动，注册表拒绝归档与删除', async f => {
  await f.seed('one');
  let checks = 0;
  f.hooks.activity = id => { if (++checks === 2) f.activities.set(id, [{ kind: 'job' }]); };
  refused(await f.single('one'), 409, 'active', { activity: ['job'] });
  assert.equal(f.archived.size, 0);
  await f.kept('one');
});

host('取得 writer 期间版本、活动、归档或归属变化，关闭 writer 并保留文件', async f => {
  const entry = await f.seed('edited');
  for (const id of ['running', 'unarchived', 'moved']) await f.seed(id);
  f.hooks.open = async id => {
    if (id === 'edited') entry.revision = 'v2';
    if (id === 'running') f.agents.set(id, { status: 'running' });
    if (id === 'unarchived') await f.registry.unarchiveSession(id);
    if (id === 'moved') await f.registry.get('a').detachSession(id);
  };
  for (const id of ['edited', 'unarchived', 'moved']) {
    refused(await f.single(id), 409, 'changed', id === 'unarchived' ? {} : { archived: true });
  }
  refused(await f.single('running'), 409, 'active', { activity: ['turn'], archived: true });
  assert.deepEqual(f.closed, ['edited', 'unarchived', 'moved', 'running']);
  await f.kept('edited', 'unarchived', 'moved', 'running');
});

host('队列提交期间先释放会话不会丢失删除，取消归档则撤销', async f => {
  for (const id of ['released', 'cancelled']) {
    await f.seed(id);
    f.sessions.set(id, { id });
  }
  f.hooks.put = id => f.release(id);
  report(await f.single('released'), { deleted: 1 });
  await f.deleted('released');
  f.hooks.put = id => f.registry.unarchiveSession(id);
  refused(await f.single('cancelled'), 409, 'changed');
  await f.release('cancelled');
  assert.equal(f.pending.size, 0);
  await f.kept('cancelled');
});

host('并发同 ID 单删只有一个请求取得 writer', async f => {
  await f.seed('one');
  let concurrent;
  f.hooks.open = async id => {
    f.hooks.open = undefined;
    concurrent = await f.single(id);
  };
  report(await f.single('one'), { deleted: 1 });
  refused(concurrent, 409, 'busy', { archived: true });
  assert.deepEqual(f.opened, ['one']);
  await f.deleted('one');
});

// React 由宿主提供，离线测试只检查文案和注册，不执行组件或操作 DOM。
async function loadClient() {
  let registration;
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'window');
  try {
    globalThis.window = { __ModuleLoader__: { load(module) { registration = module; } } };
    await import('../client.js');
  } finally {
    if (prior) Object.defineProperty(globalThis, 'window', prior);
    else delete globalThis.window;
  }
  assert.equal(registration.id, 'dsh-session-delete');
  return registration.factory(name => {
    assert.equal(name, 'react');
    return {};
  });
}

const client = await loadClient();
for (const [lang, deleted, pending, undo] of [
  ['zh', '已删除', '待删除', '取消归档'],
  ['en', 'Deleted', 'Pending deletion', 'Unarchive'],
]) {
  test(`确认前不显示占用、排队或撤销提示 (${lang})`, () => {
    for (const action of ['delete', ...actions]) {
      const target = action === 'delete' ? 'sample-title' : 3;
      const copy = client.confirmationText(lang, action, target);
      assert.ok(copy.scope.includes(String(target)));
      assert.equal(copy.note === null, action === 'delete');
      if (action === 'archive-all') assert.equal(copy.warning, null);
      else assert.match(copy.warning, /无法恢复|cannot be recovered/i);
      assert.doesNotMatch(Object.values(copy).join(' '), /占用|待删除|取消归档|重试|in use|pending deletion|unarchive\b|retry/i);
    }
  });

  test(`只有实际排队时才显示待删除说明和对应编号 (${lang})`, () => {
    for (const action of ['delete', 'delete-archived', 'delete-all']) {
      const direct = client.resultText(lang, action, { ok: true, deleted: 1, pending: 0, pendingIds: [] });
      assert.equal(direct, `${deleted} 1`);
      const queued = client.resultText(lang, action, { ok: true, deleted: action === 'delete' ? 0 : 1, pending: 1, pendingIds: ['queued-id'] });
      assert.ok(queued.includes(`${pending} 1`));
      assert.equal(queued.includes(`${deleted} 0`), false);
      if (action !== 'delete') assert.ok(queued.includes(`${deleted} 1`));
      assert.ok(queued.includes(undo));
      assert.ok(queued.includes('queued-id'));
      assert.doesNotMatch(queued, /占用|still in use|下次启动|next start/i);
    }
  });
}

test('客户端注册三个菜单族、确认层和图标，按归属提供中英文动作', () => {
  assert.deepEqual(new Set(client.inject), new Set(['contextMenus', 'slots']));
  const menus = new Map(), slots = new Map();
  let active = 'zh-CN';
  const snapshot = { items: [
    { workspaceId: 'a', title: 'A', path: '/a', sessionIds: ['one', 'shared'] },
    { workspaceId: 'b', title: 'B', path: '/b', sessionIds: ['shared'] },
  ], archivedSessionIds: [] };
  const services = {
    workspaces: { list: { getSnapshot: () => snapshot, subscribe() {} } },
    locale: { getLocale: () => ({ active }) },
    contextMenus: { register(spec) {
      assert.ok(!menus.has(spec.target));
      menus.set(spec.target, spec);
      return () => menus.delete(spec.target);
    } },
    slots: {
      inject(name, setup) {
        assert.ok(['contextMenu.icon', 'shell.overlay'].includes(name));
        return setup();
      },
      register(spec, component) {
        assert.equal(typeof component, 'function');
        const key = spec.key ?? spec.id;
        assert.ok(!slots.has(key));
        slots.set(key, spec.name);
        return () => slots.delete(key);
      },
    },
  };
  const disposers = [];
  client.apply({ get: name => services[name], effect: setup => disposers.push(setup()) });
  assert.equal(slots.get('dsh-session-delete.confirm.v0.3.2'), 'shell.overlay');
  assert.deepEqual(new Set(menus.keys()), new Set(['workspace', 'session', 'sessionHeader']));
  assert.equal(new Set([...menus.values()].map(spec => spec.id)).size, 3);
  for (const { resolve, order } of menus.values()) {
    assert.equal(typeof order, 'number');
    for (const empty of [undefined, {}, { sessionId: ' ', workspaceId: '' }]) assert.deepEqual(resolve(empty), []);
  }
  for (const [locale, single, prefix, labels] of [
    ['zh-CN', '删除会话', '本项目 · ', ['归档全部空闲会话', '仅删除已归档会话', '删除全部会话']],
    ['en-US', 'Delete Session', 'This Project · ', ['Archive All Idle Sessions', 'Delete Archived Sessions Only', 'Delete All Sessions']],
  ]) {
    active = locale;
    const bulk = menus.get('workspace').resolve({ workspaceId: 'a' });
    assert.deepEqual(bulk.map(a => a.id), actions);
    assert.deepEqual(bulk.map(a => a.label), labels);
    assert.deepEqual(bulk.map(a => a.danger), [false, true, true]);
    assert.ok(bulk[0].separatorBefore);
    for (const target of ['session', 'sessionHeader']) {
      const { resolve } = menus.get(target);
      const owned = resolve({ sessionId: 'one' });
      assert.deepEqual(owned.map(a => a.id), ['delete-session', ...actions]);
      assert.deepEqual(owned.map(a => a.label), [single, ...labels.map(label => prefix + label)]);
      assert.deepEqual(owned.map(a => a.danger), [true, false, true, true]);
      assert.ok(owned[0].separatorBefore);
      for (const item of [...bulk, ...owned]) {
        assert.equal(typeof item.run, 'function');
        assert.equal(slots.get(item.icon.key), 'contextMenu.icon');
      }
      for (const sessionId of ['orphan', 'shared']) {
        assert.deepEqual(resolve({ sessionId }).map(a => a.id), ['delete-session']);
      }
    }
  }
  for (const dispose of disposers.reverse()) dispose();
  assert.equal(menus.size, 0);
  assert.equal(slots.size, 0);
});

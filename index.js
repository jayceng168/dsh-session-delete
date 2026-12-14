/** dsh-session-delete — Host, DSH 0.3.x. Only the persistence service supplies paths. */
import { lstat, readdir } from 'node:fs/promises';
import { renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const valid = value => typeof value === 'string' && value.trim() !== '';
const logName = /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/;
const pendingSpec = {
  name: 'session_delete', version: 1,
  tables: { pending: { valueSchema: {
    parse(value) {
      if (!valid(value?.revision) || !(value.workspaceId === null || valid(value.workspaceId))) {
        throw new Error('Invalid pending deletion');
      }
      return { revision: value.revision, workspaceId: value.workspaceId };
    },
  } } },
};

async function locate(persistence, id) {
  const snap = await persistence.stat(id);
  if (!snap) return { code: 'missing' };
  const file = snap.location?.path;
  if (snap.location?.kind !== 'jsonl' || !valid(file)) return { code: 'no-location' };
  const dir = path.dirname(file);
  if (snap.header?.id !== id || !valid(snap.revision) || !path.isAbsolute(file) ||
      path.resolve(file) !== file || path.basename(dir) !== id || !logName.test(path.basename(file))) {
    return { code: 'unsafe-path' };
  }
  try {
    if (!(await lstat(dir)).isDirectory()) return { code: 'unsafe-path' };
    const entries = await readdir(dir, { withFileTypes: true });
    if (!entries.some(e => e.name === path.basename(file)) ||
        entries.some(e => !e.isFile() || (!logName.test(e.name) && e.name !== 'session.lock'))) {
      return { code: 'unsafe-path' };
    }
  } catch { return { code: 'no-dir' }; }
  return { dir, revision: snap.revision };
}

// DSH 0.3.0-rc.2 registers one lifecycle effect per Web agent on the
// controller. If this internal layout changes, leave ownership with DSH.
function webLifecycle(ctx, agent) {
  const controller = ctx.get?.('sessionController')?.[Symbol.for('cordis.original')];
  const fiber = controller?.ctx?.fiber;
  if (controller?.name !== 'sessionController' || fiber?.state !== 2 ||
      !fiber._disposables?.[Symbol.iterator] || agent.session.header?.origin === 'subagent' ||
      controller.ctx.agents?.get(agent.id) !== agent) return;
  const label = `agentLoop.lifecycle(${agent.id})`;
  const matches = [...fiber._disposables].filter(fn => typeof fn === 'function' &&
    fn[Symbol.for('cordis.effect')]?.label === label);
  if (matches.length === 1) return matches[0];
}

function hasInput(agent) {
  return agent?.inbox?.nextTurn?.length > 0 || agent?.inbox?.nextStep?.length > 0;
}

function operations(ctx, pending) {
  const { workspaceRegistry: registry, sessionPersistence: persistence, sessions, agents } = ctx;
  const archived = id => registry.archivedSessionIds.includes(id);
  const owner = id => registry.list().find(w => w.sessionIds.includes(id))?.id ?? null;
  const inScope = (id, ws) => ws === null ? owner(id) === null : registry.get(ws)?.sessionIds.includes(id);
  const running = id => agents.get(id)?.status === 'running';
  const held = id => sessions.get(id) != null || agents.get(id) != null;
  const processing = new Map();
  const unarchiving = new Set();
  const retries = new Map();
  let stopped = false;

  function cancelRetry(id) {
    clearTimeout(retries.get(id));
    retries.delete(id);
  }

  // Retry only the same durable request. Live agents are never closed by a timer.
  function retryWriter(id, attempt) {
    if (stopped || retries.has(id)) return;
    const ticket = pending.get(id);
    if (!ticket) return;
    const delay = Math.min(1000 * 2 ** Math.min(attempt, 6), 60000);
    const timer = setTimeout(async () => {
      if (stopped || retries.get(id) !== timer) return;
      retries.delete(id);
      try {
        if (pending.get(id) === ticket) await resume(id, attempt + 1);
      } catch (error) { console.error('[dsh-session-delete] retry', id, error); }
    }, delay);
    timer.unref?.();
    retries.set(id, timer);
  }

  async function activity(id) {
    const items = await ctx.waterfall('workspace/session-activity', { sessionId: id }, async () => []);
    if (!Array.isArray(items)) throw new Error('Invalid activity result');
    const kinds = new Set(items.map(item => item.kind));
    if (running(id)) kinds.add('turn');
    if (hasInput(agents.get(id))) kinds.add('inbox');
    if (kinds.size) return { code: 'active', activity: [...kinds] };
  }

  async function processOne(id, action, ws, token, ticket) {
    const deleting = action !== 'archive-all';
    const original = sessions.get(id);
    const agent = agents.get(id);
    const seq = original?.seq;
    const wasArchived = archived(id);
    const changed = () => stopped || token.cancelled || !inScope(id, ws) ||
      (sessions.get(id) != null && sessions.get(id) !== original) ||
      (agents.get(id) != null && agents.get(id) !== agent);
    if (changed() || (wasArchived && unarchiving.has(id)) ||
        (action === 'delete-archived' && !wasArchived) || (!deleting && wasArchived)) {
      return { code: 'changed' };
    }
    let stage = 'activity-failed';
    let handle;
    let result;
    const warnings = [];
    try {
      const busy = await activity(id);
      if (busy) return busy;
      if (agent?.runMaintenance && agent.status === 'idle') {
        // DSH also reports idle during maintenance. A second claim is refused.
        try { await agent.runMaintenance(async () => {}); }
        catch { return { code: 'active', activity: ['maintenance'] }; }
      }
      let initial;
      if (deleting) {
        stage = 'list-failed';
        const session = sessions.get(id);
        if (session && !ticket) await sessions.flush(session);
        initial = await locate(persistence, id);
        if (initial.code) return initial;
        if (ticket && ticket.revision !== initial.revision) return { code: 'changed' };
      }
      if (changed() || archived(id) !== wasArchived || original?.seq !== seq) return { code: 'changed' };
      if (hasInput(agents.get(id))) return { code: 'active', activity: ['inbox'] };
      if (!wasArchived) {
        stage = 'archive-failed';
        await registry.archiveSession(id);
      }
      if (!deleting) return { code: 'archived' };
      if (changed() || !archived(id)) return { code: 'changed' };
      stage = 'activity-failed';
      const afterArchive = await activity(id);
      if (afterArchive) return afterArchive;
      if (changed() || !archived(id) || original?.seq !== seq) return { code: 'changed' };
      if (held(id) && !ticket && agent?.id === id && original?.id === id && agent.session === original &&
          agent.status === 'idle' && typeof agent.runMaintenance === 'function' &&
          Array.isArray(agent.inbox?.nextTurn) && Array.isArray(agent.inbox?.nextStep)) {
        if (agents.get(id) !== agent || sessions.get(id) !== original) return { code: 'changed' };
        const release = webLifecycle(ctx, agent);
        if (release) {
          stage = 'release-failed';
          let closing;
          // Begin teardown synchronously while idle. Await outside maintenance
          // because the controller's teardown waits for whenIdle() itself.
          await agent.runMaintenance(async signal => {
            if (!signal.aborted && !changed() && archived(id) && !hasInput(agent) &&
                original.seq === seq && agents.get(id) === agent && sessions.get(id) === original &&
                webLifecycle(ctx, agent) === release) closing = release();
          });
          if (!closing) return { code: 'changed' };
          await closing;
          if (changed() || !archived(id) || held(id) || original.seq !== seq) return { code: 'changed' };
        }
      }
      async function defer() {
        if (!ticket) {
          stage = 'queue-failed';
          cancelRetry(id);
          await pending.put(id, { revision: initial.revision, workspaceId: ws });
        }
        if (changed() || !archived(id) || running(id) || hasInput(agents.get(id)) || original?.seq !== seq) {
          await pending.delete(id);
          return { code: 'changed' };
        }
        return { code: 'pending', archived: true };
      }
      if (held(id)) return await defer();
      stage = 'open-failed';
      if (ticket || token.released) {
        // A read open joins the persistence backend's asynchronous writer close.
        const reader = await persistence.open(id, 'read');
        await reader.close();
      }
      if (changed() || !archived(id) || held(id)) return { code: 'changed' };
      try { handle = await persistence.open(id, 'write'); }
      catch (error) {
        if (error?.name !== 'SessionAlreadyOwnedError') throw error;
        if (changed() || !archived(id) || held(id)) return { code: 'changed' };
        return await defer();
      }
      stage = 'list-failed';
      const current = await locate(persistence, id);
      if (current.code) return current;
      if (current.dir !== initial.dir || current.revision !== initial.revision) return { code: 'changed' };
      stage = 'activity-failed';
      const last = await activity(id);
      if (last) return last;
      if (changed() || !archived(id) || held(id)) return { code: 'changed' };
      // No await between the last check and removing this exact directory from the namespace.
      // Moving first also prevents recursive removal from touching a newly created session.
      stage = 'rm-failed';
      const isolated = path.join(path.dirname(current.dir), `.sesdel-${randomUUID()}`);
      renameSync(current.dir, isolated);
      try { rmSync(isolated, { recursive: true }); }
      catch (error) {
        try { renameSync(isolated, current.dir); } catch { console.error('[dsh-session-delete] cleanup failed', isolated); }
        throw error;
      }
      result = { code: 'deleted', warnings };
    } catch (error) {
      if (error?.name === 'WorkspaceActiveSessionError') return { code: 'active', activity: error.activity?.map(a => a.kind) };
      if (error?.name === 'SessionAlreadyOwnedError') return { code: 'busy' };
      if (['WorkspaceUnknownSessionError', 'SessionPersistenceNotFoundError'].includes(error?.name)) return { code: 'missing' };
      console.warn('[dsh-session-delete]', id, stage, error);
      return { code: stage };
    } finally {
      if (handle) {
        try { await handle.close(); } catch { warnings.push({ id, code: 'close-failed' }); }
      }
    }
    if (ws !== null) {
      try { await registry.get(ws)?.detachSession(id); }
      catch { warnings.push({ id, code: 'cleanup-failed' }); }
    }
    try { await registry.unarchiveSession(id); }
    catch { warnings.push({ id, code: 'cleanup-failed' }); }
    return result;
  }

  async function run(id, action, ws, ticket, attempt = 0) {
    if (processing.has(id) || stopped) return { code: 'busy' };
    const token = { cancelled: false, done: Promise.withResolvers() };
    processing.set(id, token);
    try {
      let result = await processOne(id, action, ws, token, ticket);
      // A writer may close before the queue write commits.
      if (result.code === 'pending' && token.released && !stopped) {
        ticket = pending.get(id);
        result = ticket ? await processOne(id, 'delete-archived', ws, token, ticket) : { code: 'changed' };
      }
      if (ticket && result.code === 'busy' && pending.get(id)) result = { code: 'pending' };
      if (result.code === 'pending' && !held(id) && !token.cancelled) retryWriter(id, attempt);
      if (!stopped && (ticket || result.code === 'deleted') && result.code !== 'pending' && pending.get(id)) {
        cancelRetry(id);
        await pending.delete(id);
      }
      return result;
    } finally {
      processing.delete(id);
      token.done.resolve();
    }
  }

  async function resume(id, attempt = 0) {
    if (stopped) return;
    const ticket = pending.get(id);
    if (!ticket) return;
    if (processing.has(id)) return retryWriter(id, attempt);
    const result = await run(id, 'delete-archived', ticket.workspaceId, ticket, attempt);
    if (!['pending', 'deleted'].includes(result.code)) console.warn('[dsh-session-delete] retained', id, result.code);
  }

  // Unarchive admission runs inside the registry mutation queue. Never await a
  // deletion there: it can itself be waiting for a registry operation.
  ctx.on('workspace/session-unarchiving', async ({ sessionId }) => {
    cancelRetry(sessionId);
    unarchiving.add(sessionId);
    const token = processing.get(sessionId);
    if (token) token.cancelled = true;
    if (token || pending.get(sessionId)) await pending.delete(sessionId);
  });
  ctx.on('workspace/session-archived', ({ sessionId }) => { unarchiving.delete(sessionId); });
  ctx.on('session/disposed', ({ id }) => {
    const token = processing.get(id);
    if (token) token.released = true;
    else if (!stopped && pending.get(id)) return resume(id).catch(console.error);
  }, { global: true });
  return {
    owner, run, resume, archived,
    async stop() {
      stopped = true;
      for (const id of retries.keys()) cancelRetry(id);
      await Promise.all([...processing.values()].map(token => token.done.promise));
    },
  };
}

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    if ((length += chunk.length) > 1024 * 1024) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

function send(res, status, json) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(json));
}

async function route(ctx, ops, action, req, res) {
  if (req.method !== 'POST') return send(res, 405, { ok: false, code: 'method' });
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json' || req.headers['sec-fetch-site'] === 'cross-site') {
    return send(res, 403, { ok: false, code: 'request' });
  }
  const body = await readBody(req);
  const single = action === 'delete';
  if (!valid(single ? body?.sessionId : body?.workspaceId) || (!single &&
      (!Array.isArray(body.sessionIds) || !body.sessionIds.every(valid)))) {
    return send(res, 400, { ok: false, code: 'bad-args' });
  }
  const ws = single ? ops.owner(body.sessionId) : body.workspaceId;
  if (single && ('workspaceId' in body && body.workspaceId !== ws)) {
    return send(res, 409, { ok: false, code: 'changed' });
  }
  if (single && ('wasArchived' in body && body.wasArchived !== ops.archived(body.sessionId))) {
    return send(res, 409, { ok: false, code: 'changed' });
  }
  if (action === 'delete-all' && body.archivedSessionIds !== undefined &&
      (!Array.isArray(body.archivedSessionIds) || !body.archivedSessionIds.every(valid))) {
    return send(res, 400, { ok: false, code: 'bad-args' });
  }
  const workspace = ws === null ? null : ctx.workspaceRegistry.get(ws);
  if (!single && !workspace) return send(res, 404, { ok: false, code: 'unknown-workspace' });
  const members = new Set(workspace?.sessionIds);
  const ids = single ? [body.sessionId] : [...new Set(body.sessionIds)];
  const expectedArchived = new Set(action === 'delete-all'
    ? (body.archivedSessionIds ?? ctx.workspaceRegistry.archivedSessionIds)
    : []);
  const report = { ok: true, archived: 0, deleted: 0, pending: 0, pendingIds: [], active: 0, missing: 0, changed: 0, failed: [], warnings: [] };
  for (const id of ids) {
    if (!single && (!members.has(id) || (action === 'delete-archived' && !ops.archived(id)) ||
        (action === 'delete-all' && expectedArchived.has(id) !== ops.archived(id)))) {
      report.changed++;
      continue;
    }
    const result = await ops.run(id, action, ws);
    if (result.code === 'pending') report.pendingIds.push(id);
    if (single && !['deleted', 'pending'].includes(result.code)) {
      const status = result.code === 'missing' ? 404 : ['active', 'changed', 'busy'].includes(result.code) ? 409 : 500;
      return send(res, status, { ok: false, ...result, ...(ops.archived(id) ? { archived: true } : {}) });
    }
    if (typeof report[result.code] === 'number') report[result.code]++;
    else report.failed.push({ id, code: result.code, archived: result.archived ?? ops.archived(id) });
    report.warnings.push(...(result.warnings ?? []));
  }
  return send(res, report.pending && single ? 202 : 200, report);
}

export const name = 'dsh-session-delete';
export const inject = ['webServer', 'sessionPersistence', 'workspaceRegistry', 'sessions', 'agents', 'storageDomain'];
export async function apply(ctx) {
  const domain = await ctx.storageDomain.open(pendingSpec);
  let ops;
  const close = async () => {
    await ops?.stop();
    await domain.close();
  };
  try {
    const pending = domain.table('pending');
    ops = operations(ctx, pending);
    ctx.effect(() => close, 'session-delete.close');
    for (const action of ['delete', 'delete-all', 'delete-archived', 'archive-all']) {
      ctx.effect(() => ctx.webServer.register({
        kind: 'exact', path: `/dsh-session-delete/${action}`, auth: 'required',
        async handler(req, res, peer) {
          if (peer?.principal?.kind !== 'owner') {
            send(res, 403, { ok: false, code: 'forbidden' });
            return;
          }
          try { await route(ctx, ops, action, req, res); }
          catch (error) {
            console.error('[dsh-session-delete]', error);
            if (!res.headersSent) send(res, 500, { ok: false, code: 'internal' });
          }
        },
      }), `session-delete.${action}`);
    }
    for (const id of pending.keys()) await ops.resume(id);
  } catch (error) {
    await close();
    throw error;
  }
}

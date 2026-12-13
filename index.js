/**
 * dsh-session-delete 0.2.0 — 工作区侧栏「删除会话 / 归档全部会话 / 删除全部会话」（Host 半）
 *
 * 面向 DSH 0.3.x 重写，与原 0.1.0（DSH 0.1.0-rc.6）的差异：
 *   1. `sessionPersistence` 已无 `locate()`。改用 `list()` 快照上的
 *      `location: { kind: 'jsonl', path }` 定位会话日志文件；
 *   2. 删除不再经 `shell` 服务执行 rm/Remove-Item，直接用 `node:fs` 的
 *      `rm(dir, { recursive: true })`，少一层版本耦合；
 *   3. 删除前做布局校验（目录名必须等于会话 id、目录内必须有 session.*.jsonl、
 *      不得含子目录），任何不符都拒绝删除，绝不猜路径。
 *
 * 路由（同源 fetch，客户端半见 client.js）：
 *   POST /dsh-session-delete/delete       { sessionId }
 *   POST /dsh-session-delete/delete-all   { workspaceId }
 *   POST /dsh-session-delete/archive-all  { workspaceId }
 *
 * 依赖服务：webServer、sessionPersistence、workspaceRegistry、sessions。
 */
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';

const MODULE = '[dsh-session-delete]';
/** 会话日志文件名：session.v4.jsonl.zstd / session.jsonl / … */
const SESSION_LOG = /^session\..+\.jsonl(\.zstd)?$/;

function log(...args) {
  console.error(MODULE, ...args);
}

function textOf(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v.text === 'string') return v.text;
  try {
    return String(v);
  } catch {
    return '';
  }
}

/**
 * 从 list() 快照解析出可安全删除的会话目录。
 * 返回 { dir } 或 { code, detail? }；任何不确定一律返回错误码，不返回路径。
 */
async function resolveSessionDir(persistence, id) {
  const snapshots = await persistence.list();
  const snap = Array.isArray(snapshots)
    ? snapshots.find((s) => s !== null && s !== undefined && s.header !== undefined && s.header.id === id)
    : undefined;
  if (snap === undefined) return { code: 'missing' };

  const location = snap.location;
  if (location === undefined || location === null || location.kind !== 'jsonl') return { code: 'no-location' };
  if (typeof location.path !== 'string' || location.path === '') return { code: 'no-location' };

  const dir = path.dirname(location.path);
  if (path.basename(dir) !== id) {
    return { code: 'unsafe-path', detail: `目录名 ${path.basename(dir)} 与会话 id 不一致` };
  }

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (e) {
    return { code: 'no-dir', detail: textOf(e && e.message) };
  }
  if (entries.some((e) => e.isDirectory())) {
    return { code: 'unsafe-path', detail: '会话目录内含子目录，布局与预期不符' };
  }
  const logs = entries.filter((e) => e.isFile() && SESSION_LOG.test(e.name));
  if (logs.length === 0) {
    return { code: 'unsafe-path', detail: '会话目录内没有 session.*.jsonl 日志' };
  }
  return { dir };
}

/**
 * 删除一个会话：live 拒绝 → 定位并校验目录 → rm → 归档 + 从工作区账目 detach。
 * 先删文件后簿记，失败时行仍可见，错误直达对话框。
 */
async function deleteOne(deps, id, report) {
  if (deps.sessions.get(id) !== undefined) {
    report.live.push(id);
    return;
  }

  let found;
  try {
    found = await resolveSessionDir(deps.persistence, id);
  } catch (e) {
    report.failed.push({ id, code: 'list-failed', detail: textOf(e && e.message) });
    return;
  }
  if (found.code === 'missing') {
    report.missing.push(id);
    return;
  }
  if (found.code !== undefined) {
    report.failed.push({ id, code: found.code, detail: found.detail });
    return;
  }

  try {
    await rm(found.dir, { recursive: true, force: true });
  } catch (e) {
    report.failed.push({ id, code: 'rm-failed', detail: textOf(e && e.message) });
    return;
  }

  /* 文件已删，做簿记：归档隐藏 + 工作区账目 detach。失败仅影响显示。 */
  try {
    await deps.registry.archiveSession(id);
  } catch {
    /* 已归档、仍有活动、或竞态：忽略 */
  }
  try {
    for (const w of deps.registry.list()) {
      const ids = w === null || w === undefined ? undefined : w.sessionIds;
      if (Array.isArray(ids) && ids.includes(id)) {
        await w.detachSession(id);
        break;
      }
    }
  } catch {
    /* 下次重启自愈 */
  }
  report.deleted.push(id);
}

/** 收集并解析 JSON 请求体；空体返回 {}，非法 JSON 返回 null。 */
async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function nonEmptyString(v) {
  return typeof v === 'string' && v !== '';
}

export default {
  name: 'dsh-session-delete',
  inject: ['webServer', 'sessionPersistence', 'workspaceRegistry', 'sessions'],
  apply(ctx) {
    const deps = {
      persistence: ctx.sessionPersistence,
      registry: ctx.workspaceRegistry,
      sessions: ctx.sessions,
    };

    const routes = [
      {
        path: '/dsh-session-delete/delete',
        handler: async (req, res) => {
          const body = await readJsonBody(req);
          if (body === null || !nonEmptyString(body.sessionId)) {
            sendJson(res, 400, { ok: false, code: 'bad-args' });
            return;
          }
          const report = { deleted: [], live: [], missing: [], failed: [] };
          await deleteOne(deps, body.sessionId, report);
          if (report.deleted.length > 0) sendJson(res, 200, { ok: true });
          else if (report.live.length > 0) sendJson(res, 409, { ok: false, code: 'live' });
          else if (report.missing.length > 0) sendJson(res, 404, { ok: false, code: 'missing' });
          else {
            const f = report.failed[0];
            sendJson(res, 500, {
              ok: false,
              code: f === undefined ? 'unknown' : f.code,
              detail: f === undefined || f.detail === undefined ? '' : f.detail,
            });
          }
        },
      },
      {
        path: '/dsh-session-delete/delete-all',
        handler: async (req, res) => {
          const body = await readJsonBody(req);
          if (body === null || !nonEmptyString(body.workspaceId)) {
            sendJson(res, 400, { ok: false, code: 'bad-args' });
            return;
          }
          const w = deps.registry.get(body.workspaceId);
          if (w === undefined || w === null) {
            sendJson(res, 404, { ok: false, code: 'unknown-workspace' });
            return;
          }
          const report = { deleted: [], live: [], missing: [], failed: [] };
          const ids = Array.isArray(w.sessionIds) ? [...w.sessionIds] : [];
          for (const id of ids) await deleteOne(deps, id, report);
          sendJson(res, 200, {
            ok: true,
            deleted: report.deleted.length,
            live: report.live.length,
            missing: report.missing.length,
            failed: report.failed,
          });
        },
      },
      {
        path: '/dsh-session-delete/archive-all',
        handler: async (req, res) => {
          const body = await readJsonBody(req);
          if (body === null || !nonEmptyString(body.workspaceId)) {
            sendJson(res, 400, { ok: false, code: 'bad-args' });
            return;
          }
          const w = deps.registry.get(body.workspaceId);
          if (w === undefined || w === null) {
            sendJson(res, 404, { ok: false, code: 'unknown-workspace' });
            return;
          }
          const archivedSet = new Set(deps.registry.archivedSessionIds || []);
          const ids = Array.isArray(w.sessionIds) ? [...w.sessionIds] : [];
          let count = 0;
          const failed = [];
          for (const id of ids) {
            if (archivedSet.has(id)) continue;
            try {
              await deps.registry.archiveSession(id);
              count += 1;
            } catch {
              failed.push(id);
            }
          }
          sendJson(res, 200, { ok: true, archived: count, failed });
        },
      },
    ];

    for (const r of routes) {
      ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: r.path, handler: r.handler }));
    }
    log('host ready (0.2.0): POST /dsh-session-delete/{delete,delete-all,archive-all}');
  },
};

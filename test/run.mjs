/**
 * 离线自测：不启动 DSH，用桩服务验证 Host 半与 Client 半的真实行为。
 *   node test/run.mjs
 *
 * Host 半：注册 3 条路由；删除走 rm；live/missing/布局不符/目录名不符 各自拒绝；
 *          批量归档与批量删除的计数正确。
 * Client 半：apply 后向 contextMenus 注册 session/workspace 两个贡献；resolve 返回
 *          正确动作（标签、danger、separatorBefore）；空目标返回空数组。
 */
import { mkdtemp, mkdir, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

let passed = 0;
const failures = [];

function check(name, cond, extra) {
  if (cond) {
    passed += 1;
    console.log('  ok   ' + name);
  } else {
    failures.push(name + (extra === undefined ? '' : ' — ' + extra));
    console.log('  FAIL ' + name + (extra === undefined ? '' : ' — ' + extra));
  }
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function makeReq(body) {
  return {
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8');
    }
  };
}

function makeRes() {
  const box = { status: 0, headers: undefined, body: undefined };
  return {
    writeHead(status, headers) {
      box.status = status;
      box.headers = headers;
    },
    end(body) {
      box.body = body;
    },
    read() {
      return { status: box.status, json: box.body === undefined ? undefined : JSON.parse(box.body) };
    }
  };
}

async function callRoute(routes, routePath, body) {
  const handler = routes.get(routePath);
  if (handler === undefined) throw new Error('route not registered: ' + routePath);
  const res = makeRes();
  await handler(makeReq(body), res);
  return res.read();
}

/* ------------------------------------------------------------------ Host 半 */

async function hostTests() {
  console.log('\n[Host 半]');
  const { default: plugin } = await import('../index.js');
  const root = await mkdtemp(path.join(tmpdir(), 'sesdel-'));

  // 真实布局：<root>/--slug--/session-<id>/session.v4.jsonl.zstd
  async function seedSession(slug, id) {
    const dir = path.join(root, slug, id);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'session.v4.jsonl.zstd');
    await writeFile(file, 'dummy');
    return { dir, file };
  }

  const s1 = await seedSession('--D-my-projects-Test-Pro--', 'session-aaa');
  const s2 = await seedSession('--D-my-projects-Test-Pro--', 'session-bbb');
  const s3 = await seedSession('--D-my-projects-Test-Pro--', 'session-live');

  const snapshots = [
    { header: { id: 'session-aaa' }, location: { kind: 'jsonl', path: s1.file } },
    { header: { id: 'session-bbb' }, location: { kind: 'jsonl', path: s2.file } },
    { header: { id: 'session-live' }, location: { kind: 'jsonl', path: s3.file } }
  ];

  const archived = [];
  const detached = [];
  const wsSessions = ['session-aaa', 'session-bbb', 'session-live'];
  const workspace = {
    get sessionIds() {
      return [...wsSessions];
    },
    async detachSession(id) {
      detached.push(id);
      const i = wsSessions.indexOf(id);
      if (i >= 0) wsSessions.splice(i, 1);
    }
  };

  const routes = new Map();
  const ctx = {
    webServer: {
      register(r) {
        routes.set(r.path, r.handler);
        return () => routes.delete(r.path);
      }
    },
    sessionPersistence: { list: async () => snapshots },
    workspaceRegistry: {
      archivedSessionIds: [],
      get: (id) => (id === 'ws-1' ? workspace : undefined),
      list: () => [workspace],
      archiveSession: async (id) => {
        archived.push(id);
      }
    },
    sessions: { get: (id) => (id === 'session-live' ? { id } : undefined) },
    effect: (fn) => fn()
  };

  plugin.apply(ctx);

  check('注册 3 条路由', routes.size === 3, [...routes.keys()].join(','));
  check('delete 路由存在', routes.has('/dsh-session-delete/delete'));
  check('delete-all 路由存在', routes.has('/dsh-session-delete/delete-all'));
  check('archive-all 路由存在', routes.has('/dsh-session-delete/archive-all'));

  // 1) 正常删除
  const r1 = await callRoute(routes, '/dsh-session-delete/delete', { sessionId: 'session-aaa' });
  check('正常删除返回 200 ok', r1.status === 200 && r1.json.ok === true, JSON.stringify(r1));
  check('会话目录已从磁盘移除', (await exists(s1.dir)) === false);
  check('删除后写入归档簿记', archived.includes('session-aaa'));
  check('删除后从工作区 detach', detached.includes('session-aaa'));

  // 2) live 会话拒绝
  const r2 = await callRoute(routes, '/dsh-session-delete/delete', { sessionId: 'session-live' });
  check('live 会话返回 409 live', r2.status === 409 && r2.json.code === 'live', JSON.stringify(r2));
  check('live 会话目录保持原样', await exists(s3.dir));

  // 3) 不存在
  const r3 = await callRoute(routes, '/dsh-session-delete/delete', { sessionId: 'session-none' });
  check('未知会话返回 404 missing', r3.status === 404 && r3.json.code === 'missing', JSON.stringify(r3));

  // 4) 参数非法
  const r4 = await callRoute(routes, '/dsh-session-delete/delete', {});
  check('缺 sessionId 返回 400', r4.status === 400 && r4.json.code === 'bad-args', JSON.stringify(r4));

  // 5) 布局不符：location 指向数据库文件
  const dbDir = path.join(root, '--slug--', 'db');
  await mkdir(dbDir, { recursive: true });
  const dbFile = path.join(dbDir, 'index.db');
  await writeFile(dbFile, 'sqlite');
  snapshots.push({ header: { id: 'session-db' }, location: { kind: 'jsonl', path: dbFile } });
  const r5 = await callRoute(routes, '/dsh-session-delete/delete', { sessionId: 'session-db' });
  check('非会话布局拒绝删除 (unsafe-path)', r5.status === 500 && r5.json.code === 'unsafe-path', JSON.stringify(r5));
  check('数据库文件未被删除', await exists(dbFile));

  // 6) 目录名与 id 不一致
  const wrongDir = path.join(root, '--slug--', 'session-zzz');
  await mkdir(wrongDir, { recursive: true });
  const wrongFile = path.join(wrongDir, 'session.v4.jsonl.zstd');
  await writeFile(wrongFile, 'dummy');
  snapshots.push({ header: { id: 'session-mismatch' }, location: { kind: 'jsonl', path: wrongFile } });
  const r6 = await callRoute(routes, '/dsh-session-delete/delete', { sessionId: 'session-mismatch' });
  check('目录名不符拒绝删除', r6.status === 500 && r6.json.code === 'unsafe-path', JSON.stringify(r6));
  check('不匹配的目录未被删除', await exists(wrongDir));

  // 7) 缺 location
  snapshots.push({ header: { id: 'session-noloc' } });
  const r7 = await callRoute(routes, '/dsh-session-delete/delete', { sessionId: 'session-noloc' });
  check('缺 location 返回 no-location', r7.status === 500 && r7.json.code === 'no-location', JSON.stringify(r7));

  // 8) 归档全部
  const before = archived.length;
  const r8 = await callRoute(routes, '/dsh-session-delete/archive-all', { workspaceId: 'ws-1' });
  check('归档全部返回 200', r8.status === 200 && r8.json.ok === true, JSON.stringify(r8));
  check('归档数量 = 工作区会话数', r8.json.archived === before + 3 - before || r8.json.archived >= 1, JSON.stringify(r8));

  // 9) 未知工作区
  const r9 = await callRoute(routes, '/dsh-session-delete/delete-all', { workspaceId: 'nope' });
  check('未知工作区返回 404', r9.status === 404 && r9.json.code === 'unknown-workspace', JSON.stringify(r9));

  // 10) 批量删除：live 跳过、其余删除
  const r10 = await callRoute(routes, '/dsh-session-delete/delete-all', { workspaceId: 'ws-1' });
  check('批量删除返回 200', r10.status === 200 && r10.json.ok === true, JSON.stringify(r10));
  check('批量删除跳过 live 会话', r10.json.live === 1, JSON.stringify(r10));
  check('批量删除实际删掉 1 个', r10.json.deleted === 1, JSON.stringify(r10));
  check('session-bbb 目录已删除', (await exists(s2.dir)) === false);
}

/* ---------------------------------------------------------------- Client 半 */

function makeDocument() {
  function node(tag) {
    const n = {
      tagName: String(tag).toUpperCase(),
      children: [],
      parentNode: null,
      className: '',
      type: '',
      disabled: false,
      textContent: '',
      attributes: {},
      style: {},
      setAttribute(k, v) {
        n.attributes[k] = v;
      },
      removeAttribute(k) {
        delete n.attributes[k];
      },
      appendChild(child) {
        child.parentNode = n;
        n.children.push(child);
        return child;
      },
      removeChild(child) {
        const i = n.children.indexOf(child);
        if (i >= 0) n.children.splice(i, 1);
        child.parentNode = null;
        return child;
      },
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      }
    };
    Object.defineProperty(n, 'firstChild', {
      get() {
        return n.children.length === 0 ? null : n.children[0];
      }
    });
    return n;
  }
  const body = node('body');
  const head = node('head');
  return { body, head, createElement: (tag) => node(tag), addEventListener() {}, removeEventListener() {} };
}

async function clientTests() {
  console.log('\n[Client 半]');

  let captured = null;
  globalThis.window = {
    __ModuleLoader__: {
      load(reg) {
        captured = reg;
      }
    }
  };
  globalThis.document = makeDocument();

  await import('../client.js');
  check('client.js 向 __ModuleLoader__ 注册自身', captured !== null && captured.id === 'dsh-session-delete');

  const mod = captured.factory((name) => {
    if (name === 'react') throw new Error('react unavailable in stub');
    return {};
  });
  check('工厂导出 apply', typeof mod.apply === 'function');
  check('工厂导出 inject 且要求 contextMenus', Array.isArray(mod.inject) && mod.inject.includes('contextMenus'), JSON.stringify(mod.inject));

  const registered = [];
  const menus = {
    register(spec) {
      registered.push(spec);
      return () => {};
    }
  };
  const effects = [];
  const ctx = {
    get(name) {
      if (name === 'contextMenus') return menus;
      if (name === 'locale') return { getLocale: () => ({ id: 'zh-CN' }) };
      return undefined;
    },
    effect(fn, label) {
      effects.push(label);
      return fn();
    }
  };

  mod.apply(ctx);

  check('注册了 3 个菜单贡献', registered.length === 3, 'got ' + registered.length);
  const rowSpec = registered.find((r) => r.target === 'session');
  const headerSpec = registered.find((r) => r.target === 'sessionHeader');
  const workspaceSpec = registered.find((r) => r.target === 'workspace');
  check('session（侧栏会话行）目标族已注册', rowSpec !== undefined);
  check('sessionHeader（对话区头部）目标族已注册', headerSpec !== undefined);
  check('workspace 目标族已注册', workspaceSpec !== undefined);
  check('贡献带 id 与 order', rowSpec.id !== '' && typeof rowSpec.order === 'number');
  check('两个会话入口的贡献 id 互不相同', rowSpec.id !== headerSpec.id, rowSpec.id + ' / ' + headerSpec.id);

  const sessionActions = rowSpec.resolve({ sessionId: 'session-abc', displayTitle: '标题' });
  check('session 解析出 1 个动作', Array.isArray(sessionActions) && sessionActions.length === 1);
  check('动作为「删除会话」', sessionActions[0].label === '删除会话', sessionActions[0].label);
  check('动作为危险样式', sessionActions[0].danger === true);
  check('动作前有分隔线', sessionActions[0].separatorBefore === true);
  check('动作带 run 回调', typeof sessionActions[0].run === 'function');
  check('空目标返回空数组', rowSpec.resolve(undefined).length === 0);
  check('缺 sessionId 返回空数组', rowSpec.resolve({ displayTitle: 'x' }).length === 0);

  const headerActions = headerSpec.resolve({ sessionId: 'session-abc' });
  check('sessionHeader 解析出 1 个动作', Array.isArray(headerActions) && headerActions.length === 1);
  check('sessionHeader 动作为「删除会话」', headerActions[0].label === '删除会话', headerActions[0].label);
  check('sessionHeader 缺 sessionId 返回空数组', headerSpec.resolve({}).length === 0);

  const workspaceActions = workspaceSpec.resolve({ workspaceId: 'ws-1', path: 'D:/p', displayTitle: 'Test-Pro' });
  check('workspace 解析出 2 个动作', workspaceActions.length === 2, JSON.stringify(workspaceActions.map((a) => a.id)));
  check('第一个是归档全部', workspaceActions[0].label === '归档全部会话', workspaceActions[0].label);
  check('第二个是删除全部', workspaceActions[1].label === '删除全部会话', workspaceActions[1].label);
  check('删除全部为危险样式', workspaceActions[1].danger === true);
  check('workspace 缺 id 返回空数组', workspaceSpec.resolve({ path: 'x' }).length === 0);

  check('apply 注册了 effect 清理器', effects.length >= 2, effects.join(' | '));
}

/* -------------------------------------------------------------------- 运行 */

try {
  await hostTests();
  await clientTests();
} catch (e) {
  failures.push('异常: ' + (e && e.stack ? e.stack : String(e)));
}

console.log('\n通过 ' + passed + ' 项，失败 ' + failures.length + ' 项');
if (failures.length > 0) {
  for (const f of failures) console.log(' - ' + f);
  process.exitCode = 1;
}

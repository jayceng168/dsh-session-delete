# dsh-session-delete

DSH（DeepSeek Harness）插件：在左侧工作区侧栏的右键菜单里提供

- **会话行** → 删除会话（永久删除该会话的本地日志目录）
- **工作区行** → 归档全部会话 / 删除全部会话

## 0.2.0 重写说明（适配 DSH 0.3.x）

0.1.0 是按 DSH 0.1.0-rc.6 写的，在 0.3.x 上**静默失效**，原因有三处：

| 位置 | 0.1.0 的做法 | 0.3.x 的现实 |
| --- | --- | --- |
| 菜单注入 | `MutationObserver` 克隆菜单 DOM：`div[role="menu"]` → `div[role="presentation"]` → `div > button` | 菜单改由 `ctx.contextMenus` 数据注册渲染，DOM 里**已无** `role="presentation"`，观察器永远匹配不到 |
| 会话定位 | `ctx.sessionPersistence.locate(header)` 取路径 | 服务已**没有** `locate()`，只有 `create/open/stat/list/flush`；路径要从 `list()` 快照的 `location.path` 取 |
| 删除文件 | `ctx.shell.run('Remove-Item'/'rm')` | 可用，但多一层版本耦合；本版直接用 `node:fs` 的 `rm(dir, {recursive:true})` |

本版改为：

- **Client 半**用官方菜单服务 `ctx.contextMenus.register({ id, target, order, resolve })`，
  `target` 取 `'sessionHeader'`（会话行）/ `'workspace'`（工作区行）——
  这是 `dsh-client-ui-workspace` 实际注册的目标族名，`'session'` 不存在，
  写错会导致菜单项永不出现；`resolve(value)` 返回动作数组
  （`{ id, label, danger, separatorBefore, icon, run }`），随插件卸载自动撤销。
- **Host 半**用 `sessionPersistence.list()` 的 `location.path` 定位会话目录，
  校验通过后 `rm` 整目录，再做 `archiveSession` + `detachSession` 簿记。

## 安全规则（宁可不删，也不猜路径）

删除前逐条校验，任何一条不满足都返回 `unsafe-path` 并**什么都不做**：

1. 该会话在 `sessionPersistence.list()` 快照中存在；
2. 快照带 `location.kind === 'jsonl'` 且 `location.path` 非空；
3. `dirname(location.path)` 的目录名**必须等于**会话 id；
4. 该目录内**至少有一个** `session.*.jsonl`（或 `.jsonl.zstd`）日志文件；
5. 该目录内**不含子目录**（防止误删上层目录或数据库目录）。

另外，会话若在当前进程内 live（`ctx.sessions.get(id) !== undefined`），一律拒绝（HTTP 409 `live`）。

## 路由（Host 半，同源 fetch）

| 方法 | 路径 | 请求体 | 成功响应 |
| --- | --- | --- | --- |
| POST | `/dsh-session-delete/delete` | `{ sessionId }` | `{ ok: true }` |
| POST | `/dsh-session-delete/delete-all` | `{ workspaceId }` | `{ ok: true, deleted, live, missing, failed }` |
| POST | `/dsh-session-delete/archive-all` | `{ workspaceId }` | `{ ok: true, archived, failed }` |

失败码：`bad-args`(400) / `missing`(404) / `unknown-workspace`(404) / `live`(409) /
`no-location` / `no-dir` / `unsafe-path` / `rm-failed` / `list-failed`(500)。

## 安装

随包带 `cordis.patch.yml`（`dsh.bundle.patch`），用 `dsh plugin --profile <profile> add <本包>` 安装后重启 DSH 即可。
也可以手动把 `- insert: [{ id: dsh-session-delete, name: dsh-session-delete }]` 加进 profile 的 `cordis.patch.yml`。

## 离线自测

```bash
node test/run.mjs
```

桩掉 `webServer` / `sessionPersistence` / `workspaceRegistry` / `sessions` 与浏览器 `window`、`document`，
真实跑一遍：路由注册、正常删除、live 拒绝、缺失、布局不符、目录名不符、批量归档、批量删除，
以及 client 半的菜单贡献与 `resolve` 返回值。

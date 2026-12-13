/**
 * dsh-session-delete 0.2.0 — 工作区侧栏「删除会话 / 归档全部会话 / 删除全部会话」（Client 半）
 *
 * 面向 DSH 0.3.x 重写。原 0.1.0 靠 MutationObserver 克隆菜单 DOM（认
 * `div[role="menu"]` → `div[role="presentation"]` → `div > button`），而 0.3.x 的
 * 菜单改由 `ctx.contextMenus` 数据注册渲染，DOM 里已无 role="presentation"，
 * 注入必然落空且静默失败。本版改用官方菜单服务：
 *
 *   ctx.contextMenus.register({ id, target, order, resolve })
 *     - target 是目标族字符串：'session' | 'sessionHeader' | 'workspace'
 *     - resolve 收到该目标族的 value：
 *         session       → { sessionId, displayTitle }（侧栏会话行）
 *         sessionHeader → { sessionId }（对话区头部「更多」，标题不在 value 里）
 *         workspace     → { workspaceId, path, displayTitle }（侧栏工作区行）
 *     - 返回动作数组，动作字段：
 *         { id, label, danger?, disabled?, icon?, separatorBefore?, run }
 *
 * 确认对话框仍是自绘 DOM（不依赖任何 UI 包），成功后走同源 fetch 调 Host 半。
 * 注册 id 必须与组合行 name 完全一致：'dsh-session-delete'。
 */
window.__ModuleLoader__.load({
	id: "dsh-session-delete",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		var MODULE = "[dsh-session-delete]";

		var DICT = {
			zh: {
				deleteSession: "删除会话",
				archiveAll: "归档全部会话",
				deleteAll: "删除全部会话",
				delTitle: "删除会话",
				delBody: function (t) {
					return "将永久删除会话“" + t + "”的全部本地记录（含日志文件），不可恢复。";
				},
				archTitle: "归档全部会话",
				archBody: function (l) {
					return "将归档工作区“" + l + "”下全部未归档的会话。归档的会话不再显示，但记录保留。";
				},
				delAllTitle: "删除全部会话",
				delAllBody: function (l) {
					return "将永久删除工作区“" + l + "”下全部会话（含已归档）的本地记录，不可恢复。正在运行的会话将被跳过。";
				},
				cancel: "取消",
				ok: "好的",
				busy: "处理中…",
				errLive: "该会话正在本进程中运行或已被打开，无法删除。请先关闭该会话再试。",
				errMissing: "未找到该会话的持久化记录（可能从未写入磁盘）。",
				errWorkspace: "未找到该工作区。",
				errUnsafe: "拒绝删除：会话目录布局与预期不符，为避免误删已中止。",
				errRm: "删除会话文件失败。",
				errNetwork: "请求失败（服务不可达）。",
				errUnknown: "操作失败。",
				archResult: function (n, f) {
					return "已归档 " + n + " 个会话。" + (f > 0 ? "失败 " + f + " 个。" : "");
				},
				delAllResult: function (d, lv, f) {
					return "已删除 " + d + " 个" + (lv > 0 ? "，跳过运行中 " + lv + " 个" : "") + (f > 0 ? "，失败 " + f + " 个" : "") + "。";
				}
			},
			en: {
				deleteSession: "Delete Session",
				archiveAll: "Archive All Sessions",
				deleteAll: "Delete All Sessions",
				delTitle: "Delete session",
				delBody: function (t) {
					return "Permanently delete all local records (including the log file) of session “" + t + "”. This cannot be undone.";
				},
				archTitle: "Archive all sessions",
				archBody: function (l) {
					return "Archive every unarchived session in workspace “" + l + "”. Archived sessions are hidden but kept.";
				},
				delAllTitle: "Delete all sessions",
				delAllBody: function (l) {
					return "Permanently delete all sessions (archived included) in workspace “" + l + "”. Running sessions are skipped. This cannot be undone.";
				},
				cancel: "Cancel",
				ok: "OK",
				busy: "Working…",
				errLive: "This session is live in the current process and cannot be deleted. Close it first.",
				errMissing: "No persisted record found for this session.",
				errWorkspace: "Workspace not found.",
				errUnsafe: "Refused: the session directory does not match the expected layout, so nothing was deleted.",
				errRm: "Failed to remove session files.",
				errNetwork: "Request failed (service unreachable).",
				errUnknown: "Operation failed.",
				archResult: function (n, f) {
					return "Archived " + n + " session(s)." + (f > 0 ? " Failed: " + f + "." : "");
				},
				delAllResult: function (d, lv, f) {
					return "Deleted " + d + "." + (lv > 0 ? " Skipped running: " + lv + "." : "") + (f > 0 ? " Failed: " + f + "." : "");
				}
			}
		};

		/** 读服务：优先 ctx.get(name)，退回 ctx[name]。 */
		function service(ctx, name) {
			try {
				if (typeof ctx.get === "function") {
					var v = ctx.get(name);
					if (v !== undefined && v !== null) return v;
				}
			} catch (e) {}
			try {
				var direct = ctx[name];
				if (direct !== undefined && direct !== null) return direct;
			} catch (e) {}
			return null;
		}

		function detectLang(ctx) {
			try {
				var locale = service(ctx, "locale");
				if (locale !== null && typeof locale.getLocale === "function") {
					var snap = locale.getLocale();
					var id = typeof snap === "string" ? snap : snap !== null && snap !== undefined && typeof snap.id === "string" ? snap.id : "";
					if (id.toLowerCase().indexOf("en") === 0) return "en";
				}
			} catch (e) {}
			return "zh";
		}

		/** 同源 fetch 调 Host 半；网络异常返回 null。 */
		async function callApi(path, body) {
			var r;
			try {
				r = await fetch(path, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body)
				});
			} catch (e) {
				return null;
			}
			try {
				return await r.json();
			} catch (e) {
				return null;
			}
		}

		function apply(ctx) {
			if (typeof document === "undefined" || document.body === null) return;

			var L = DICT[detectLang(ctx)] || DICT.zh;

			var menus = service(ctx, "contextMenus");
			if (menus === null || typeof menus.register !== "function") {
				console.warn(MODULE, "contextMenus 服务不可用，菜单项未注册（DSH 版本过旧？）");
				return;
			}

			/* ---- 样式：自挂 <style data-plugin="dsh-session-delete">，随插件卸载移除 ---- */
			var styleTag = document.createElement("style");
			styleTag.setAttribute("data-plugin", "dsh-session-delete");
			styleTag.textContent = [
				".sesdel-overlay{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;}",
				".sesdel-modal{min-width:340px;max-width:460px;background:var(--dsw-alias-button-elevated-fill,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);border:1px solid var(--dsw-alias-border-l,rgba(0,0,0,.08));border-radius:12px;padding:20px;box-shadow:0 12px 40px rgba(0,0,0,.28);}",
				".sesdel-title{font-size:16px;font-weight:600;margin:0 0 8px;}",
				".sesdel-body{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary,#555);margin:0;white-space:pre-wrap;word-break:break-all;}",
				".sesdel-error{font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#d92d20);margin:8px 0 0;white-space:pre-wrap;word-break:break-all;}",
				".sesdel-footer{display:flex;justify-content:flex-end;gap:8px;margin-top:18px;}",
				".sesdel-btn{min-width:76px;height:30px;padding:0 12px;border-radius:8px;font-size:13px;cursor:pointer;border:1px solid var(--dsw-alias-border-l,rgba(9,9,11,.2));background:transparent;color:inherit;}",
				".sesdel-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.05));}",
				".sesdel-btn-primary{background:var(--dsw-alias-state-business-primary,#2f6fed);border-color:transparent;color:var(--dsw-alias-label-primary-inverted,#fff);}",
				".sesdel-btn-primary.sesdel-danger{background:var(--dsw-alias-state-error-primary,#d92d20);}",
				".sesdel-btn-primary:disabled{opacity:.55;cursor:default;}"
			].join("\n");
			document.head.appendChild(styleTag);

			var openModalClose = null;

			function openConfirm(cfg) {
				if (openModalClose !== null) openModalClose();
				var overlay = document.createElement("div");
				overlay.className = "sesdel-overlay";
				var modal = document.createElement("div");
				modal.className = "sesdel-modal";
				modal.setAttribute("role", "dialog");
				modal.setAttribute("aria-modal", "true");
				var title = document.createElement("div");
				title.className = "sesdel-title";
				title.textContent = cfg.title;
				var body = document.createElement("div");
				body.className = "sesdel-body";
				body.textContent = cfg.body;
				var err = document.createElement("div");
				err.className = "sesdel-error";
				err.setAttribute("role", "alert");
				var footer = document.createElement("div");
				footer.className = "sesdel-footer";
				var btnCancel = document.createElement("button");
				btnCancel.type = "button";
				btnCancel.className = "sesdel-btn";
				btnCancel.textContent = L.cancel;
				var btnOk = document.createElement("button");
				btnOk.type = "button";
				btnOk.className = "sesdel-btn sesdel-btn-primary" + (cfg.danger ? " sesdel-danger" : "");
				btnOk.textContent = cfg.confirm;
				footer.appendChild(btnCancel);
				footer.appendChild(btnOk);
				modal.appendChild(title);
				modal.appendChild(body);
				modal.appendChild(err);
				modal.appendChild(footer);
				overlay.appendChild(modal);

				function close() {
					document.removeEventListener("keydown", onKey);
					if (overlay.parentNode !== null) overlay.parentNode.removeChild(overlay);
					if (openModalClose === close) openModalClose = null;
				}
				function onKey(e) {
					if (e.key === "Escape") close();
				}
				overlay.addEventListener("click", function (e) {
					if (e.target === overlay) close();
				});
				document.addEventListener("keydown", onKey);
				btnCancel.addEventListener("click", close);
				btnOk.addEventListener("click", async function () {
					btnOk.disabled = true;
					btnOk.textContent = L.busy;
					err.textContent = "";
					try {
						var outcome = await cfg.run();
						if (typeof outcome === "string" && outcome !== "") {
							err.textContent = outcome;
							btnOk.disabled = false;
							btnOk.textContent = cfg.confirm;
							return;
						}
						if (outcome !== null && typeof outcome === "object" && typeof outcome.done === "string") {
							body.textContent = outcome.done;
							while (footer.firstChild !== null) footer.removeChild(footer.firstChild);
							var okBtn = document.createElement("button");
							okBtn.type = "button";
							okBtn.className = "sesdel-btn sesdel-btn-primary";
							okBtn.textContent = L.ok;
							okBtn.addEventListener("click", close);
							footer.appendChild(okBtn);
							okBtn.focus();
							return;
						}
						close();
					} catch (e2) {
						err.textContent = e2 !== null && e2 !== undefined && e2.message ? String(e2.message) : String(e2);
						btnOk.disabled = false;
						btnOk.textContent = cfg.confirm;
					}
				});
				openModalClose = close;
				document.body.appendChild(overlay);
				btnOk.focus();
			}

			function errorText(res) {
				if (res === null || res === undefined) return L.errNetwork;
				if (res.code === "live") return L.errLive;
				if (res.code === "missing") return L.errMissing;
				if (res.code === "unknown-workspace") return L.errWorkspace;
				if (res.code === "unsafe-path" || res.code === "no-location" || res.code === "no-dir") {
					return L.errUnsafe + (res.detail ? "\n" + String(res.detail).slice(0, 300) : "");
				}
				if (res.code === "rm-failed" || res.code === "list-failed") {
					return L.errRm + (res.detail ? "\n" + String(res.detail).slice(0, 300) : "");
				}
				return L.errUnknown + (res.code ? " (" + String(res.code) + ")" : "");
			}

			/* ---- 图标：可选。拿不到 react 或 slots 就退化为无图标，不影响功能 ---- */
			var icons = { trash: undefined, archive: undefined };
			(function initIcons() {
				var React = null;
				try {
					React = require("react");
				} catch (e) {
					React = null;
				}
				if (React === null) return;
				var slots = service(ctx, "slots");
				if (slots === null || typeof slots.inject !== "function" || typeof slots.register !== "function") return;

				function make(d) {
					return function Icon() {
						return React.createElement(
							"svg",
							{
								width: 16,
								height: 16,
								viewBox: "0 0 16 16",
								fill: "none",
								stroke: "currentColor",
								strokeWidth: 1.3,
								strokeLinecap: "round",
								strokeLinejoin: "round",
								"aria-hidden": "true"
							},
							React.createElement("path", { d: d })
						);
					};
				}

				function register(key, d) {
					try {
						ctx.effect(function () {
							return slots.inject("contextMenu.icon", function () {
								return slots.register({ name: "contextMenu.icon", key: key }, make(d));
							});
						}, "dsh-session-delete icon " + key);
						return { key: key };
					} catch (e) {
						console.warn(MODULE, "图标注册失败", key, e);
						return undefined;
					}
				}

				icons.trash = register(
					"dsh-session-delete.trash",
					"M2.5 4.2h11M6.3 2h3.4M4.2 4.2l.6 8.6c0 .7.6 1.2 1.2 1.2h4c.7 0 1.2-.5 1.2-1.2l.6-8.6M6.5 7v4.2M9.5 7v4.2"
				);
				icons.archive = register(
					"dsh-session-delete.archive",
					"M2.2 4.3h11.6M3.2 4.3v7.7c0 .9.7 1.6 1.6 1.6h6.4c.9 0 1.6-.7 1.6-1.6V4.3M6.4 7.8h3.2M2.2 4.3l.9-2.1h9.8l.9 2.1"
				);
			})();

			function confirmDeleteSession(value) {
				var name = typeof value.displayTitle === "string" && value.displayTitle !== "" ? value.displayTitle : typeof value.title === "string" && value.title !== "" ? value.title : value.sessionId;
				openConfirm({
					title: L.delTitle,
					body: L.delBody(name),
					confirm: L.deleteSession,
					danger: true,
					run: async function () {
						var res = await callApi("/dsh-session-delete/delete", { sessionId: value.sessionId });
						if (res !== null && res !== undefined && res.ok) return null;
						return errorText(res);
					}
				});
			}

			function confirmArchiveAll(value) {
				var name = typeof value.displayTitle === "string" && value.displayTitle !== "" ? value.displayTitle : value.path || value.workspaceId;
				openConfirm({
					title: L.archTitle,
					body: L.archBody(name),
					confirm: L.archiveAll,
					danger: false,
					run: async function () {
						var res = await callApi("/dsh-session-delete/archive-all", { workspaceId: value.workspaceId });
						if (res === null || res === undefined || !res.ok) return errorText(res);
						return { done: L.archResult(res.archived || 0, (res.failed || []).length) };
					}
				});
			}

			function confirmDeleteAll(value) {
				var name = typeof value.displayTitle === "string" && value.displayTitle !== "" ? value.displayTitle : value.path || value.workspaceId;
				openConfirm({
					title: L.delAllTitle,
					body: L.delAllBody(name),
					confirm: L.deleteAll,
					danger: true,
					run: async function () {
						var res = await callApi("/dsh-session-delete/delete-all", { workspaceId: value.workspaceId });
						if (res === null || res === undefined || !res.ok) return errorText(res);
						return { done: L.delAllResult(res.deleted || 0, res.live || 0, (res.failed || []).length) };
					}
				});
			}

			/* ---- 菜单注册：数据贡献，随插件卸载自动撤销 ---- */
			ctx.effect(function () {
				var disposers = [];

				// 侧栏会话行与对话区头部共用同一组动作；value 里 sessionId 是唯一必需字段。
				function sessionActions(value) {
					if (value === null || value === undefined) return [];
					if (typeof value.sessionId !== "string" || value.sessionId === "") return [];
					return [
						{
							id: "delete-session",
							label: L.deleteSession,
							danger: true,
							separatorBefore: true,
							icon: icons.trash,
							run: function () {
								confirmDeleteSession(value);
							}
						}
					];
				}

				function add(spec) {
					try {
						disposers.push(menus.register(spec));
					} catch (e) {
						console.error(MODULE, "菜单注册失败:", spec.id, e);
					}
				}

				// 侧栏会话行：dsh-client-ui-workspace 的 contextMenu.button 传的是
				// { kind: 'session', value: { sessionId, displayTitle } }。
				add({
					id: "dsh-session-delete.delete-session",
					target: "session",
					order: 700,
					resolve: sessionActions
				});

				// 对话区头部「更多」：dsh-client-ui-conversation 传的是
				// { kind: 'sessionHeader', value: { sessionId } }，只有 id 没有标题。
				add({
					id: "dsh-session-delete.delete-session-header",
					target: "sessionHeader",
					order: 700,
					resolve: sessionActions
				});

				add({
					id: "dsh-session-delete.workspace-actions",
					target: "workspace",
					order: 1000,
					resolve: function (value) {
						if (value === null || value === undefined) return [];
						if (typeof value.workspaceId !== "string" || value.workspaceId === "") return [];
						return [
							{
								id: "archive-all",
								label: L.archiveAll,
								separatorBefore: true,
								icon: icons.archive,
								run: function () {
									confirmArchiveAll(value);
								}
							},
							{
								id: "delete-all",
								label: L.deleteAll,
								danger: true,
								icon: icons.trash,
								run: function () {
									confirmDeleteAll(value);
								}
							}
						];
					}
				});

				return function () {
					for (var i = 0; i < disposers.length; i++) {
						try {
							disposers[i]();
						} catch (e) {}
					}
					disposers.length = 0;
				};
			}, "dsh-session-delete menus");

			ctx.effect(function () {
				return function () {
					if (openModalClose !== null) openModalClose();
					if (styleTag.parentNode !== null) styleTag.parentNode.removeChild(styleTag);
				};
			}, "dsh-session-delete cleanup");

			console.log(MODULE, "client ready (0.2.0, contextMenus)");
		}

		exports.apply = apply;
		exports.inject = ["contextMenus"];
		return module.exports;
	}
});

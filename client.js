/* Project and session menu contributions for DSH 0.3.x. */
window.__ModuleLoader__.load({
	id: "dsh-session-delete",
	factory(require) {
		const React = require("react");
		const h = React.createElement;
		const bulk = ["archive-all", "delete-archived", "delete-all"];
		const text = {
			zh: {
				delete: "删除会话",
				"archive-all": "归档全部空闲会话",
				"delete-archived": "仅删除已归档会话",
				"delete-all": "删除全部会话",
				project: "本项目 · ",
				scope: {
					delete: name => `仅删除会话“${name}”。`,
					"archive-all": n => `共 ${n} 个未归档会话。只归档其中的空闲会话，保留全部记录。`,
					"delete-archived": n => `仅删除这 ${n} 个已归档会话。未归档会话不受影响。`,
					"delete-all": n => `删除本项目的全部 ${n} 个会话，包括已归档会话。`
				},
				keep: "跳过有活动的会话。状态或归属发生变化的会话将保留。",
				warning: "删除完成后，本地会话记录和日志将无法恢复。",
				pendingHelp: "以下会话已归档，尚未删除。插件会在写锁冲突时自动重试，或在会话关闭后重试。删除前可在归档列表中选择“取消归档”来撤销。",
				empty: "本项目没有符合条件的会话。",
				archivedButNotDeleted: "会话仍在归档列表中。",
				cancel: "取消", close: "关闭", busy: "处理中…",
				counts: { archived: "已归档", deleted: "已删除", pending: "待删除", active: "有活动，已跳过", changed: "已更改，已保留", missing: "未找到", failed: "失败", warnings: "警告" },
				activity: { job: "后台任务", turn: "对话轮次", subagent: "子代理", schedule: "定时任务", inbox: "有待处理消息", maintenance: "会话维护中" },
				errors: {
					"release-failed": "未能安全关闭会话，已保留日志。请稍后重试。",
					forbidden: "仅 DSH 所有者可执行此操作。",
					"list-failed": "无法保存或读取会话日志，请检查存储后再试。",
					"open-failed": "无法打开会话日志。请在归档列表核对后重试。",
					"queue-failed": "未能保存待删除请求。请在归档列表核对后重试。",
					"cleanup-failed": "日志已删除，但列表更新失败，请刷新后核对。",
					"close-failed": "关闭日志时出错，请重启后核对。",
					active: "会话仍有活动，请待活动结束后再试。",
					missing: "未找到会话记录。",
					changed: "会话状态或所属项目已更改，已保留。",
					"unsafe-path": "会话目录与预期不符，已拒绝删除。",
					"no-location": "无法确定会话的存储位置。",
					"no-dir": "找不到会话目录。",
					"activity-failed": "无法核实活动状态，已保留会话。",
					busy: "另一项操作正在进行，请稍后再试。",
					"archive-failed": "归档失败。",
					"rm-failed": "删除会话文件失败。",
					"unknown-workspace": "无法确认项目及其会话范围。请刷新后重新选择项目。",
					network: "无法确认操作结果。请刷新并检查会话状态。",
					unknown: "操作失败。"
				}
			},
			en: {
				delete: "Delete Session",
				"archive-all": "Archive All Idle Sessions",
				"delete-archived": "Delete Archived Sessions Only",
				"delete-all": "Delete All Sessions",
				project: "This Project · ",
				scope: {
					delete: name => `Delete only the session “${name}”.`,
					"archive-all": n => `Archive idle sessions among the ${n} unarchived sessions. All records will be kept.`,
					"delete-archived": n => `Delete only the ${n} archived sessions. Unarchived sessions will be kept.`,
					"delete-all": n => `Delete all ${n} sessions in this project, including archived sessions.`
				},
				keep: "Sessions with activity or changes to their status or project will be skipped.",
				warning: "Once deleted, local session records and logs cannot be recovered.",
				pendingHelp: "These sessions are archived and awaiting deletion. The plugin retries write conflicts automatically and retries when a session closes. Unarchive a session to cancel before deletion.",
				empty: "No sessions in this project match the selected scope.",
				archivedButNotDeleted: " The session remains archived.",
				cancel: "Cancel", close: "Close", busy: "Working…",
				counts: { archived: "Archived", deleted: "Deleted", pending: "Pending deletion", active: "Skipped (active)", changed: "Kept (changed)", missing: "Missing", failed: "Failed", warnings: "Warnings" },
				activity: { job: "background job", turn: "turn", subagent: "subagent", schedule: "scheduled task", inbox: "queued messages", maintenance: "session maintenance" },
				errors: {
					"release-failed": "Could not close this session safely. The log was kept. Please try again later.",
					forbidden: "Only the DSH owner can perform this action.",
					"list-failed": "Could not save or read the session log. Check storage and retry.",
					"open-failed": "Could not open the log. Check the archive before retrying.",
					"queue-failed": "Could not save the deletion request. Check the archive before retrying.",
					"cleanup-failed": "Log deleted, but the list could not be updated. Refresh to check.",
					"close-failed": "Could not close the log. Restart to check its status.",
					active: "This session still has activity. Try again once it finishes.",
					missing: "No session record found.",
					changed: "Session status or project changed. The session was kept.",
					"unsafe-path": "Deletion refused because the session directory layout is unexpected.",
					"no-location": "Could not determine where this session is stored.",
					"no-dir": "Session directory not found.",
					"activity-failed": "Could not verify activity. The session was kept.",
					busy: "Another operation is in progress. Try again later.",
					"archive-failed": "Could not archive the session.",
					"rm-failed": "Could not delete session files.",
					"unknown-workspace": "Could not verify this project and its sessions. Refresh and select the project again.",
					network: "Could not confirm the outcome. Refresh and check the session status.",
					unknown: "Operation failed."
				}
			}
		};

		function errorText(L, { code, activity, archived }) {
			let message = Object.hasOwn(L.errors, code) ? L.errors[code] : L.errors.unknown;
			if (archived === true) message += L.archivedButNotDeleted;
			const details = code === "active" && Array.isArray(activity)
				? activity.map(key => L.activity[key] || key).join(", ") : "";
			return details ? `${message} (${details})` : message;
		}

		function confirmationText(language, action, target) {
			const L = text[language];
			return {
				scope: L.scope[action](target),
				warning: action === "archive-all" ? null : L.warning,
				note: action === "delete" ? null : L.keep
			};
		}

		function resultText(language, action, response) {
			const L = text[language];
			if (response?.ok !== true) return errorText(L, response || { code: "network" });
			const primary = action === "archive-all" ? "archived" : "deleted";
			const lines = [];
			for (const [key, label] of Object.entries(L.counts)) {
				const value = response[key];
				const count = Array.isArray(value) ? value.length : value || 0;
				if (count || (key === primary && !response.pending)) lines.push(`${label} ${count}`);
			}
			if (response.pending > 0) lines.push(L.pendingHelp, ...(response.pendingIds ?? []));
			for (const item of (response.failed || []).slice(0, 5)) {
				lines.push(`${item.id} — ${errorText(L, item)}`);
			}
			for (const warning of (response.warnings || []).slice(0, 5)) {
				if (typeof warning === "string") lines.push(warning);
				else if (warning?.code) lines.push(`${warning.id} — ${errorText(L, warning)}`);
			}
			return lines.join("\n");
		}

		async function submit({ action, body }) {
			try {
				const response = await fetch(`/dsh-session-delete/${action}`, {
					method: "POST", mode: "same-origin", signal: AbortSignal.timeout(120000),
					headers: { "content-type": "application/json" }, body: JSON.stringify(body)
				});
				return await response.json();
			} catch {
				return { ok: false, code: "network" };
			}
		}

		const styles = `
			.dsh-sesdel {pointer-events:auto;box-sizing:border-box;position:fixed;inset:0;margin:auto;width:min(440px,calc(100vw - 32px));max-height:calc(100dvh - 32px);overflow:auto;padding:20px;background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l1);border-radius:14px;font:inherit;font-size:14px;line-height:1.55;overflow-wrap:anywhere}
			.dsh-sesdel::backdrop {background:color-mix(in srgb,var(--dsw-alias-label-primary) 30%,transparent);pointer-events:auto}
			.dsh-sesdel h2 {font-size:16px;font-weight:600;margin:0 0 12px}
			.dsh-sesdel p {margin:8px 0;white-space:pre-wrap}
			.dsh-sesdel small {display:block;color:var(--dsw-alias-label-secondary);font-size:13px}
			.dsh-sesdel footer {display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-top:18px}
			.dsh-sesdel button {color:inherit;font:inherit;background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:5px 12px;cursor:pointer;min-width:72px}
			.dsh-sesdel button:focus-visible {outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
			.dsh-sesdel button:hover {background:var(--dsw-alias-bg-layer-2)}
			.dsh-sesdel button:disabled {opacity:.6;cursor:wait}
			.dsh-sesdel .confirm {color:var(--dsw-alias-brand-primary);border-color:currentColor;font-weight:600}
			.dsh-sesdel .danger {color:var(--dsw-alias-state-error-primary)}
			.dsh-sesdel progress {width:100%;accent-color:var(--dsw-alias-brand-primary)}
		`;

		// Native modality confines Tab and restores focus on close, including slot teardown.
		function Confirm({ state, close, confirm }) {
			const { L, action, project, copy, result, busy, error } = state;
			const danger = action !== "archive-all";
			const dialog = React.useRef(null);
			const cancel = React.useRef(null);
			const progress = React.useRef(null);
			const titleId = React.useId();
			React.useLayoutEffect(() => {
				const node = dialog.current;
				node.showModal();
				return () => node.close();
			}, []);
			React.useLayoutEffect(() => {
				(busy ? progress : cancel).current?.focus();
			}, [busy, result]);
			return h("dialog", {
				ref: dialog, className: "dsh-sesdel", "aria-labelledby": titleId,
				"aria-describedby": `${titleId}-body`, "aria-busy": !!busy,
				onCancel(event) { event.preventDefault(); close(); },
				onKeyDown(event) {
					if (event.key !== "Escape") return;
					event.preventDefault();
					event.stopPropagation();
					close();
				}
			},
				h("style", null, styles),
				h("h2", { id: titleId }, L[action]),
				h("div", { id: `${titleId}-body` },
					project && h("p", null, h("strong", null, project.title), h("small", null, project.path)),
					result ? h("p", { role: error ? "alert" : "status", className: error ? "danger" : undefined }, result) :
						h(React.Fragment, null,
							h("p", null, copy.scope),
							copy.warning && h("p", { className: "danger" }, copy.warning),
							copy.note && h("small", null, copy.note)
						),
					busy && h("progress", { tabIndex: -1, ref: progress, "aria-label": L.busy })
				),
				h("footer", null,
					h("button", { type: "button", ref: cancel, disabled: !!busy, onClick: close }, result ? L.close : L.cancel),
					!result && h("button", { type: "button", className: danger ? "confirm danger" : "confirm", disabled: !!busy, onClick: confirm }, busy ? L.busy : L[action])
				)
			);
		}

		const validId = value => typeof value === "string" && value.trim() !== "";
		function uniqueProject(snapshot, matches) {
			if (!Array.isArray(snapshot?.items) || (snapshot.phase && snapshot.phase !== "ready") || snapshot.state === "error") return;
			const rows = snapshot.items.filter(row => Array.isArray(row?.sessionIds) && matches(row));
			if (rows.length === 1 && validId(rows[0].workspaceId)) return rows[0];
		}

		function apply(ctx) {
			const menus = ctx.get?.("contextMenus") ?? ctx.contextMenus;
			const slots = ctx.get?.("slots") ?? ctx.slots;
			const workspaces = () => ctx.get?.("workspaces")?.list;
			function language() {
				const locale = ctx.get?.("locale")?.getLocale?.();
				return /^en/i.test(locale?.active ?? locale?.id ?? locale) ? "en" : "zh";
			}

			// The request and its progress survive a remount of the overlay entry.
			let state = null;
			const listeners = new Set();
			function subscribe(listener) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			}
			function update(next) {
				state = next;
				for (const listener of listeners) listener();
			}
			function close() { if (!state?.busy) update(null); }
			async function confirm() {
				if (!state?.body || state.busy || state.result) return;
				const request = state;
				update({ ...request, busy: true });
				const response = await submit(request);
				const result = resultText(request.language, request.action, response);
				update({ ...request, result, error: !response?.ok || !!response.failed?.length });
			}
			function Overlay() {
				const current = React.useSyncExternalStore(subscribe, () => state);
				return current && h(Confirm, { state: current, close, confirm });
			}
			ctx.effect(() => slots.inject("shell.overlay", () =>
				slots.register({ name: "shell.overlay", id: "dsh-session-delete.confirm.v0.3.2" }, Overlay)));

			function icon(name, path) {
				const key = `dsh-session-delete.${name}`;
				function Icon() {
					return h("svg", { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d: path }));
				}
				ctx.effect(() => slots.inject("contextMenu.icon", () => slots.register({ name: "contextMenu.icon", key }, Icon)));
				return { key };
			}
			const trash = icon("trash", "M2.5 4.2h11M6.3 2h3.4M4.2 4.2l.6 8.6c0 .7.6 1.2 1.2 1.2h4c.7 0 1.2-.5 1.2-1.2l.6-8.6M6.5 7v4.2M9.5 7v4.2");
			const archive = icon("archive", "M2.2 4.3h11.6M3.2 4.3v7.7c0 .9.7 1.6 1.6 1.6h6.4c.9 0 1.6-.7 1.6-1.6V4.3M6.4 7.8h3.2M2.2 4.3l.9-2.1h9.8l.9 2.1");

			function projectActions(workspaceId, sessionId) {
				const lang = language();
				const L = text[lang];
				return bulk.map(action => ({
					id: action, label: (sessionId ? L.project : "") + L[action],
					danger: action !== "archive-all", separatorBefore: action === "archive-all",
					icon: action === "archive-all" ? archive : trash,
					run() {
						if (state) return;
						// Recheck the original target, then freeze only the displayed scope.
						const snapshot = workspaces()?.getSnapshot();
						const project = uniqueProject(snapshot, row => row.workspaceId === workspaceId);
						const owner = sessionId && uniqueProject(snapshot, row => row.sessionIds.includes(sessionId));
						if (!project || (sessionId && owner !== project) || !validId(project.title) || !validId(project.path) ||
							!Array.isArray(snapshot.archivedSessionIds) || !project.sessionIds.every(validId)) {
							update({ L, action, result: L.errors["unknown-workspace"], error: true });
							return;
						}
						const archived = new Set(snapshot.archivedSessionIds);
						const sessionIds = [...new Set(project.sessionIds)].filter(id =>
							action === "delete-all" || archived.has(id) === (action === "delete-archived"));
						const copy = confirmationText(lang, action, sessionIds.length);
						if (!sessionIds.length) update({ L, action, project, result: L.empty });
						else {
							const body = { workspaceId, sessionIds };
							if (action === "delete-all") body.archivedSessionIds = sessionIds.filter(id => archived.has(id));
							update({ L, language: lang, action, project, copy, body });
						}
					}
				}));
			}

			function sessionActions(value) {
				if (!validId(value?.sessionId)) return [];
				const { sessionId } = value;
				const lang = language();
				const L = text[lang];
				const owner = () => uniqueProject(workspaces()?.getSnapshot(), row => row.sessionIds.includes(sessionId));
				const actions = [{
					id: "delete-session", label: L.delete, danger: true, separatorBefore: true, icon: trash,
					run() {
						if (state) return;
						const copy = confirmationText(lang, "delete", value.displayTitle || value.title || sessionId);
						const snapshot = workspaces()?.getSnapshot();
						const current = uniqueProject(snapshot, row => row.sessionIds.includes(sessionId));
						if (!Array.isArray(snapshot?.archivedSessionIds) || !Array.isArray(snapshot.items) ||
							(snapshot.phase && snapshot.phase !== "ready") || snapshot.state === "error" ||
							(!current && snapshot.items.some(row => row.sessionIds?.includes(sessionId)))) {
							update({ L, action: "delete", result: L.errors["unknown-workspace"], error: true });
							return;
						}
						const body = { sessionId, workspaceId: current?.workspaceId ?? null, wasArchived: snapshot.archivedSessionIds.includes(sessionId) };
						update({ L, language: lang, action: "delete", project: current, copy, body });
					}
				}];
				const project = owner();
				return project ? actions.concat(projectActions(project.workspaceId, sessionId)) : actions;
			}

			function register(target, id, order, resolve) {
				ctx.effect(() => menus.register({
					id: `dsh-session-delete.${id}`, target, order, resolve,
					observe: () => [workspaces(), ctx.get?.("locale")].filter(source => source?.subscribe && source.getSnapshot)
				}));
			}
			register("session", "delete-session", 700, sessionActions);
			register("sessionHeader", "delete-session-header", 700, sessionActions);
			register("workspace", "workspace-actions", 1000, value =>
				validId(value?.workspaceId) ? projectActions(value.workspaceId) : []);
		}

		return { inject: ["contextMenus", "slots"], apply, confirmationText, resultText };
	}
});

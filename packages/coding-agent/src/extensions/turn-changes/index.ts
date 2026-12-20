import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir } from "../../config.ts";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { TurnHistory } from "./history.ts";
import { type RestoreRequest, RestoreService } from "./restore.ts";

function branch(ctx: ExtensionContext) {
	return {
		cwd: ctx.cwd,
		entries: ctx.sessionManager
			.getBranch()
			.filter((e) => e.type === "message" && e.message.role === "assistant")
			.map((e) => e.id),
	};
}

async function confirmPlan(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	service: RestoreService,
	request: RestoreRequest,
	guard?: RestoreGuard,
) {
	const plan = await service.preview(branch(ctx), request);
	if (!plan.steps.length) {
		await ctx.ui.select("文件已是目标状态，无需恢复。", ["关闭"]);
		return;
	}
	const labels = plan.steps.map((step, i) =>
		stripVTControlCharacters(
			`${i + 1}  ${step.action}  ${step.external ? "[外部] " : ""}${step.path}  ${step.conflict}`,
		),
	);
	if (!plan.confirmationToken) {
		await ctx.ui.select("存在冲突，未写入任何文件。", labels);
		return;
	}
	const apply = `确认恢复这 ${labels.length} 个文件`;
	for (;;) {
		const selected = await ctx.ui.select("恢复预览 · 选择文件查看差异 · Esc 取消", [...labels, apply, "取消"]);
		if (!selected || selected === "取消") return;
		if (selected === apply) break;
		const step = plan.steps[labels.indexOf(selected)];
		if (!step) return;
		await ctx.ui.editor(
			"当前内容 → 恢复目标 · Esc 返回",
			stripVTControlCharacters(await service.previewDiff(plan.planId, step.fileId)),
		);
	}
	const external = plan.steps.filter((step) => step.external).map((step) => step.path);
	if (
		!(await ctx.ui.confirm(
			"确认写入磁盘？",
			stripVTControlCharacters(
				`将修改 ${labels.length} 个文件，聊天记录保持不变。${external.length ? `\n包含外部文件 ${external.join("\n")}` : ""}`,
			),
		))
	)
		return;
	const execute = () =>
		service.execute(branch(ctx), plan.planId, plan.confirmationToken, randomUUID(), () => {
			if (!ctx.isIdle() || !ctx.isProjectTrusted()) throw new Error("任务正忙或项目不受信任");
		});
	const result = await (guard ? guard(execute) : execute());
	pi.events.emit("workspaceRestored", result);
	pi.sendMessage(
		{
			customType: "workspace-restored",
			display: true,
			details: result,
			content: `已恢复 ${result.count} 个文件 · 回复 ${result.entry} · ${new Date(result.time).toLocaleString()}。请重新读取相关文件，之前的工具输出可能已过期。`,
		},
		{ triggerTurn: false },
	);
}

function history(ctx: ExtensionContext) {
	return new TurnHistory(getAgentDir(), `cli:${ctx.sessionManager.getSessionId()}`);
}

async function showEmptyReview(ctx: ExtensionContext, message: string) {
	const cwd = stripVTControlCharacters(ctx.cwd);
	const title = `${message}\n当前工作目录：${cwd}\n外部文件仅记录工具明确指定且可识别的目标。`;
	if (ctx.mode === "tui") await ctx.ui.select(title, ["关闭"]);
	else ctx.ui.notify(title, "info");
}

export default function turnChanges(pi: ExtensionAPI) {
	let pending: ReturnType<RestoreService["track"]> | undefined;
	let reason: string | undefined;
	let active = false;
	let lastEntry: string | undefined;
	pi.on("session_shutdown", async () => {
		await pending?.release();
		pending = undefined;
	});
	pi.on("session_start", async () => {
		await pending?.release();
		pending = undefined;
		active = false;
		lastEntry = undefined;
		reason = undefined;
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (active) return;
		active = true;
		reason = undefined;
		lastEntry = undefined;
		if (!ctx.sessionManager.getSessionFile()) {
			reason = "未启用会话持久化，未记录本次改动。";
			return;
		}
		if (!ctx.isProjectTrusted()) {
			reason = "请先信任该项目，再执行新任务以记录改动。";
			return;
		}
		pending = new RestoreService(history(ctx)).track(ctx.cwd, event.messageType === "user" ? event.prompt : "");
	});
	pi.on("tool_call", async (event) => {
		if (!pending) return;
		if (
			["read", "grep", "find", "ls"].includes(event.toolName) &&
			pi.getAllTools().some((tool) => tool.name === event.toolName && tool.sourceInfo.source === "builtin")
		)
			return;
		const block = await pending.beforeTool(event.toolName, event.input);
		if (block) return { block: true, reason: block };
	});
	pi.on("turn_end", (event) => {
		lastEntry = event.messageEntryId;
	});
	pi.on("agent_settled", async (event, ctx) => {
		try {
			if (!pending?.started) return;
			const answer = ctx.sessionManager
				.getBranch()
				.findLast((e) => e.type === "message" && e.message.role === "assistant" && e.id === lastEntry);

			const outcome = event.aborted
				? "aborted"
				: answer?.type === "message" && answer.message.role === "assistant" && answer.message.stopReason === "error"
					? "failed"
					: "completed";
			const review = await pending.finish(ctx.sessionManager.getSessionFile() ? answer?.id : undefined, outcome);
			if (!review) return;
			if (ctx.mode === "tui") {
				const hint = review.files.length
					? `本次改动 ${review.files.length} 个文件 · /turn-changes 查看差异或回退`
					: "";
				const skipped = review.skipped.length;
				if (skipped) {
					const warning = `有 ${skipped} 个文件未存档，无法回退（单文件上限 10 MiB，仅支持普通文本文件）`;
					ctx.ui.notify(hint ? `${hint} · ${warning}` : warning, "warning");
				} else if (hint) {
					ctx.ui.notify(hint, "info");
				}
			}
		} catch (error) {
			reason = `本轮未建立恢复点，无法回退 · ${String(error)}`;
			ctx.ui.notify(reason, "warning");
		} finally {
			active = false;
			pending = undefined;
		}
	});
	pi.registerCommand("prune-checkpoints", {
		description: "清除所选回复之前的恢复点",
		handler: async (_, ctx) => {
			if (active || !ctx.isIdle() || !ctx.hasUI || !ctx.isProjectTrusted())
				return ctx.ui.notify("请在已信任项目的空闲交互界面使用。", "warning");
			try {
				const current = branch(ctx);
				const leaf = ctx.sessionManager.getLeafId();
				const labels = ctx.sessionManager.getBranch().flatMap((entry) => {
					if (entry.type !== "message" || entry.message.role !== "assistant") return [];
					const summary = entry.message.content
						.flatMap((part) => (part.type === "text" ? [part.text] : []))
						.join(" ")
						.replace(/\s+/g, " ")
						.slice(0, 80);
					return [
						stripVTControlCharacters(`${new Date(entry.timestamp).toLocaleString()} · ${entry.id} · ${summary}`),
					];
				});
				if (labels.length < 2) return ctx.ui.notify("当前分支没有可清除的更早恢复点。", "info");
				const choice = await ctx.ui.select("选择要保留的回复 · 仅清除该回复之前的恢复点", labels);
				if (!choice) return;
				const currentIds = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
				const shared = new Set<string>();
				for (const entry of ctx.sessionManager.getEntries().reverse()) {
					if ((!currentIds.has(entry.id) || shared.has(entry.id)) && entry.parentId) shared.add(entry.parentId);
				}
				const cutoff = labels.indexOf(choice);
				if (cutoff < 0) return;
				const earlier = current.entries.slice(0, cutoff).filter((entry) => !shared.has(entry));
				const store = history(ctx);
				const candidates = await store.pruneCandidates(current.cwd, earlier);
				if (!candidates.length) return ctx.ui.notify("没有可清除的更早恢复点。", "info");
				if (
					!(await ctx.ui.confirm(
						`永久清除 ${candidates.length} 个恢复点？`,
						"所选回复及之后的恢复点、聊天记录和当前文件将保留。",
					))
				)
					return;
				if (active || !ctx.isIdle() || !ctx.isProjectTrusted() || ctx.sessionManager.getLeafId() !== leaf)
					throw new Error("会话已变化，请重新选择回复");
				const result = await store.prune(current.cwd, earlier, candidates);
				ctx.ui.notify(`已清除 ${result.count} 个恢复点 · 释放 ${result.bytes.toLocaleString()} 字节`, "info");
			} catch (error) {
				ctx.ui.notify(String(error), "error");
			}
		},
	});
	pi.registerCommand("restore-files", {
		description: "恢复到当前分支某次回复后的文件状态",
		handler: async (_, ctx) => {
			if (active || !ctx.isIdle() || !ctx.hasUI || !ctx.isProjectTrusted())
				return ctx.ui.notify("请在已信任项目的空闲交互界面使用。", "warning");
			try {
				const service = new RestoreService(history(ctx));
				const records = await service.checkpoints(branch(ctx));
				if (!records.length) {
					await showEmptyReview(ctx, "当前分支没有完整历史快照，请先完成一次新任务。");
					return;
				}
				const labels = records.map((r) =>
					stripVTControlCharacters(
						`${new Date(r.savedAt).toLocaleString()} · ${r.entry} · ${r.count} 个改动 · 跳过 ${r.skipped} · ${r.summary}`,
					),
				);
				const choice = await ctx.ui.select("选择目标回复 · 按回复结束后的状态恢复", labels);
				if (!choice) return;
				const entry = records[labels.indexOf(choice)].entry;
				const options = ["指定文件", "此后任务修改的项目文件", "全部受管理的项目文件"];
				const selected = await ctx.ui.select("恢复范围 · 批量操作不包含外部文件", options);
				if (!selected) return;
				const scope = selected === options[0] ? "selected" : selected === options[1] ? "since" : "workspace";
				const fileIds: string[] = [];
				if (scope === "selected") {
					const files = await service.candidates(branch(ctx), entry);
					if (!files.length) return ctx.ui.notify("没有可选文件", "info");
					const titles = files.map((f, i) =>
						stripVTControlCharacters(`${i + 1}  ${isAbsolute(f.path) ? "[外部] " : ""}${f.path}`),
					);
					const title = await ctx.ui.select("选择要恢复的文件", titles);
					if (!title) return;
					fileIds.push(files[titles.indexOf(title)].fileId);
				}
				await confirmPlan(pi, ctx, service, { entry, scope, fileIds });
			} catch (error) {
				ctx.ui.notify(String(error), "error");
			}
		},
	});
	pi.registerCommand("turn-changes", {
		description: "审阅当前分支最近一次任务的文件变化",
		handler: async (_, ctx) => {
			if (active || !ctx.isIdle()) {
				ctx.ui.notify("任务仍在执行，结束后再查看。", "info");
				return;
			}
			if (reason) {
				ctx.ui.notify(reason, "warning");
				return;
			}
			if (!ctx.hasUI || !ctx.isProjectTrusted()) {
				ctx.ui.notify("请在已信任项目的交互界面使用。", "warning");
				return;
			}
			const store = history(ctx);
			const answer = ctx.sessionManager
				.getBranch()
				.findLast((e) => e.type === "message" && e.message.role === "assistant");
			const review = answer && (await store.load(answer.id));
			if (!review) {
				await showEmptyReview(
					ctx,
					answer && answer.id === lastEntry ? "本次任务在审阅范围内没有文件改动。" : "当前回复没有改动记录。",
				);
				return;
			}
			const note = review.skipped.length ? `（跳过 ${review.skipped.length} 个不支持的文件或链接）` : "";
			if (!review.files.length) {
				await showEmptyReview(ctx, `本次任务在审阅范围内没有文件改动。${note}`);
				return;
			}
			const labels = review.files.map((file, i) =>
				[
					i + 1,
					{ added: "新增", modified: "修改", deleted: "删除" }[file.kind],
					(isAbsolute(file.path) ? "[外部] " : "") + stripVTControlCharacters(file.path),
					file.truncated ? "统计超限" : `+${file.additions} -${file.deletions}`,
				].join("  "),
			);
			for (;;) {
				const choice = await ctx.ui.select(`本次任务改动 ${labels.length} 个文件 ${note}`, labels);
				if (!choice) return;
				const file = review.files[labels.indexOf(choice)];
				if (!file) return;
				const patch = await store.diff(review.endEntryId, file.fileId);
				await ctx.ui.editor("差异预览 · Esc 选择回退或返回 · 编辑不会写回文件", stripVTControlCharacters(patch));
				const action = await ctx.ui.select(stripVTControlCharacters(file.path), ["返回列表", "回退此文件"]);
				if (action === "回退此文件") {
					try {
						await confirmPlan(pi, ctx, new RestoreService(store), {
							entry: review.endEntryId,
							scope: "rollback",
							fileIds: [file.fileId],
						});
					} catch (error) {
						ctx.ui.notify(String(error), "error");
					}
					return;
				}
			}
		},
	});
}
type RestoreGuard = (execute: () => ReturnType<RestoreService["execute"]>) => ReturnType<RestoreService["execute"]>;

/** Open the exact reply's existing checkpoint without substituting a newer turn. */
export async function reviewPlanStep(pi: ExtensionAPI, ctx: ExtensionContext, entry: string, guard: RestoreGuard) {
	if (!ctx.isIdle() || !ctx.isProjectTrusted() || !branch(ctx).entries.includes(entry))
		throw new Error("请在生成此恢复点的受信任空闲会话中操作");
	const store = history(ctx);
	const record = await store.load(entry);
	if (!record) throw new Error("本步没有恢复点或已清理");
	const restore = "预览恢复到此步骤";
	const labels = record.files.map((f) => stripVTControlCharacters(f.path));
	for (;;) {
		const pick = await ctx.ui.select("查看步骤差异或恢复文件", [...labels, restore, "返回"]);
		if (!pick || pick === "返回") return;
		if (pick === restore)
			return confirmPlan(pi, ctx, new RestoreService(store), { entry, scope: "workspace", fileIds: [] }, guard);
		const file = record.files[labels.indexOf(pick)];
		if (file) await ctx.ui.editor("文件差异", stripVTControlCharacters(await store.diff(entry, file.fileId)));
	}
}

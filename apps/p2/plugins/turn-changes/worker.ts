import { randomUUID } from "node:crypto";
import {
	type ConversationId,
	type Cursor,
	defineExtension,
	type EntryId,
	GenerationTask,
	hook,
	LiveDoc,
	ToolTask,
} from "@earendil-works/pi-durable";
import { type Context, defineFacet, forbidden, isOwner } from "@p2/app/v1";
import {
	Extensions,
	HarnessNative,
	harnessOf,
	locateConversation,
	mainConversation,
	RestoreService,
	TurnHistory,
	withPlanRestore,
	workerOf,
} from "@p2/app/v1/worker";
import { Recorded, TurnChanges } from "./contract.ts";

const store = (dataDir: string, session: string, conversation: number) =>
	new TurnHistory(dataDir, `p2:${session}:${conversation}`);
export default defineFacet((host) => {
	type Run = {
		first: EntryId | undefined;
		summary: string;
		tracker?: ReturnType<RestoreService["track"]>;
		finishing?: Promise<void>;
	};
	const runs = new Map<ConversationId, Run>();
	host.serve(
		Recorded,
		(_params, self) => {
			const worker = workerOf(self);
			const harness = self.registry(HarnessNative);
			const parts = harnessOf(self);
			const last = self.writable("");
			const failure = self.writable({ conversation: 0, entry: 0, message: "" });

			async function lastAssistant(id: ConversationId, first: EntryId, ctx: Context) {
				const handle = await parts().durable.conversation(id, ctx);
				if (!handle) return;
				let cursor: Cursor | undefined;
				do {
					const page = await handle.entries({ minEntryId: first, order: "descending" }, 32, cursor, ctx);
					const response = page.items.find((item) => item.model?.some((m) => m.role === "assistant"));
					if (response) return response.id;
					cursor = page.next;
				} while (cursor);
				return undefined;
			}

			function settle(id: ConversationId, active: Run, outcome: string, ctx: Context, entry?: EntryId) {
				active.finishing ??= (async () => {
					try {
						if (active.tracker && entry === undefined && active.first !== undefined) {
							try {
								entry = await lastAssistant(id, active.first, ctx);
							} catch (error) {
								// Still check the disk and release the lease if the transcript is unavailable.
								process.emitWarning(String(error));
							}
						}
						const review = await active.tracker?.finish(entry?.toString(), outcome);
						if (review && !review.files.length && review.skipped.length && entry !== undefined) {
							failure.set({
								conversation: id,
								entry,
								message: `审阅范围内无变化，另有 ${review.skipped.length} 个文件未覆盖（仅支持 10 MiB 以内的普通文本）。`,
							});
						}
					} catch (error) {
						const message = `无法回退本轮文件改动 · ${String(error)}`;
						if (entry !== undefined) failure.set({ conversation: id, entry, message });
						process.emitWarning(message);
					} finally {
						if (runs.get(id) === active) runs.delete(id);
						if (entry !== undefined) last.set(`${id}:${entry}`);
					}
				})();
				return active.finishing;
			}
			// Failed and cancelled generations skip afterRun. Their tool-calling assistant is already committed.
			const graph = self.follow((observer, ctx) => parts().durable.observeTaskGraph(observer, ctx));
			self.on(graph, async (_call, ctx) => {
				for (const [id, active] of runs) {
					const live = await parts().durable.snapshot(LiveDoc, id, ctx);
					if (!live?.run && runs.get(id) === active)
						await settle(id, active, live?.runFailure?.reason === "aborted" ? "aborted" : "failed", ctx);
				}
			});
			const extension = defineExtension({
				name: "turn-changes",
				hooks: [
					hook(ToolTask, {
						async beforeTool(call, api, ctx) {
							if (call.name === "read") return;
							const id = api.conversationId;
							const live = await api.snapshot(LiveDoc, id, ctx);
							if (!live?.run) return { block: "任务已结束" };
							const active: Run = runs.get(id) ?? { first: live.run.first, summary: "" };
							runs.set(id, active);
							if (!active.tracker) {
								const location = await locateConversation(harness, id, ctx, api);
								if (location.env !== null) return;
								if (runs.get(id) !== active || active.finishing) return { block: "任务已结束" };
								active.first ??= live.run.first;
								const { dataDir, values } = worker().init;
								active.tracker ??= new RestoreService(store(dataDir, values.session.id, id)).track(
									location.cwd,
									active.summary,
								);
							}
							const block = await active.tracker.beforeTool(call.name, call.arguments);
							return block ? { block } : undefined;
						},
					}),
					hook(GenerationTask, {
						async beforeRequest(request, api, ctx): Promise<undefined> {
							const id = api.conversationId;
							const live = await api.snapshot(LiveDoc, id, ctx);
							const first = live?.run?.first;
							const previous = runs.get(id);
							if (previous) {
								if (!previous.finishing && (previous.first === first || previous.first === undefined)) {
									previous.first = first;
									return;
								}
								await settle(id, previous, live?.runFailure?.reason === "aborted" ? "aborted" : "failed", ctx);
							}
							const user = request.messages.findLast((m) => m.role === "user");
							const summary =
								user?.role === "user"
									? typeof user.content === "string"
										? user.content
										: user.content.map((part) => (part.type === "text" ? part.text : "")).join(" ")
									: "";
							runs.set(id, { first, summary });
						},
						async afterRun(summary, api, ctx): Promise<undefined> {
							const id = api.conversationId;
							const active = runs.get(id);
							if (active) await settle(id, active, "completed", ctx, summary.answer);
						},
					}),
				],
			});
			self.contribute(Extensions, { [extension.name]: extension });
			return { last: self.derive([last], ([value]) => value), failure: self.derive([failure], ([value]) => value) };
		},
		{ accepts: { 1: {} } },
	);
	host.serve(
		TurnChanges,
		({ session, conversation }, principal, self) => {
			if (!isOwner(principal)) throw forbidden("owner only");
			const worker = workerOf(self);
			const recorded = self.get(Recorded, {});
			const history = () => store(worker().init.dataDir, session, conversation);
			const harness = harnessOf(self);
			const native = self.registry(HarnessNative);
			const id = conversation as ConversationId;
			const restored = self.writable("");
			const pruned = self.writable("");
			let service: RestoreService | undefined;
			const restore = () => {
				service ??= new RestoreService(history());
				return service;
			};
			const branch = async (ctx: Context) => {
				const durable = harness().durable;
				if (worker().init.values.session.id !== session || (await mainConversation(durable, ctx)) !== id)
					throw forbidden("只能恢复当前主会话");
				const handle = await durable.conversation(id, ctx);
				const location = await locateConversation(native, id, ctx);
				if (!handle || location.env !== null) throw forbidden("仅支持本地工作区");
				if ((await durable.snapshot(LiveDoc, id, ctx))?.run) throw new Error("任务执行中，请稍后重试");
				await runs.get(id)?.finishing;
				if (runs.has(id)) throw new Error("正在核对文件改动，请稍后重试");
				const entries: string[] = [];
				let cursor: Cursor | undefined;
				do {
					const page = await handle.entries({ order: "ascending" }, 200, cursor, ctx);
					for (const item of page.items)
						if (item.model?.some((m) => m.role === "assistant")) entries.push(String(item.id));
					cursor = page.next;
				} while (cursor);
				return { cwd: location.cwd, entries, handle };
			};
			const earlier = async (entry: number, ctx: Context) => {
				if (runs.has(id)) throw new Error("任务执行中，请稍后重试");
				const current = await branch(ctx);
				const index = current.entries.indexOf(String(entry));
				if (index < 0) throw new Error("目标回复不在当前分支");
				return { cwd: current.cwd, entries: current.entries.slice(0, index) };
			};
			return {
				variant: "owner",
				members: {
					last: self.derive([recorded.last], ([value]) => value),
					workspaceRestored: self.derive([restored], ([value]) => value),
					failure: self.derive([recorded.failure], ([value]) => value),
					pruned: self.derive([pruned], ([value]) => value),
					previewPrune: async ({ entry }, ctx) => {
						const range = await earlier(entry, ctx);
						return history().pruneCandidates(range.cwd, range.entries);
					},
					prune: async ({ entry, expected }, ctx) => {
						const range = await earlier(entry, ctx);
						try {
							return await history().prune(range.cwd, range.entries, expected);
						} finally {
							pruned.set(randomUUID());
						}
					},
					list: async ({ entry }, ctx) => {
						const record = await history().load(String(entry));
						const location = record ? await locateConversation(native, id, ctx) : undefined;
						const recent = location?.env === null ? await restore().lastRestore(location.cwd) : undefined;
						return {
							available: !!record,
							checkpointId: record?.checkpointId ?? "",
							savedAt: record?.savedAt ?? 0,
							restoredAt: recent?.entry === String(entry) ? recent.time : 0,
							taskId: record?.taskId ?? "",
							skipped: record?.skipped.length ?? 0,
							files: record?.files ?? [],
						};
					},
					diff: async ({ entry, fileId }) => ({ patch: await history().diff(String(entry), fileId) }),
					listCheckpoints: async (ctx) => restore().checkpoints(await branch(ctx)),
					candidates: async ({ entry }, ctx) => restore().candidates(await branch(ctx), String(entry)),
					previewFileRollback: async ({ entry, fileId }, ctx) =>
						restore().preview(await branch(ctx), { entry: String(entry), scope: "rollback", fileIds: [fileId] }),
					previewReplyRestore: async ({ entry, scope, fileIds }, ctx) => {
						if (scope !== "selected" && scope !== "since" && scope !== "workspace")
							throw new Error("无效恢复范围");
						return restore().preview(await branch(ctx), { entry: String(entry), scope, fileIds });
					},
					previewDiff: async ({ planId, fileId }) => ({ patch: await restore().previewDiff(planId, fileId) }),
					executeRestore: async ({ planId, confirmationToken, operationId }, ctx) => {
						const current = await branch(ctx);
						const result = await withPlanRestore(
							current.cwd,
							session,
							"web",
							() => restore().execute(current, planId, confirmationToken, operationId),
							conversation,
						);
						restored.set(result.operationId);
						const text = `已恢复 ${result.count} 个文件 · 回复 ${result.entry}。请重新读取相关文件，旧工具输出可能已过期。`;
						await current.handle.submit(
							{
								type: "write",
								requestId: `restore-${result.operationId}`,
								entry: {
									kind: "p2.workspace-restored",
									data: { text, operationId: result.operationId },
									model: [{ role: "user", content: [{ type: "text", text }], timestamp: result.time }],
								},
							},
							ctx,
						);
						return result;
					},
				},
			};
		},
		{ accepts: { 1: {} } },
	);
});

import { randomUUID } from "node:crypto";
import {
	type ConversationId,
	type Cursor,
	defineExtension,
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
	workerOf,
} from "@p2/app/v1/worker";
import { Recorded, TurnChanges } from "./contract.ts";

const store = (dataDir: string, session: string, conversation: number) =>
	new TurnHistory(dataDir, `p2:${session}:${conversation}`);
export default defineFacet((host) => {
	const runs = new Map<number, { first: number | undefined; run: Awaited<ReturnType<TurnHistory["start"]>> }>();
	const blocked = new Map<number, string>();
	const unavailable = new Map<number, { first: number | undefined; message: string }>();
	async function release(id: number) {
		const previous = runs.get(id);
		runs.delete(id);
		await previous?.run.release();
	}
	host.serve(
		Recorded,
		(_params, self) => {
			const worker = workerOf(self);
			const harness = self.registry(HarnessNative);
			// Failed and cancelled generations do not call afterRun. Release their workspace lease.
			const parts = harnessOf(self);
			const graph = self.follow((observer, ctx) => parts().durable.observeTaskGraph(observer, ctx));
			self.on(graph, async (_call, ctx) => {
				for (const [id, active] of runs) {
					const live = await parts().durable.snapshot(LiveDoc, id as ConversationId, ctx);
					if (!live?.run && runs.get(id) === active) await release(id);
				}
			});
			const last = self.writable("");
			const failure = self.writable({ conversation: 0, entry: 0, message: "" });
			const extension = defineExtension({
				name: "turn-changes",
				hooks: [
					hook(ToolTask, {
						async beforeTool(call, api) {
							const block = blocked.get(api.conversationId);
							if (block) return { block };
							await runs.get(api.conversationId)?.run.trackTool(call.name, call.arguments);
							return undefined;
						},
					}),
					hook(GenerationTask, {
						async beforeRequest(_request, api, ctx): Promise<undefined> {
							const id = api.conversationId;
							const first = (await api.snapshot(LiveDoc, id, ctx))?.run?.first;
							if (runs.has(id) && runs.get(id)?.first === first) return;
							if (unavailable.has(id) && unavailable.get(id)?.first === first) return;
							await release(id);
							blocked.delete(id);
							unavailable.delete(id);
							try {
								const location = await locateConversation(harness, id, ctx, api);
								if (location.env !== null) return;
								const { dataDir, values } = worker().init;
								const user = _request.messages.findLast((m) => m.role === "user");
								const summary =
									user?.role === "user"
										? typeof user.content === "string"
											? user.content
											: user.content.map((part) => (part.type === "text" ? part.text : "")).join(" ")
										: "";
								const run = await new RestoreService(store(dataDir, values.session.id, id)).start(
									location.cwd,
									summary,
								);
								runs.set(id, { first, run });
							} catch (error) {
								const message = String(error);
								unavailable.set(id, { first, message });
								if (/工作区正忙|未完成恢复|恢复中断/.test(message)) blocked.set(id, message);
								process.emitWarning(`Turn review unavailable: ${String(error)}`);
							}
						},
						async afterRun(summary, api): Promise<undefined> {
							const id = api.conversationId;
							const unavailableRun = unavailable.get(id);
							unavailable.delete(id);
							if (unavailableRun && unavailableRun.first === summary.first) {
								failure.set({ conversation: id, entry: summary.answer, message: unavailableRun.message });
							}
							const active = runs.get(id);
							runs.delete(id);
							if (!active) return;
							if (active.first !== undefined && active.first !== summary.first) {
								await active.run.release();
								return;
							}
							try {
								const { dataDir, values } = worker().init;
								await store(dataDir, values.session.id, id).finish(
									active.run,
									String(summary.answer),
									"completed",
								);
								last.set(`${id}:${summary.answer}`);
							} catch (error) {
								failure.set({ conversation: id, entry: summary.answer, message: String(error) });
								process.emitWarning(`Turn review failed: ${String(error)}`);
							}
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
				await release(id);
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
						const result = await restore().execute(current, planId, confirmationToken, operationId);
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

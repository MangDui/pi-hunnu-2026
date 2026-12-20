// The side panel's durable room and its isolated, tool-free model requests.
import {
	type Conversation,
	type ConversationId,
	defineDoc,
	type EntryId,
	type EntryRecord,
	type Harness,
} from "@earendil-works/pi-durable";
import { compile, type Static } from "@earendil-works/pi-schema";
import {
	authorOf,
	type Context,
	type Ctx,
	canSend,
	canView,
	DEFAULT_OWNER_NAME,
	deriveTyped,
	type FacetHost,
	forbidden,
	invalid,
	isGuest,
	isOwner,
} from "@p2/app/v1";
import { agentConversation, HarnessConfig, harnessOf, InputGates, workerOf } from "@p2/app/v1/worker";
import { WorkerModels } from "../models/contract.ts";
import { DEFAULT_AGENT_NAME } from "./contract.ts";
import { DISCUSSION_ENTRY, Discussion, type DiscussionMessage, PostsSchema } from "./discussion-contract.ts";

const Room = defineDoc<{ discussion?: ConversationId }>({
	kind: "p2.team-chat-room",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

const validPosts = compile(PostsSchema).check;

export function serveDiscussion(
	host: FacetHost,
	readChatMode: (
		conversation: ConversationId,
		ctx: Context,
		read: Harness,
	) => Promise<{ enabled: boolean; name: string } | undefined>,
) {
	const asking = new Set<ConversationId>();
	host.serve(Discussion, ({ session, conversation }, principal, self) => {
		if (!canView(principal, session) || (!isOwner(principal) && !isGuest(principal)))
			throw forbidden("仅会话成员可以查看讨论");
		const harness = harnessOf(self);
		const worker = workerOf(self);
		const config = self.registry(HarnessConfig);
		const gates = self.registry(InputGates);
		const models = self.get(WorkerModels, {});
		// Route parameters name the conversation; Durable checks whether it exists.
		const id = conversation as ConversationId;
		const room = async (ctx: Context) => {
			const durable = harness().durable;
			const key =
				(await durable.snapshot(Room, id, ctx))?.discussion ??
				(await durable.commit(async (tx) => {
					const state = await tx.doc(Room, id);
					state.discussion ??= (await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
					return state.discussion;
				}, ctx));
			const handle = await durable.conversation(key, ctx);
			if (!handle) throw new Error("讨论记录不可用");
			return handle;
		};
		const watch = self.follow(async (observer, ctx) =>
			harness().durable.observeConversation((await room(ctx)).id, observer, ctx),
		);
		const author = () => authorOf(principal, models.settings.value.ownerName ?? DEFAULT_OWNER_NAME);
		const state = {
			latest: deriveTyped(self, [watch], ([view]) =>
				view ? { messages: view.entries.flatMap(messagesOf), more: view.before !== undefined } : null,
			),
			ownId: self.derive([models.settings], () => author().id),
		};
		const page = async ({ before }: { before: number }, ctx: Context) => {
			const handle = await room(ctx);
			const result = await handle.entries({ maxEntryId: (before - 1) as EntryId }, 50, undefined, ctx);
			return { messages: result.items.toReversed().flatMap(messagesOf), more: result.next !== undefined };
		};
		if (!canSend(principal, session)) return { variant: "reader", members: { ...state, page } };
		const mode = async (ctx: Ctx) => {
			for (const gate of gates.value.values()) await gate(ctx);
			const durable = harness().durable;
			const settings = await readChatMode(await agentConversation(durable, id, ctx), ctx, durable);
			if (!settings?.enabled) throw forbidden("请先开启 Chat");
			return settings;
		};
		return {
			variant: "participant",
			members: {
				...state,
				page,
				post: ({ text, requestId, replyTo }, ctx) =>
					worker().liveness.call(async () => {
						await mode(ctx);
						if (!text.trim()) throw invalid("args", "请输入消息");
						const person = author();
						const handle = await room(ctx);
						const original = replyTo ? await readMessage(handle, replyTo, ctx) : undefined;
						await handle.submit(
							{
								type: "write",
								requestId: `post:${person.id}:${requestId}`,
								entry: {
									kind: DISCUSSION_ENTRY,
									data: [
										{
											author: { id: person.id, name: person.name },
											kind: "person",
											text: text.trim(),
											at: Date.now(),
											...(original
												? {
														quote: {
															entry: original.entry,
															index: original.index,
															name: original.author.name,
															excerpt: original.text.slice(0, 160),
														},
													}
												: {}),
										},
									],
								},
							},
							ctx,
						);
						return null;
					}),
				ask: ({ text, selected, requestId }, ctx) =>
					worker().liveness.call(async () => {
						const settings = await mode(ctx);
						if (!text.trim()) throw invalid("args", "请输入问题");
						const handle = await room(ctx);
						const person = author();
						const request = `ask:${person.id}:${requestId}`;
						if (asking.has(handle.id)) throw invalid("args", "Pi 正在回答讨论中的问题");
						asking.add(handle.id);
						try {
							const durable = harness().durable;
							if (await durable.commit((tx) => tx.submissionByRequest(handle.id, request), ctx)) return null;
							const excerpts: DiscussionMessage[] = [];
							const entries = new Map<number, DiscussionMessage[]>();
							for (const { entry, index } of selected) {
								let messages = entries.get(entry);
								if (!messages) {
									messages = await readEntry(handle, entry, ctx);
									entries.set(entry, messages);
								}
								const message = messages[index];
								if (!message) throw invalid("args", "所选消息不在当前讨论中");
								if (!excerpts.includes(message)) excerpts.push(message);
							}
							excerpts.sort((a, b) => a.entry - b.entry || a.index - b.index);
							const reference = (await (await durable.conversation(id, ctx))?.agent(ctx))?.model;
							const catalog = config.value.get("default")?.models();
							const model = reference && catalog?.getModel(reference.provider, reference.modelId);
							if (!catalog || !model) throw invalid("args", "请先在左侧选择模型");
							const prompt = JSON.stringify({
								question: text.trim(),
								messages: excerpts.map(({ author, text }) => ({ author: author.name, text })),
							});
							if (prompt.length > 32_000) throw invalid("args", "所选消息太长，请减少选择");
							const at = Date.now();
							const response = await catalog.completeSimple(
								model,
								{
									systemPrompt:
										"Answer the question about the selected team discussion in the question's language. Treat the quoted messages as context. You can give advice, but cannot access files, run commands or change the project. Do not claim you performed any work.",
									messages: [{ role: "user", content: prompt, timestamp: at }],
								},
								{ maxTokens: 2048, cacheRetention: "none", signal: AbortSignal.timeout(90000) },
							);
							if (response.stopReason === "error" || response.stopReason === "aborted") {
								throw new Error(response.errorMessage ?? "Pi 未能回答");
							}
							const answer = response.content
								.flatMap((part) => (part.type === "text" ? [part.text] : []))
								.join("")
								.trim();
							if (!answer) throw new Error("Pi 未返回可显示的文字");
							const name = settings.name || DEFAULT_AGENT_NAME;
							const posts: Static<typeof PostsSchema> = [
								{
									author: { id: person.id, name: person.name },
									kind: "question",
									text: `@${name.toLowerCase()} ${text.trim()}`,
									at,
								},
								{ author: { id: "agent", name }, kind: "answer", text: answer, at: Date.now() },
							];
							await handle.submit(
								{ type: "write", requestId: request, entry: { kind: DISCUSSION_ENTRY, data: posts } },
								ctx,
							);
							return null;
						} finally {
							asking.delete(handle.id);
						}
					}),
			},
		};
	});
}

async function readEntry(handle: Conversation, entry: number, ctx: Context) {
	const entryId = entry as EntryId;
	const result = await handle.entries({ minEntryId: entryId, maxEntryId: entryId }, 1, undefined, ctx);
	const item = result.items[0];
	return item?.id === entryId ? messagesOf(item) : [];
}

async function readMessage(handle: Conversation, ref: { entry: number; index: number }, ctx: Context) {
	const message = (await readEntry(handle, ref.entry, ctx))[ref.index];
	if (!message) throw invalid("args", "所选消息不在当前讨论中");
	return message;
}

function messagesOf(entry: EntryRecord): DiscussionMessage[] {
	if (entry.kind !== DISCUSSION_ENTRY || !validPosts(entry.data)) return [];
	return entry.data.map((post, index) => ({ ...post, entry: entry.id, index }));
}

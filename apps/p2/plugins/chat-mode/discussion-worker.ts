// Durable team discussions: named rooms, isolated assistant memory, explicit references and requirement drafts.
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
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
import {
	type DiscussionPost,
	type DiscussionReference,
	type DiscussionStoreState,
	Discussions,
	type DiscussionView,
	emptyStore,
	REFERENCE_LIMIT,
	type RequirementDraft,
	type RequirementSource,
} from "./discussion-contract.ts";
import { readProjectFileText, runDiscussionModel } from "./discussion-model.ts";
import { DiscussionsDoc } from "./discussion-store.ts";

type Store = DiscussionStoreState;
function requirementFields({
	title,
	goals,
	confirmedRequirements,
	constraints,
	openQuestions,
	acceptance,
}: RequirementDraft) {
	return { title, goals, confirmedRequirements, constraints, openQuestions, acceptance };
}

export function serveDiscussions(
	host: FacetHost,
	readChatMode: (
		conversation: ConversationId,
		ctx: Context,
		read: Harness,
	) => Promise<{ enabled: boolean; name: string } | undefined>,
) {
	const asking = new Set<string>();
	host.serve(Discussions, ({ session, conversation }, principal, self) => {
		if (!canView(principal, session) || (!isOwner(principal) && !isGuest(principal)))
			throw forbidden("仅会话成员可以查看讨论");
		const harness = harnessOf(self);
		const worker = workerOf(self);
		const config = self.registry(HarnessConfig);
		const gates = self.registry(InputGates);
		const models = self.get(WorkerModels, {});
		const id = conversation as ConversationId;
		const followed = self.follow(async (observer, ctx) => {
			const durable = harness().durable;
			const observed = await durable.observeDoc(DiscussionsDoc, id, observer, ctx);
			if (observed !== undefined) return observed;
			await durable.commit(async (tx) => {
				await tx.doc(DiscussionsDoc, id);
			}, ctx);
			return durable.observeDoc(DiscussionsDoc, id, observer, ctx);
		});
		const author = () => authorOf(principal, models.settings.value.ownerName ?? DEFAULT_OWNER_NAME);
		const person = () => {
			const current = author();
			return { id: current.id, name: current.name };
		};
		const snapshot = deriveTyped(self, [followed], ([value]): DiscussionView => {
			const active = value.discussions.some((entry) => entry.id === value.activeId)
				? value.activeId
				: value.discussions[0]?.id;
			return { ...value, activeDiscussionId: active, ownId: author().id };
		});
		const modelErrors = self.derive([followed], () => [] as string[]);
		const state = { snapshot, modelErrors };
		if (!canSend(principal, session)) return { variant: "reader", members: state };

		const call = <T>(fn: () => Promise<T>): Promise<T> => worker().liveness.call(fn);
		const mode = async (ctx: Ctx) => {
			for (const gate of gates.value.values()) await gate(ctx);
			const durable = harness().durable;
			const settings = await readChatMode(await agentConversation(durable, id, ctx), ctx, durable);
			if (!settings?.enabled) throw forbidden("请先开启 Chat");
			return settings;
		};
		const read = async (ctx: Context): Promise<Store> => {
			return (await harness().durable.snapshot(DiscussionsDoc, id, ctx)) ?? emptyStore();
		};
		const change = async <T>(ctx: Context, mutate: (store: Store) => T | Promise<T>): Promise<T> => {
			return harness().durable.commit(async (tx) => mutate(await tx.doc(DiscussionsDoc, id)), ctx);
		};
		const findDiscussion = (store: Store, discussionId: string) => {
			const discussion = store.discussions.find((entry) => entry.id === discussionId);
			if (!discussion) throw invalid("args", "讨论不存在或已关闭");
			return discussion;
		};
		const findRequirement = (store: Store, requirementId: string) => {
			const requirement = store.requirements.find((entry) => entry.id === requirementId);
			if (!requirement) throw invalid("args", "需求草稿不存在");
			return requirement;
		};
		const pushPost = (
			store: Store,
			discussion: Store["discussions"][number],
			post: Omit<DiscussionPost, "seq">,
		): DiscussionPost => {
			if (discussion.messages.some((entry) => entry.id === post.id)) {
				const existing = discussion.messages.find((entry) => entry.id === post.id);
				if (!existing) throw invalid("args", "消息标识重复");
				return existing;
			}
			const stored = { ...post, seq: store.nextSeq };
			store.nextSeq++;
			discussion.messages.push(stored);
			discussion.updatedAt = stored.at;
			return stored;
		};
		const scrubRemovedMemory = (discussion: Store["discussions"][number], removedIds: Set<string>) => {
			for (const post of discussion.messages) {
				if (post.selected?.some((messageId) => removedIds.has(messageId)))
					post.selected = post.selected.filter((messageId) => !removedIds.has(messageId));
				if (post.replyTo && removedIds.has(post.replyTo.id)) post.replyTo = undefined;
			}
		};
		const cleanList = (items: string[]) => items.map((item) => item.trim()).filter(Boolean);

		const participant = {
			createDiscussion: ({ id: discussionId, name }: { id: string; name: string }, ctx: Ctx) =>
				call(async () => {
					await mode(ctx);
					const title = name.trim();
					if (!title) throw invalid("args", "请输入讨论名称");
					await change(ctx, (store) => {
						if (store.discussions.some((entry) => entry.id === discussionId)) return null;
						const time = Date.now();
						store.discussions.push({
							id: discussionId,
							name: title,
							createdAt: time,
							updatedAt: time,
							modelKind: "follow",
							messages: [],
							memory: [],
							references: [],
							projectRead: false,
						});
						store.activeId = discussionId;
						return null;
					});
					return null;
				}),
			renameDiscussion: ({ id: discussionId, name }: { id: string; name: string }, ctx: Ctx) =>
				call(async () => {
					await mode(ctx);
					const title = name.trim();
					if (!title) throw invalid("args", "请输入讨论名称");
					await change(ctx, (store) => {
						const discussion = findDiscussion(store, discussionId);
						discussion.name = title;
						discussion.updatedAt = Date.now();
						return null;
					});
					return null;
				}),
			selectDiscussion: ({ id: discussionId }: { id: string }, ctx: Ctx) =>
				call(async () => {
					await mode(ctx);
					await change(ctx, (store) => {
						findDiscussion(store, discussionId);
						store.activeId = discussionId;
						return null;
					});
					return null;
				}),
			post: (
				{
					discussionId,
					messageId,
					text,
					replyToId,
				}: { discussionId: string; messageId: string; text: string; replyToId?: string },
				ctx: Ctx,
			) =>
				call(async () => {
					await mode(ctx);
					const body = text.trim();
					if (!body) throw invalid("args", "请输入消息");
					await change(ctx, (store) => {
						const discussion = findDiscussion(store, discussionId);
						if (discussion.messages.some((entry) => entry.id === messageId)) return null;
						const replied = replyToId ? discussion.messages.find((entry) => entry.id === replyToId) : undefined;
						if (replyToId && !replied) throw invalid("args", "引用的消息不在当前讨论中");
						pushPost(store, discussion, {
							id: messageId,
							author: person(),
							text: body,
							at: Date.now(),
							kind: "person",
							...(replied
								? {
										replyTo: {
											id: replied.id,
											authorName: replied.author.name,
											excerpt: replied.text.slice(0, 160),
										},
									}
								: {}),
						});
						return null;
					});
					return null;
				}),
			addReference: (
				{
					discussionId,
					referenceId,
					input,
				}: {
					discussionId: string;
					referenceId: string;
					input:
						| { kind: "file"; path: string }
						| { kind: "dev-reply" | "diff" | "test-result"; label: string; text: string };
				},
				ctx: Ctx,
			) =>
				call(async () => {
					await mode(ctx);
					const before = await read(ctx);
					const discussion = findDiscussion(before, discussionId);
					if (discussion.references.some((entry) => entry.id === referenceId)) return null;
					let reference: DiscussionReference;
					const createdBy = person();
					if (input.kind === "file") {
						if (worker().location.value.env !== null) throw invalid("args", "仅支持本地项目文件");
						const path = input.path.trim();
						if (!path) throw invalid("args", "请输入要引用的文件路径");
						let content: string;
						try {
							content = await readProjectFileText(worker().location.value.cwd, path);
						} catch (error) {
							throw invalid("args", error instanceof Error ? error.message : "无法读取文件");
						}
						if (content.length > REFERENCE_LIMIT) throw invalid("args", "文件内容超过引用上限，请选择较小的文件");
						reference = {
							id: referenceId,
							kind: "file",
							label: path,
							path,
							text: content,
							createdBy,
							createdAt: Date.now(),
						};
					} else {
						const label = input.label.trim();
						const content = input.text.trim();
						if (!label || !content) throw invalid("args", "引用内容不能为空");
						if (content.length > REFERENCE_LIMIT) throw invalid("args", "引用内容超过长度上限");
						reference = {
							id: referenceId,
							kind: input.kind,
							label,
							text: content,
							createdBy,
							createdAt: Date.now(),
						};
					}
					await change(ctx, (store) => {
						const current = findDiscussion(store, discussionId);
						if (current.references.some((entry) => entry.id === referenceId)) return null;
						current.references.push(reference);
						current.updatedAt = Date.now();
						return null;
					});
					return null;
				}),
			removeReference: ({ discussionId, referenceId }: { discussionId: string; referenceId: string }, ctx: Ctx) =>
				call(async () => {
					await mode(ctx);
					await change(ctx, (store) => {
						const discussion = findDiscussion(store, discussionId);
						discussion.references = discussion.references.filter((entry) => entry.id !== referenceId);
						for (const post of discussion.messages)
							if (post.referenceIds?.includes(referenceId))
								post.referenceIds = post.referenceIds.filter((entry) => entry !== referenceId);
						discussion.updatedAt = Date.now();
						return null;
					});
					return null;
				}),
			removeMemory: ({ discussionId, memoryId }: { discussionId: string; memoryId: string }, ctx: Ctx) =>
				call(async () => {
					await mode(ctx);
					await change(ctx, (store) => {
						const discussion = findDiscussion(store, discussionId);
						const entry = discussion.memory.find((item) => item.id === memoryId);
						if (!entry) throw invalid("args", "助手记忆项不存在");
						// Later answers can quote an earlier answer. Drop its dependent suffix, preserving the transcript.
						const index = discussion.memory.indexOf(entry);
						const removed = discussion.memory.splice(index);
						discussion.memoryRevision = (discussion.memoryRevision ?? 0) + 1;
						scrubRemovedMemory(discussion, new Set(removed.flatMap((item) => [item.questionId, item.answerId])));
						discussion.updatedAt = Date.now();
						return null;
					});
					return null;
				}),
			clearMemory: ({ discussionId }: { discussionId: string }, ctx: Ctx) =>
				call(async () => {
					await mode(ctx);
					await change(ctx, (store) => {
						const discussion = findDiscussion(store, discussionId);
						const removed = new Set(discussion.memory.flatMap((entry) => [entry.questionId, entry.answerId]));
						discussion.memory = [];
						discussion.memoryRevision = (discussion.memoryRevision ?? 0) + 1;
						scrubRemovedMemory(discussion, removed);
						discussion.updatedAt = Date.now();
						return null;
					});
					return null;
				}),
			createRequirement: (
				{
					discussionId,
					requirementId,
					messageIds,
					title,
				}: { discussionId: string; requirementId: string; messageIds: string[]; title?: string },
				ctx: Ctx,
			) =>
				call(async () => {
					await mode(ctx);
					await change(ctx, (store) => {
						if (store.requirements.some((entry) => entry.id === requirementId)) return null;
						const discussion = findDiscussion(store, discussionId);
						const selected = [...new Set(messageIds)]
							.map((messageId) => discussion.messages.find((entry) => entry.id === messageId))
							.filter((entry): entry is DiscussionPost => entry !== undefined)
							.sort((a, b) => a.seq - b.seq);
						if (!selected.length) throw invalid("args", "请选择要整理的讨论消息");
						const sources: RequirementSource[] = selected.map((post) => ({
							messageId: post.id,
							author: post.author.name,
							kind: post.kind,
							text: post.text,
						}));
						const people = selected.filter((post) => post.kind === "person").map((post) => post.text);
						const now = Date.now();
						const requirementTitle = title?.trim() || `${discussion.name} 需求`;
						const draft: RequirementDraft = {
							id: requirementId,
							discussionId,
							title: requirementTitle.slice(0, 160),
							status: "draft",
							version: 1,
							author: person().name,
							createdAt: now,
							updatedAt: now,
							goals: [selected[0]?.text.slice(0, 4000) ?? requirementTitle],
							confirmedRequirements: people,
							constraints: [],
							openQuestions: [],
							acceptance: [],
							sources,
							history: [{ version: 1, at: now, author: person().name, summary: "从所选讨论消息创建草稿" }],
						};
						draft.history[0]!.fields = requirementFields(draft);
						store.requirements.push(draft);
						discussion.updatedAt = now;
						return null;
					});
					return null;
				}),
			updateRequirement: (
				{
					requirementId,
					version,
					title,
					goals,
					confirmedRequirements,
					constraints,
					openQuestions,
					acceptance,
					summary,
				}: {
					requirementId: string;
					version: number;
					title: string;
					goals: string[];
					confirmedRequirements: string[];
					constraints: string[];
					openQuestions: string[];
					acceptance: string[];
					summary?: string;
				},
				ctx: Ctx,
			) =>
				call(async () => {
					await mode(ctx);
					await change(ctx, (store) => {
						const requirement = findRequirement(store, requirementId);
						if (requirement.version !== version) throw invalid("args", "需求已有新版本，请重新加载后再改");
						const nextTitle = title.trim();
						const nextGoals = cleanList(goals);
						const nextConfirmed = cleanList(confirmedRequirements);
						if (!nextTitle) throw invalid("args", "需求标题不能为空");
						if (!nextGoals.length && !nextConfirmed.length) throw invalid("args", "至少填写一个目标或已确认要求");
						const time = Date.now();
						const nextVersion = requirement.version + 1;
						requirement.title = nextTitle.slice(0, 160);
						requirement.goals = nextGoals;
						requirement.confirmedRequirements = nextConfirmed;
						requirement.constraints = cleanList(constraints);
						requirement.openQuestions = cleanList(openQuestions);
						requirement.acceptance = cleanList(acceptance);
						requirement.version = nextVersion;
						requirement.updatedAt = time;
						requirement.status = "draft";
						requirement.confirmedAt = undefined;
						requirement.confirmedBy = undefined;
						requirement.author = person().name;
						requirement.history.push({
							version: nextVersion,
							fields: requirementFields(requirement),
							at: time,
							author: person().name,
							summary: summary?.trim() || "编辑需求",
						});
						return null;
					});
					return null;
				}),
			confirmRequirement: ({ requirementId, version }: { requirementId: string; version: number }, ctx: Ctx) =>
				call(async () => {
					await mode(ctx);
					await change(ctx, (store) => {
						const requirement = findRequirement(store, requirementId);
						if (requirement.version !== version) throw invalid("args", "需求已有新版本，请核对后再确认");
						if (requirement.status === "confirmed") return null;
						if (!requirement.goals.length && !requirement.confirmedRequirements.length)
							throw invalid("args", "至少需要一条目标或已确认要求");
						requirement.status = "confirmed";
						requirement.confirmedAt = Date.now();
						requirement.confirmedBy = person().name;
						requirement.updatedAt = requirement.confirmedAt;
						requirement.history.push({
							version: requirement.version,
							at: requirement.confirmedAt,
							author: person().name,
							summary: requirement.openQuestions.length ? "确认需求（保留待确认项）" : "确认需求",
						});
						return null;
					});
					return null;
				}),
			ask: (
				{
					discussionId,
					questionId,
					text,
					selected,
					referenceIds,
					useMemory,
				}: {
					discussionId: string;
					questionId: string;
					text: string;
					selected?: string[];
					referenceIds?: string[];
					useMemory?: boolean;
				},
				ctx: Ctx,
			) =>
				call(async () => {
					const settings = await mode(ctx);
					if (!text.trim()) throw invalid("args", "请输入问题");
					const key = `${conversation}:${discussionId}`;
					if (asking.has(key)) throw invalid("args", "讨论助手正在回答当前讨论的问题，请稍候");
					asking.add(key);
					try {
						const durable = harness().durable;
						const initial = await read(ctx);
						const existingDiscussion = findDiscussion(initial, discussionId);
						if (
							selected?.some((mid) => !existingDiscussion.messages.some((m) => m.id === mid)) ||
							referenceIds?.some((rid) => !existingDiscussion.references.some((r) => r.id === rid))
						)
							throw invalid("args", "所选材料不在当前讨论中");
						const existingAnswer = existingDiscussion.messages.find(
							(entry) => entry.id === `${questionId}:answer`,
						);
						if (existingAnswer) return null;
						const now = Date.now();
						let question = existingDiscussion.messages.find((entry) => entry.id === questionId);
						if (question && question.kind !== "question") throw invalid("args", "消息标识已被普通发言占用");
						if (!question) {
							question = await change(ctx, (store) => {
								const discussion = findDiscussion(store, discussionId);
								const existing = discussion.messages.find((entry) => entry.id === questionId);
								if (existing) return existing;
								return pushPost(store, discussion, {
									id: questionId,
									author: person(),
									text: text.trim(),
									at: now,
									kind: "question",
									...(selected ? { selected: [...new Set(selected)] } : {}),
									...(referenceIds ? { referenceIds: [...new Set(referenceIds)] } : {}),
								});
							});
						}
						const selectedPosts = (question.selected ?? [])
							.map((messageId) => existingDiscussion.messages.find((entry) => entry.id === messageId))
							.filter((entry): entry is DiscussionPost => entry !== undefined)
							.sort((a, b) => a.seq - b.seq);
						if ((question.selected ?? []).length !== selectedPosts.length)
							throw invalid("args", "所选消息不在当前讨论中");
						const attachedRefs = (question.referenceIds ?? [])
							.map((referenceId) => existingDiscussion.references.find((entry) => entry.id === referenceId))
							.filter((entry): entry is DiscussionReference => entry !== undefined);
						if ((question.referenceIds ?? []).length !== attachedRefs.length)
							throw invalid("args", "所选引用不在当前讨论中");
						const memory = useMemory === false ? [] : existingDiscussion.memory;
						const catalog = config.value.get("default")?.models();
						if (!catalog) throw invalid("args", "模型目录尚不可用");
						let model: Model<Api> | undefined;
						if (existingDiscussion.modelKind === "follow") {
							const reference = (await (await durable.conversation(id, ctx))?.agent(ctx))?.model;
							if (!reference) throw invalid("args", "请先为左侧开发助手选择模型");
							model = catalog.getModel(reference.provider, reference.modelId);
							if (!model) throw invalid("args", "开发助手当前模型不可用，请重新选择");
						} else {
							const provider = existingDiscussion.modelProvider;
							const modelModelId = existingDiscussion.modelModelId;
							if (!provider || !modelModelId) throw invalid("args", "讨论模型未配置，请在讨论设置中重新选择");
							model = catalog.getModel(provider, modelModelId);
							if (!model) throw invalid("args", "所选讨论模型不可用；不会自动改用其他模型，请重新选择");
						}
						const payload = JSON.stringify({
							discussionRequest: {
								question: question.text,
								selected: selectedPosts.map((entry) => ({
									author: entry.author.name,
									kind: entry.kind,
									text: entry.text,
								})),
								references: attachedRefs.map((entry) => ({
									kind: entry.kind,
									label: entry.label,
									text: entry.text,
								})),
								memory: memory.map((entry) => ({ question: entry.question, answer: entry.answer })),
								projectRead: existingDiscussion.projectRead,
							},
						});
						if (payload.length > 50_000)
							throw invalid("args", "本次问题携带的材料与记忆过长，请减少选择、清理记忆或移除引用");
						const answer = await runDiscussionModel({
							catalog,
							model,
							prompt: payload,
							projectRead: existingDiscussion.projectRead,
							readAllowed: async () => {
								const latest = await read(ctx);
								return latest.discussions.find((entry) => entry.id === discussionId)?.projectRead === true;
							},
							projectRoot: worker().location.value.cwd,
							signal: AbortSignal.timeout(90_000),
						});
						const answerAt = Date.now();
						const agentName = settings.name || DEFAULT_AGENT_NAME;
						const memoryId = `${questionId}:memory`;
						await change(ctx, (store) => {
							const discussion = findDiscussion(store, discussionId);
							if (discussion.messages.some((entry) => entry.id === `${questionId}:answer`)) return null;
							pushPost(store, discussion, {
								id: `${questionId}:answer`,
								author: { id: "agent", name: agentName },
								kind: "answer",
								text: answer,
								at: answerAt,
								model: { provider: model.provider, modelId: model.id },
								memoryId,
							});
							if (
								discussion.memoryRevision === existingDiscussion.memoryRevision &&
								!discussion.memory.some((entry) => entry.id === memoryId)
							)
								discussion.memory.push({
									id: memoryId,
									questionId: question.id,
									answerId: `${questionId}:answer`,
									question: question.text,
									answer,
									at: answerAt,
								});
							discussion.updatedAt = answerAt;
							return null;
						});
						return null;
					} finally {
						asking.delete(key);
					}
				}),
		};
		if (!isOwner(principal)) return { variant: "participant", members: { ...state, ...participant } };
		const owner = {
			setModel: (
				{
					discussionId,
					kind,
					provider,
					modelId,
					thinkingLevel,
				}: {
					discussionId: string;
					kind: "follow" | "selected" | "service";
					provider?: string;
					modelId?: string;
					thinkingLevel?: string;
				},
				ctx: Ctx,
			) =>
				call(async () => {
					await mode(ctx);
					await change(ctx, (store) => {
						const discussion = findDiscussion(store, discussionId);
						if (kind === "follow") {
							discussion.modelKind = "follow";
							discussion.modelProvider = undefined;
							discussion.modelModelId = undefined;
							discussion.modelThinkingLevel = undefined;
						} else {
							if (!provider || !modelId) throw invalid("args", "请选择讨论模型");
							const catalog = config.value.get("default")?.models();
							if (!catalog?.getModel(provider, modelId))
								throw invalid("args", "所选讨论模型不可用；不会自动改用其他模型，请重新选择");
							discussion.modelKind = kind;
							discussion.modelProvider = provider;
							discussion.modelModelId = modelId;
							discussion.modelThinkingLevel = thinkingLevel;
						}
						discussion.updatedAt = Date.now();
						return null;
					});
					return null;
				}),
			setProjectRead: ({ discussionId, allowed }: { discussionId: string; allowed: boolean }, ctx: Ctx) =>
				call(async () => {
					await mode(ctx);
					await change(ctx, (store) => {
						const discussion = findDiscussion(store, discussionId);
						if (allowed && worker().location.value.env !== null) throw invalid("args", "仅支持本地项目文件");
						discussion.projectRead = allowed;
						discussion.updatedAt = Date.now();
						return null;
					});
					return null;
				}),
		};
		return { variant: "owner", members: { ...state, ...participant, ...owner } };
	});
}

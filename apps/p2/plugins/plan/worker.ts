// The session worker's plan board: project-scoped coordination plus plan generation and execution records.

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AssistantEntry, type ConversationId, type ConversationView, type LiveState } from "@earendil-works/pi-durable";
import { nul, obj, str } from "@earendil-works/pi-schema";
import {
	authorOf,
	type Context,
	type Ctx,
	canView,
	DEFAULT_OWNER_NAME,
	defineFacet,
	defineJob,
	followNative,
	forbidden,
	invalid,
	isOwner,
	withoutAbortSignal,
} from "@p2/app/v1";
import { HarnessConfig, harnessOf, workerOf } from "@p2/app/v1/worker";
import { Conversation } from "../chat/contract.ts";
import { DiscussionsDoc } from "../chat-mode/discussion-store.ts";
import { WorkerModels } from "../models/contract.ts";
import { PlanBoard, type PlanBoardState } from "./contract.ts";
import {
	confirmedRequirementText,
	fallbackPlan,
	fallbackQuestions,
	PLAN_SYSTEM_PROMPT,
	parseGeneratedPlan,
	parseQuestions,
	parseSkillRecommendations,
	planPrompt,
	questionsPrompt,
	skillsPrompt,
} from "./planner.ts";
import {
	activeRun,
	beginNextStep,
	changedBetween,
	checkRevision,
	checkSkills,
	confirmPlan,
	createPlan,
	editPlan,
	finishStep,
	interruptStep,
	loadPlanSnapshot,
	PLAN_STEP_ENTRY,
	type Plan,
	type ProjectStore,
	pausePlan,
	processAlive,
	type RequirementSnapshot,
	readProjectStore,
	restorePlanVersion,
	retryStep,
	savePlanSnapshot,
	saveRecommendations,
	skipStep,
	snapshotWorkspace,
	stopPlan,
	updateProjectStore,
} from "./project-store.ts";
import { discoverSkills, PlanWatch } from "./watch.ts";

const progression = defineJob("p2.plan-progress", { version: 1, args: obj({ planId: str() }), result: nul() });
function requirementSnapshot(value: {
	id: string;
	title: string;
	version: number;
	goals: string[];
	confirmedRequirements: string[];
	constraints: string[];
	openQuestions: string[];
	acceptance: string[];
	sources: { messageId: string }[];
}): RequirementSnapshot {
	return {
		id: value.id,
		title: value.title,
		version: value.version,
		goals: value.goals,
		confirmedRequirements: value.confirmedRequirements,
		constraints: value.constraints,
		openQuestions: value.openQuestions,
		acceptance: value.acceptance,
		sources: value.sources.map((source) => source.messageId),
	};
}

function stepEntry(value: unknown): { planId?: string; stepId?: string; attempt?: number } | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.planId !== "string" || typeof record.stepId !== "string" || typeof record.attempt !== "number")
		return undefined;
	return { planId: record.planId, stepId: record.stepId, attempt: record.attempt };
}

function assistantFailure(entry: ConversationView["entries"][number]): string | undefined {
	const assistant = [...(entry.model ?? [])].reverse().find((message) => message.role === "assistant");
	if (!assistant || assistant.role !== "assistant") return undefined;
	if (assistant.stopReason === "error" || assistant.stopReason === "aborted")
		return assistant.errorMessage ?? (assistant.stopReason === "aborted" ? "本轮已取消" : "开发助手执行失败");
	return undefined;
}

function toolChangedFiles(view: ConversationView, afterEntryId: number): string[] {
	const files = new Set<string>();
	for (const entry of view.entries) {
		if (entry.id <= afterEntryId || entry.kind !== AssistantEntry.kind) continue;
		for (const message of entry.model ?? []) {
			if (message.role !== "assistant") continue;
			for (const part of message.content) {
				if (part.type !== "toolCall" || !["write", "edit"].includes(part.name)) continue;
				const args = part.arguments;
				const path = args && typeof args === "object" && "path" in args ? args.path : undefined;
				if (typeof path === "string" && path) files.add(path);
			}
		}
	}
	return [...files].sort();
}

type PreparedStep = {
	stepId: string | null;
	completed: boolean;
	attempt?: number;
	title?: string;
	stepTitle?: string;
	version?: number;
	detail?: string;
	expectedFiles?: string[];
	skills?: string[];
	mode?: Plan["mode"];
	requirement?: RequirementSnapshot;
	stepIndex?: number;
	stepCount?: number;
};

function stepPrompt(step: PreparedStep): string {
	const requirement = step.requirement ? confirmedRequirementText(step.requirement) : "";
	const skills = step.skills?.length
		? `\n已为这一步选用技能：${step.skills.join("、")}。开始前先按这些技能的说明工作。`
		: "";
	return [
		`你正在执行已经确认的项目计划《${step.title}》v${step.version}。`,
		`当前只执行第 ${step.stepIndex}/${step.stepCount} 步：${step.stepTitle ?? ""}`,
		step.detail ?? "",
		requirement ? `已确认需求（只按这些内容工作）：\n${requirement}` : "",
		skills,
		"只执行当前步骤，不要提前执行后续步骤。完成后简要报告实际修改的文件和验证结果；无法完成时明确说明失败原因，不要声称做了未做的事情。",
	]
		.filter(Boolean)
		.join("\n\n");
}

export default defineFacet((host) => {
	host.serve(
		PlanBoard,
		({ session, conversation }, principal, self) => {
			if (!canView(principal, session)) throw forbidden("仅会话成员可以查看计划");
			const harness = harnessOf(self);
			const worker = workerOf(self);
			const config = self.registry(HarnessConfig);
			const settings = self.get(WorkerModels, {});
			const conversationId = conversation as ConversationId;
			const chat = self.get(Conversation, { conversation });
			const cwd = worker().location.value.cwd;
			if (worker().location.value.env !== null) throw forbidden("计划仅支持本地项目");
			const dataDir = worker().init.dataDir;
			const sessionKey = worker().init.values.session.id;
			const watch = self.open(
				async () => {
					const opened = new PlanWatch(cwd, dataDir, sessionKey);
					await opened.refresh();
					opened.start();
					return opened;
				},
				(opened) => opened.close(),
			);
			const followed = followNative(
				self,
				(changed) => watch.value.subscribe(changed),
				() => watch.value.value(),
			);
			const snapshot = self.derive([followed], ([value]): PlanBoardState => value);
			const state = { snapshot };
			if (!isOwner(principal)) return { variant: "reader", members: state };

			const author = () => authorOf(principal, settings.settings.value.ownerName ?? DEFAULT_OWNER_NAME);
			const call = <T>(fn: () => Promise<T>): Promise<T> => worker().liveness.call(fn);
			const refreshWatch = () => watch.value.refresh();
			const change = async <T>(fn: (store: ProjectStore) => T | Promise<T>): Promise<T> => {
				const result = await updateProjectStore(cwd, fn);
				await refreshWatch();
				return result;
			};
			const modelText = async (prompt: string, ctx: Ctx): Promise<string> => {
				const catalog = config.value.get("default")?.models();
				if (!catalog) throw invalid("args", "模型目录尚不可用");
				const reference = (await (await harness().durable.conversation(conversationId, ctx))?.agent(ctx))?.model;
				const model = reference && catalog.getModel(reference.provider, reference.modelId);
				if (!model) throw invalid("args", "请先为左侧开发助手选择模型");
				const response = await catalog.completeSimple(
					model,
					{
						systemPrompt: PLAN_SYSTEM_PROMPT,
						messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
					},
					{ maxTokens: 2400, cacheRetention: "none", signal: AbortSignal.timeout(90_000) },
				);
				if (response.stopReason === "error" || response.stopReason === "aborted")
					throw new Error(response.errorMessage ?? "规划模型未能回答");
				const text = response.content
					.flatMap((part) => (part.type === "text" ? [part.text] : []))
					.join("")
					.trim();
				if (!text) throw new Error("规划模型未返回可显示的 JSON 文字");
				return text;
			};
			const readRequirements = async (ctx: Ctx) =>
				(await harness().durable.snapshot(DiscussionsDoc, conversationId, ctx))?.requirements ?? [];
			const confirmedRequirement = async (
				requirementId: string,
				ctx: Ctx,
			): Promise<ReturnType<typeof requirementSnapshot>> => {
				const requirement = (await readRequirements(ctx)).find((entry) => entry.id === requirementId);
				if (!requirement) throw invalid("args", "需求草稿不存在");
				if (requirement.status !== "confirmed") throw invalid("args", "需求尚未确认，确认后才能生成候选计划");
				if (requirement.openQuestions.length)
					throw invalid("args", "需求还有未决问题，请先在需求页补充决定并重新确认");
				return requirementSnapshot(requirement);
			};

			const startNextInternal = async (
				planId: string,
				revision: number,
				ctx: Context,
			): Promise<{ stepId: string | null; completed: boolean }> => {
				if (worker().location.value.cwd !== cwd || worker().location.value.env !== null)
					throw invalid("args", "项目位置已变化，请重新打开计划");
				if ((chat.view.value?.docs["pi.live"] as LiveState | undefined)?.run)
					throw invalid("args", "开发助手正在工作，请稍后继续");
				const catalog = await discoverSkills(cwd, dataDir);
				const before = await snapshotWorkspace(cwd);
				const prepared = await updateProjectStore(cwd, async (store): Promise<PreparedStep> => {
					checkRevision(store, planId, sessionKey, revision);
					const started = beginNextStep(store, planId, sessionKey, { kind: "web", conversation });
					if (started) checkSkills(started.step, catalog);
					const plan = store.plans.find((entry) => entry.id === planId);
					if (!started) return { stepId: null, completed: plan?.status === "completed" };
					await savePlanSnapshot(cwd, planId, started.step.id, started.attempt, before);
					const version = started.plan.versions.find((entry) => entry.version === started.plan.currentVersion);
					return {
						stepId: started.step.id,
						completed: false,
						attempt: started.attempt,
						title: started.plan.title,
						stepTitle: started.step.title,
						version: started.plan.currentVersion,
						detail: started.step.detail,
						expectedFiles: started.step.expectedFiles,
						skills: started.step.skills,
						mode: started.plan.mode,
						requirement: version?.requirement,
						stepIndex: (version?.steps.findIndex((step) => step.id === started.step.id) ?? 0) + 1,
						stepCount: version?.steps.length ?? 0,
					};
				});
				await refreshWatch();
				if (!prepared.stepId) return { stepId: null, completed: prepared.completed };
				try {
					await chat.submit(
						{
							text: stepPrompt(prepared),
							requestId: `plan:${planId}:${prepared.stepId}:${prepared.attempt}`,
							whenBusy: "followUp",
							author: author(),
							entry: {
								kind: PLAN_STEP_ENTRY,
								data: { planId, stepId: prepared.stepId, attempt: prepared.attempt, version: prepared.version },
							},
						},
						ctx,
					);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					await updateProjectStore(cwd, (store) => {
						finishStep(store, {
							planId,
							sessionKey,
							stepId: prepared.stepId!,
							attempt: prepared.attempt!,
							status: "failed",
							changedFiles: [],
							extraFiles: [],
							error: `无法派发步骤：${message}`,
						});
						return null;
					});
					await refreshWatch();
					throw error;
				}
				return { stepId: prepared.stepId, completed: false };
			};

			const syncInternal = async (
				planId: string,
				ctx: Ctx,
			): Promise<{ status: "pending" | "running" | "done" | "failed" | "idle" }> => {
				const store = await readProjectStore(cwd);
				const plan = store.plans.find((entry) => entry.id === planId);
				if (!plan) throw invalid("args", "计划不存在");
				if (plan.sessionKey !== sessionKey) throw invalid("args", "只能同步当前会话的计划");
				if ((plan.status !== "running" && plan.status !== "paused") || !plan.currentStepId)
					return { status: "idle" };
				const stepId = plan.currentStepId;
				const stepState = plan.execution[stepId];
				const run = [...(stepState?.runs ?? [])].reverse().find((entry) => entry.status === "running");
				if (!run || run.executor !== "web" || run.conversation !== conversation) return { status: "idle" };
				const version = plan.versions.find((entry) => entry.version === plan.currentVersion);
				const step = version?.steps.find((entry) => entry.id === stepId);
				if (!step) return { status: "idle" };
				const view = chat.view.value;
				if (!view) return { status: "running" };
				const inputEntry = view.entries.find((entry) => {
					if (entry.kind !== PLAN_STEP_ENTRY) return false;
					const data = stepEntry(entry.data);
					return data?.planId === planId && data.stepId === stepId && data.attempt === run.attempt;
				});
				if (!inputEntry) return { status: "pending" };
				const live = view.docs["pi.live"] as LiveState | undefined;
				if (live?.run) return { status: "running" };
				const replies = view.entries.filter(
					(entry) => entry.id > inputEntry.id && entry.kind === AssistantEntry.kind,
				);
				const last = replies.at(-1);
				let status: "done" | "failed" | undefined;
				let error: string | undefined;
				if (live?.runFailure) {
					status = "failed";
					error = live.runFailure.detail ?? live.runFailure.reason;
				} else if (last) {
					const failure = assistantFailure(last);
					if (failure) {
						status = "failed";
						error = failure;
					} else {
						status = "done";
					}
				}
				if (!status) return { status: "pending" };
				const before = await loadPlanSnapshot(cwd, planId, stepId, run.attempt);
				const after = await snapshotWorkspace(cwd);
				const changed = before ? changedBetween(before, after) : toolChangedFiles(view, inputEntry.id);
				const extra = changed.filter((path) => !step.expectedFiles.includes(path));
				let nextStepId: string | undefined;
				await updateProjectStore(cwd, (draft) => {
					const finished = finishStep(draft, {
						planId,
						sessionKey,
						stepId,
						attempt: run.attempt,
						status,
						changedFiles: changed,
						extraFiles: extra,
						error,
						replyEntryId: last === undefined ? undefined : String(last.id),
					});
					nextStepId = finished.nextStepId;
					return null;
				});
				await refreshWatch();
				if (nextStepId) {
					try {
						await startNextInternal(planId, (plan.revision ?? 0) + 1, ctx);
					} catch (reason) {
						await change((draft) => {
							const current = draft.plans.find((p) => p.id === planId);
							if (current?.status === "running" && !activeRun(current)) {
								pausePlan(draft, planId, sessionKey);
								current.pausedReason = String(reason);
							}
						});
					}
				}
				return { status };
			};

			// A worker-owned job keeps observing the submitted turn after the last browser closes.
			const progress = self.job(progression, {
				run: async ({ planId }, ctx) =>
					call(async () => {
						while (!ctx.abortSignal?.aborted) {
							await delay(250, undefined, { signal: ctx.abortSignal });
							const result = await syncInternal(planId, ctx);
							if (result.status === "idle" || result.status === "failed") break;
						}
						return null;
					}),
			});
			return {
				variant: "owner",
				members: {
					...state,
					refresh: async () => {
						await refreshWatch();
						return null;
					},
					generateQuestions: ({ task, requirementId }: { task: string; requirementId?: string }, ctx: Ctx) =>
						call(async () => {
							const requirement = requirementId ? await confirmedRequirement(requirementId, ctx) : undefined;
							if (requirement && !requirement.openQuestions.length) return { questions: [] };
							const goal = requirement ? confirmedRequirementText(requirement) : task.trim();
							if (!goal) throw invalid("args", "请先输入任务描述");
							const text = await modelText(questionsPrompt(goal, requirement), ctx);
							const questions = parseQuestions(text) ?? fallbackQuestions(goal, requirement);
							return { questions };
						}),
					generate: (
						{
							task,
							requirementId,
							discussionId,
							title,
							pendingQuestions,
							answers,
						}: {
							task?: string;
							requirementId?: string;
							discussionId?: string;
							title?: string;
							pendingQuestions?: string[];
							answers?: { question: string; answer: string }[];
						},
						ctx: Ctx,
					) =>
						call(async () => {
							const requirement = requirementId ? await confirmedRequirement(requirementId, ctx) : undefined;
							const goal = requirement ? confirmedRequirementText(requirement) : (task?.trim() ?? "");
							if (!goal) throw invalid("args", "请输入任务描述或选择已确认需求");
							const skills = watch.value.value().skills;
							let generated: ReturnType<typeof fallbackPlan> | undefined;
							const text = await modelText(
								planPrompt({ task: goal, requirement, pendingQuestions, answers, skills }),
								ctx,
							);
							generated = parseGeneratedPlan(text) ?? fallbackPlan(goal, requirement);
							const planId = randomUUID();
							await change((store) => {
								createPlan(store, {
									id: planId,
									title: title?.trim() || requirement?.title || generated.title,
									sessionKey,
									discussionId: discussionId ?? undefined,
									requirementId: requirement?.id,
									sourceText: goal,
									pendingQuestions,
									author: author().name,
									summary: requirement
										? `根据已确认需求 v${requirement.version} 生成候选计划`
										: "根据任务描述生成候选计划",
									steps: generated.steps,
									requirement,
								});
								return null;
							});
							return { planId };
						}),
					recommendSkills: ({ planId }: { planId: string }, ctx: Ctx) =>
						call(async () => {
							const store = await readProjectStore(cwd);
							const plan = store.plans.find((entry) => entry.id === planId);
							if (!plan || plan.sessionKey !== sessionKey) throw invalid("args", "只能为当前会话的计划推荐技能");
							const catalog = watch.value.value().skills;
							if (!catalog.length) {
								await change((draft) => {
									saveRecommendations(draft, planId, sessionKey, []);
									return null;
								});
								return { recommendations: [] };
							}
							const version = plan.versions.find((entry) => entry.version === plan.currentVersion);
							const task = version?.requirement
								? confirmedRequirementText(version.requirement)
								: plan.sourceText || plan.title;
							const text = await modelText(skillsPrompt(task, catalog), ctx);
							const recommendations = parseSkillRecommendations(text, catalog);
							if (!recommendations) throw invalid("args", "技能推荐结果无法解析，请重试");
							await change((draft) => {
								saveRecommendations(draft, planId, sessionKey, recommendations);
								return null;
							});
							return { recommendations };
						}),
					editPlan: (
						{
							planId,
							version,
							title,
							summary,
							steps,
						}: {
							planId: string;
							version: number;
							title?: string;
							summary?: string;
							steps: { id: string; title: string; detail: string; expectedFiles: string[]; skills: string[] }[];
						},
						_ctx: Ctx,
					) =>
						call(async () => {
							await change((store) => {
								editPlan(store, {
									version,
									planId,
									sessionKey,
									author: author().name,
									summary: summary?.trim() ?? "编辑计划步骤",
									title,
									steps,
								});
								return null;
							});
							return null;
						}),
					confirmPlan: (
						{ planId, version, mode }: { planId: string; version: number; mode: "auto" | "step" | "custom" },
						_ctx: Ctx,
					) =>
						call(async () => {
							await change((store) => {
								confirmPlan(store, planId, sessionKey, version, mode);
								return null;
							});
							return null;
						}),
					pausePlan: ({ planId }: { planId: string }, _ctx: Ctx) =>
						call(async () => {
							await change((store) => {
								pausePlan(store, planId, sessionKey);
								return null;
							});
							return null;
						}),
					stopPlan: ({ planId }: { planId: string }, _ctx: Ctx) =>
						call(async () => {
							await change((store) => {
								stopPlan(store, planId, sessionKey);
								return null;
							});
							return null;
						}),
					skipStep: ({ planId, stepId }: { planId: string; stepId: string }, _ctx: Ctx) =>
						call(async () => {
							await change((store) => {
								skipStep(store, planId, sessionKey, stepId);
								return null;
							});
							return null;
						}),
					retryStep: ({ planId, stepId }: { planId: string; stepId: string }, _ctx: Ctx) =>
						call(async () => {
							await change((store) => {
								retryStep(store, planId, sessionKey, stepId);
								return null;
							});
							return null;
						}),
					startNext: ({ planId, revision }, ctx) =>
						call(async () => {
							const context = withoutAbortSignal(ctx);
							const result = await startNextInternal(planId, revision, context);
							if (result.stepId) await progress.start({ planId }, context, { key: planId });
							return result;
						}),
					syncStep: async ({ planId }, ctx) => {
						const plan = (await readProjectStore(cwd)).plans.find(
							(p) => p.id === planId && p.sessionKey === sessionKey,
						);
						if (!plan) throw invalid("args", "计划不存在");
						const run = activeRun(plan);
						if (run?.executor === "web" && run.conversation === conversation) {
							await progress.start({ planId }, ctx, { key: planId });
							return { status: "running" as const };
						}
						return { status: "idle" as const };
					},
					recoverStep: ({ planId }: { planId: string }, _ctx: Ctx) =>
						call(async () => {
							const view = chat.view.value;
							const live = view?.docs["pi.live"] as LiveState | undefined;
							if (live?.run) throw invalid("args", "开发任务仍在执行，不能标记为中断");
							await change((store) => {
								const plan = store.plans.find((p) => p.id === planId && p.sessionKey === sessionKey);
								const run = plan && activeRun(plan);
								if (
									run?.pid &&
									processAlive(run.pid) &&
									(run.executor === "cli" ||
										run.conversation !== conversation ||
										progress.running.value.some((j) => j.phase !== "blocked" && j.args.planId === planId))
								)
									throw new Error("执行端仍在运行");
								interruptStep(store, planId, sessionKey, "执行进程可能已中断，用户已核对工作区");
								return null;
							});
							return null;
						}),
					restoreVersion: ({ planId, version }: { planId: string; version: number }, _ctx: Ctx) =>
						call(async () => {
							const restoredId = randomUUID();
							await change((store) => {
								restorePlanVersion(store, planId, version, sessionKey, author().name, restoredId);
								return null;
							});
							return { planId: restoredId };
						}),
				},
			};
		},
		{ linger: 30_000 },
	);
});

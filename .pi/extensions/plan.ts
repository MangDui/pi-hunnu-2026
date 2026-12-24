// Original Pi CLI commands for interactive planning, skill suggestions and project-coordinated execution.
import {reviewPlanStep} from "../../packages/coding-agent/src/extensions/turn-changes/index.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
} from "../../apps/p2/plugins/plan/planner.ts";
import {
	activeRun as runningStep,checkRevision,checkSkills,processAlive,withPlanRestore,beginNextStep,
	changedBetween,
	confirmPlan,
	createPlan,
	editPlan,
	finishStep,
	interruptStep,
	type Plan,
	type PlanMode,
	type PlanStepDraft,
	pausePlan,
	readProjectStore,
	restorePlanVersion,
	retryStep,
	saveRecommendations,
	skipStep,
	snapshotWorkspace,
	stopPlan,
	updateProjectStore,
} from "../../apps/p2/plugins/plan/project-store.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sessionKey(ctx: ExtensionContext): string {
	const entry = ctx.sessionManager
		.getBranch()
		.findLast(
			(candidate) =>
				candidate.type === "custom" &&
				candidate.customType === "p2-web-sync" &&
				isRecord(candidate.data) &&candidate.data.source===ctx.sessionManager.getSessionId()&&
				typeof candidate.data.session === "string",
		);
	if (entry?.type === "custom" && isRecord(entry.data) && typeof entry.data.session === "string")
		return entry.data.session;
	return `cli:${ctx.sessionManager.getSessionId()}`;
}

function statusLabel(status: Plan["status"]): string {
	return (
		{
			candidate: "候选",
			confirmed: "已确认",
			running: "执行中",
			paused: "已暂停",
			completed: "已完成",
			stopped: "已停止",
		}[status] ?? status
	);
}

function stepStatusLabel(status: string): string {
	return (
		{
			pending: "待执行",
			running: "执行中",
			done: "已完成",
			failed: "失败",
			skipped: "已跳过",
		}[status] ?? status
	);
}

function planLabel(plan: Plan): string {
	return `${plan.title} · v${plan.currentVersion} · ${statusLabel(plan.status)}`;
}

function stepSummary(plan: Plan, step: PlanStepDraft): string {
	const record = plan.execution[step.id];
	const changed = record?.changedFiles?.length ? ` · 改动：${record.changedFiles.join("、")}` : "";
	return `${step.title} · ${stepStatusLabel(record?.status ?? "pending")}${changed}`;
}

function stepPrompt(plan: Plan, step: PlanStepDraft, attempt: number): string {
	const version = plan.versions.find((entry) => entry.version === plan.currentVersion);
	const index = (version?.steps.findIndex((entry) => entry.id === step.id) ?? 0) + 1;
	const requirement = version?.requirement ? confirmedRequirementText(version.requirement) : "";
	return [
		`你正在执行已经确认的项目计划《${plan.title}》v${plan.currentVersion}。`,
		`当前只执行第 ${index}/${version?.steps.length ?? 1} 步（第 ${attempt} 次执行）：${step.title}`,
		step.detail,
		requirement ? `已确认需求（只按这些内容工作）：\n${requirement}` : "",
		step.skills.length ? `已为这一步选用技能：${step.skills.join("、")}。开始前先按这些技能的说明工作。` : "",
		"只执行当前步骤，不要提前执行后续步骤。完成后简要报告实际修改的文件和验证结果；无法完成时明确说明失败原因，不要声称做了未做的事情。",
	]
		.filter(Boolean)
		.join("\n\n");
}

function serializeSteps(steps: PlanStepDraft[]): string {
	return [
		"# 每行一步：标识 | 标题 | 说明 | 预计文件（逗号分隔） | 技能（逗号分隔） | 自定义暂停（是/否）",
		"# 保持标识可保留步骤身份；删除一行即从新版本移除；移动行可重排；新步骤可留空标识。",
		...steps.map((step) =>
			[
				step.id,
				step.title,
				step.detail.replace(/\s*\n\s*/g, " ").replaceAll("|", "/"),
				step.expectedFiles.join(", "),
				step.skills.join(", "),step.waitForConfirmation?"是":"否",
			].join(" | "),
		),
	].join("\n");
}

function parseSteps(text: string, previous: PlanStepDraft[]): PlanStepDraft[] {
	const steps: PlanStepDraft[] = [];
	for (const [index, raw] of text.split(/\r?\n/).entries()) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const parts = line.split("|").map((part) => part.trim());
		if (parts.length < 3) throw new Error(`第 ${index + 1} 行格式错误：至少需要 标识 | 标题 | 说明`);
		const id = parts[0] || `step-${Date.now()}-${index + 1}`;
		const title = parts[1];
		const detail = parts[2];
		if (!title || !detail) throw new Error(`第 ${index + 1} 行的标题和说明不能为空`);
		const expectedFiles = (parts[3] ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
		const skills = (parts[4] ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
		if (steps.some((step) => step.id === id)) throw new Error(`步骤标识重复：${id}`);
		const old=previous.find(entry=>entry.id===id);
 steps.push({ id, title, detail:old&&old.detail.replace(/\s*\n\s*/g," ").replaceAll("|","/")===detail?old.detail:detail,expectedFiles,skills,waitForConfirmation:parts[5]==="是" });
	}
	if (!steps.length) throw new Error("计划至少需要一个步骤");

	return steps;
}

async function modelText(ctx: ExtensionContext, prompt: string): Promise<string> {
	const model = ctx.model;
	if (!model) throw new Error("请先在 CLI 选择模型");
	const response = await ctx.modelRegistry.complete(
		model,
		{
			systemPrompt: PLAN_SYSTEM_PROMPT,
			messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
		},
		{ maxTokens: 2400, cacheRetention: "none", signal: AbortSignal.timeout(90_000) },
	);
	if (response.stopReason === "error" || response.stopReason === "aborted")
		throw new Error(response.errorMessage ?? "规划模型未能回答");
	const text = response.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("").trim();
	if (!text) throw new Error("规划模型未返回可显示的 JSON 文字");
	return text;
}

function skillCatalog(pi: ExtensionAPI) {
	const seen = new Map<
		string,
		{ name: string; source: "project" | "global"; description: string; path: string }
	>();
	const commands = pi.getCommands().filter((command) => command.source === "skill");
	for (const command of [...commands].sort((a, b) => {
		const rank = (scope: string | undefined) => (scope === "project" ? 0 : 1);
		return rank(a.sourceInfo?.scope) - rank(b.sourceInfo?.scope);
	})) {
		const name = command.name.replace(/^skill:/, "");
		if (seen.has(name)) continue;
		seen.set(name, {
			name,
			source: command.sourceInfo?.scope === "project" ? "project" : "global",
			description: command.description ?? "",
			path: command.sourceInfo?.path ?? "",
		});
	}
	return [...seen.values()];
}

async function askQuestions(
	ctx: ExtensionContext,
	questions: ReturnType<typeof fallbackQuestions>,
): Promise<{ question: string; answer: string }[]> {
	const answers: { question: string; answer: string }[] = [];
	for (const question of questions) {
		if (question.multi) {
			const picked = new Set<number>();
			let extra = "";
			for (;;) {
				const choice = await ctx.ui.select(
					`${question.question}\n可多选；完成后选择“完成”（未回答的问题保留为待确认）`,
					[
						...question.options.map((option, index) => `${picked.has(index) ? "[x]" : "[ ]"} ${option}`),
						"补充文字…",
						"完成",
					],
				);
				if (!choice || choice === "完成") break;
				if (choice === "补充文字…") {
					const typed = await ctx.ui.input("补充回答（留空取消）");
					if (typed?.trim()) extra = typed.trim();
					continue;
				}
				const index = question.options.findIndex((option) => `${picked.has(question.options.indexOf(option)) ? "[x]" : "[ ]"} ${option}` === choice);
				if (index < 0) continue;
				if (picked.has(index)) picked.delete(index);
				else picked.add(index);
			}
			const parts = [
				...[...picked].sort((a, b) => a - b).map((index) => question.options[index]),
				...(extra ? [extra] : []),
			].filter((entry): entry is string => Boolean(entry));
			if (parts.length) answers.push({ question: question.question, answer: parts.join("；") });
		} else {
			const choice = await ctx.ui.select(question.question, [
				...question.options,
				"补充文字…",
				"跳过（保留为待确认）",
			]);
			if (!choice || choice === "跳过（保留为待确认）") continue;
			if (choice === "补充文字…") {
				const typed = await ctx.ui.input("补充回答（留空表示跳过）");
				if (typed?.trim()) answers.push({ question: question.question, answer: typed.trim() });
			} else {
				answers.push({ question: question.question, answer: choice });
			}
		}
	}
	return answers;
}

async function chooseSkillRecommendations(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	task: string,
): Promise<string[]> {
	const catalog = skillCatalog(pi);
	if (!catalog.length) {
		ctx.ui.notify("当前没有已加载的项目或用户级技能。", "info");
		await maybeOpenGithub(pi, ctx, task);
		return [];
	}
	const text = await modelText(ctx, skillsPrompt(task, catalog));
	const parsed = parseSkillRecommendations(text, catalog);
	if (!parsed) throw new Error("技能推荐结果无法解析，请重试");
	if (!parsed.length) {
		ctx.ui.notify("模型没有从真实技能目录中推荐技能。可以改关键词，或主动打开 GitHub 搜索页。", "info");
		await maybeOpenGithub(pi, ctx, task);
		return [];
	}
	const selected: string[] = [];
	for (const recommendation of parsed) {
		const choice = await ctx.ui.select(
			[
				`技能：${recommendation.name}（${recommendation.source === "project" ? "项目技能" : "用户级技能"}）`,
				`说明：${recommendation.description}`,
				`理由：${recommendation.reason}`,
				recommendation.steps.length ? `适用：${recommendation.steps.join("；")}` : "",
			]
				.filter(Boolean)
				.join("\n"),
			["选用", "跳过"],
		);
		if (choice === "选用") selected.push(recommendation.name);
	}
	return selected;
}

async function maybeOpenGithub(pi: ExtensionAPI, ctx: ExtensionContext, task: string): Promise<void> {
	const keywords = await ctx.ui.input("没有匹配到已加载技能。可编辑关键词后主动搜索 GitHub（留空取消）：", task);
	if (!keywords?.trim()) return;
	const open = await ctx.ui.confirm("打开 GitHub 搜索页？", `只打开浏览器搜索“${keywords.trim()}”，不会上传讨论记录，也不会自动安装技能。`);
	if (!open) return;
	const url = `https://github.com/search?q=${encodeURIComponent(`${keywords.trim()} agent skill`)}&type=repositories`;
	try {
		const command = process.platform === "win32" ? "powershell.exe" : process.platform === "darwin" ? "open" : "xdg-open";
		const args =
			process.platform === "win32"
				? ["-NoProfile", "-NonInteractive", "-Command", `Start-Process '${url.replaceAll("'", "''")}'`]
				: [url];
		await pi.exec(command, args, { timeout: 5000 });
		ctx.ui.notify("已请求打开浏览器搜索；不会自动下载或安装。", "info");
	} catch (error) {
		ctx.ui.notify(`无法打开浏览器：${error instanceof Error ? error.message : String(error)}`, "warning");
	}
}

export default function planExtension(pi: ExtensionAPI) {
	let activeRun:
		| {
				planId: string;
				stepId: string;
				attempt: number;
				session: string;
				before: Map<string, string>;
		  }
		| undefined;
	let lastReplyEntry: string | undefined;
	let runError: string | undefined;

	const refreshWidget = (ctx: ExtensionContext, value?: string[]) => {
		ctx.ui.setWidget("plan-progress", value);
	};

	async function startNextStep(planId: string, ctx: ExtensionContext,revision:number, fromSettled = false): Promise<boolean> {
		if (activeRun) {
			ctx.ui.notify("上一计划步骤仍在执行，请稍候。", "warning");
			return false;
		}
		if (!fromSettled && (!ctx.isIdle() || ctx.hasPendingMessages())) {
			ctx.ui.notify("请等待当前操作结束后再开始下一步计划。", "warning");
			return false;
		}
		const session = sessionKey(ctx);
		const before = await snapshotWorkspace(ctx.cwd);
		let started:
			| { plan: Plan; step: PlanStepDraft; attempt: number }
			| undefined;
		await updateProjectStore(ctx.cwd, (store) => {
			checkRevision(store,planId,session,revision);
 started = beginNextStep(store, planId, session,{kind:"cli"});
 if(started)checkSkills(started.step,skillCatalog(pi));
			return null;
		});
		if (!started) {
			const store = await readProjectStore(ctx.cwd);
			const plan = store.plans.find((entry) => entry.id === planId);
			ctx.ui.notify(
				plan?.status === "completed" ? "计划已全部完成。" : plan?.pausedReason ?? "没有可执行的下一步。",
				plan?.status === "completed" ? "info" : "warning",
			);
			refreshWidget(ctx);
			return false;
		}
		activeRun = { planId, stepId: started.step.id, attempt: started.attempt, session, before };
		lastReplyEntry = undefined;
		runError = undefined;
		refreshWidget(ctx, [
			`计划《${started.plan.title}》v${started.plan.currentVersion} · 步骤 ${started.attempt}/${started.step.title}`,
			"输入 /plan 可查看、暂停或修改计划；运行中先等待当前工具结束。",
		]);
		pi.sendUserMessage(stepPrompt(started.plan, started.step, started.attempt));
		return true;
	}

	pi.on("turn_end", (event) => {
		if (!activeRun || event.message.role !== "assistant") return;
		lastReplyEntry = event.messageEntryId;
		if (event.message.stopReason === "error" || event.message.stopReason === "aborted")
			runError = event.message.errorMessage ?? (event.message.stopReason === "aborted" ? "本轮已取消" : "开发助手执行失败");
	});

	pi.on("agent_settled", async (event, ctx) => {
		const running = activeRun;
		if (!running) return;
		activeRun = undefined;
		const plan = (await readProjectStore(ctx.cwd)).plans.find((entry) => entry.id === running.planId);
		const expected = plan?.versions
			.find((entry) => entry.version === plan.currentVersion)
			?.steps.find((step) => step.id === running.stepId);
		const after = await snapshotWorkspace(ctx.cwd);
		const changed = changedBetween(running.before, after);
		const extra = changed.filter((path) => !expected?.expectedFiles.includes(path));
		const failed = event.aborted || Boolean(runError);
		const error = runError ?? (event.aborted ? "本轮已取消" : undefined);
		let result: { nextStepId?: string; completed: boolean } = { completed: false };
		try {
			await updateProjectStore(ctx.cwd, (store) => {
				result = finishStep(store, {
					planId: running.planId,
					sessionKey: running.session,
					stepId: running.stepId,
					attempt: running.attempt,
					status: failed ? "failed" : "done",
					changedFiles: changed,
					extraFiles: extra,
					error,
					replyEntryId: lastReplyEntry,
				});
				return null;
			});
		} catch (reason) {
			ctx.ui.notify(`记录计划步骤结果失败：${reason instanceof Error ? reason.message : String(reason)}`, "warning");
			return;
		}
		const latest = (await readProjectStore(ctx.cwd)).plans.find((entry) => entry.id === running.planId);
		if (failed) {
			refreshWidget(ctx, [`计划《${latest?.title ?? "计划"}》已暂停：${error ?? "步骤失败"}`]);
			ctx.ui.notify(`计划步骤失败，已暂停：${error ?? "未知错误"}。可用 /plan 重试、跳过或修改。`, "warning");
			return;
		}
		const progress = latest
			? `${latest.versions.find((entry) => entry.version === latest.currentVersion)?.steps.filter((step) => latest.execution[step.id]?.status === "done").length ?? 0}/${latest.versions.find((entry) => entry.version === latest.currentVersion)?.steps.length ?? 0}`
			: "";
		refreshWidget(
			ctx,
			result.completed
				? undefined
				: [`计划《${latest?.title ?? "计划"}》已完成 ${progress} · ${result.nextStepId ? "准备下一步" : "等待确认"}`],
		);
		ctx.ui.notify(
			result.completed
				? "计划已全部完成。本轮实际改动可在后续回复下查看和恢复。"
				: result.nextStepId
					? "步骤完成；自动模式继续下一步。"
					: `步骤完成。${latest?.mode === "auto" ? "请用 /plan 查看剩余步骤。" : "等待你确认下一步；用 /plan 继续。"}`,
			"info",
		);
		if (result.nextStepId && latest?.status==="running") {
			try {
				await startNextStep(running.planId, ctx,(plan?.revision??0)+1,true);
			} catch (reason) {
				ctx.ui.notify(`无法继续下一步：${reason instanceof Error ? reason.message : String(reason)}`, "warning");
			}
		}
	});

	async function chooseStep(ctx: ExtensionContext, plan: Plan, title: string): Promise<string | undefined> {
		const version = plan.versions.find((entry) => entry.version === plan.currentVersion);
		if (!version) return undefined;
		const entries = version.steps.map((step, index) => ({ step, label: `${index + 1}. ${stepSummary(plan, step)}` }));
		const choice = await ctx.ui.select(title, [...entries.map((entry) => entry.label), "返回"]);
		return entries.find((entry) => entry.label === choice)?.step.id;
	}

	async function confirmCurrentPlan(ctx: ExtensionContext, plan: Plan): Promise<void> {
		const modeChoice = await ctx.ui.select(
			"选择执行模式（确认只选定当前计划，不执行）",
			[
				"自动模式：连续执行后续步骤",
				"逐步模式：每步结束后等待确认",
				"自定义模式：只在标记步骤前确认",
			],
		);
		if (!modeChoice) return;
		const mode: PlanMode = modeChoice.startsWith("自动") ? "auto" : modeChoice.startsWith("逐步") ? "step" : "custom";
		await updateProjectStore(ctx.cwd, (store) => {
			confirmPlan(store, plan.id, sessionKey(ctx), plan.currentVersion, mode);
			return null;
		});
		ctx.ui.notify(`已确认并设为当前计划（${mode}）。计划尚未执行。`, "info");
	}

	async function managePlan(ctx: ExtensionContext, planId: string): Promise<void> {
		for (;;) {
			const store = await readProjectStore(ctx.cwd);
			const plan = store.plans.find((entry) => entry.id === planId);
			if (!plan) {
				ctx.ui.notify("计划不存在。", "warning");
				return;
			}
			const mine = plan.sessionKey === sessionKey(ctx);
			const current = store.current?.planId === plan.id;
			const version = plan.versions.find((entry) => entry.version === plan.currentVersion);
			const head = [
				`${plan.title} · v${plan.currentVersion} · ${statusLabel(plan.status)}${current ? " · 当前计划" : ""}`,
				plan.pausedReason ?? "",...(plan.pendingQuestions??[]).map(question=>"待确认 · "+question),
				version?.summary ? `v${version.version}：${version.summary}` : "",
			]
				.filter(Boolean)
				.join("\n");
			const actions: { label: string; action: () => Promise<"continue" | "leave"> }[] = [];
			actions.push({
				label: "查看步骤、文件与恢复提示",
				action: async () => {
					if (!version) return "continue";
					for (const step of version.steps) {
						const record = plan.execution[step.id];
						await ctx.ui.select(
							[
								`${step.title} · ${stepStatusLabel(record?.status ?? "pending")} · 标识 ${step.id}`,
								step.detail,
								step.expectedFiles.length ? `预计文件：${step.expectedFiles.join("、")}` : "没有预计文件",
								step.skills.length ? `选用技能：${step.skills.join("、")}` : "",
								record?.changedFiles?.length ? `实际改动：${record.changedFiles.join("、")}` : "",
								record?.extraFiles?.length ? `额外文件：${record.extraFiles.join("、")}` : "",
								record?.error ? `错误：${record.error}` : "",
								record?.replyEntryId ? `对应回复 ${record.replyEntryId}；可用 /turn-changes 查看、/restore-files 恢复。` : "",
							]
								.filter(Boolean)
								.join("\n"),
							["返回"],
						);
					}
					return "continue";
				},
			});
			if (
				mine &&
				(plan.status === "candidate" ||
					(current &&
						(plan.status === "paused" || plan.status === "confirmed") &&
						plan.confirmedVersion !== plan.currentVersion))
			)
				actions.push({
					label: plan.status === "candidate" ? "确认并选择为当前计划" : "确认当前新版本",
					action: async () => {
						await confirmCurrentPlan(ctx, plan);
						return "continue";
					},
				});
			if (mine && current && (plan.status === "confirmed" || plan.status === "paused")) {
				const failedOrRunning = plan.currentStepId && plan.execution[plan.currentStepId]?.status === "running";
				if (!failedOrRunning)
					actions.push({
						label: plan.status === "paused" ? "确认继续下一步" : "开始执行",
						action: async () => {
							const started = await startNextStep(plan.id, ctx,plan.revision??0);
							return started ? "leave" : "continue";
						},
					});
			}
			if (mine && current && (plan.status === "confirmed" || plan.status === "running"))
				actions.push({
					label: "暂停计划",
					action: async () => {
						await updateProjectStore(ctx.cwd, (draft) => {
							pausePlan(draft, plan.id, sessionKey(ctx));
							return null;
						});
						ctx.ui.notify("已暂停派发新步骤；当前步骤仍在执行时会完成并记录。", "info");
						return "continue";
					},
				});
			if (mine && current && runningStep(plan) && !activeRun)
				actions.push({
					label: "核对磁盘后标记中断并暂停",
					action: async () => {
						const yes = await ctx.ui.confirm(
							"标记上次执行已中断？",
							"仅在确认没有活动任务时使用。已写入的文件不会撤销；步骤会记为失败，可随后重试、跳过或停止。",
						);
						if (!yes) return "continue";
						try {
							await updateProjectStore(ctx.cwd, (draft) => {
								const run=runningStep(checkRevision(draft,plan.id,sessionKey(ctx),plan.revision??0));
 if(run?.pid&&processAlive(run.pid))throw new Error("执行端仍在线，请在原执行端核对");
 interruptStep(draft, plan.id, sessionKey(ctx), "执行进程可能已中断，用户已核对工作区");
								return null;
							});
							refreshWidget(ctx);
							ctx.ui.notify("已标记中断并暂停。请核对实际改动后决定重试、跳过或停止。", "info");
						} catch (reason) {
							ctx.ui.notify(reason instanceof Error ? reason.message : String(reason), "warning");
						}
						return "continue";
					},
				});
			if (mine && current && ["confirmed", "running", "paused"].includes(plan.status))
				actions.push({
					label: "明确停止计划并释放项目占用",
					action: async () => {
						const yes = await ctx.ui.confirm("停止当前计划？", "停止不会撤销已写入文件；之后其他候选计划才能被选为当前计划。");
						if (!yes) return "continue";
						await updateProjectStore(ctx.cwd, (draft) => {
							stopPlan(draft, plan.id, sessionKey(ctx));
							return null;
						});
						refreshWidget(ctx);
						ctx.ui.notify("已请求停止，当前步骤结束后释放占用。", "info");
						return "continue";
					},
				});
			if (mine && current && plan.status !== "running" && (plan.status === "paused" || plan.status === "confirmed")) {
				const retryable = version?.steps.some((step) => {
					const status = plan.execution[step.id]?.status;
					return status === "failed" || status === "skipped";
				});
				if (retryable)
					actions.push({
						label: "重试失败或跳过的步骤",
						action: async () => {
							const stepId = await chooseStep(ctx, plan, "选择要恢复为待执行的步骤");
							if (!stepId) return "continue";
							await updateProjectStore(ctx.cwd, (draft) => {
								retryStep(draft, plan.id, sessionKey(ctx), stepId);
								return null;
							});
							ctx.ui.notify("已恢复为待执行，仍需确认继续。", "info");
							return "continue";
						},
					});
				const skippable = version?.steps.some((step) => {
					const status = plan.execution[step.id]?.status;
					return status === "pending" || status === "failed";
				});
				if (skippable)
					actions.push({
						label: "跳过一个未完成步骤",
						action: async () => {
							const stepId = await chooseStep(ctx, plan, "选择要跳过的步骤（不会标记为成功）");
							if (!stepId) return "continue";
							try {
								await updateProjectStore(ctx.cwd, (draft) => {
									skipStep(draft, plan.id, sessionKey(ctx), stepId);
									return null;
								});
								ctx.ui.notify("已跳过。后续步骤需要在确认后继续。", "info");
							} catch (reason) {
								ctx.ui.notify(reason instanceof Error ? reason.message : String(reason), "warning");
							}
							return "continue";
						},
					});
			}
			if (mine && !["running", "completed", "stopped"].includes(plan.status))
				actions.push({
					label: "编辑步骤、插入、删除或重排后续步骤",
					action: async () => {
						if (!version) return "continue";
						const edited = await ctx.ui.editor("编辑计划步骤（保存为新版本；完成步骤记录保留）", serializeSteps(version.steps));
						if (edited === undefined) return "continue";
						let steps: PlanStepDraft[];
						try {
							steps = parseSteps(edited, version.steps);
						} catch (reason) {
							ctx.ui.notify(reason instanceof Error ? reason.message : String(reason), "warning");
							return "continue";
						}
						try {
							await updateProjectStore(ctx.cwd, (draft) => {
								editPlan(draft, {version:plan.currentVersion,
									planId: plan.id,
									sessionKey: sessionKey(ctx),
									author: "CLI 用户",
									summary: "在终端编辑步骤",
									steps,
								});
								return null;
							});
							ctx.ui.notify("已保存为新版本；若计划是当前计划，继续前需要重新确认该版本。", "info");
						} catch (reason) {
							ctx.ui.notify(reason instanceof Error ? reason.message : String(reason), "warning");
						}
						return "continue";
					},
				});
			if (mine && plan.status !== "running") {
				const task = version?.requirement
					? confirmedRequirementText(version.requirement)
					: plan.sourceText || plan.title;
				actions.push({
					label: "推荐技能并选用或跳过",
					action: async () => {
						try {
							const selected = await chooseSkillRecommendations(pi, ctx, task);
							if (selected.length && version?.steps.length) {
								const stepId = await chooseStep(ctx, plan, "把这些技能加入哪个步骤？（也可返回而不改动）");
								if (stepId) {
									await updateProjectStore(ctx.cwd, (draft) => {
										editPlan(draft, {version:plan.currentVersion,
											planId: plan.id,
											sessionKey: sessionKey(ctx),
											author: "CLI 用户",
											summary: `选用技能：${selected.join("、")}`,
											steps: version.steps.map((step) => ({
												...step,
												skills: step.id === stepId ? [...new Set([...step.skills, ...selected])] : step.skills,
											})),
										});
										return null;
									});
									ctx.ui.notify("已把所选技能加入步骤；继续执行前请确认新版本。", "info");
								}
							}
						} catch (reason) {
							ctx.ui.notify(`技能推荐失败：${reason instanceof Error ? reason.message : String(reason)}`, "warning");
						}
						return "continue";
					},
				});
			}
			if(mine&&version?.steps.some(step=>plan.execution[step.id]?.replyEntryId))actions.push({
 label:"按步骤查看差异或恢复",action:async()=>{
 const step=await chooseStep(ctx,plan,"选择步骤");
 const run=step?plan.execution[step]?.runs.at(-1):undefined;
 if(!run?.replyEntryId)ctx.ui.notify("没有对应回复","warning");
 else if(run.executor==="web")ctx.ui.notify("请在对应网页计划步骤中查看和恢复","info");
 else await reviewPlanStep(pi,ctx,run.replyEntryId,execute=>withPlanRestore(ctx.cwd,sessionKey(ctx),"cli",execute));
 return "continue";
 }});
 if (mine && plan.versions.length > 1)
				actions.push({
					label: "恢复历史版本为新草稿（不写磁盘文件）",
					action: async () => {
						const versionChoice = await ctx.ui.select(
							"选择要恢复的历史版本（只建立新的候选草稿）",
							[
								...plan.versions.toReversed().map((entry) => `v${entry.version} · ${entry.summary}`),
								"返回",
							],
						);
						const selected = plan.versions.find((entry) => `v${entry.version} · ${entry.summary}` === versionChoice);
						if (!selected) return "continue";
						let newId = "";
						await updateProjectStore(ctx.cwd, (draft) => {
							newId = restorePlanVersion(draft, plan.id, selected.version, sessionKey(ctx), "CLI 用户").id;
							return null;
						});
						ctx.ui.notify("已恢复为新的候选草稿；没有写磁盘文件。", "info");
						planId = newId;
						return "continue";
					},
				});
			const pick = await ctx.ui.select(head, [...actions.map((entry, index) => `${index + 1}. ${entry.label}`), "返回"]);
			const index = Number(pick?.split(".")[0]) - 1;
			const selected = actions[index];
			if (!selected) return;
			const next = await selected.action();
			if (next === "leave") return;
		}
	}

	async function planManager(ctx: ExtensionContext): Promise<void> {
		for (;;) {
			const store = await readProjectStore(ctx.cwd);
			const mine = store.plans.filter((plan) => plan.sessionKey === sessionKey(ctx));
			const outside = store.current ? store.plans.find((plan) => plan.id === store.current?.planId) : undefined;
			const entries = mine.toSorted(
				(a, b) =>
					Number(b.id === store.current?.planId) - Number(a.id === store.current?.planId) || b.updatedAt - a.updatedAt,
			);
			const options = entries.map((plan, index) => `${index + 1}. ${planLabel(plan)}`);
			if (outside && outside.sessionKey !== sessionKey(ctx))
				options.push(`其他会话占用了项目当前计划：${statusLabel(outside.status)}（正文不可见）`);
			options.push("关闭计划管理");
			const pick = await ctx.ui.select("计划管理 · 当前计划 / 候选计划 / 历史计划", options);
			if (!pick || pick === "关闭计划管理" || pick.startsWith("其他会话")) return;
			const plan = entries[Number(pick.split(".")[0]) - 1];
			if (!plan) return;
			await managePlan(ctx, plan.id);
		}
	}

	async function createPlanFlow(pi: ExtensionAPI, ctx: ExtensionContext, task: string): Promise<void> {
		const catalog = skillCatalog(pi);
		const questionText = await modelText(ctx, questionsPrompt(task));
		const questions = parseQuestions(questionText) ?? fallbackQuestions(task);
		const answers = await askQuestions(ctx, questions);
		const pendingQuestions=questions.filter(q=>!answers.some(a=>a.question===q.question)).map(q=>q.question);
 const planText = await modelText(ctx, planPrompt({ task, answers,pendingQuestions, skills: catalog }));
		const generated = parseGeneratedPlan(planText) ?? fallbackPlan(task);
		const planId = crypto.randomUUID();
		await updateProjectStore(ctx.cwd, (store) => {
			createPlan(store, {
				id: planId,
				title: generated.title,
				sessionKey: sessionKey(ctx),
				sourceText: task,pendingQuestions,
				author: "CLI 用户",
				summary: "交互式需求分析后生成的候选计划",
				steps: generated.steps,
			});
			return null;
		});
		ctx.ui.notify("已生成候选计划；确认之前不会执行。", "info");
		await managePlan(ctx, planId);
	}

	pi.registerCommand("plan", {
		description: "查看计划管理；/plan 任务描述 进行交互式规划",
		handler: async (args, ctx) => {
			if (args.trim()&&(!ctx.isIdle() || ctx.hasPendingMessages())) {
				ctx.ui.notify("请等待当前操作结束后再运行 /plan。", "warning");
				return;
			}
			try {
				const task = args.trim();
				if (!task) {
					await planManager(ctx);
					return;
				}
				await createPlanFlow(pi, ctx, task);
			} catch (reason) {
				ctx.ui.notify(`计划操作失败：${reason instanceof Error ? reason.message : String(reason)}`, "warning");
			}
		},
	});

	pi.registerCommand("suggest-skills", {
		description: "按当前任务查询已加载技能的真实候选，并说明来源和理由",
		handler: async (args, ctx) => {
			try {
				let task = args.trim();
				if (!task) task = (await ctx.ui.input("要为什么任务推荐技能？"))?.trim() ?? "";
				if (!task) {
					ctx.ui.notify("需要先描述任务，才能查询技能。", "warning");
					return;
				}
				await chooseSkillRecommendations(pi, ctx, task);
			} catch (reason) {
				ctx.ui.notify(`技能查询失败：${reason instanceof Error ? reason.message : String(reason)}`, "warning");
			}
		},
	});

	pi.on("session_shutdown", () => {
		activeRun = undefined;
		lastReplyEntry = undefined;
		runError = undefined;
	});
}

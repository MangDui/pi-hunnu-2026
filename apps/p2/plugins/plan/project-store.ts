// Project-scoped plan records shared by the CLI extension and the p2 session worker.
// One atomic JSON file and one short-lived directory lock let both processes coordinate without a server.
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

export type PlanMode = "auto" | "step" | "custom";
export type PlanStatus = "candidate" | "confirmed" | "running" | "paused" | "completed" | "stopped";
export type StepStatus = "pending" | "running" | "done" | "failed" | "skipped";
export type RunStatus = "running" | "done" | "failed" | "skipped";

export type SkillRecommendation = {
	name: string;
	source: "project" | "global";
	description: string;
	reason: string;
	steps: string[];
};

export type SkillCandidate = {
	name: string;
	source: "project" | "global";
	description: string;
	path: string;
};

export type PlanStepDraft = {
	id: string;
	title: string;
	detail: string;
	expectedFiles: string[];
	skills: string[];
	waitForConfirmation?: boolean;
};

export type PlanStepRun = {
	version?: number;
	executor?: "cli" | "web";
	pid?: number;
	conversation?: number;

	attempt: number;
	status: RunStatus;
	startedAt: number;
	finishedAt?: number;
	submissionId?: number;
	changedFiles: string[];
	extraFiles: string[];
	error?: string;
	replyEntryId?: string;
};

export type PlanStepState = {
	status: StepStatus;
	attempts: number;
	runs: PlanStepRun[];
	error?: string;
	changedFiles?: string[];
	extraFiles?: string[];
	replyEntryId?: string;
};

export type RequirementSnapshot = {
	id: string;
	title: string;
	version: number;
	goals: string[];
	confirmedRequirements: string[];
	constraints: string[];
	openQuestions: string[];
	acceptance: string[];
	sources: string[];
};

export type PlanVersion = {
	title?: string;
	version: number;
	createdAt: number;
	author: string;
	summary: string;
	steps: PlanStepDraft[];
	requirement?: RequirementSnapshot;
};

export type Plan = {
	id: string;
	title: string;
	sessionKey: string;
	discussionId?: string;
	requirementId?: string;
	sourceText?: string;
	createdAt: number;
	updatedAt: number;
	status: PlanStatus;
	currentVersion: number;
	confirmedVersion?: number;
	mode?: PlanMode;
	versions: PlanVersion[];
	execution: Record<string, PlanStepState>;
	currentStepId?: string;
	pausedReason?: string;
	recommendations: SkillRecommendation[];
	stopping?: boolean;
	revision?: number;
	pendingQuestions?: string[];
	recommendationVersion?: number;
	restoredFrom?: { planId: string; version: number };
};

export type CurrentPlan = {
	planId: string;
	sessionKey: string;
	version: number;
};

export type ProjectStore = {
	version: 1;
	plans: Plan[];
	current: CurrentPlan | null;
};

export const PLAN_STEP_ENTRY = "pi-plan.step";

export type NewPlanInput = {
	pendingQuestions?: string[];
	id?: string;
	title: string;
	sessionKey: string;
	discussionId?: string;
	requirementId?: string;
	sourceText?: string;
	author: string;
	summary: string;
	steps: (Omit<PlanStepDraft, "id" | "skills" | "expectedFiles"> &
		Partial<Pick<PlanStepDraft, "id" | "skills" | "expectedFiles">>)[];
	requirement?: RequirementSnapshot;
};

export type EditPlanInput = {
	version: number;
	planId: string;
	sessionKey: string;
	author: string;
	summary: string;
	title?: string;
	steps: PlanStepDraft[];
};

export type FinishStepInput = {
	planId: string;
	sessionKey: string;
	stepId: string;
	attempt: number;
	status: "done" | "failed";
	changedFiles: string[];
	extraFiles: string[];
	error?: string;
	replyEntryId?: string;
};

export type FinishStepResult = {
	nextStepId?: string;
	completed: boolean;
};

const LOCK_WAIT_MS = 5000;
const STALE_LOCK_MS = 30_000;

function storeDir(root: string): string {
	return join(root, ".pi", "pi-agent");
}

export function planStorePath(root: string): string {
	return join(storeDir(root), "plan-store.json");
}

function initialStore(): ProjectStore {
	return { version: 1, plans: [], current: null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStore(value: unknown): value is ProjectStore {
	return (
		isRecord(value) &&
		value.version === 1 &&
		Array.isArray(value.plans) &&
		value.plans.every(
			(plan) =>
				isRecord(plan) &&
				typeof plan.id === "string" &&
				Array.isArray(plan.versions) &&
				isRecord(plan.execution) &&
				Array.isArray(plan.recommendations),
		) &&
		(value.current === null ||
			(isRecord(value.current) &&
				typeof value.current.planId === "string" &&
				typeof value.current.sessionKey === "string"))
	);
}

/** Read the project's plan store; an untouched project has an empty store. */
export async function readProjectStore(root: string): Promise<ProjectStore> {
	let text: string;
	try {
		text = await readFile(planStorePath(root), "utf8");
	} catch (error) {
		if (isRecord(error) && error.code === "ENOENT") return initialStore();
		throw error;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("项目计划存储损坏：无法解析 plan-store.json");
	}
	if (!isStore(value)) throw new Error("项目计划存储损坏：文件结构无效");
	return value;
}

export function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return isRecord(error) && error.code === "EPERM";
	}
}

async function acquireLock(root: string): Promise<{ release: () => Promise<void> }> {
	const dir = storeDir(root);
	const lock = join(dir, "plan-store.lock");
	await mkdir(dir, { recursive: true });
	const token = randomUUID();
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			await mkdir(lock);
			await writeFile(join(lock, "owner.json"), JSON.stringify({ token, pid: process.pid, at: Date.now() }));
			return {
				release: async () => {
					const owner = JSON.parse(await readFile(join(lock, "owner.json"), "utf8")) as { token?: string };
					if (owner.token === token) await rm(lock, { recursive: true, force: true });
				},
			};
		} catch (error) {
			if (!isRecord(error) || error.code !== "EEXIST") throw error;
			try {
				const owner = JSON.parse(await readFile(join(lock, "owner.json"), "utf8")) as {
					pid?: number;
					at?: number;
				};
				if (
					(typeof owner.pid === "number" && !processAlive(owner.pid)) ||
					(owner.pid === undefined && typeof owner.at === "number" && Date.now() - owner.at > STALE_LOCK_MS)
				) {
					await rm(lock, { recursive: true, force: true });
					continue;
				}
			} catch {
				// A lock directory is created before its owner file. Let the short wait decide if it was abandoned.
			}
			if (Date.now() >= deadline) throw new Error("项目计划存储正被另一个操作占用，请稍后重试");
			await new Promise((done) => setTimeout(done, 20 + Math.floor(Math.random() * 30)));
		}
	}
}

/**
 * Read, change and atomically write the store under the project lock. Mutators return the value to callers;
 * throwing leaves the previous store untouched.
 */
export async function updateProjectStore<T>(root: string, mutate: (store: ProjectStore) => T | Promise<T>): Promise<T> {
	const lock = await acquireLock(root);
	try {
		const store = await readProjectStore(root);
		const versions = new Map(store.plans.map((plan) => [plan.id, JSON.stringify(plan)]));
		const result = await mutate(store);
		for (const plan of store.plans)
			if (versions.has(plan.id) && versions.get(plan.id) !== JSON.stringify(plan))
				plan.revision = (plan.revision ?? 0) + 1;
		const directory = storeDir(root);
		await mkdir(directory, { recursive: true });
		const target = planStorePath(root);
		const temporary = join(directory, `plan-store.${process.pid}.${randomUUID()}.tmp`);
		await writeFile(temporary, JSON.stringify(store, null, 2), "utf8");
		await rename(temporary, target);
		return result;
	} finally {
		await lock.release();
	}
}

function now(): number {
	return Date.now();
}

function freshStepState(): PlanStepState {
	return { status: "pending", attempts: 0, runs: [] };
}

function stepKey(id: string): string {
	return id;
}

function resetExecutionForVersion(plan: Plan): void {
	for (const step of plan.versions.at(-1)?.steps ?? []) plan.execution[stepKey(step.id)] ??= freshStepState();
}

function trim(value: string, label: string, max = 200): string {
	const text = value.trim();
	if (!text) throw new Error(`${label}不能为空`);
	if (text.length > max) throw new Error(`${label}过长（最多 ${max} 字）`);
	return text;
}

function findPlan(store: ProjectStore, planId: string): Plan {
	const plan = store.plans.find((entry) => entry.id === planId);
	if (!plan) throw new Error("计划不存在");
	return plan;
}

function assertSession(plan: Plan, sessionKey: string): void {
	if (plan.sessionKey !== sessionKey) throw new Error("只能修改当前会话创建的计划");
}

function latestVersion(plan: Plan): PlanVersion {
	const version = plan.versions.find((entry) => entry.version === plan.currentVersion);
	if (!version) throw new Error("计划版本不可用");
	return version;
}

function stepOf(plan: Plan, stepId: string): PlanStepDraft | undefined {
	return latestVersion(plan).steps.find((step) => step.id === stepId);
}

function stepState(plan: Plan, stepId: string): PlanStepState {
	const existing = plan.execution[stepKey(stepId)];
	if (existing) return existing;
	const created = freshStepState();
	plan.execution[stepKey(stepId)] = created;
	return created;
}

function activeCurrent(store: ProjectStore): Plan | undefined {
	if (!store.current) return undefined;
	const plan = store.plans.find((entry) => entry.id === store.current?.planId);
	if (!plan || !["confirmed", "running", "paused"].includes(plan.status)) {
		store.current = null;
		return undefined;
	}
	return plan;
}

/** Create a candidate plan. No plan is current or executed until it is confirmed. */
export function createPlan(store: ProjectStore, input: NewPlanInput): Plan {
	const steps: PlanStepDraft[] = input.steps.map((step, index) => ({
		id: step.id ?? `step-${index + 1}-${randomUUID().slice(0, 8)}`,
		title: trim(step.title, "步骤标题", 160),
		detail: trim(step.detail, "步骤说明", 4000),
		expectedFiles: (step.expectedFiles ?? []).map((path) => path.trim()).filter(Boolean),
		skills: step.skills ?? [],
		waitForConfirmation: step.waitForConfirmation,
	}));
	if (!steps.length) throw new Error("计划至少需要一个步骤");
	if (new Set(steps.map((step) => step.id)).size !== steps.length) throw new Error("步骤标识不能重复");
	const time = now();
	const plan: Plan = {
		id: input.id ?? randomUUID(),
		title: trim(input.title, "计划标题", 160),
		sessionKey: input.sessionKey,
		...(input.discussionId ? { discussionId: input.discussionId } : {}),
		...(input.requirementId ? { requirementId: input.requirementId } : {}),
		...(input.sourceText ? { sourceText: input.sourceText } : {}),
		createdAt: time,
		updatedAt: time,
		status: "candidate",
		currentVersion: 1,
		versions: [
			{
				version: 1,
				createdAt: time,
				author: input.author,
				title: input.title,
				summary: input.summary,
				steps,
				...(input.requirement ? { requirement: input.requirement } : {}),
			},
		],
		execution: Object.fromEntries(steps.map((step) => [stepKey(step.id), freshStepState()])),
		recommendations: [],
		pendingQuestions: input.pendingQuestions,
		revision: 0,
	};
	store.plans.push(plan);
	return plan;
}

/** Append a new editable version without changing any execution record or workspace file. */
export function editPlan(store: ProjectStore, input: EditPlanInput): Plan {
	const plan = findPlan(store, input.planId);
	assertSession(plan, input.sessionKey);
	if (plan.currentVersion !== input.version) throw new Error("计划已有新版本，请核对最新内容后重新编辑");
	if (activeRun(plan) || plan.status === "running") throw new Error("请先暂停并等待当前步骤结束，再修改计划");
	if (plan.status === "completed" || plan.status === "stopped") throw new Error("已完成或已停止的计划不能编辑");
	if (!input.steps.length) throw new Error("计划至少需要一个步骤");
	const previous = latestVersion(plan);
	const ids = new Set<string>();
	const steps = input.steps.map((step) => {
		const id = trim(step.id, "步骤标识", 160);
		if (ids.has(id)) throw new Error("步骤标识不能重复");
		if (Object.hasOwn(Object.prototype, id)) throw new Error("步骤标识不可用");
		ids.add(id);
		return {
			id,
			title: trim(step.title, "步骤标题", 160),
			detail: trim(step.detail, "步骤说明", 4000),
			expectedFiles: step.expectedFiles.map((path) => path.trim()).filter(Boolean),
			waitForConfirmation: step.waitForConfirmation,
			skills: [...new Set(step.skills.map((name) => name.trim()).filter(Boolean))],
		};
	});
	const time = now();
	const version = plan.versions.length + 1;
	for (const [i, old] of previous.steps.entries()) {
		if (plan.execution[old.id]?.status !== "done") continue;
		const next = steps[i];
		if (
			!next ||
			next.id !== old.id ||
			next.title !== old.title ||
			next.detail !== old.detail ||
			next.expectedFiles.join("\n") !== old.expectedFiles.join("\n") ||
			next.skills.join("\n") !== old.skills.join("\n") ||
			Boolean(next.waitForConfirmation) !== Boolean(old.waitForConfirmation)
		)
			throw new Error("已完成步骤不能修改、删除或重排");
	}
	plan.versions.push({
		title: input.title?.trim() || plan.title,
		version,
		createdAt: time,
		author: input.author,
		summary: input.summary.trim() || "编辑计划",
		steps,
		...(previous.requirement ? { requirement: previous.requirement } : {}),
	});
	plan.currentVersion = version;
	if (input.title?.trim()) plan.title = trim(input.title, "计划标题", 160);
	plan.updatedAt = time;
	plan.recommendationVersion = undefined;
	resetExecutionForVersion(plan);
	if (store.current?.planId === plan.id) {
		plan.confirmedVersion = undefined;
		store.current.version = version;
	}
	return plan;
}

/** Store the latest skill recommendation result for the current plan version. */
export function saveRecommendations(
	store: ProjectStore,
	planId: string,
	sessionKey: string,
	recommendations: SkillRecommendation[],
): Plan {
	const plan = findPlan(store, planId);
	assertSession(plan, sessionKey);
	plan.recommendations = recommendations;
	plan.recommendationVersion = plan.currentVersion;
	plan.updatedAt = now();
	return plan;
}

/** Confirm and select the project's one current plan. A second session cannot take over an active plan. */
export function confirmPlan(
	store: ProjectStore,
	planId: string,
	sessionKey: string,
	version: number,
	mode: PlanMode,
): Plan {
	const plan = findPlan(store, planId);
	assertSession(plan, sessionKey);
	const selectedVersion = plan.versions.find((entry) => entry.version === version);
	if (!selectedVersion) throw new Error("所选计划版本不存在");
	if (version !== plan.currentVersion) throw new Error("请确认计划的最新版本");
	if (plan.status === "completed" || plan.status === "stopped") throw new Error("该计划已经结束，请恢复为新草稿");
	const current = activeCurrent(store);
	if (current && current.id !== plan.id) throw new Error("项目已有当前计划，完成或停止它后才能选择另一份计划");
	if (activeRun(plan) || plan.status === "running") throw new Error("计划正在执行，不能重复确认");
	plan.status = "confirmed";
	plan.confirmedVersion = version;
	plan.mode = mode;
	plan.currentStepId = undefined;
	plan.pausedReason = undefined;
	plan.updatedAt = now();
	store.current = { planId: plan.id, sessionKey, version };
	return plan;
}

/** Pause dispatching new steps. A step already running finishes and keeps its record. */
export function pausePlan(store: ProjectStore, planId: string, sessionKey: string): Plan {
	const plan = findPlan(store, planId);
	assertSession(plan, sessionKey);
	if (plan.status !== "running" && plan.status !== "confirmed") throw new Error("只有当前计划可以暂停");
	plan.status = "paused";
	plan.pausedReason = "已暂停，等待继续";
	plan.updatedAt = now();
	return plan;
}

/** Stop the current plan explicitly and release the project's active-plan slot. */
export function stopPlan(store: ProjectStore, planId: string, sessionKey: string): Plan {
	const plan = findPlan(store, planId);
	assertSession(plan, sessionKey);
	if (!["confirmed", "running", "paused"].includes(plan.status)) throw new Error("该计划不是当前计划");
	if (activeRun(plan)) {
		plan.stopping = true;
		plan.status = "paused";
		plan.pausedReason = "等待当前步骤结束后停止";
		return plan;
	}
	plan.status = "stopped";
	plan.pausedReason = undefined;
	plan.currentStepId = undefined;
	plan.updatedAt = now();
	if (store.current?.planId === plan.id) store.current = null;
	return plan;
}

function nextPendingStep(plan: Plan, afterStepId?: string): PlanStepDraft | undefined {
	const steps = latestVersion(plan).steps;
	let start = 0;
	if (afterStepId) {
		const index = steps.findIndex((step) => step.id === afterStepId);
		start = index >= 0 ? index + 1 : steps.length;
	}
	return steps.slice(start).find((step) => stepState(plan, step.id).status === "pending");
}

/** Begin the next pending step of the current plan. Callers dispatch the returned step to the developer. */
export function beginNextStep(
	store: ProjectStore,
	planId: string,
	sessionKey: string,
	executor?: { kind: "cli" | "web"; conversation?: number },
): { plan: Plan; step: PlanStepDraft; attempt: number } | undefined {
	const plan = findPlan(store, planId);
	assertSession(plan, sessionKey);
	if (store.current?.planId !== plan.id) throw new Error("只能执行当前计划");
	if (plan.confirmedVersion !== plan.currentVersion) throw new Error("计划已有新版本，请核对并确认当前版本后再继续");
	if (plan.status !== "confirmed" && plan.status !== "paused" && plan.status !== "running")
		throw new Error("计划当前不能开始下一步");
	if (activeRun(plan)) throw new Error("上一步仍在执行，请等待结束后再继续");
	if (plan.currentStepId) {
		const active = stepState(plan, plan.currentStepId);
		if (active.status === "running") throw new Error("上一步仍在执行，请等待结束后再继续");
		if (active.status === "failed") throw new Error("当前步骤失败，请先重试或跳过");
	}
	const step = nextPendingStep(plan);
	if (!step) {
		if (latestVersion(plan).steps.every((entry) => stepState(plan, entry.id).status === "done")) {
			plan.status = "completed";
			plan.currentStepId = undefined;
			plan.pausedReason = undefined;
			store.current = null;
		} else {
			plan.status = "paused";
			plan.pausedReason = "存在已跳过的步骤，计划尚未全部完成";
		}
		plan.updatedAt = now();
		return undefined;
	}
	const state = stepState(plan, step.id);
	const attempt = state.attempts + 1;
	state.attempts = attempt;
	state.status = "running";
	state.error = undefined;
	state.runs.push({
		attempt,
		status: "running",
		startedAt: now(),
		changedFiles: [],
		extraFiles: [],
		version: plan.currentVersion,
		executor: executor?.kind,
		conversation: executor?.conversation,
		pid: process.pid,
	});
	plan.status = "running";
	plan.currentStepId = step.id;
	plan.pausedReason = undefined;
	plan.updatedAt = now();
	return { plan, step, attempt };
}

/** Record a finished step's result and decide whether auto mode may dispatch its next step. */
export function finishStep(store: ProjectStore, input: FinishStepInput): FinishStepResult {
	const plan = findPlan(store, input.planId);
	assertSession(plan, input.sessionKey);
	const state = stepState(plan, input.stepId);
	const run = state.runs.find((entry) => entry.attempt === input.attempt && entry.status === "running");
	if (!run || plan.currentStepId !== input.stepId || store.current?.planId !== plan.id)
		throw new Error("找不到正在执行的步骤记录");
	const time = now();
	run.finishedAt = time;
	run.status = input.status;
	run.changedFiles = input.changedFiles;
	run.extraFiles = input.extraFiles;
	run.error = input.error;
	run.replyEntryId = input.replyEntryId;
	state.error = input.error;
	state.changedFiles = input.changedFiles;
	state.extraFiles = input.extraFiles;
	state.replyEntryId = input.replyEntryId;
	plan.updatedAt = time;
	if (plan.stopping) {
		state.status = input.status;
		plan.stopping = undefined;
		stopPlan(store, plan.id, plan.sessionKey);
		return { completed: false };
	}
	if (input.status === "failed") {
		state.status = "failed";
		plan.status = "paused";
		plan.pausedReason = input.error?.trim() ? `步骤失败：${input.error.trim()}` : "步骤执行失败，等待重试或跳过";
		return { completed: false };
	}
	state.status = "done";
	state.error = undefined;
	if (!store.current || store.current.planId !== plan.id || plan.status === "stopped") return { completed: false };
	// A user pause during a run still wins: finish recording, but never auto-dispatch afterwards.
	if (plan.status === "paused") /* keep the completed step visible */ return { completed: false };
	if (plan.mode === "auto" || plan.mode === "custom") {
		const next = nextPendingStep(plan, input.stepId);
		if (next && (plan.mode === "auto" || !next.waitForConfirmation)) return { nextStepId: next.id, completed: false };
	}
	const steps = latestVersion(plan).steps;
	if (steps.every((step) => stepState(plan, step.id).status === "done")) {
		plan.status = "completed";
		plan.currentStepId = undefined;
		plan.pausedReason = undefined;
		store.current = null;
		return { completed: true };
	}
	plan.status = "paused";
	plan.currentStepId = undefined;
	plan.pausedReason = plan.mode === "auto" ? "存在已跳过的步骤，计划尚未全部完成" : "等待确认下一步";
	return { completed: false };
}

/**
 * Mark a running step interrupted after the user has checked the workspace (for example after a restart).
 * It records a failed attempt and pauses the plan for an explicit retry, skip or stop.
 */
export function interruptStep(store: ProjectStore, planId: string, sessionKey: string, message: string): Plan {
	const plan = findPlan(store, planId);
	assertSession(plan, sessionKey);
	if (store.current?.planId !== plan.id) throw new Error("只能处理当前会话的当前计划");
	if (!plan.currentStepId) throw new Error("没有正在执行或待核对的步骤");
	const state = stepState(plan, plan.currentStepId);
	const run = [...state.runs].reverse().find((entry) => entry.status === "running");
	if (!run) throw new Error("没有待核对的运行中步骤");
	const time = now();
	run.status = "failed";
	run.finishedAt = time;
	run.error = message;
	state.status = "failed";
	state.error = message;
	if (plan.stopping) {
		plan.stopping = undefined;
		return stopPlan(store, planId, sessionKey);
	}
	plan.status = "paused";
	plan.pausedReason = `执行可能中断：${message}。请核对磁盘后重试、跳过或停止`;
	plan.updatedAt = time;
	return plan;
}

/** Mark a non-running unfinished step skipped. It never counts as done and later work needs confirmation. */
export function skipStep(store: ProjectStore, planId: string, sessionKey: string, stepId: string): Plan {
	const plan = findPlan(store, planId);
	assertSession(plan, sessionKey);
	if (store.current?.planId !== plan.id) throw new Error("只能跳过当前计划的步骤");
	if (!["confirmed", "paused"].includes(plan.status)) throw new Error("请先暂停并等待当前步骤结束");
	const step = stepOf(plan, stepId);
	if (!step) throw new Error("步骤不在当前版本中");
	if (!["failed", "pending"].includes(stepState(plan, stepId).status)) throw new Error("只能跳过失败或待执行步骤");
	if (activeRun(plan)) throw new Error("当前步骤仍在执行，请先暂停并等待工具结束");
	const state = stepState(plan, stepId);
	state.status = "skipped";
	state.error = undefined;
	state.runs.push({
		attempt: ++state.attempts,
		version: plan.currentVersion,
		status: "skipped",
		startedAt: now(),
		finishedAt: now(),
		changedFiles: [],
		extraFiles: [],
	});
	plan.status = "paused";
	plan.currentStepId = undefined;
	plan.pausedReason = "已跳过步骤；后续工作需要在确认后继续";
	plan.updatedAt = now();
	return plan;
}

/** Return a failed or skipped step to pending so the user can retry it. */
export function retryStep(store: ProjectStore, planId: string, sessionKey: string, stepId: string): Plan {
	const plan = findPlan(store, planId);
	assertSession(plan, sessionKey);
	if (store.current?.planId !== plan.id) throw new Error("只能重试当前计划的步骤");
	if (activeRun(plan) || plan.status === "running") throw new Error("计划仍在执行，请先暂停");
	const step = stepOf(plan, stepId);
	if (!step) throw new Error("步骤不在当前版本中");
	const state = stepState(plan, stepId);
	if (state.status !== "failed" && state.status !== "skipped") throw new Error("只有失败或已跳过的步骤可以重试");
	state.status = "pending";
	state.error = undefined;
	plan.pausedReason = undefined;
	plan.updatedAt = now();
	return plan;
}

/**
 * Restore any version as a new candidate. The workspace and the source plan's execution history are untouched.
 */
export function restorePlanVersion(
	store: ProjectStore,
	planId: string,
	version: number,
	sessionKey: string,
	author: string,
	newPlanId = randomUUID(),
): Plan {
	const source = findPlan(store, planId);
	assertSession(source, sessionKey);
	const selected = source.versions.find((entry) => entry.version === version);
	if (!selected) throw new Error("所选版本不存在");
	const restored = createPlan(store, {
		id: newPlanId,
		title: `${selected.title ?? source.title}（恢复 v${version}）`,
		sessionKey,
		author,
		summary: `从「${source.title}」v${version} 恢复为候选草稿`,
		steps: selected.steps,
		pendingQuestions: source.pendingQuestions,
		...(source.discussionId ? { discussionId: source.discussionId } : {}),
		...(source.requirementId ? { requirementId: source.requirementId } : {}),
		...(selected.requirement ? { requirement: selected.requirement } : {}),
	});
	restored.restoredFrom = { planId, version };
	return restored;
}

/** Plans and active-plan metadata a session is allowed to see. Another session's plan body is not returned. */
export function viewForSession(store: ProjectStore, sessionKey: string) {
	const plans = store.plans.filter((plan) => plan.sessionKey === sessionKey);
	const current = activeCurrent(store);
	return {
		plans,
		current:
			current === undefined
				? null
				: current.sessionKey === sessionKey
					? { planId: current.id, status: current.status, version: current.currentVersion, mine: true as const }
					: { planId: current.id, status: current.status, version: current.currentVersion, mine: false as const },
	};
}

/** Copy a plan-mode value from wire input; invalid values are rejected by the contract as well. */
export function isPlanMode(value: unknown): value is PlanMode {
	return value === "auto" || value === "step" || value === "custom";
}

export async function snapshotWorkspace(root: string, limit = 20_000): Promise<Map<string, string>> {
	const files = new Map<string, string>();
	const walk = async (dir: string): Promise<void> => {
		if (files.size >= limit) return;
		let entries: string[];
		try {
			entries = await readdir(dir);
		} catch {
			return;
		}
		for (const name of entries.sort()) {
			if (files.size >= limit) return;
			const path = join(dir, name);
			const rel = relative(root, path).split(sep).join("/");
			if (rel === ".git" || rel.startsWith(".git/") || rel === "node_modules" || rel.startsWith("node_modules/"))
				continue;
			if (rel === ".pi/pi-agent" || rel.startsWith(".pi/pi-agent/")) continue;
			const info = await lstat(path).catch(() => undefined);
			if (!info || info.isSymbolicLink()) continue;
			if (info.isDirectory()) {
				await walk(path);
				continue;
			}
			if (!info.isFile()) continue;
			if (info.size > 10 * 1024 * 1024) {
				files.set(rel, `large:${info.size}:${info.mtimeMs}`);
				continue;
			}
			const bytes = await readFile(path).catch(() => undefined);
			if (bytes === undefined) continue;
			files.set(rel, createHash("sha256").update(bytes).digest("hex"));
		}
	};
	await walk(resolve(root));
	return files;
}

export function changedBetween(before: Map<string, string>, after: Map<string, string>): string[] {
	const changed: string[] = [];
	for (const [path, hash] of after) if (before.get(path) !== hash) changed.push(path);
	for (const path of before.keys()) if (!after.has(path)) changed.push(path);
	return changed.sort();
}

/** Path a store's parent directory, useful to callers that create it explicitly. */
export function projectPlanDirectory(root: string): string {
	return dirname(planStorePath(root));
}

function snapshotFile(root: string, planId: string, stepId: string, attempt: number): string {
	const key = createHash("sha256").update(`${planId}\0${stepId}\0${attempt}`).digest("hex");
	return join(projectPlanDirectory(root), "snapshots", `${key}.json`);
}

export async function savePlanSnapshot(
	root: string,
	planId: string,
	stepId: string,
	attempt: number,
	files: Map<string, string>,
): Promise<void> {
	const path = snapshotFile(root, planId, stepId, attempt);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify(Object.fromEntries(files)), "utf8");
}

export async function loadPlanSnapshot(
	root: string,
	planId: string,
	stepId: string,
	attempt: number,
): Promise<Map<string, string> | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(snapshotFile(root, planId, stepId, attempt), "utf8"));
		if (!isRecord(value)) return undefined;
		return new Map(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
	} catch {
		return undefined;
	}
}
export function activeRun(plan: Plan) {
	return plan.currentStepId
		? plan.execution[plan.currentStepId]?.runs.findLast((run) => run.status === "running")
		: undefined;
}

export function checkRevision(store: ProjectStore, planId: string, key: string, revision: number) {
	const plan = findPlan(store, planId);
	assertSession(plan, key);
	if ((plan.revision ?? 0) !== revision) throw new Error("计划进度已变化，请重新核对");
	return plan;
}

export function checkSkills(step: PlanStepDraft, catalog: SkillCandidate[]) {
	const missing = step.skills.filter((name) => !catalog.some((s) => s.name === name));
	if (missing.length) throw new Error(`执行端缺少技能，请重新选择或移除：${missing.join("、")}`);
}

export async function bindPlans(root: string, source: string, session: string) {
	const key = `cli:${source}`;
	if (!(await readProjectStore(root)).plans.some((plan) => plan.sessionKey === key)) return;
	await updateProjectStore(root, (store) => {
		for (const plan of store.plans)
			if (plan.sessionKey === key) {
				if (activeRun(plan)) throw new Error("请等待当前步骤结束后再绑定网页");
				plan.sessionKey = session;
			}
		if (store.current?.sessionKey === key) store.current.sessionKey = session;
	});
}

// A disk restore invalidates work performed after the target, without removing the original attempts.
export function invalidateAfter(
	store: ProjectStore,
	key: string,
	executor: "web" | "cli",
	entry: string,
	conversation?: number,
) {
	for (const plan of store.plans) {
		if (plan.sessionKey !== key) continue;
		const steps = latestVersion(plan).steps;
		const index = steps.findIndex((step) =>
			plan.execution[step.id]?.runs.some(
				(run) => run.executor === executor && run.conversation === conversation && run.replyEntryId === entry,
			),
		);
		if (index < 0) continue;
		for (const step of steps.slice(index + 1)) {
			const state = plan.execution[step.id];
			if (state?.runs.length) {
				state.status = "pending";
				state.error = "文件已恢复，待验证";
			}
		}
		// A completed plan already released its slot. Restoring files must not select it again.
		if (plan.status === "completed" && index < steps.length - 1) {
			plan.status = "candidate";
			plan.confirmedVersion = undefined;
			plan.updatedAt = now();
		} else if (store.current?.planId === plan.id) {
			plan.status = "paused";
			plan.confirmedVersion = undefined;
			plan.currentStepId = undefined;
			plan.pausedReason = "文件已恢复，请核对后续步骤并重新确认";
		}
	}
}

export async function withPlanRestore<T extends { entry: string }>(
	root: string,
	key: string,
	executor: "cli" | "web",
	apply: () => Promise<T>,
	conversation?: number,
) {
	const store = await readProjectStore(root);
	if (!store.plans.length) return apply();
	return updateProjectStore(root, async (draft) => {
		const current = activeCurrent(draft);
		if (current && (current.sessionKey !== key || activeRun(current) || current.status !== "paused"))
			throw new Error("请先暂停当前计划并等待步骤结束");
		const result = await apply();
		invalidateAfter(draft, key, executor, result.entry, conversation);
		return result;
	});
}

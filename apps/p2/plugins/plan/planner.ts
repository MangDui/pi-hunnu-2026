// Model-facing planning prompts and strict parsers shared by the web worker and the CLI extension.
import type { RequirementSnapshot, SkillCandidate, SkillRecommendation } from "./project-store.ts";

export type ClarifyingQuestion = {
	id: string;
	question: string;
	options: string[];
	multi: boolean;
};

export type GeneratedPlanStep = {
	title: string;
	detail: string;
	expectedFiles: string[];
};

export type GeneratedPlan = {
	title: string;
	steps: GeneratedPlanStep[];
};

export const QUESTIONS_PREFIX = "PI_PLAN_QUESTIONS\n";
export const PLAN_PREFIX = "PI_PLAN_STEPS\n";
export const SKILLS_PREFIX = "PI_SKILL_RECOMMEND\n";

export const PLAN_SYSTEM_PROMPT = [
	"你在为一个软件项目做交互式规划。此时只分析，不修改文件，不运行命令，也不声称已经执行。",
	"只输出一个 JSON 对象，不要使用 Markdown 代码块。",
	"不要虚构已加载的技能；技能名称必须来自输入目录。",
	"保留已确认需求，不把未决问题改写成既定要求，不擅自扩大范围。",
].join("\n");

export function requirementForPrompt(requirement: RequirementSnapshot | undefined) {
	if (!requirement) return null;
	return {
		title: requirement.title,
		goals: requirement.goals,
		confirmedRequirements: requirement.confirmedRequirements,
		constraints: requirement.constraints,
		openQuestions: requirement.openQuestions,
		acceptance: requirement.acceptance,
	};
}

export function questionsPrompt(task: string, requirement?: RequirementSnapshot): string {
	return `${QUESTIONS_PREFIX}${JSON.stringify({
		task,
		requirement: requirementForPrompt(requirement),
		instructions:
			"找出会改变实现的关键未决问题，最多 3 个。每个问题给 2 到 4 个具体选项。不要重复已确认要求；没有关键问题时 questions 为空。",
		schema: {
			questions: [{ id: "string", question: "string", options: ["string"], multi: false }],
		},
	})}`;
}

export function planPrompt(input: {
	task: string;
	requirement?: RequirementSnapshot;
	pendingQuestions?: string[];
	answers?: { question: string; answer: string }[];
	skills?: SkillCandidate[];
}): string {
	return `${PLAN_PREFIX}${JSON.stringify({
		task: input.task,
		requirement: requirementForPrompt(input.requirement),
		answers: input.answers ?? [],
		pendingQuestions: input.pendingQuestions ?? [],
		skills: (input.skills ?? []).map(({ name, source, description }) => ({ name, source, description })),
		instructions:
			"生成一份可编辑候选计划，包含 2 到 8 个按执行顺序排列的步骤。每步写清要做什么，并列出预计修改的文件（相对项目根目录；无法确定时可为空）。只规划，不执行。",
		schema: {
			title: "string",
			steps: [{ title: "string", detail: "string", expectedFiles: ["string"] }],
		},
	})}`;
}

export function skillsPrompt(task: string, catalog: SkillCandidate[]): string {
	return `${SKILLS_PREFIX}${JSON.stringify({
		task,
		catalog: catalog.map(({ name, source, description }) => ({ name, source, description })),
		instructions:
			"按任务从 catalog 中推荐真正适用的技能，最多 5 个。只能使用 catalog 中的准确名称。没有匹配时返回空数组，不要虚构。每条说明来源、推荐理由和适用步骤。",
		schema: {
			recommendations: [{ name: "exact catalog name", reason: "string", steps: ["string"] }],
		},
	})}`;
}

function objectFromText(text: string): unknown {
	const cleaned = text
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
	try {
		return JSON.parse(cleaned);
	} catch {
		const start = cleaned.indexOf("{");
		const end = cleaned.lastIndexOf("}");
		if (start < 0 || end <= start) return undefined;
		try {
			return JSON.parse(cleaned.slice(start, end + 1));
		} catch {
			return undefined;
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function short(value: unknown, max: number): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function parseQuestions(text: string): ClarifyingQuestion[] | undefined {
	const value = objectFromText(text);
	if (!isRecord(value) || !Array.isArray(value.questions)) return undefined;
	const questions: ClarifyingQuestion[] = [];
	for (const [index, item] of value.questions.entries()) {
		if (questions.length >= 3) break;
		if (!isRecord(item)) continue;
		const question = short(item.question, 500);
		if (!question) continue;
		const options = Array.isArray(item.options)
			? item.options
					.map((option) => short(option, 300))
					.filter(Boolean)
					.slice(0, 4)
			: [];
		if (options.length < 2) continue;
		questions.push({
			id: `q${index + 1}`,
			question,
			options,
			multi: item.multi === true,
		});
	}
	return questions;
}

export function fallbackQuestions(task: string, requirement?: RequirementSnapshot): ClarifyingQuestion[] {
	const pending = requirement?.openQuestions.filter(Boolean) ?? [];
	if (pending.length) {
		return pending.slice(0, 3).map((question, index) => ({
			id: `open-${index + 1}`,
			question,
			options: ["采用当前已确认要求中的做法", "我补充一条具体决定", "暂时跳过，保留为待确认"],
			multi: false,
		}));
	}
	const subject = task.trim().split(/\r?\n/)[0]?.slice(0, 80) || "这个任务";
	return [
		{
			id: "scope",
			question: `「${subject}」这次要做到什么范围？`,
			options: ["只改动必要部分，保持其他行为不变", "同时调整相关界面或接口", "暂不限定，先给出保守方案"],
			multi: false,
		},
		{
			id: "acceptance",
			question: "完成后以什么结果判断验收通过？",
			options: ["相关自动化检查通过并符合现有约定", "还需要手动演示关键流程", "我补充具体验收条件"],
			multi: true,
		},
	];
}

export function parseGeneratedPlan(text: string): GeneratedPlan | undefined {
	const value = objectFromText(text);
	if (!isRecord(value) || !Array.isArray(value.steps)) return undefined;
	const steps: GeneratedPlanStep[] = [];
	for (const item of value.steps) {
		if (steps.length >= 8 || !isRecord(item)) continue;
		const title = short(item.title, 160);
		const detail = short(item.detail, 4000);
		if (!title || !detail) continue;
		const expectedFiles = Array.isArray(item.expectedFiles)
			? item.expectedFiles
					.map((path) => short(path, 400))
					.filter(Boolean)
					.slice(0, 50)
			: [];
		steps.push({ title, detail, expectedFiles });
	}
	if (!steps.length) return undefined;
	return { title: short(value.title, 160) || "候选计划", steps };
}

export function fallbackPlan(task: string, requirement?: RequirementSnapshot): GeneratedPlan {
	const subject = requirement?.title || task.trim().split(/\r?\n/)[0]?.slice(0, 80) || "任务";
	const details = requirement?.confirmedRequirements.length
		? requirement.confirmedRequirements.join("\n")
		: task.trim();
	return {
		title: `${subject} · 候选计划`,
		steps: [
			{
				title: "分析现状和约束",
				detail: `阅读与「${subject}」相关的现有实现，确认约束和风险，不修改无关范围。`,
				expectedFiles: [],
			},
			{
				title: `实现：${subject}`,
				detail: `${details || subject}\n按已确认范围和现有项目约定完成必要改动。`,
				expectedFiles: [],
			},
			{
				title: "验证结果",
				detail: requirement?.acceptance.length
					? `逐项验证：\n${requirement.acceptance.join("\n")}`
					: "运行相关检查，核对实际改动，并如实报告未验证或失败的部分。",
				expectedFiles: [],
			},
		],
	};
}

export function parseSkillRecommendations(text: string, catalog: SkillCandidate[]): SkillRecommendation[] | undefined {
	const value = objectFromText(text);
	if (!isRecord(value) || !Array.isArray(value.recommendations)) return undefined;
	const byName = new Map(catalog.map((skill) => [skill.name, skill]));
	const result: SkillRecommendation[] = [];
	for (const item of value.recommendations) {
		if (result.length >= 5 || !isRecord(item)) continue;
		const candidate = byName.get(short(item.name, 200));
		if (!candidate || result.some((entry) => entry.name === candidate.name)) continue;
		result.push({
			name: candidate.name,
			source: candidate.source,
			description: candidate.description,
			reason: short(item.reason, 800) || "模型推荐",
			steps: Array.isArray(item.steps)
				? item.steps
						.map((step) => short(step, 300))
						.filter(Boolean)
						.slice(0, 8)
				: [],
		});
	}
	return result;
}

/** A conservative fallback used only when a caller explicitly chooses not to call a model. */
export function keywordRecommendations(task: string, catalog: SkillCandidate[]): SkillRecommendation[] {
	const words = task.toLowerCase();
	return catalog
		.filter((skill) => skill.name.length >= 3 && words.includes(skill.name.toLowerCase()))
		.slice(0, 5)
		.map((skill) => ({
			name: skill.name,
			source: skill.source,
			description: skill.description,
			reason: "任务描述中明确提到了这个技能名称",
			steps: ["在相关步骤开始前按需选用"],
		}));
}

/** Render the confirmed requirement handed to a planner; unconfirmed material never enters this shape. */
export function confirmedRequirementText(requirement: RequirementSnapshot): string {
	const parts = [
		requirement.goals.length ? `目标：\n- ${requirement.goals.join("\n- ")}` : "",
		requirement.confirmedRequirements.length
			? `已确认要求：\n- ${requirement.confirmedRequirements.join("\n- ")}`
			: "",
		requirement.constraints.length ? `约束：\n- ${requirement.constraints.join("\n- ")}` : "",
		requirement.acceptance.length ? `验收条件：\n- ${requirement.acceptance.join("\n- ")}` : "",
	];
	return parts.filter(Boolean).join("\n\n");
}

// CLI /plan and /suggest-skills: interactive questions, confirmation, auto execution and validated skill parsing.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import planExtension from "../../../../.pi/extensions/plan.ts";
import { parseSkillRecommendations } from "../../../../apps/p2/plugins/plan/planner.ts";
import { readProjectStore } from "../../../../apps/p2/plugins/plan/project-store.ts";
import { createHarness, createTestUiContext } from "./harness.ts";

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((done) => setTimeout(done, 40));
	}
	throw new Error("Timed out waiting for plan execution");
}

it("runs /plan task through questions, confirmation and auto execution with the faux model", async () => {
	const notifications: string[] = [];
	let confirmed = false;
	let selectedMode = false;
	const ui = createTestUiContext({
		notify: (message) => notifications.push(message),
		setWidget: () => {},
		select: async (title, options) => {
			if (options.some((option) => option.includes("确认并选择为当前计划")) && !confirmed) {
				confirmed = true;
				return options.find((option) => option.includes("确认并选择为当前计划"));
			}
			if (title.includes("选择执行模式") && !selectedMode) {
				selectedMode = true;
				return options.find((option) => option.startsWith("自动模式"));
			}
			if (options.some((option) => option.endsWith("开始执行")))
				return options.find((option) => option.endsWith("开始执行"));
			// The clarifying question's options are ordinary choices; pick the first non-skip option.
			if (!title.includes("计划管理") && !title.includes("选择") && options.length >= 3) return options[0];
			return options.includes("关闭计划管理") ? "关闭计划管理" : undefined;
		},
	});
	const harness = await createHarness({
		extensionFactories: [planExtension],
	});
	const cwd = harness.tempDir;
	try {
		harness.session.extensionRunner.setUIContext(ui, "tui");
		harness.setResponses([
			fauxAssistantMessage(
				JSON.stringify({
					questions: [
						{
							id: "scope",
							question: "这次要实现哪些范围？",
							options: ["只做必要部分", "同时调整相关界面"],
							multi: false,
						},
					],
				}),
			),
			fauxAssistantMessage(
				JSON.stringify({
					title: "实现文件计划",
					steps: [
						{ title: "准备", detail: "检查当前目录。", expectedFiles: [] },
						{ title: "写入", detail: "写入 planned-cli.txt。", expectedFiles: ["planned-cli.txt"] },
						{ title: "核对", detail: "确认文件内容。", expectedFiles: [] },
					],
				}),
			),
			fauxAssistantMessage("准备完成"),
			fauxAssistantMessage([fauxToolCall("write", { path: "planned-cli.txt", content: "from cli plan\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("写入完成"),
			fauxAssistantMessage("核对完成"),
		]);
		await harness.session.prompt("/plan 实现一个文件任务");
		await waitFor(async () => {
			const store = await readProjectStore(cwd);
			return store.plans.length === 1 && store.plans[0]?.status === "completed";
		});
		const store = await readProjectStore(cwd);
		const plan = store.plans[0]!;
		expect(plan.title).toBe("实现文件计划");
		expect(store.current).toBeNull();
		expect(plan.versions).toHaveLength(1);
		expect(plan.versions[0]?.steps.map((step) => step.id).length).toBe(3);
		expect(await readFile(join(cwd, "planned-cli.txt"), "utf8")).toBe("from cli plan\n");
		expect(plan.execution[plan.versions[0]!.steps[1]!.id]?.changedFiles).toEqual(["planned-cli.txt"]);
		expect(notifications.some((message) => message.includes("计划已全部完成"))).toBe(true);
	} finally {
		harness.cleanup();
	}
});

it("drops invented skill recommendations and keeps only real catalog entries", () => {
	const catalog = [
		{ name: "real-skill", source: "project" as const, description: "Useful", path: ".pi/skills/real-skill/SKILL.md" },
	];
	const parsed = parseSkillRecommendations(
		JSON.stringify({
			recommendations: [
				{ name: "invented-skill", reason: "made up", steps: ["x"] },
				{ name: "real-skill", reason: "matches", steps: ["step 1"] },
			],
		}),
		catalog,
	);
	expect(parsed).toEqual([
		{
			name: "real-skill",
			source: "project",
			description: "Useful",
			reason: "matches",
			steps: ["step 1"],
		},
	]);
});

it("views and closes /plan management without calling a model", async () => {
	const harness = await createHarness({ extensionFactories: [planExtension] });
	try {
		harness.session.extensionRunner.setUIContext(
			createTestUiContext({
				select: async (_title, options) => (options.includes("关闭计划管理") ? "关闭计划管理" : undefined),
			}),
			"tui",
		);
		await harness.session.prompt("/plan");
		expect(harness.getPendingResponseCount()).toBe(0);
	} finally {
		harness.cleanup();
	}
});

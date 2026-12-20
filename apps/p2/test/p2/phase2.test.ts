// Phase 2: named discussions, isolated memory, references, read-only project access and confirmed requirements.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { ChatMode } from "../../plugins/chat-mode/contract.ts";
import { Discussions } from "../../plugins/chat-mode/discussion-contract.ts";
import { ModelServices, Models } from "../../plugins/models/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { expectChord, holdIn, startFixture, until } from "./helpers.ts";

const TEST_ENV = ["P2_FAKE_MODELS", "P2_FAKE_MODEL_LOG"] as const;

function setTestEnv(models: string, modelLog: string): () => void {
	const before = TEST_ENV.map((name) => [name, process.env[name]] as const);
	process.env.P2_FAKE_MODELS = models;
	process.env.P2_FAKE_MODEL_LOG = modelLog;
	return () => {
		for (const [name, previous] of before) {
			if (previous === undefined) delete process.env[name];
			else process.env[name] = previous;
		}
	};
}

test("phase 2: two discussions use their own models, memory, references and read-only access", async (t) => {
	const scratch = await mkdtemp(join(tmpdir(), "p2-phase2-"));
	t.after(() => rm(scratch, { recursive: true, force: true }));
	const requests = join(scratch, "requests.jsonl");
	const modelLog = join(scratch, "models.jsonl");
	const restoreEnv = setTestEnv("faux-1,faux-2", modelLog);
	t.after(restoreEnv);
	const fixture = await startFixture({
		web: false,
		workerEnv: {
			P2_FAKE_REQUESTS: requests,
			P2_FAKE_MODELS: "faux-1,faux-2",
			P2_FAKE_MODEL_LOG: modelLog,
		},
	});
	t.after(() => fixture.close());
	await writeFile(join(fixture.workspace, "notes.txt"), "PROJECT_READ_CONTENT_741");
	const owner = fixture.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const session = await sessions.create({ cwd: fixture.workspace, title: "Phase 2" }, BACKGROUND_CONTEXT);
	const here = { session: session.id, conversation: 1 };
	const mode = await holdIn(owner, ChatMode, here, "owner");
	await mode.set({ enabled: true }, BACKGROUND_CONTEXT);
	const team = await holdIn(owner, Discussions, here, "owner");
	const models = await holdIn(owner, Models, {}, "owner");
	assert.deepEqual((models.models.value ?? []).map((model) => model.modelId).sort(), ["faux-1", "faux-2"]);
	await team.createDiscussion({ id: "alpha", name: "登录讨论" }, BACKGROUND_CONTEXT);
	await team.createDiscussion({ id: "beta", name: "权限讨论" }, BACKGROUND_CONTEXT);
	await team.selectDiscussion({ id: "alpha" }, BACKGROUND_CONTEXT);
	await team.setModel(
		{ discussionId: "alpha", kind: "selected", provider: "faux", modelId: "faux-2" },
		BACKGROUND_CONTEXT,
	);
	await team.setModel(
		{ discussionId: "beta", kind: "selected", provider: "faux", modelId: "faux-1" },
		BACKGROUND_CONTEXT,
	);
	await team.post({ discussionId: "alpha", messageId: "a1", text: "FIRST_SELECTED_ALPHA" }, BACKGROUND_CONTEXT);
	await team.post({ discussionId: "alpha", messageId: "a2", text: "PRIVATE_SECOND_ALPHA" }, BACKGROUND_CONTEXT);
	await team.post({ discussionId: "alpha", messageId: "a3", text: "THIRD_SELECTED_ALPHA" }, BACKGROUND_CONTEXT);
	await team.post({ discussionId: "beta", messageId: "b1", text: "OTHER_DISCUSSION_BETA" }, BACKGROUND_CONTEXT);
	assert.equal(existsSync(requests), false, "ordinary discussion messages do not call a model");
	await team.ask(
		{
			discussionId: "alpha",
			questionId: "q1",
			text: "What should we check?",
			selected: ["a1", "a3"],
			useMemory: true,
		},
		BACKGROUND_CONTEXT,
	);
	const answered = await until(team.snapshot, (value) =>
		Boolean(
			value?.discussions.find((entry) => entry.id === "alpha")?.messages.some((post) => post.id === "q1:answer"),
		),
	);
	const alpha = answered?.discussions.find((entry) => entry.id === "alpha");
	const firstAnswer = alpha?.messages.find((post) => post.id === "q1:answer");
	assert.ok(firstAnswer);
	assert.deepEqual(firstAnswer.model, { provider: "faux", modelId: "faux-2" });
	const firstRequest = JSON.parse((await readFile(requests, "utf8")).trim().split("\n")[0]!) as {
		role: string;
		content: string;
	}[];
	const firstPayload = firstRequest.at(-1)?.content ?? "";
	assert.match(firstPayload, /FIRST_SELECTED_ALPHA/);
	assert.match(firstPayload, /THIRD_SELECTED_ALPHA/);
	assert.doesNotMatch(firstPayload, /PRIVATE_SECOND_ALPHA|OTHER_DISCUSSION_BETA/);
	const firstModels = (await readFile(modelLog, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(firstModels.at(-1), { provider: "faux", modelId: "faux-2" });

	await team.ask(
		{ discussionId: "alpha", questionId: "q2", text: "Continue from that answer", useMemory: true },
		BACKGROUND_CONTEXT,
	);
	await until(team.snapshot, (value) =>
		Boolean(
			value?.discussions.find((entry) => entry.id === "alpha")?.messages.some((post) => post.id === "q2:answer"),
		),
	);
	const secondPayload =
		(JSON.parse((await readFile(requests, "utf8")).trim().split("\n")[1]!) as { content: string }[]).at(-1)
			?.content ?? "";
	assert.match(secondPayload, /Echo: What should we check\?/);
	assert.doesNotMatch(secondPayload, /PRIVATE_SECOND_ALPHA|OTHER_DISCUSSION_BETA/);

	await team.ask({ discussionId: "beta", questionId: "bq", text: "Beta only" }, BACKGROUND_CONTEXT);
	await until(team.snapshot, (value) =>
		Boolean(
			value?.discussions.find((entry) => entry.id === "beta")?.messages.some((post) => post.id === "bq:answer"),
		),
	);
	const modelLines = (await readFile(modelLog, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.deepEqual(modelLines.at(-1), { provider: "faux", modelId: "faux-1" });
	const betaPayload =
		(JSON.parse((await readFile(requests, "utf8")).trim().split("\n")[2]!) as { content: string }[]).at(-1)
			?.content ?? "";
	assert.doesNotMatch(betaPayload, /FIRST_SELECTED_ALPHA|What should we check/);
	assert.match(betaPayload, /Beta only/);

	await team.clearMemory({ discussionId: "alpha" }, BACKGROUND_CONTEXT);
	const afterClear = await until(
		team.snapshot,
		(value) => value?.discussions.find((entry) => entry.id === "alpha")?.memory.length === 0,
	);
	assert.ok((afterClear?.discussions.find((entry) => entry.id === "alpha")?.messages.length ?? 0) >= 5);
	await team.ask(
		{ discussionId: "alpha", questionId: "q3", text: "Fresh follow up", useMemory: true },
		BACKGROUND_CONTEXT,
	);
	await until(team.snapshot, (value) =>
		Boolean(
			value?.discussions.find((entry) => entry.id === "alpha")?.messages.some((post) => post.id === "q3:answer"),
		),
	);
	const thirdPayload =
		(JSON.parse((await readFile(requests, "utf8")).trim().split("\n")[3]!) as { content: string }[]).at(-1)
			?.content ?? "";
	assert.match(thirdPayload, /Fresh follow up/);
	assert.doesNotMatch(thirdPayload, /Echo: What should we check\?|FIRST_SELECTED_ALPHA/);

	await team.addReference(
		{ discussionId: "alpha", referenceId: "file-1", input: { kind: "file", path: "notes.txt" } },
		BACKGROUND_CONTEXT,
	);
	await mkdir(join(fixture.workspace, ".pi", "pi-agent"), { recursive: true });
	await writeFile(join(fixture.workspace, ".pi", "pi-agent", "plan-store.json"), "PRIVATE_OTHER_PLAN");
	await expectChord(
		team.addReference(
			{
				discussionId: "alpha",
				referenceId: "internal",
				input: { kind: "file", path: ".pi/pi-agent/plan-store.json" },
			},
			BACKGROUND_CONTEXT,
		),
		"invalid",
	);
	const withRef = await until(
		team.snapshot,
		(value) => value?.discussions.find((entry) => entry.id === "alpha")?.references.length === 1,
	);
	assert.match(
		withRef?.discussions.find((entry) => entry.id === "alpha")?.references[0]?.text ?? "",
		/PROJECT_READ_CONTENT_741/,
	);
	await expectChord(
		team.addReference(
			{ discussionId: "alpha", referenceId: "bad-file", input: { kind: "file", path: "../outside.txt" } },
			BACKGROUND_CONTEXT,
		),
		"invalid",
	);

	await team.addReference(
		{
			discussionId: "alpha",
			referenceId: "diff-1",
			input: { kind: "diff", label: "选中的差异", text: "DIFF_REFERENCE_ONLY" },
		},
		BACKGROUND_CONTEXT,
	);
	await team.ask(
		{ discussionId: "alpha", questionId: "qr", text: "Review the explicit material", referenceIds: ["diff-1"] },
		BACKGROUND_CONTEXT,
	);
	await until(team.snapshot, (value) =>
		Boolean(
			value?.discussions.find((entry) => entry.id === "alpha")?.messages.some((post) => post.id === "qr:answer"),
		),
	);
	const refPayload =
		(JSON.parse((await readFile(requests, "utf8")).trim().split("\n")[4]!) as { content: string }[]).at(-1)
			?.content ?? "";
	assert.match(refPayload, /DIFF_REFERENCE_ONLY/);
	assert.doesNotMatch(refPayload, /PROJECT_READ_CONTENT_741/);

	await team.setProjectRead({ discussionId: "alpha", allowed: true }, BACKGROUND_CONTEXT);
	await team.ask({ discussionId: "alpha", questionId: "qread", text: "read notes.txt" }, BACKGROUND_CONTEXT);
	const readAnswered = await until(team.snapshot, (value) =>
		Boolean(
			value?.discussions.find((entry) => entry.id === "alpha")?.messages.some((post) => post.id === "qread:answer"),
		),
	);
	assert.match(
		readAnswered?.discussions
			.find((entry) => entry.id === "alpha")
			?.messages.find((post) => post.id === "qread:answer")?.text ?? "",
		/PROJECT_READ_CONTENT_741/,
	);
	await team.setProjectRead({ discussionId: "alpha", allowed: false }, BACKGROUND_CONTEXT);
	await assert.rejects(
		team.ask({ discussionId: "alpha", questionId: "qrevoked", text: "read notes.txt" }, BACKGROUND_CONTEXT),
		/未授权的项目工具/,
	);
	const afterRevoke = await team.snapshot.value;
	assert.equal(
		afterRevoke.discussions
			.find((entry) => entry.id === "alpha")
			?.messages.some((post) => post.id === "qrevoked:answer"),
		false,
	);
});

test("phase 2: requirements keep provenance, require confirmation and never block the existing draft path", async (t) => {
	const fixture = await startFixture({ web: false });
	t.after(() => fixture.close());
	const owner = fixture.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const session = await sessions.create({ cwd: fixture.workspace, title: "Requirements" }, BACKGROUND_CONTEXT);
	const here = { session: session.id, conversation: 1 };
	const mode = await holdIn(owner, ChatMode, here, "owner");
	await mode.set({ enabled: true }, BACKGROUND_CONTEXT);
	const team = await holdIn(owner, Discussions, here, "owner");
	await team.createDiscussion({ id: "r", name: "需求讨论" }, BACKGROUND_CONTEXT);
	await team.post({ discussionId: "r", messageId: "m1", text: "支持导出 CSV" }, BACKGROUND_CONTEXT);
	await team.post({ discussionId: "r", messageId: "m2", text: "只导出当前筛选结果" }, BACKGROUND_CONTEXT);
	await team.createRequirement(
		{ discussionId: "r", requirementId: "req", messageIds: ["m1", "m2"], title: "CSV 导出" },
		BACKGROUND_CONTEXT,
	);
	const draft = await until(team.snapshot, (value) => value?.requirements.some((entry) => entry.id === "req"));
	const requirement = draft?.requirements.find((entry) => entry.id === "req");
	assert.equal(requirement?.status, "draft");
	assert.equal(requirement?.sources.length, 2);
	assert.match(JSON.stringify(requirement?.sources), /支持导出 CSV/);
	await team.updateRequirement(
		{
			requirementId: "req",
			version: requirement!.version,
			title: "CSV 导出",
			goals: ["让用户导出表格"],
			confirmedRequirements: ["支持导出 CSV", "只导出当前筛选结果"],
			constraints: ["不改筛选逻辑"],
			openQuestions: ["是否包含隐藏列？"],
			acceptance: ["点击导出可下载 UTF-8 CSV"],
		},
		BACKGROUND_CONTEXT,
	);
	const updated = await holdIn(owner, Discussions, here, "owner");
	const changed = await until(
		updated.snapshot,
		(value) => value?.requirements.find((entry) => entry.id === "req")?.version === 2,
	);
	assert.equal(changed?.requirements.find((entry) => entry.id === "req")?.status, "draft");
	await expectChord(
		updated.updateRequirement(
			{
				requirementId: "req",
				version: 1,
				title: "stale",
				goals: ["x"],
				confirmedRequirements: [],
				constraints: [],
				openQuestions: [],
				acceptance: [],
			},
			BACKGROUND_CONTEXT,
		),
		"invalid",
	);
	await updated.confirmRequirement({ requirementId: "req", version: 2 }, BACKGROUND_CONTEXT);
	const confirmed = await until(
		updated.snapshot,
		(value) => value?.requirements.find((entry) => entry.id === "req")?.status === "confirmed",
	);
	assert.equal(confirmed?.requirements.find((entry) => entry.id === "req")?.confirmedBy, "Owner");
	assert.equal(existsSync(join(fixture.dataDir, "plans.json")), false);
	await updated.updateRequirement(
		{
			requirementId: "req",
			version: 2,
			title: "CSV 导出",
			goals: ["让用户导出表格"],
			confirmedRequirements: ["支持导出 CSV", "只导出当前筛选结果"],
			constraints: ["不改筛选逻辑"],
			openQuestions: [],
			acceptance: ["点击导出可下载 UTF-8 CSV"],
		},
		BACKGROUND_CONTEXT,
	);
	const edited = await until(
		updated.snapshot,
		(value) => value?.requirements.find((entry) => entry.id === "req")?.version === 3,
	);
	assert.equal(edited?.requirements.find((entry) => entry.id === "req")?.status, "draft");
});

test("owner-defined model service keeps its API key server-side and never changes the selection on failure", async (t) => {
	const fixture = await startFixture({ web: false });
	t.after(() => fixture.close());
	const owner = fixture.browser();
	const services = await holdIn(owner, ModelServices, {}, "owner");
	const secret = "SECRET_KEY_DO_NOT_EXPOSE_947";
	const added = await services.add(
		{
			providerId: "custom-service",
			displayName: "Custom Test Service",
			baseUrl: "https://example.invalid/v1",
			apiKey: secret,
			modelId: "custom-model",
			modelName: "Custom Model",
		},
		BACKGROUND_CONTEXT,
	);
	assert.deepEqual(added, { provider: "custom-service", modelId: "custom-model" });
	const models = await holdIn(owner, Models, {}, "owner");
	assert.ok(
		(models.models.value ?? []).some(
			(model) => model.provider === "custom-service" && model.modelId === "custom-model",
		),
	);
	assert.doesNotMatch(JSON.stringify(models.models.value), new RegExp(secret));
	assert.match(await readFile(join(fixture.dataDir, "auth.json"), "utf8"), new RegExp(secret));
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const session = await sessions.create({ cwd: fixture.workspace, title: "Model services" }, BACKGROUND_CONTEXT);
	const here = { session: session.id, conversation: 1 };
	const mode = await holdIn(owner, ChatMode, here, "owner");
	await mode.set({ enabled: true }, BACKGROUND_CONTEXT);
	const team = await holdIn(owner, Discussions, here, "owner");
	await team.createDiscussion({ id: "m", name: "模型讨论" }, BACKGROUND_CONTEXT);
	await team.setModel(
		{ discussionId: "m", kind: "service", provider: "custom-service", modelId: "custom-model" },
		BACKGROUND_CONTEXT,
	);
	await assert.rejects(
		team.setModel(
			{ discussionId: "m", kind: "selected", provider: "faux", modelId: "missing-model" },
			BACKGROUND_CONTEXT,
		),
	);
	const afterFailure = await team.snapshot.value;
	assert.equal(afterFailure.discussions[0]?.modelProvider, "custom-service");
	assert.equal(afterFailure.discussions[0]?.modelModelId, "custom-model");
	assert.doesNotMatch(JSON.stringify(afterFailure), new RegExp(secret));
	await assert.rejects(
		services.add(
			{
				providerId: "bad-service",
				displayName: "Bad",
				baseUrl: "not-a-url",
				apiKey: "SHOULD_NOT_BE_SAVED",
				modelId: "x",
			},
			BACKGROUND_CONTEXT,
		),
		/Base URL/,
	);
	assert.doesNotMatch(await readFile(join(fixture.dataDir, "auth.json"), "utf8"), /SHOULD_NOT_BE_SAVED/);
});

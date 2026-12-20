// Phase 3 and 4: interactive planning, validated skill recommendations, versioned edits and auto execution in p2.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { ChatMode } from "../../plugins/chat-mode/contract.ts";
import { Discussions } from "../../plugins/chat-mode/discussion-contract.ts";
import { PlanBoard } from "../../plugins/plan/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { expectChord, holdIn, startFixture, until } from "./helpers.ts";

test("plan flow: confirm, pause to insert/reorder steps, reconfirm, auto execute and restore as draft", async (t) => {
	const fixture = await startFixture({ web: false });
	t.after(() => fixture.close());
	await mkdir(join(fixture.workspace, ".pi", "skills", "login-helper"), { recursive: true });
	await writeFile(
		join(fixture.workspace, ".pi", "skills", "login-helper", "SKILL.md"),
		"---\nname: login-helper\ndescription: login helper for forms\n---\nFollow this helper.\n",
	);
	await mkdir(join(fixture.dataDir, "skills", "global-helper"), { recursive: true });
	await writeFile(
		join(fixture.dataDir, "skills", "global-helper", "SKILL.md"),
		"---\nname: global-helper\ndescription: unrelated user skill\n---\nGlobal.\n",
	);
	const owner = fixture.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const session = await sessions.create({ cwd: fixture.workspace, title: "Plan" }, BACKGROUND_CONTEXT);
	const board = await holdIn(owner, PlanBoard, { session: session.id, conversation: 1 }, "owner");
	const task = "Create planned-result.txt for login page";
	const questions = await board.generateQuestions({ task }, BACKGROUND_CONTEXT);
	assert.ok(questions.questions.length >= 1);
	const generated = await board.generate(
		{ task, title: "登录计划", answers: [{ question: questions.questions[0]!.question, answer: "只做必要部分" }] },
		BACKGROUND_CONTEXT,
	);
	const initial = await until(board.snapshot, (value) => value?.plans.some((plan) => plan.id === generated.planId));
	const plan = initial!.plans.find((entry) => entry.id === generated.planId)!;
	assert.equal(plan.status, "candidate");
	assert.equal(plan.versions.length, 1);
	assert.ok(plan.versions[0]!.steps.length >= 2);
	const recommended = await board.recommendSkills({ planId: plan.id }, BACKGROUND_CONTEXT);
	assert.deepEqual(
		recommended.recommendations.map((entry) => entry.name),
		["login-helper"],
	);
	assert.equal(recommended.recommendations[0]?.source, "project");
	const step1 = plan.versions[0]!.steps[0]!;
	const step2 = plan.versions[0]!.steps[1]!;
	const step3 = plan.versions[0]!.steps[2]!;
	await board.confirmPlan({ planId: plan.id, version: 1, mode: "auto" }, BACKGROUND_CONTEXT);
	const confirmed = await until(
		board.snapshot,
		(value) => value?.current?.planId === plan.id && value.current.status === "confirmed",
	);
	assert.equal(confirmed?.current?.mine, true);
	assert.equal(existsSync(join(fixture.workspace, "planned-result.txt")), false, "confirm does not execute");
	await board.startNext(
		{ planId: plan.id, revision: board.snapshot.value.plans.find((p) => p.id === plan.id)?.revision ?? 0 },
		BACKGROUND_CONTEXT,
	);
	// Pause as soon as the second step starts, so the third step must wait; then its future can be edited.
	let paused = false;
	for (let i = 0; i < 250 && !paused; i++) {
		await board.syncStep({ planId: plan.id }, BACKGROUND_CONTEXT);
		const current = await board.snapshot.value;
		const value = current.plans.find((entry) => entry.id === plan.id);
		if (value?.currentStepId === step2.id && value.status === "running") {
			await board.pausePlan({ planId: plan.id }, BACKGROUND_CONTEXT);
			paused = true;
			break;
		}
		await new Promise((done) => setTimeout(done, 25));
	}
	assert.ok(paused, "second step should start in auto mode");
	let stoppedAtStep2: typeof plan | undefined;
	for (let i = 0; i < 250; i++) {
		await board.syncStep({ planId: plan.id }, BACKGROUND_CONTEXT);
		const value = (await board.snapshot.value).plans.find((entry) => entry.id === plan.id);
		if (
			value?.status === "paused" &&
			value.execution[step2.id]?.status === "done" &&
			value.execution[step3.id]?.status === "pending"
		) {
			stoppedAtStep2 = value;
			break;
		}
		await new Promise((done) => setTimeout(done, 25));
	}
	assert.ok(stoppedAtStep2, "pause must finish the running step without dispatching the next one");
	assert.deepEqual(stoppedAtStep2.execution[step2.id]?.changedFiles, ["planned-result.txt"]);
	assert.equal(await readFile(join(fixture.workspace, "planned-result.txt"), "utf8"), "planned change\n");
	const inserted = {
		id: "extra-step",
		title: "补充验收",
		detail: "补充核对结果。",
		expectedFiles: [],
		skills: ["login-helper"],
	};
	await board.editPlan(
		{
			planId: plan.id,
			version: 1,
			title: "登录计划（新版）",
			summary: "插入后续验收并重排",
			steps: [step1, step2, inserted, step3],
		},
		BACKGROUND_CONTEXT,
	);
	const edited = await until(
		board.snapshot,
		(value) => value?.plans.find((entry) => entry.id === plan.id)?.currentVersion === 2,
	);
	const editedPlan = edited!.plans.find((entry) => entry.id === plan.id)!;
	assert.equal(editedPlan.versions.length, 2);
	assert.equal(editedPlan.confirmedVersion, undefined);
	assert.equal(editedPlan.status, "paused");
	assert.equal(editedPlan.versions[0]!.steps.length, 3, "old version is preserved verbatim");
	assert.equal(editedPlan.versions[1]!.steps[2]!.id, "extra-step");
	assert.equal(editedPlan.execution[step2.id]?.status, "done");
	await assert.rejects(
		board.startNext(
			{ planId: plan.id, revision: board.snapshot.value.plans.find((p) => p.id === plan.id)?.revision ?? 0 },
			BACKGROUND_CONTEXT,
		),
		/核对并确认/,
	);
	await board.confirmPlan({ planId: plan.id, version: 2, mode: "auto" }, BACKGROUND_CONTEXT);
	await board.startNext(
		{ planId: plan.id, revision: board.snapshot.value.plans.find((p) => p.id === plan.id)?.revision ?? 0 },
		BACKGROUND_CONTEXT,
	);
	let completed: typeof plan | undefined;
	for (let i = 0; i < 350; i++) {
		await board.syncStep({ planId: plan.id }, BACKGROUND_CONTEXT);
		const value = (await board.snapshot.value).plans.find((entry) => entry.id === plan.id);
		if (value?.status === "completed") {
			completed = value;
			break;
		}
		await new Promise((done) => setTimeout(done, 25));
	}
	assert.ok(completed, "auto mode should finish the new version");
	const finished = await board.snapshot.value;
	assert.equal(finished.current, null, "completion releases the project's current-plan slot");
	for (const step of completed!.versions[1]!.steps) assert.equal(completed!.execution[step.id]?.status, "done");
	const insertedRun = completed!.execution["extra-step"]?.runs[0];
	const oldVerificationRun = completed!.execution[step3.id]?.runs[0];
	assert.ok(insertedRun && oldVerificationRun && insertedRun.startedAt <= oldVerificationRun.startedAt);
	const beforeRestore = await readFile(join(fixture.workspace, "planned-result.txt"), "utf8");
	const restored = await board.restoreVersion({ planId: plan.id, version: 1 }, BACKGROUND_CONTEXT);
	const afterRestore = await board.snapshot.value;
	const draft = afterRestore.plans.find((entry) => entry.id === restored.planId);
	assert.equal(draft?.status, "candidate");
	assert.equal(draft?.restoredFrom?.version, 1);
	assert.equal(afterRestore.current, null, "restoring a plan version does not select or execute it");
	assert.equal(await readFile(join(fixture.workspace, "planned-result.txt"), "utf8"), beforeRestore);
	assert.deepEqual(afterRestore.plans.find((entry) => entry.id === plan.id)?.execution[step2.id]?.changedFiles, [
		"planned-result.txt",
	]);
});

test("confirmed requirements generate plans without repeating questions and only carry confirmed fields", async (t) => {
	const fixture = await startFixture({ web: false });
	t.after(() => fixture.close());
	const owner = fixture.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const session = await sessions.create({ cwd: fixture.workspace, title: "Requirement plan" }, BACKGROUND_CONTEXT);
	const here = { session: session.id, conversation: 1 };
	const mode = await holdIn(owner, ChatMode, here, "owner");
	await mode.set({ enabled: true }, BACKGROUND_CONTEXT);
	const team = await holdIn(owner, Discussions, here, "owner");
	await team.createDiscussion({ id: "d", name: "导出讨论" }, BACKGROUND_CONTEXT);
	await team.post({ discussionId: "d", messageId: "m1", text: "CONFIRMED_EXPORT_REQUIREMENT" }, BACKGROUND_CONTEXT);
	await team.post({ discussionId: "d", messageId: "m2", text: "UNSELECTED_DISCUSSION_SECRET" }, BACKGROUND_CONTEXT);
	await team.createRequirement(
		{ discussionId: "d", requirementId: "req", messageIds: ["m1"], title: "导出需求" },
		BACKGROUND_CONTEXT,
	);
	await team.confirmRequirement({ requirementId: "req", version: 1 }, BACKGROUND_CONTEXT);
	const board = await holdIn(owner, PlanBoard, here, "owner");
	assert.deepEqual(
		(await board.generateQuestions({ task: "", requirementId: "req" }, BACKGROUND_CONTEXT)).questions,
		[],
	);
	const generated = await board.generate({ requirementId: "req" }, BACKGROUND_CONTEXT);
	const snapshot = await until(board.snapshot, (value) => value?.plans.some((plan) => plan.id === generated.planId));
	const plan = snapshot!.plans.find((entry) => entry.id === generated.planId)!;
	assert.match(plan.sourceText ?? "", /CONFIRMED_EXPORT_REQUIREMENT/);
	assert.doesNotMatch(JSON.stringify(plan), /UNSELECTED_DISCUSSION_SECRET/);
	// Editing a confirmed requirement turns it back into a draft, so plans cannot use it until reconfirmed.
	await team.updateRequirement(
		{
			requirementId: "req",
			version: 1,
			title: "导出需求",
			goals: ["导出"],
			confirmedRequirements: ["CONFIRMED_EXPORT_REQUIREMENT"],
			constraints: [],
			openQuestions: ["是否支持隐藏列？"],
			acceptance: [],
		},
		BACKGROUND_CONTEXT,
	);
	await team.confirmRequirement({ requirementId: "req", version: 2 }, BACKGROUND_CONTEXT);
	await expectChord(board.generate({ requirementId: "req" }, BACKGROUND_CONTEXT), "invalid");
});

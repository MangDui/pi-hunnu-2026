// Pure project-store coordination: atomic updates, exclusive current plan, skip/retry and file snapshots.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	beginNextStep,
	bindPlans,
	changedBetween,
	confirmPlan,
	createPlan,
	editPlan,
	finishStep,
	interruptStep,
	invalidateAfter,
	type ProjectStore,
	pausePlan,
	readProjectStore,
	retryStep,
	skipStep,
	snapshotWorkspace,
	stopPlan,
	updateProjectStore,
} from "../../plugins/plan/project-store.ts";

const steps = [
	{ id: "one", title: "一", detail: "第一步" },
	{ id: "two", title: "二", detail: "第二步" },
];

test("project plan store serializes competing confirmations and keeps one current plan", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "p2-plan-store-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await updateProjectStore(root, (store) => {
		createPlan(store, {
			id: "a",
			title: "A",
			sessionKey: "session-a",
			author: "Owner",
			summary: "initial",
			steps,
		});
		createPlan(store, {
			id: "b",
			title: "B",
			sessionKey: "session-b",
			author: "Owner",
			summary: "initial",
			steps,
		});
		return null;
	});
	const results = await Promise.allSettled([
		updateProjectStore(root, (store) => confirmPlan(store, "a", "session-a", 1, "step")),
		updateProjectStore(root, (store) => confirmPlan(store, "b", "session-b", 1, "auto")),
	]);
	assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1, "only one plan wins");
	const store = await readProjectStore(root);
	assert.ok(store.current);
	const winner = store.current.planId;
	const loser = winner === "a" ? "b" : "a";
	assert.equal(store.plans.find((plan) => plan.id === loser)?.status, "candidate");
	await assert.rejects(
		updateProjectStore(root, (draft) =>
			confirmPlan(draft, loser, loser === "a" ? "session-a" : "session-b", 1, "auto"),
		),
		/完成或停止/,
	);
	await updateProjectStore(root, (draft) => stopPlan(draft, winner, winner === "a" ? "session-a" : "session-b"));
	await updateProjectStore(root, (draft) =>
		confirmPlan(draft, loser, loser === "a" ? "session-a" : "session-b", 1, "auto"),
	);
	assert.equal((await readProjectStore(root)).current?.planId, loser);
});

test("restoring a completed plan reopens only affected work and requires explicit selection", () => {
	const store: ProjectStore = { version: 1, plans: [], current: null };
	const input = { sessionKey: "s", title: "Plan", author: "Owner", summary: "initial", steps };
	const plan = createPlan(store, { ...input, id: "a" });
	confirmPlan(store, "a", "s", 1, "auto");
	for (const step of steps) {
		const started = beginNextStep(store, "a", "s", { kind: "web", conversation: 1 });
		assert.ok(started);
		finishStep(store, {
			planId: "a",
			sessionKey: "s",
			stepId: started.step.id,
			attempt: started.attempt,
			status: "done",
			changedFiles: [step.id],
			extraFiles: [],
			replyEntryId: step.id,
		});
	}
	invalidateAfter(store, "s", "web", "two", 1);
	assert.equal(plan.status, "completed");
	createPlan(store, { ...input, id: "b" });
	confirmPlan(store, "b", "s", 1, "step");
	pausePlan(store, "b", "s");
	invalidateAfter(store, "s", "web", "one", 1);
	assert.equal(plan.status, "candidate");
	assert.equal(plan.confirmedVersion, undefined);
	assert.equal(plan.execution.one?.status, "done");
	assert.equal(plan.execution.two?.status, "pending");
	assert.match(plan.execution.two?.error ?? "", /待验证/);
	assert.equal(store.current?.planId, "b");
	assert.throws(() => confirmPlan(store, "a", "s", 1, "step"), /完成或停止/);
	stopPlan(store, "b", "s");
	assert.throws(() => beginNextStep(store, "a", "s"), /只能执行当前计划/);
	confirmPlan(store, "a", "s", 1, "step");
	const resumed = beginNextStep(store, "a", "s");
	assert.equal(resumed?.step.id, "two");
	assert.equal(resumed?.attempt, 2);
	assert.equal(plan.execution.two?.runs[0]?.replyEntryId, "two");
});

test("steps keep stable ids through edits; pause waits, skip is not success and retry is explicit", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "p2-plan-steps-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await writeFile(join(root, "a.txt"), "ONE_CLOCK");
	await updateProjectStore(root, (store) => {
		createPlan(store, {
			id: "plan",
			title: "Plan",
			sessionKey: "s",
			author: "Owner",
			summary: "initial",
			steps,
		});
		confirmPlan(store, "plan", "s", 1, "auto");
		return null;
	});
	let snapshot = await snapshotWorkspace(root);
	await updateProjectStore(root, (store) => {
		const started = beginNextStep(store, "plan", "s");
		assert.equal(started?.step.id, "one");
		return null;
	});
	await writeFile(join(root, "a.txt"), "TWO_CLOCK");
	const next = await snapshotWorkspace(root);
	assert.deepEqual(changedBetween(snapshot, next), ["a.txt"]);
	await updateProjectStore(root, (store) => {
		const plan = store.plans[0]!;
		// A user pause during the step prevents automatic dispatch after finish.
		pausePlan(store, "plan", "s");
		finishStep(store, {
			planId: "plan",
			sessionKey: "s",
			stepId: "one",
			attempt: 1,
			status: "done",
			changedFiles: ["a.txt"],
			extraFiles: [],
		});
		assert.equal(plan.currentStepId, "one");
		assert.equal(plan.status, "paused");
		assert.equal(plan.execution.two?.status, "pending");
		skipStep(store, "plan", "s", "two");
		assert.equal(plan.execution.two?.status, "skipped");
		assert.notEqual(plan.execution.two?.status, "done");
		assert.equal(beginNextStep(store, "plan", "s"), undefined);
		assert.equal(plan.status, "paused");
		assert.match(plan.pausedReason ?? "", /跳过/);
		retryStep(store, "plan", "s", "two");
		assert.equal(plan.execution.two?.status, "pending");
		return null;
	});
	// Reopen the file to make sure the change and step record are durable.
	await writeFile(join(root, "a.txt"), "THREE_CLOCK");
	snapshot = await snapshotWorkspace(join(root));
	assert.equal(await readFile(join(root, "a.txt"), "utf8"), "THREE_CLOCK");
	assert.equal(snapshot.get("a.txt")?.length, 64);
});

test("a failed or interrupted run pauses for explicit retry and keeps earlier attempts", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "p2-plan-recover-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await updateProjectStore(root, (store) => {
		createPlan(store, {
			id: "recover",
			title: "Recover",
			sessionKey: "s",
			author: "Owner",
			summary: "initial",
			steps,
		});
		confirmPlan(store, "recover", "s", 1, "step");
		beginNextStep(store, "recover", "s");
		interruptStep(store, "recover", "s", "simulated crash");
		const plan = store.plans[0]!;
		assert.equal(plan.status, "paused");
		assert.equal(plan.execution.one?.status, "failed");
		assert.equal(plan.execution.one?.runs.length, 1);
		assert.throws(() => beginNextStep(store, "recover", "s"), /当前步骤失败/);
		retryStep(store, "recover", "s", "one");
		const retried = beginNextStep(store, "recover", "s");
		assert.equal(retried?.attempt, 2);
		finishStep(store, {
			planId: "recover",
			sessionKey: "s",
			stepId: "one",
			attempt: 2,
			status: "failed",
			changedFiles: [],
			extraFiles: [],
			error: "model error",
		});
		assert.equal(plan.execution.one?.status, "failed");
		assert.equal(plan.execution.one?.runs.length, 2);
		assert.equal(plan.pausedReason, "步骤失败：model error");
		return null;
	});
});
test("binding keeps the current plan, rejects stale edits and drains a stopped step", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "plan-binding-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await updateProjectStore(root, (s) => {
		createPlan(s, { id: "a", sessionKey: "cli:x", title: "A", author: "owner", summary: "initial", steps });
		confirmPlan(s, "a", "cli:x", 1, "custom");
	});
	await bindPlans(root, "x", "web");
	await updateProjectStore(root, (s) => {
		assert.equal(s.current?.sessionKey, "web");
		const p = s.plans[0]!;
		const change = {
			planId: "a",
			sessionKey: "web",
			version: 1,
			author: "owner",
			summary: "edit",
			steps: p.versions[0]!.steps,
		};
		editPlan(s, change);
		assert.throws(() => editPlan(s, change), /新版本/);
		confirmPlan(s, "a", "web", 2, "custom");
		beginNextStep(s, "a", "web");
		pausePlan(s, "a", "web");
		assert.throws(() => editPlan(s, { ...change, version: 2 }), /暂停/);
		stopPlan(s, "a", "web");
		assert.ok(s.current);
		finishStep(s, {
			planId: "a",
			sessionKey: "web",
			stepId: "one",
			attempt: 1,
			status: "done",
			changedFiles: [],
			extraFiles: [],
		});
		assert.equal(s.current, null);
		assert.equal(p.status, "stopped");
	});
});

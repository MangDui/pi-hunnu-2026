// Issue #4: each step needs a fresh confirmation even after reconnecting.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { PlanBoard } from "../../plugins/plan/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { holdIn, startFixture, TEST, until } from "./helpers.ts";

test("step mode waits at each boundary and rejects stale starts after reconnect", async (t) => {
	const fixture = await startFixture({ web: false });
	t.after(() => fixture.close());
	const client = fixture.browser();
	const sessions = await holdIn(client, Sessions, {}, "owner");
	const { id } = await sessions.create({ cwd: fixture.workspace }, TEST);
	const params = { session: id, conversation: 1 };
	const first = await holdIn(client, PlanBoard, params, "owner");
	const { planId } = await first.generate({ task: "Create planned-result.txt for login" }, TEST);
	await first.confirmPlan({ planId, version: 1, mode: "step" }, TEST);
	const confirmed = await until(first.snapshot, (s) => s?.plans[0]?.status === "confirmed");
	const start = { planId, revision: confirmed!.plans[0]!.revision ?? 0 };
	await first.startNext(start, TEST);
	await until(first.snapshot, (s) => s?.plans[0]?.status === "paused");
	await client.close(TEST);

	const board = await holdIn(fixture.browser(), PlanBoard, params, "owner");
	const resumed = await until(board.snapshot, (s) => s?.plans[0]?.status === "paused");
	const plan = resumed!.plans[0]!;
	const steps = plan.versions[0]!.steps;
	assert.deepEqual(
		steps.map((step) => plan.execution[step.id]?.status),
		["done", "pending", "pending"],
	);
	await board.syncStep({ planId }, TEST);
	await assert.rejects(board.startNext(start, TEST), /进度已变化/);
	await board.startNext({ planId, revision: plan.revision ?? 0 }, TEST);
	const paused = await until(board.snapshot, (s) => {
		const current = s?.plans[0];
		return current?.status === "paused" && current.execution[steps[1]!.id]?.status === "done";
	});
	const next = paused!.plans[0]!;
	assert.equal(next.execution[steps[2]!.id]?.status, "pending");
	assert.equal(await readFile(join(fixture.workspace, "planned-result.txt"), "utf8"), "planned change\n");
	await board.startNext({ planId, revision: next.revision ?? 0 }, TEST);
	const completed = await until(board.snapshot, (s) => s?.plans[0]?.status === "completed");
	for (const step of steps) assert.equal(completed!.plans[0]!.execution[step.id]?.runs.length, 1);
});

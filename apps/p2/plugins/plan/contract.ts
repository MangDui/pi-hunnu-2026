// The web plan board: project-coordinated plans exposed to the session that owns them.
import { arr, bool, int, nul, obj, opt, str, union, unknown, unsafe } from "@earendil-works/pi-schema";
import { literal, method, param, remote, sessionHost } from "@p2/app/v1";
import type { ClarifyingQuestion } from "./planner.ts";
import type { PlanMode, SkillRecommendation } from "./project-store.ts";
import type { PlanWatchView } from "./watch.ts";

const id = str({ minLength: 1, maxLength: 120 });
const StepInputSchema = obj({
	id,
	waitForConfirmation: opt(bool()),
	title: str({ minLength: 1, maxLength: 160 }),
	detail: str({ minLength: 1, maxLength: 4000 }),
	expectedFiles: arr(str({ maxLength: 400 }), { maxItems: 80 }),
	skills: arr(str({ maxLength: 200 }), { maxItems: 20 }),
});
const StepSyncSchema = union([
	literal("pending"),
	literal("running"),
	literal("done"),
	literal("failed"),
	literal("idle"),
]);

export type PlanBoardState = PlanWatchView;

export const PlanBoard = remote("p2.plan-board", {
	version: 1,
	params: { session: param.str(), conversation: param.int() },
	hostAddress: sessionHost,
	variants: {
		reader: { state: { snapshot: unsafe<PlanBoardState>(unknown()) } },
		owner: {
			state: { snapshot: unsafe<PlanBoardState>(unknown()) },
			methods: {
				refresh: method(obj({})),
				generateQuestions: method(
					obj({ task: str({ maxLength: 4000 }), requirementId: opt(id) }),
					obj({ questions: arr(unsafe<ClarifyingQuestion>(unknown())) }),
				),
				generate: method(
					obj({
						task: opt(str({ maxLength: 4000 })),
						requirementId: opt(id),
						discussionId: opt(id),
						title: opt(str({ maxLength: 160 })),
						pendingQuestions: opt(arr(str({ maxLength: 500 }), { maxItems: 10 })),
						answers: opt(arr(obj({ question: str(), answer: str() }), { maxItems: 10 })),
					}),
					obj({ planId: str() }),
				),
				recommendSkills: method(
					obj({ planId: id }),
					obj({ recommendations: arr(unsafe<SkillRecommendation>(unknown())) }),
				),
				editPlan: method(
					obj({
						planId: id,
						version: int(),
						title: opt(str({ maxLength: 160 })),
						summary: opt(str({ maxLength: 300 })),
						steps: arr(StepInputSchema, { minItems: 1, maxItems: 30 }),
					}),
				),
				confirmPlan: method(
					obj({
						planId: id,
						version: int({ minimum: 1 }),
						mode: union([literal("auto"), literal("step"), literal("custom")]),
					}),
				),
				pausePlan: method(obj({ planId: id })),
				stopPlan: method(obj({ planId: id })),
				skipStep: method(obj({ planId: id, stepId: id })),
				retryStep: method(obj({ planId: id, stepId: id })),
				startNext: method(
					obj({ planId: id, revision: int() }),
					obj({ stepId: union([str(), nul()]), completed: bool() }),
				),
				syncStep: method(obj({ planId: id }), obj({ status: StepSyncSchema })),
				recoverStep: method(obj({ planId: id })),
				restoreVersion: method(obj({ planId: id, version: int({ minimum: 1 }) }), obj({ planId: str() })),
			},
		},
	},
});

export type PlanModeInput = PlanMode;

import { arr, bool, num, obj, str } from "@earendil-works/pi-schema";
import { local, method, param, remote, sessionHost } from "@p2/app/v1";

export const Recorded = local("p2.turn-changes-recorded", { version: 1, params: {}, members: { last: str() } });
const plan = obj({
	planId: str(),
	confirmationToken: str(),
	expiresAt: num(),
	comparisons: arr(obj({ fileId: str(), currentText: str(), targetText: str() })),
	steps: arr(
		obj({
			fileId: str(),
			path: str(),
			current: str(),
			target: str(),
			action: str(),
			conflict: str(),
			external: bool(),
		}),
	),
});
export const TurnChanges = remote("p2.turn-changes", {
	version: 1,
	params: { session: param.str(), conversation: param.int() },
	hostAddress: sessionHost,
	variants: {
		owner: {
			state: { last: str(), workspaceRestored: str() },
			methods: {
				list: method(
					obj({ entry: num() }),
					obj({
						available: bool(),
						taskId: str(),
						checkpointId: str(),
						restoredAt: num(),
						savedAt: num(),
						skipped: num(),
						files: arr(
							obj({
								fileId: str(),
								path: str(),
								kind: str(),
								additions: num(),
								deletions: num(),
								truncated: bool(),
							}),
						),
					}),
				),
				diff: method(obj({ entry: num(), fileId: str() }), obj({ patch: str() })),
				listCheckpoints: method(
					undefined,
					arr(
						obj({
							entry: str(),
							checkpointId: str(),
							savedAt: num(),
							summary: str(),
							count: num(),
							skipped: num(),
						}),
					),
				),
				candidates: method(obj({ entry: num() }), arr(obj({ fileId: str(), path: str(), status: str() }))),
				previewFileRollback: method(obj({ entry: num(), fileId: str() }), plan),
				previewReplyRestore: method(obj({ entry: num(), scope: str(), fileIds: arr(str()) }), plan),
				previewDiff: method(obj({ planId: str(), fileId: str() }), obj({ patch: str() })),
				executeRestore: method(
					obj({ planId: str(), confirmationToken: str(), operationId: str() }),
					obj({
						operationId: str(),
						entry: str(),
						scope: str(),
						count: num(),
						time: num(),
						paths: arr(str()),
					}),
				),
			},
		},
	},
});

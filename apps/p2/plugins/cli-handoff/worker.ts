// Projects committed chat, tool and workspace records onto the CLI transcript.
import { defineDoc, type EntryRecord, LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {
	authorOf,
	DEFAULT_OWNER_NAME,
	defineFacet,
	forbidden,
	messageData,
	SHELL_ENTRY,
	shellContextText,
	shellData,
} from "@p2/app/v1";
import { harnessOf, workerOf } from "@p2/app/v1/worker";
import { Conversation } from "../chat/contract.ts";
import { WorkerModels } from "../models/contract.ts";
import { CliSync } from "./sync-contract.ts";
import type { CliSyncPage } from "./sync-wire.ts";

const BackfillDoc = defineDoc<{ count: number }>({
	kind: "p2.cli-backfill",
	version: 1,
	scope: "session",
	initial: () => ({ count: 0 }),
	checkpointWhen: () => true,
});

export default defineFacet((host) => {
	host.serve(CliSync, (_params, principal, self) => {
		if (principal.kind !== "server") throw forbidden("server only");
		const chat = self.get(Conversation, { conversation: ROOT_CONVERSATION_ID });
		const settings = self.get(WorkerModels, {});
		const harness = harnessOf(self);
		const worker = workerOf(self);
		return {
			variant: "server",
			members: {
				send: ({ text, requestId }, ctx) =>
					worker().liveness.call(() =>
						chat.submit(
							{
								text,
								requestId: `original-cli:${requestId}`,
								whenBusy: "followUp",
								author: authorOf(
									{ kind: "owner", access: "local" },
									settings.settings.value.ownerName ?? DEFAULT_OWNER_NAME,
								),
							},
							ctx,
						),
					),
				backfill: ({ entries }, ctx) =>
					worker().liveness.call(() =>
						harness().durable.commit(async (tx) => {
							const state = await tx.doc(BackfillDoc);
							if (entries.length <= state.count) return null;
							const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
							if (live.run) throw new Error("网页当前轮尚未结束，请稍后重试同步 CLI 历史。");
							for (const entry of entries.slice(state.count)) {
								await tx.appendEntry(ROOT_CONVERSATION_ID, {
									...entry,
									data:
										entry.kind === "pi.tool-result"
											? { cliImported: true, diagnostics: [] }
											: { cliImported: true },
								});
							}
							state.count = entries.length;
							return null;
						}, ctx),
					),
				page: async ({ after }, ctx) => {
					if (after === undefined) {
						const last = await chat.entries({ limit: 1 }, ctx);
						return { cursor: last.items[0]?.id ?? 0, more: false, rows: [] };
					}
					const page = await chat.entries({ minEntryId: after + 1, order: "ascending", limit: 30 }, ctx);
					return {
						cursor: page.items.at(-1)?.id ?? after,
						more: page.more,
						rows: page.items.flatMap(visibleRows),
					};
				},
			},
		};
	});
});

function visibleRows(entry: EntryRecord): CliSyncPage["rows"] {
	if (entry.data && typeof entry.data === "object" && "cliImported" in entry.data && entry.data.cliImported === true)
		return [];
	const shell = entry.kind === SHELL_ENTRY ? shellData(entry.data) : undefined;
	if (shell) return [{ kind: "operation", text: clip(shellContextText(shell)) }];
	const person = messageData(entry.data);
	if (person) {
		const text = [person.text, ...person.attachments.map(({ name }) => `附件：${name}`)].filter(Boolean).join("\n");
		return [{ kind: "user", text: clip(text) }];
	}
	return (entry.model ?? []).flatMap<CliSyncPage["rows"][number]>((message) => {
		if (message.role === "system") return [];
		const text =
			typeof message.content === "string"
				? message.content
				: message.content
						.map((part) => {
							if (part.type === "text") return part.text;
							if (part.type === "toolCall") return `${part.name} ${JSON.stringify(part.arguments)}`;
							if (part.type === "image") return "[图片]";
							return "";
						})
						.filter(Boolean)
						.join("\n");
		if (message.role === "toolResult") return [{ kind: "tool", text: clip(`${message.toolName}: ${text}`) }];
		if (entry.kind === "p2.workspace-restored") return [{ kind: "operation", text: clip(text) }];
		return text ? [{ kind: message.role, text: clip(text) }] : [];
	});
}

function clip(text: string): string {
	return text.length > 8000 ? `${text.slice(0, 8000)}\n[输出已截断，完整记录见网页]` : text;
}

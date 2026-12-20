// Imports an authenticated local Pi CLI transcript into a new p2 session.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, type EntryDraft, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { arr, bool, compile, num, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { contribute, defineFacet, literal } from "@p2/app/v1";
import { fromOrigin, type RouteHandler, Routes, sendJson } from "@p2/app/v1/server";
import { ModelConfig } from "../models/contract.ts";
import { SessionOperations, SessionTransfer } from "../sessions/contract.ts";
import { CliSync } from "./sync-contract.ts";

const textPart = obj({ type: literal("text"), text: str() });
const part = union([
	textPart,
	obj({ type: literal("image"), data: str(), mimeType: str({ pattern: "^image/(png|jpeg|gif|webp)$" }) }),
]);
const messageSchema = union([
	obj({ role: literal("user"), content: arr(part), timestamp: num() }),
	obj({
		role: literal("assistant"),
		content: arr(
			union([
				textPart,
				obj({ type: literal("toolCall"), id: str(), name: str(), arguments: obj({}, { open: true }) }),
			]),
		),
		timestamp: num(),
	}),
	obj({
		role: literal("toolResult"),
		toolCallId: str(),
		toolName: str(),
		content: arr(part),
		isError: bool(),
		timestamp: num(),
	}),
]);
type HandoffMessage = Static<typeof messageSchema>;
const check = compile(
	obj({
		cwd: str({ minLength: 1 }),
		title: opt(str()),
		model: opt(obj({ provider: str({ minLength: 1 }), modelId: str({ minLength: 1 }) })),
		messages: arr(messageSchema),
	}),
).check;

const maxBytes = 16 * 1024 * 1024;
const checkSend = compile(
	obj({
		session: str(),
		text: str({ minLength: 1, maxLength: 1_000_000 }),
		requestId: str({ minLength: 1, maxLength: 128 }),
	}),
).check;
const checkBackfill = compile(obj({ session: str(), messages: arr(messageSchema) })).check;
const usage: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const localRoute =
	(handler: RouteHandler): RouteHandler =>
	async (request, response, access, ctx) => {
		const { principal, origin } = access;
		if (
			origin.remote ||
			principal?.kind !== "owner" ||
			principal.access !== "local" ||
			!fromOrigin(request, origin) ||
			request.headers["sec-fetch-site"] === "cross-site"
		) {
			request.resume();
			sendJson(response, 403, { error: "Local owner sign-in required" });
			return;
		}
		await handler(request, response, access, ctx);
	};

async function readInput(
	request: Parameters<RouteHandler>[0],
	response: Parameters<RouteHandler>[1],
): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		const bytes = Buffer.from(chunk);
		size += bytes.length;
		if (size > maxBytes) {
			request.resume();
			sendJson(response, 413, { error: "CLI transcript exceeds 16 MiB" });
			return;
		}
		chunks.push(bytes);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		sendJson(response, 400, { error: "Invalid JSON" });
		return;
	}
}

const handoff = localRoute(async (request, response, _access, ctx) => {
	const input = await readInput(request, response);
	if (response.writableEnded) return;
	if (!check(input)) {
		sendJson(response, 400, { error: "Invalid CLI transcript" });
		return;
	}
	try {
		const sessions = await ctx.get(SessionOperations, {});
		const models = await ctx.get(ModelConfig, {});
		const model = models.summary.value.defaultModel ? undefined : input.model;
		const session = await sessions.create({ cwd: input.cwd, title: input.title, model }, ctx);
		try {
			await (await ctx.get(SessionTransfer, { session: session.id })).seed(
				{ entries: history(input.messages) },
				ctx,
			);
			const { cursor } = await (await ctx.get(CliSync, { session: session.id })).page({}, ctx);
			sendJson(response, 201, { session: session.id, cursor });
		} catch (error) {
			await sessions.archive({ id: session.id }, ctx);
			throw error;
		}
	} catch (error) {
		sendJson(response, 409, { error: error instanceof Error ? error.message : "Cannot import CLI transcript" });
	}
});

const send = localRoute(async (request, response, _access, ctx) => {
	const input = await readInput(request, response);
	if (response.writableEnded) return;
	if (!checkSend(input) || !sessionId.test(input.session) || !input.text.trim()) {
		sendJson(response, 400, { error: "Invalid CLI message" });
		return;
	}
	try {
		const { session, ...message } = input;
		const chat = await ctx.get(CliSync, { session });
		sendJson(response, 202, await chat.send(message, ctx));
	} catch (error) {
		sendJson(response, 409, { error: error instanceof Error ? error.message : "Cannot send CLI message" });
	}
});

const backfill = localRoute(async (request, response, _access, ctx) => {
	const input = await readInput(request, response);
	if (response.writableEnded) return;
	if (!checkBackfill(input) || !sessionId.test(input.session)) {
		sendJson(response, 400, { error: "Invalid CLI history" });
		return;
	}
	try {
		const chat = await ctx.get(CliSync, { session: input.session });
		await chat.backfill({ entries: history(input.messages) }, ctx);
		response.writeHead(204);
		response.end();
	} catch (error) {
		sendJson(response, 409, { error: error instanceof Error ? error.message : "Cannot append CLI history" });
	}
});

const sync = localRoute(async (request, response, { origin }, ctx) => {
	const query = new URL(request.url ?? "/", origin.origin).searchParams;
	const session = query.get("session") ?? "";
	const value = query.get("after") ?? "";
	const after = Number(value);
	if (!sessionId.test(session) || !/^\d+$/.test(value) || !Number.isSafeInteger(after)) {
		sendJson(response, 400, { error: "Invalid session or cursor" });
		return;
	}
	const reader = await ctx.get(CliSync, { session });
	sendJson(response, 200, await reader.page({ after }, ctx));
});

// Seed finished call/result pairs as history. Unpaired calls from an interrupted turn must not enter the model context.
function history(messages: HandoffMessage[]): EntryDraft[] {
	const entries: EntryDraft[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.role === "user") {
			entries.push({ kind: UserEntry.kind, model: [message] });
			continue;
		}
		if (message.role !== "assistant") continue;
		const results = new Map<string, Extract<HandoffMessage, { role: "toolResult" }>>();
		for (let next = messages[i + 1]; next?.role === "toolResult"; next = messages[++i + 1]) {
			results.set(next.toolCallId, next);
		}
		const completed: EntryDraft[] = [];
		const content = message.content.filter((part) => {
			if (part.type === "text") return true;
			const result = results.get(part.id);
			if (!result || result.toolName !== part.name) return false;
			results.delete(part.id);
			completed.push({ kind: ToolResultEntry.kind, data: { diagnostics: [] }, model: [result] });
			return true;
		});
		if (!content.length) continue;
		entries.push(
			{
				kind: AssistantEntry.kind,
				model: [
					{
						...message,
						content,
						api: "openai-completions",
						provider: "cli-history",
						model: "cli-history",
						stopReason: completed.length ? "toolUse" : "stop",
						usage,
					},
				],
			},
			...completed,
		);
	}
	return entries;
}

export default defineFacet((host) => {
	contribute(host, "p2.cli-handoff-routes", (self) => {
		self.contribute(Routes, {
			"POST /cli-handoff": handoff,
			"GET /cli-handoff": sync,
			"POST /cli-handoff/send": send,
			"POST /cli-handoff/backfill": backfill,
			"HEAD /cli-handoff": localRoute((_request, response) => {
				response.writeHead(204, { "X-P2-CLI-Protocol": "2" });
				response.end();
			}),
		});
	});
});

/** Hands off the active Pi CLI chat to a local p2 session. */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { ImageContent, TextContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type CliSyncBinding, isCliSyncBinding, isCliSyncPage } from "../../apps/p2/plugins/cli-handoff/sync-wire.ts";
import { bindPlans } from "../../apps/p2/plugins/plan/project-store.ts";
import { ensureLocalP2 } from "../../apps/p2/src/runtime/cli-launch.ts";
import { dataDirectory, localOwnerSignIn } from "../../apps/p2/src/runtime/local-owner.ts";
import { requestOwnerLink } from "../../apps/p2/src/runtime/owner-link.ts";

const syncEntry = "p2-web-sync";
const labels = { user: "你", assistant: "Pi", tool: "工具", operation: "操作" };

type HandoffMessage =
	| { role: "user"; timestamp: number; content: (TextContent | ImageContent)[] }
	| { role: "assistant"; timestamp: number; content: (TextContent | ToolCall)[] }
	| Pick<ToolResultMessage, "role" | "timestamp" | "toolCallId" | "toolName" | "isError" | "content">;

export default function (pi: ExtensionAPI) {
	let binding: CliSyncBinding | undefined;
	let subscription: AbortController | undefined;
	let handingOff = false;
	let pending: { text: string; id: string } | undefined;
	let sending = false;
	let recoveredThrough: string | undefined;
	function subscribe(link: CliSyncBinding, ctx: ExtensionContext, cookie?: string) {
		subscription?.abort();
		binding = link;
		const controller = new AbortController();
		subscription = controller;
		void syncFromWeb(link, ctx, controller.signal, (page) => {
			pi.appendEntry(syncEntry, page);
			binding = page;
		}, cookie);
	}
	pi.registerEntryRenderer<CliSyncBinding>(syncEntry, (entry, _options, theme) => {
		if (!isCliSyncBinding(entry.data) || !entry.data.rows.length) return undefined;
		const text = entry.data.rows.map(({ kind, text }) =>
			`${theme.fg("accent", `[Web · ${labels[kind]}]`)} ${stripVTControlCharacters(text).replace(/[^\P{Cc}\n\t]/gu, "")}`
		).join("\n");
		return new Text(text, 0, 0);
	});
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		const source = ctx.sessionManager.getSessionId();
		const entry = ctx.sessionManager.getBranch().findLast((entry) =>
			entry.type === "custom" && entry.customType === syncEntry &&
			isCliSyncBinding(entry.data) && entry.data.source === source,
		);
		if (entry?.type === "custom" && isCliSyncBinding(entry.data)) subscribe(entry.data, ctx);
	});
	pi.on("session_shutdown", () => {
		subscription?.abort();
		subscription = undefined;
		binding = undefined;
		pending = undefined;
		recoveredThrough = undefined;
	});
	async function recover(link: CliSyncBinding, ctx: ExtensionContext, base: URL, cookie: string) {
		const branch = ctx.sessionManager.getBranch();
		const start = branch.findIndex((entry) => entry.type === "custom" && entry.customType === syncEntry &&
			isCliSyncBinding(entry.data) && entry.data.session === link.session && entry.data.source === link.source);
		if (start < 0) return;
		const legacy = branch.slice(start + 1).filter((entry) => entry.type === "message");
		const last = legacy.at(-1)?.id;
		if (!last || last === recoveredThrough) return;
		await post(base, cookie, "/cli-handoff/backfill", { session: link.session, messages: handoffMessages(legacy) });
		recoveredThrough = last;
	}
	pi.on("input", async (event, ctx) => {
		const link = binding;
		if (!link || ctx.mode !== "tui" || event.source !== "interactive") return { action: "continue" };
		if (sending) {
			ctx.ui.notify("上一条 CLI 消息正在提交，请稍后发送。", "warning");
			if (!ctx.ui.getEditorText()) ctx.ui.setEditorText(event.text);
			return { action: "handled" };
		}
		if (!event.text.trim() || event.images?.length) {
			ctx.ui.notify("共享会话的图片请在网页发送。", "warning");
			if (!ctx.ui.getEditorText()) ctx.ui.setEditorText(event.text);
			return { action: "handled" };
		}
		const base = new URL(`http://127.0.0.1:${link.port}`);
		const request = pending?.text === event.text ? pending : { text: event.text, id: randomUUID() };
		pending = request;
		sending = true;
		try {
			await ensureLocalP2(base);
			const signIn = await localOwnerSignIn(base, dataDirectory());
			if (signIn.kind === "unavailable") throw new Error(signIn.message);
			await recover(link, ctx, base, signIn.cookie);
			await post(base, signIn.cookie, "/cli-handoff/send", { session: link.session, text: request.text, requestId: request.id });
			if (pending === request) pending = undefined;
		} catch (error) {
			if (!ctx.ui.getEditorText()) ctx.ui.setEditorText(request.text);
			ctx.ui.notify(`发送到共享会话失败：${error instanceof Error ? error.message : String(error)}`, "warning");
		} finally {
			sending = false;
		}
		return { action: "handled" };
	});
	pi.registerCommand("web", {
		description: "Continue this CLI chat in local p2",
		handler: async (args, ctx) => {
			if (args.trim()) {
				ctx.ui.notify("用法：/web（不接受参数）", "warning");
				return;
			}
			if (handingOff || !ctx.isIdle() || ctx.hasPendingMessages()) {
				ctx.ui.notify("请等待当前操作结束后再运行 /web。", "warning");
				return;
			}
			const port = Number(process.env.PORT ?? 8788);
			if (!Number.isInteger(port) || port < 1 || port > 65535) {
				ctx.ui.notify("PORT 必须是 1 到 65535 之间的端口号。", "warning");
				return;
			}
			const base = new URL(`http://127.0.0.1:${port}`);
			handingOff = true;
			try {
				await ensureLocalP2(base);
				const signIn = await localOwnerSignIn(base, dataDirectory());
				if (signIn.kind === "unavailable") throw new Error(signIn.message);
				const endpoint = new URL("/cli-handoff", base);
				const ready = await fetch(endpoint, {
					method: "HEAD",
					headers: { Origin: base.origin, Cookie: signIn.cookie },
					redirect: "error",
					signal: AbortSignal.timeout(5000),
				});
				if (ready.status !== 204 || ready.headers.get("X-P2-CLI-Protocol") !== "2") {
					throw new Error(`当前 p2 服务不支持 CLI 同步。请停止 ${base.origin} 上的旧版 p2，再输入 /web 自动启动新版。`);
				}
				const source = ctx.sessionManager.getSessionId();
				if (binding?.source !== source || binding.port !== port) {
					const messages = handoffMessages(ctx.sessionManager.getBranch());
					const response = await fetch(endpoint, {
						method: "POST",
						headers: { Origin: base.origin, Cookie: signIn.cookie, "Content-Type": "application/json" },
						body: JSON.stringify({
							cwd: ctx.cwd,
							title: ctx.sessionManager.getSessionName(),
							model: ctx.model && { provider: ctx.model.provider, modelId: ctx.model.id },
							messages,
						}),
						redirect: "error",
						signal: AbortSignal.timeout(60_000),
					});
					const data: unknown = await response.json();
					const link = data && typeof data === "object" ? { ...data, source, port, rows: [] } : undefined;
					if (!response.ok || !isCliSyncBinding(link)) {
						const error = data && typeof data === "object" && "error" in data ? data.error : undefined;
						throw new Error(typeof error === "string" ? error : response.ok
							? "p2 已创建会话，但未返回有效同步位置。请检查 p2 与 CLI 是否为同一版本。"
							: `p2 导入失败（HTTP ${response.status}）`);
					}
					await bindPlans(ctx.cwd,source,link.session);
					pi.appendEntry(syncEntry, link);
					subscribe(link, ctx, signIn.cookie);
					const tail = messages.at(-1);
					if (tail?.role === "toolResult" || tail?.role === "user") {
						ctx.ui.notify("CLI 最后一轮还没有最终答复。网页会保留已完成的步骤，等待你发出下一条指令。", "info");
					}
				}
				if (!binding) return;
				await recover(binding, ctx, base, signIn.cookie);
				const url = new URL(`/s/${binding.session}`, base).href;
				try {
					const link = await requestOwnerLink(base, signIn.cookie, base);
					link.searchParams.set("next", new URL(url).pathname);
					// Keep the one-time login link out of terminal notifications.
					const target = link.href;
					const [command, ...args] = process.platform === "win32"
						? ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", `Start-Process '${target}' -ErrorAction Stop`]
						: [process.platform === "darwin" ? "open" : "xdg-open", target];
					const result = await pi.exec(command, args, { timeout: 5000 });
					if (result.code !== 0 || result.killed) throw new Error("Browser launch failed");
					ctx.ui.notify(`已交接到 p2：${url}`, "info");
				} catch {
					ctx.ui.notify(`已交接到 p2，请手动打开：${url}`, "warning");
				}
			} catch (error) {
				ctx.ui.notify(`无法交接到 p2：${error instanceof Error ? error.message : String(error)}`, "warning");
			} finally {
				handingOff = false;
			}
		},
	});
}

async function post(base: URL, cookie: string, path: string, body: object): Promise<void> {
	const response = await fetch(new URL(path, base), {
		method: "POST",
		headers: { Origin: base.origin, Cookie: cookie, "Content-Type": "application/json" },
		body: JSON.stringify(body),
		redirect: "error",
		signal: AbortSignal.timeout(15_000),
	});
	if (response.ok) {
		await response.body?.cancel();
		return;
	}
	const data: unknown = await response.json();
	const error = data && typeof data === "object" && "error" in data ? data.error : undefined;
	throw new Error(typeof error === "string" ? error : `HTTP ${response.status}`);
}

async function syncFromWeb(
	link: CliSyncBinding,
	ctx: ExtensionContext,
	signal: AbortSignal,
	commit: (page: CliSyncBinding) => void,
	cookie?: string,
) {
	const base = new URL(`http://127.0.0.1:${link.port}`);
	const url = new URL("/cli-handoff", base);
	url.searchParams.set("session", link.session);
	let cursor = link.cursor;
	let interval = 1200;
	let disconnected = false;
	while (!signal.aborted) {
		try {
			await delay(interval, undefined, { signal, ref: false });
			if (!cookie) {
				const signIn = await localOwnerSignIn(base, dataDirectory());
				if (signIn.kind === "unavailable") throw new Error(signIn.message);
				cookie = signIn.cookie;
			}
			url.searchParams.set("after", String(cursor));
			const response = await fetch(url, {
				headers: { Origin: base.origin, Cookie: cookie },
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
			});
			if (!response.ok) {
				await response.body?.cancel();
				if (response.status === 403) cookie = undefined;
				throw new Error(`HTTP ${response.status}`);
			}
			const page: unknown = await response.json();
			if (!isCliSyncPage(page) || page.cursor < cursor) throw new Error("Invalid web transcript page");
			if (signal.aborted) return;
			const advanced = page.cursor > cursor;
			if (advanced) {
				commit({ ...link, cursor: page.cursor, rows: page.rows });
				cursor = page.cursor;
			}
			if (disconnected) {
				disconnected = false;
				ctx.ui.setStatus(syncEntry, undefined);
			}
			interval = page.more && advanced ? 0 : 1200;
		} catch {
			if (signal.aborted) return;
			if (!disconnected) {
				disconnected = true;
				ctx.ui.setStatus(syncEntry, "Web 同步暂时中断，正在重试");
			}
			interval = 5000;
		}
	}
}

function handoffMessages(branch: ReturnType<ExtensionContext["sessionManager"]["getBranch"]>) {
	return branch.flatMap<HandoffMessage>((entry) => {
		if (entry.type !== "message") return [];
		const message = entry.message;
		const { timestamp } = message;
		switch (message.role) {
			case "user":
				return [{
					role: message.role, timestamp,
					content: typeof message.content === "string"
						? [{ type: "text" as const, text: message.content }]
						: message.content.map((part) => part.type === "text" ? { type: part.type, text: part.text } : part),
				}];
			case "assistant": {
				const content = message.content.flatMap<TextContent | ToolCall>((part) => {
					if (part.type === "text") return [{ type: part.type, text: part.text }];
					if (part.type === "toolCall") {
						const { id, name, arguments: args } = part;
						return [{ type: part.type, id, name, arguments: args }];
					}
					return [];
				});
				return content.length ? [{ role: message.role, timestamp, content }] : [];
			}
			case "toolResult":
				return [{
					role: message.role, timestamp, toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError,
					content: message.content.map((part) => part.type === "text" ? { type: part.type, text: part.text } : part),
				}];
			default:
				return [];
		}
	});
}

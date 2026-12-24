import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import openP2Web from "../../../../.pi/extensions/open-p2-web.ts";
import { ensureLocalP2 } from "../../../../apps/p2/src/runtime/cli-launch.ts";
import { createHarness, createTestUiContext } from "./harness.ts";

vi.mock("../../../../apps/p2/src/runtime/local-owner.ts", () => ({
	dataDirectory: () => "unused",
	localOwnerSignIn: async () => ({ kind: "signed-in", cookie: "mock=owner" }),
}));
vi.mock("../../../../apps/p2/src/runtime/cli-launch.ts", () => ({
	ensureLocalP2: vi.fn(async () => undefined),
}));
vi.mock("../../../../apps/p2/src/runtime/owner-link.ts", () => ({
	requestOwnerLink: async () => new URL("http://127.0.0.1:8788/owner#test-token"),
}));

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

it.each(["ok", "offline", "old-server", "http-error", "browser-error"])(
	"handles %s without changing the session or requesting a model",
	async (scenario) => {
		const fetchMock = vi.fn<typeof fetch>();
		vi.stubGlobal("fetch", fetchMock);
		const id = "01234567-0123-4567-89ab-0123456789ab";
		const url = `http://127.0.0.1:8788/s/${id}`;
		if (scenario === "offline") {
			fetchMock.mockRejectedValue(new Error(scenario));
		} else {
			fetchMock.mockImplementation(async (_url, init) =>
				init?.method === "HEAD"
					? new Response(null, {
							status: 204,
							headers: scenario === "old-server" ? {} : { "X-P2-CLI-Protocol": "2" },
						})
					: Response.json(scenario === "http-error" ? { error: "Unavailable" } : { session: id, cursor: 8 }, {
							status: scenario === "http-error" ? 503 : 201,
						}),
			);
		}
		const exec = vi.fn().mockResolvedValue({ code: scenario === "browser-error" ? 1 : 0, killed: false });
		const notify = vi.fn();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.exec = exec;
					openP2Web(pi);
					pi.registerCommand("existing", { handler: async () => notify("existing") });
				},
			],
		});
		try {
			harness.session.extensionRunner.setUIContext(createTestUiContext({ notify }), "tui");
			harness.setResponses([fauxAssistantMessage("before"), fauxAssistantMessage("after")]);
			await harness.session.prompt("hello");
			harness.sessionManager.appendMessage(
				fauxAssistantMessage(fauxToolCall("read", { path: "notes.txt" }, { id: "read-1" }), {
					stopReason: "toolUse",
				}),
			);
			harness.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "read-1",
				toolName: "read",
				isError: false,
				timestamp: Date.now(),
				content: [{ type: "text", text: "previous result" }],
			});
			const sourceId = harness.sessionManager.getSessionId();
			const branch = harness.sessionManager.getBranch();
			await harness.session.prompt("/web");
			expect(ensureLocalP2).toHaveBeenCalledWith(new URL("http://127.0.0.1:8788"));
			expect(harness.getPendingResponseCount()).toBe(1);
			expect(harness.sessionManager.getSessionId()).toBe(sourceId);
			expect(
				harness.sessionManager
					.getBranch()
					.filter((entry) => entry.type !== "custom" || entry.customType !== "p2-web-sync"),
			).toEqual(branch);
			const imports = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
			const request = imports()[0];
			if (scenario === "offline" || scenario === "old-server") {
				expect(imports()).toHaveLength(0);
			} else {
				expect(String(request?.[0])).toBe("http://127.0.0.1:8788/cli-handoff");
				expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({
					cwd: harness.tempDir,
					messages: [
						{ role: "user", content: [{ type: "text", text: "hello" }] },
						{ role: "assistant", content: [{ type: "text", text: "before" }] },
						{
							role: "assistant",
							content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "notes.txt" } }],
						},
						{ role: "toolResult", toolCallId: "read-1", content: [{ type: "text", text: "previous result" }] },
					],
				});
			}
			if (scenario === "offline" || scenario === "old-server" || scenario === "http-error") {
				expect(exec).not.toHaveBeenCalled();
				expect(notify).toHaveBeenLastCalledWith(
					expect.stringContaining(scenario === "old-server" ? "旧版 p2" : "无法交接到 p2"),
					"warning",
				);
			} else {
				expect(exec.mock.calls[0]?.[1]).toEqual(
					expect.arrayContaining([expect.stringContaining(`/owner?next=%2Fs%2F${id}#test-token`)]),
				);
				expect(notify).toHaveBeenLastCalledWith(
					expect.stringContaining(url),
					scenario === "ok" ? "info" : "warning",
				);
				expect(notify.mock.lastCall?.[0]).not.toContain("test-token");
				await harness.session.prompt("/web");
				expect(imports()).toHaveLength(1);
				if (scenario === "ok") {
					fetchMock.mockImplementation(async () =>
						Response.json({
							cursor: 9,
							more: false,
							rows: [{ kind: "assistant", text: "Web reply" }],
						}),
					);
					await vi.waitFor(
						() =>
							expect(harness.sessionManager.getBranch().at(-1)).toMatchObject({
								customType: "p2-web-sync",
								data: { cursor: 9, rows: [{ kind: "assistant", text: "Web reply" }] },
							}),
						{ timeout: 4000 },
					);
					expect(String(fetchMock.mock.lastCall?.[0])).toContain(`session=${id}&after=8`);
					expect(harness.getPendingResponseCount()).toBe(1);
					await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "reload" });
					await harness.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
					await vi.waitFor(() => expect(String(fetchMock.mock.lastCall?.[0])).toContain(`session=${id}&after=9`), {
						timeout: 4000,
					});
					expect(
						harness.sessionManager
							.getBranch()
							.filter((entry) => entry.type === "custom" && entry.customType === "p2-web-sync"),
					).toHaveLength(2);
					harness.sessionManager.appendMessage({ role: "user", content: "old CLI only", timestamp: Date.now() });
					harness.sessionManager.appendMessage(fauxAssistantMessage("old local reply"));
				}
			}
			await harness.session.prompt("/web invalid");
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("用法"), "warning");
			await harness.session.prompt("/existing");
			expect(notify).toHaveBeenLastCalledWith("existing");
			await harness.session.prompt("continue");
			const bound = scenario === "ok" || scenario === "browser-error";
			expect(harness.getPendingResponseCount()).toBe(bound ? 1 : 0);
			if (bound) {
				const paths = imports().map(([url]) => new URL(String(url)).pathname);
				expect(paths).toEqual(
					scenario === "ok"
						? ["/cli-handoff", "/cli-handoff/backfill", "/cli-handoff/send"]
						: ["/cli-handoff", "/cli-handoff/send"],
				);
				expect(JSON.parse(String(imports().at(-1)?.[1]?.body))).toMatchObject({ session: id, text: "continue" });
			}
		} finally {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		}
	},
);

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { digest, TurnHistory } from "../../src/extensions/turn-changes/history.ts";
import turnChanges from "../../src/extensions/turn-changes/index.ts";
import { type RestoreRequest, RestoreService } from "../../src/extensions/turn-changes/restore.ts";
import { createHarness, createTestUiContext } from "./harness.ts";

const dirs: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture() {
	const data = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-restore-test-")));
	dirs.push(data);
	const cwd = join(data, "project");
	mkdirSync(cwd);
	const file = (p: string) => join(cwd, p);
	const write = (p: string, s: string) => writeFileSync(file(p), s);
	const read = (p: string) => readFileSync(file(p), "utf8");
	const store = new TurnHistory(data, "session");
	const service = new RestoreService(store);
	const branch = { cwd, entries: [] as string[] };
	const task = async (entry: string, edit: () => void) => {
		const run = await service.start(cwd, entry);
		edit();
		await store.finish(run, entry, "completed");
		branch.entries.push(entry);
	};
	const preview = (entry: string, scope: RestoreRequest["scope"], ...files: string[]) =>
		service.preview(branch, { entry, scope, fileIds: files.map(digest) });
	const apply = (p: { planId: string; confirmationToken: string }) =>
		service.execute(branch, p.planId, p.confirmationToken, p.planId);
	return { data, cwd, file, read, write, store, service, branch, task, preview, apply };
}

it("rolls back only one change, including byte-exact deletions and empty additions", async () => {
	const { write, read, file, task, apply, preview, service, store, cwd, branch } = fixture();
	const old = "\ufeff中文\r\n";
	write("a", old);
	write("c", old);
	await task("one", () => {
		write("a", "new");
		write("b", "");
		rmSync(file("c"));
	});
	const plan = await preview("one", "rollback", "a");
	expect(read("a")).toBe("new");
	expect(await service.previewDiff(plan.planId, digest("a"))).toContain("中文");
	await expect(service.execute(branch, plan.planId, "wrong", "test")).rejects.toThrow();
	const result = await apply(plan);
	expect(await apply(plan)).toEqual(result);
	expect(read("a")).toBe(old);
	expect(read("b")).toBe("");
	expect(existsSync(file("c"))).toBe(false);
	expect((await preview("one", "rollback", "a")).steps).toHaveLength(0);
	await apply(await preview("one", "rollback", "b"));
	await apply(await preview("one", "rollback", "c"));
	expect(existsSync(file("b"))).toBe(false);
	expect(read("c")).toBe(old);
	expect((await new RestoreService(store).lastRestore(cwd))?.paths).toEqual(["c"]);
	expect(await store.diff("one", digest("a"))).toContain("+new");
});

it.each(["selected", "since", "workspace"] as const)(
	"restores %s from the final answer, including initially untouched files",
	async (scope) => {
		const { write, read, file, task, apply, preview, service, store, cwd, branch } = fixture();
		write("untouched", "original");
		write(".env", "private");
		await task("A", () => write("a", "two"));
		await task("B", () => {
			write("a", "three");
			write("b", "created");
		});
		await task("C", () => {
			rmSync(file("a"));
			write("untouched", "changed");
		});
		write(".env", "untracked");
		expect((await new RestoreService(store).checkpoints(branch)).map((c) => c.entry)).toEqual(["C", "B", "A"]);
		expect((await preview("A", "rollback", "a")).confirmationToken).toBe("");
		const plan = await preview("A", scope, "a");
		expect(plan.steps).toHaveLength(scope === "selected" ? 1 : 3);
		await apply(plan);
		expect(read("a")).toBe("two");
		expect(read("untouched")).toBe(scope === "selected" ? "changed" : "original");
		expect(existsSync(file("b"))).toBe(scope === "selected");
		expect(read(".env")).toBe("untracked");
		const next = await service.start(cwd);
		expect(next.before.content.get("a")?.toString()).toBe("two");
		await next.release();
	},
);

it("refuses drift, concurrent writes, branch changes, expiration and tampered blobs", async () => {
	const { write, read, task, preview, apply, branch, service, cwd, store } = fixture();
	await task("A", () => write("a", "1"));
	await task("B", () => write("a", "2"));
	const plan = await preview("A", "workspace");
	write("other", "not saved");
	await expect(apply(plan)).rejects.toThrow("变化");
	expect((await preview("A", "workspace")).confirmationToken).toBe("");
	const selected = await preview("A", "selected", "a");
	write("a", "manual");
	await expect(apply(selected)).rejects.toThrow("变化");
	expect((await preview("B", "rollback", "a")).confirmationToken).toBe("");
	expect(read("a")).toBe("manual");
	write("a", "2");
	const running = await service.start(cwd);
	await expect(preview("A", "since")).rejects.toThrow("工作区正忙");
	await running.release();
	const stale = await preview("A", "since");
	const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 150000);
	await expect(apply(stale)).rejects.toThrow("失效");
	now.mockRestore();
	const switched = await preview("A", "since");
	branch.entries.pop();
	await expect(apply(switched)).rejects.toThrow();
	branch.entries.push("B");
	writeFileSync(join(store.dir, "blobs", digest("1")), "x");
	expect((await preview("A", "since")).confirmationToken).toBe("");
	expect(read("a")).toBe("2");
});

it("does not follow a substituted directory or accept traversal", async () => {
	const { data, file, write, task, preview, apply, store, cwd } = fixture();
	mkdirSync(file("sub"));
	await task("A", () => write("sub/file", "1"));
	await task("B", () => write("sub/file", "2"));
	const plan = await preview("A", "since");
	const outside = join(data, "outside");
	mkdirSync(outside);
	writeFileSync(join(outside, "file"), "2");
	rmSync(file("sub"), { recursive: true });
	symlinkSync(outside, file("sub"), "junction");
	await expect(apply(plan)).rejects.toThrow();
	expect(readFileSync(join(outside, "file"), "utf8")).toBe("2");
	await expect(store.inspect(cwd, "../outside/file")).rejects.toThrow();
});

it("compensates a failed second write without changing the original checkpoint", async () => {
	const { write, read, task, preview, apply, store } = fixture();
	await task("A", () => {
		write("a", "a1");
		write("b", "b1");
	});
	await task("B", () => {
		write("a", "a2");
		write("b", "b2");
	});
	const plan = await preview("A", "since");
	const blob = store.blob.bind(store);
	vi.spyOn(store, "blob").mockImplementation(async (id) => {
		if (id === digest("b1") && read("a") === "a1") throw new Error("injected failure");
		return blob(id);
	});
	await expect(apply(plan)).rejects.toThrow("injected");
	expect(read("a")).toBe("a2");
	expect(read("b")).toBe("b2");
});

it("does not erase manual files merely observed by the next task", async () => {
	const { task, write, preview, apply, read } = fixture();
	await task("A", () => write("a", "1"));
	write("notes", "manual");
	await task("B", () => write("a", "2"));
	const workspace = await preview("A", "workspace");
	expect(workspace.steps.find((s) => s.path === "notes")?.conflict).toContain("未记录");
	expect(workspace.confirmationToken).toBe("");
	await apply(await preview("A", "since"));
	expect(read("notes")).toBe("manual");
	expect(read("a")).toBe("1");
});

it("recovers a pending write on reopening and protects a concurrent manual edit", async () => {
	const { task, write, preview, apply, read, store, cwd } = fixture();
	await task("A", () => {
		write("a", "one");
		write("b", "one");
	});
	await task("B", () => {
		write("a", "two");
		write("b", "two");
	});
	const plan = await preview("A", "workspace");
	const blob = store.blob.bind(store);
	const failure = vi.spyOn(store, "blob").mockImplementation(async (id) => {
		if (read("a") === "one") throw new Error("interrupted");
		return blob(id);
	});
	await expect(apply(plan)).rejects.toThrow("interrupted");
	failure.mockRestore();
	expect(read("a")).toBe("one");
	write("a", "manual");
	const reopened = new RestoreService(store);
	await expect(reopened.start(cwd)).rejects.toThrow("停止补偿");
	expect(read("a")).toBe("manual");
	write("a", "one");
	const run = await reopened.start(cwd);
	expect(read("a")).toBe("two");
	expect(read("b")).toBe("two");
	await run.release();
});

it("runs the CLI preview, cancel and confirmation flows without starting extra model calls", async () => {
	const { data } = fixture();
	vi.stubEnv(ENV_AGENT_DIR, data);
	const manager = SessionManager.create(data, data);
	const harness = await createHarness({ sessionManager: manager, extensionFactories: [turnChanges] });
	try {
		const read = () => readFileSync(join(harness.tempDir, "demo.txt"), "utf8");
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: "demo.txt", content: "1" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("first"),
			fauxAssistantMessage("chat"),
			fauxAssistantMessage(fauxToolCall("write", { path: "demo.txt", content: "2" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("second"),
		]);
		await harness.session.prompt("one");
		const first = manager.getLeafId();
		await harness.session.prompt("chat");
		await harness.session.prompt("two");
		const entries = manager.getBranch().map((e) => e.id);
		const history = new TurnHistory(data, `cli:${manager.getSessionId()}`);
		expect(await history.pruneCandidates(harness.tempDir, entries)).toEqual([first, manager.getLeafId()]);
		let allow = false;
		harness.session.extensionRunner.setUIContext(
			createTestUiContext({
				select: async (title, labels) => {
					if (title.includes("选择目标回复")) return labels.at(-1);
					if (title.includes("恢复预览")) return labels.find((s) => s.startsWith("确认恢复"));
					if (labels.includes("回退此文件")) return "回退此文件";
					return labels[0];
				},
				editor: async () => undefined,
				confirm: async () => allow,
			}),
			"tui",
		);
		await harness.session.prompt("/turn-changes");
		expect(read()).toBe("2");
		allow = true;
		await harness.session.prompt("/restore-files");
		expect(read()).toBe("1");
		expect(harness.eventsOfType("turn_start")).toHaveLength(5);
		expect(manager.getBranch().filter((e) => e.type === "message" && e.message.role === "user")).toHaveLength(3);
	} finally {
		harness.cleanup();
	}
});

it("shares the preimage for concurrent tools and avoids all writes when changes cancel out", async () => {
	const { cwd, store, service, write } = fixture();
	write("a", "original");
	const start = vi.spyOn(store, "start");
	const save = vi.spyOn(store, "save");
	const tracking = service.track(cwd, "parallel");
	await Promise.all(
		["unknown", "bash"].map(async (name) => {
			expect(await tracking.beforeTool(name, {})).toBeUndefined();
			write("a", "intermediate");
		}),
	);
	expect(start).toHaveBeenCalledTimes(1);
	expect((await start.mock.results[0].value).before.content.get("a").toString()).toBe("original");
	write("a", "original");
	expect((await tracking.finish("same", "completed"))?.files).toEqual([]);
	expect(save).not.toHaveBeenCalled();
	expect(existsSync(store.dir)).toBe(false);
	const busy = await service.start(cwd);
	const blocked = service.track(cwd, "busy");
	expect(await blocked.beforeTool("write", {})).toContain("工作区正忙");
	await expect(blocked.finish("blocked", "failed")).rejects.toThrow("工作区正忙");
	await busy.release();
});

it("archives script changes on model failure and restores both additions and deletions", async () => {
	const { data } = fixture();
	vi.stubEnv(ENV_AGENT_DIR, data);
	const manager = SessionManager.create(data, data);
	const harness = await createHarness({
		sessionManager: manager,
		extensionFactories: [turnChanges],
		initialActiveToolNames: ["bash"],
	});
	try {
		const cwd = harness.tempDir;
		const store = new TurnHistory(data, `cli:${manager.getSessionId()}`);
		const service = new RestoreService(store);
		const shell = (command: string) =>
			fauxAssistantMessage(fauxToolCall("bash", { command }), { stopReason: "toolUse" });
		harness.setResponses([
			shell("printf original > original.txt"),
			fauxAssistantMessage("ready"),
			shell("printf new > added.txt && rm original.txt && exit 1"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
		]);
		await harness.session.prompt("create");
		const entry = manager.getLeafId()!;
		await harness.session.prompt("replace");
		const branch = { cwd, entries: manager.getBranch().map((e) => e.id) };
		const records = await service.checkpoints(branch);
		expect(records).toHaveLength(2);
		const changed = await store.load(records[0].entry);
		expect(changed?.outcome).toBe("failed");
		expect(changed?.files.map((f) => f.kind)).toEqual(["added", "deleted"]);
		const plan = await service.preview(branch, { entry, scope: "workspace", fileIds: [] });
		expect(readFileSync(join(cwd, "added.txt"), "utf8")).toBe("new");
		await service.execute(branch, plan.planId, plan.confirmationToken, plan.planId);
		expect(readFileSync(join(cwd, "original.txt"), "utf8")).toBe("original");
		expect(existsSync(join(cwd, "added.txt"))).toBe(false);
	} finally {
		harness.cleanup();
	}
});

it("reports a failed archive and releases both locks for the next write", async () => {
	const { data } = fixture();
	vi.stubEnv(ENV_AGENT_DIR, data);
	const manager = SessionManager.create(data, data);
	const harness = await createHarness({ sessionManager: manager, extensionFactories: [turnChanges] });
	try {
		const notify = vi.fn();
		harness.session.extensionRunner.setUIContext(createTestUiContext({ notify }), "tui");
		const store = new TurnHistory(data, `cli:${manager.getSessionId()}`);
		vi.spyOn(TurnHistory.prototype, "save").mockRejectedValueOnce(new Error("disk full"));
		harness.setResponses(
			["1", "2"].flatMap((content) => [
				fauxAssistantMessage(fauxToolCall("write", { path: "a", content }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]),
		);
		await harness.session.prompt("one");
		expect(notify).toHaveBeenCalledWith(expect.stringMatching(/无法回退.*disk full/), "warning");
		expect(await store.load(manager.getLeafId()!)).toBeUndefined();
		await harness.session.prompt("two");
		expect((await store.load(manager.getLeafId()!))?.files).toHaveLength(1);
	} finally {
		harness.cleanup();
	}
});

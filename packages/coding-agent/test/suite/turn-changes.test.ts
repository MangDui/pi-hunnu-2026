import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { TurnHistory } from "../../src/extensions/turn-changes/history.ts";
import turnChanges from "../../src/extensions/turn-changes/index.ts";
import { createHarness, createTestUiContext } from "./harness.ts";

const temp = () => mkdtempSync(join(tmpdir(), "pi-review-"));

it("publishes one verified blob for repeated files in concurrent snapshot batches", async () => {
	const dir = temp();
	const history = new TurnHistory(dir, "first");
	const other = new TurnHistory(dir, "second");
	try {
		const bytes = Buffer.from("same fixture".repeat(12));
		const run = await history.start(dir);
		for (let i = 0; i < 36; i++) writeFileSync(join(dir, `file-${i}.txt`), bytes);
		const [review, id] = await Promise.all([history.finish(run, "1", "completed"), other.save(bytes)]);
		expect(review.files).toHaveLength(36);
		expect(new Set(Object.values((await history.load("1"))!.after.files))).toEqual(new Set([id]));
		const blobs = join(history.dir, "blobs");
		expect(readdirSync(blobs)).toEqual([id]);
		writeFileSync(join(blobs, id), Buffer.alloc(bytes.length, "x"));
		await Promise.all([history.scan(dir, true), other.save(bytes)]);
		expect(await history.blob(id)).toEqual(bytes);
		expect(readdirSync(blobs)).toEqual([id]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reviews exactly 10 MiB but skips one byte over the limit", async () => {
	const dir = temp();
	const history = new TurnHistory(dir, "size");
	try {
		const limit = 10 * 1024 * 1024;
		const text = Buffer.alloc(limit, "a");
		text.write("old\n1\n2\n3\n");
		writeFileSync(join(dir, "exact.txt"), text);
		const run = await history.start(dir);
		text.write("new");
		writeFileSync(join(dir, "exact.txt"), text);
		writeFileSync(join(dir, "over.txt"), Buffer.alloc(limit + 1, "b"));
		writeFileSync(join(dir, "dense.txt"), "\n".repeat(250001));
		const record = await history.finish(run, "answer", "completed");
		expect(record.skipped).toEqual(["over.txt"]);
		expect(record.files).toMatchObject([
			{ path: "dense.txt", truncated: true },
			{ path: "exact.txt", kind: "modified", additions: 1, deletions: 1, truncated: false },
		]);
		expect(await history.diff("answer", record.files[1].fileId)).toContain("-old\n+new");
		expect(await history.diff("answer", record.files[0].fileId)).toContain("行数过多");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
afterEach(() => {
	vi.unstubAllEnvs();
});

it("records a continued task once under its final assistant entry", async () => {
	const dir = temp();
	vi.stubEnv(ENV_AGENT_DIR, dir);
	const sessionManager = SessionManager.create(dir, dir);
	let count = 0;
	const harness = await createHarness({
		sessionManager,
		extensionFactories: [
			turnChanges,
			(pi) => {
				pi.on("turn_end", () => {
					if (++count === 1) {
						writeFileSync(join(harness.tempDir, "a.txt"), "middle");
						return {
							entries: [
								{
									type: "custom_message",
									customType: "test-continuation",
									content: "continue now",
									display: false,
								},
							],
							continue: true,
						};
					}
					writeFileSync(join(harness.tempDir, "a.txt"), "end");
				});
			},
		],
	});
	try {
		const notify = vi.fn();
		harness.session.extensionRunner.setUIContext(createTestUiContext({ notify }), "tui");
		writeFileSync(join(harness.tempDir, "a.txt"), "start");
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("last")]);
		await harness.session.prompt("edit");
		expect(notify).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("本次改动 1 个文件 · /turn-changes"),
			"info",
		);
		const history = new TurnHistory(dir, `cli:${sessionManager.getSessionId()}`);
		const answers = sessionManager.getBranch().filter((e) => e.type === "message" && e.message.role === "assistant");
		expect(answers).toHaveLength(2);
		expect(await history.load(answers[0].id)).toBeUndefined();
		const record = await history.load(answers[1].id);
		expect(record?.files).toHaveLength(1);
		const patch = await history.diff(answers[1].id, record!.files[0].fileId);
		expect(patch).toContain("-start");
		expect(patch).toContain("+end");
		expect(patch).not.toContain("middle");
		const editor = vi.fn(async () => undefined);
		let selected = false;
		harness.session.extensionRunner.setUIContext(
			createTestUiContext({
				select: async (_, options) => {
					if (selected) return undefined;
					selected = true;
					return options[0];
				},
				editor,
			}),
			"tui",
		);
		await harness.session.prompt("/turn-changes");
		expect(editor).toHaveBeenCalledWith(expect.any(String), patch);
	} finally {
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("collects external write, edit and shell removal with one baseline per file", async () => {
	const dir = realpathSync.native(temp());
	vi.stubEnv(ENV_AGENT_DIR, dir);
	const sessionManager = SessionManager.create(dir, dir);
	const harness = await createHarness({
		sessionManager,
		extensionFactories: [turnChanges],
		initialActiveToolNames: ["write", "edit", "bash"],
	});
	try {
		const path = (name: string) => join(dir, name).replaceAll("\\", "/");
		const a = path("a.txt"),
			b = path("b.txt"),
			c = path("remove me.txt");
		writeFileSync(a, "original\n");
		writeFileSync(c, "deleted\n");
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("write", { path: a, content: "middle\n" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("edit", { path: a, edits: [{ oldText: "middle", newText: "final" }] }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("write", { path: relative(harness.tempDir, b), content: "new" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("bash", { command: `rm "${c}"` }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("edit external files");
		const history = new TurnHistory(dir, `cli:${sessionManager.getSessionId()}`);
		const entry = sessionManager.getBranch().at(-1)!.id;
		const record = await history.load(entry);
		expect(record?.files.map((f) => [f.path, f.kind])).toEqual([
			[a, "modified"],
			[b, "added"],
			[c, "deleted"],
		]);
		expect(await history.diff(entry, record!.files[0].fileId)).toContain("-original\n+final");
		expect(await history.diff(entry, record!.files[2].fileId)).toContain("-deleted");
		const select = vi.fn(async () => undefined);
		harness.session.extensionRunner.setUIContext(createTestUiContext({ select }), "tui");
		await harness.session.prompt("/turn-changes");
		expect(select).toHaveBeenCalledWith(
			expect.any(String),
			expect.arrayContaining([expect.stringContaining(`[外部] ${a}`)]),
			undefined,
		);
	} finally {
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("limits external PowerShell capture to literal allowed targets and preserves unrelated files' privacy", async () => {
	const root = temp(),
		dir = realpathSync.native(temp());
	try {
		const path = (file: string) => join(dir, file);
		const history = new TurnHistory(root, "ps");
		writeFileSync(path(".gitignore"), "ignored.txt\n");
		writeFileSync(path("old name.txt"), "old");
		const run = await history.start(root);
		await run.trackTool("powershell", {
			command: `Remove-Item -LiteralPath '${path("old name.txt")}'; Set-Content -Path "${path("new.txt")}" -Value changed`,
		});
		await run.trackTool("write", { path: path(".env") });
		await run.trackTool("edit", { path: path("ignored.txt") });
		await run.trackTool("read", { path: path("neighbor.txt") });
		rmSync(path("old name.txt"));
		for (const file of ["new.txt", ".env", "ignored.txt", "neighbor.txt"]) writeFileSync(path(file), "changed");
		const record = await history.finish(run, "1", "completed");
		expect(record.files.map((f) => [f.path, f.kind])).toEqual([
			[path("new.txt").replaceAll("\\", "/"), "added"],
			[path("old name.txt").replaceAll("\\", "/"), "deleted"],
		]);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("shows the review directory in the TUI when an untracked outside file changed", async () => {
	const dir = temp();
	vi.stubEnv(ENV_AGENT_DIR, dir);
	const harness = await createHarness({
		sessionManager: SessionManager.create(dir, dir),
		extensionFactories: [
			turnChanges,
			(pi) => {
				pi.on("turn_end", () => {
					writeFileSync(join(dir, "outside.txt"), "external");
				});
			},
		],
	});
	try {
		const select = vi.fn(async () => undefined);
		const notify = vi.fn();
		harness.session.extensionRunner.setUIContext(createTestUiContext({ select, notify }), "tui");
		await harness.session.prompt("/turn-changes");
		expect(select).toHaveBeenCalledWith(expect.stringContaining("没有改动记录"), ["关闭"], undefined);
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("edit");
		expect(notify).not.toHaveBeenCalled();
		await harness.session.prompt("/turn-changes");
		expect(select).toHaveBeenLastCalledWith(
			expect.stringContaining(`审阅范围内没有文件改动。\n当前工作目录：${harness.tempDir}`),
			["关闭"],
			undefined,
		);
	} finally {
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("compares net text changes, keeps immutable diffs and isolates sessions", async () => {
	const dir = temp();
	const history = new TurnHistory(dir, "a");
	const write = (file: string, data: string) => writeFileSync(join(dir, file), data);
	try {
		write("删除.txt", "old");
		write("same", "a");
		write("edit", "old\n");
		write("binary", "ok");
		write(".gitignore", "local/\nprivate.txt\n");
		const run = await history.start(dir);
		write("private.txt", "ignored");
		rmSync(join(dir, "删除.txt"));
		write("same", "b");
		write("same", "a");
		write("edit", "new\n");
		write("empty", "");
		write("binary", "\0");
		write(".env", "secret");
		const record = await history.finish(run, "1", "completed");
		expect(record.files.map((f) => [f.path, f.kind, f.additions, f.deletions])).toEqual([
			["edit", "modified", 1, 1],
			["empty", "added", 0, 0],
			["删除.txt", "deleted", 0, 1],
		]);
		expect(record.skipped).toEqual(["binary"]);
		write("edit", "later");
		expect(await new TurnHistory(dir, "a").diff("1", record.files[0].fileId)).toContain("+new");
		expect(await new TurnHistory(dir, "b").load("1")).toBeUndefined();
		await expect(history.diff("1", "../edit")).rejects.toThrow();
		expect((await history.finish(await history.start(dir), "2", "completed")).files).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("clears only the confirmed older recovery points and frees unreferenced contents", async () => {
	const dir = temp();
	vi.stubEnv(ENV_AGENT_DIR, dir);
	const sessionManager = SessionManager.create(dir, dir);
	const versions = ["first version\n", "second version\n"];
	const harness = await createHarness({
		sessionManager,
		extensionFactories: [
			turnChanges,
			(pi) => {
				pi.on("turn_end", () => {
					writeFileSync(join(harness.tempDir, "a.txt"), versions.shift() ?? "");
				});
			},
		],
	});
	try {
		const file = join(harness.tempDir, "a.txt");
		writeFileSync(file, "original version");
		const store = new TurnHistory(dir, `cli:${sessionManager.getSessionId()}`);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		await harness.session.prompt("first edit");
		const first = sessionManager.getLeafId()!;
		const original = Object.values((await store.load(first))!.before.files)[0];
		const otherSession = new TurnHistory(dir, "other session");
		const otherRun = await otherSession.start(harness.tempDir);
		writeFileSync(join(harness.tempDir, "other.txt"), "another session's content");
		await otherSession.finish(otherRun, "other", "completed");
		rmSync(join(harness.tempDir, "other.txt"));
		await harness.session.prompt("second edit");
		const second = sessionManager.getLeafId()!;
		const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		const notify = vi.fn();
		harness.session.extensionRunner.setUIContext(
			createTestUiContext({ select: async (_, labels) => labels.at(-1), confirm, notify }),
			"tui",
		);
		await harness.session.prompt("/prune-checkpoints");
		expect(await store.load(first)).toBeDefined();
		await harness.session.prompt("/prune-checkpoints");
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/已清除 1 个恢复点 · 释放 [\d,]+ 字节/), "info");
		expect(await store.load(first)).toBeUndefined();
		await expect(store.blob(original)).rejects.toMatchObject({ code: "ENOENT" });
		const kept = (await store.load(second))!;
		expect(await store.diff(second, kept.files[0].fileId)).toContain("-first version\n+second version");
		const other = (await otherSession.load("other"))!;
		expect(await otherSession.diff("other", other.files[0].fileId)).toContain("+another session's content");
		expect(readFileSync(file, "utf8")).toBe("second version\n");
	} finally {
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});

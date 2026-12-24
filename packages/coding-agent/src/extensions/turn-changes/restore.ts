import { randomUUID } from "node:crypto";
import {
	access,
	chmod,
	constants,
	lstat,
	mkdir,
	readFile,
	realpath,
	rename,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
	digest,
	patchFor,
	publish,
	type Snapshot,
	type StoredReview,
	type TurnHistory,
	WorkspaceBlocked,
	workspaceLock,
} from "./history.ts";

type Scope = "rollback" | "selected" | "since" | "workspace";
export type RestoreRequest = { entry: string; scope: Scope; fileIds: string[] };
export type Branch = { cwd: string; entries: string[] };
type Step = {
	fileId: string;
	path: string;
	current: string;
	target: string;
	action: string;
	conflict: string;
	external: boolean;
};
type Plan = {
	request: RestoreRequest;
	root: string;
	revision: string;
	latest: string;
	steps: Step[];
	token: string;
	expiresAt: number;
};
export type RestoreResult = {
	operationId: string;
	entry: string;
	scope: string;
	count: number;
	time: number;
	paths: string[];
};
type Journal = {
	authorization: string;
	before: Snapshot;
	after?: Snapshot;
	sessionKey: string;
	root: string;
	result: RestoreResult;
	steps: Step[];
	latest: string;
	overrides: Record<string, string>;
};
const value = (files: Record<string, string>, key: string) => (Object.hasOwn(files, key) ? files[key] : "");
const version = (bytes: Buffer | undefined) => (bytes === undefined ? "" : digest(bytes));
function excerpt(bytes: Buffer | undefined) {
	if (!bytes) return "（文件不存在）";
	if (!bytes.length) return "（空文件）";
	const text = bytes.subarray(0, 1024).toString("utf8");
	return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}
const changes = (review: StoredReview) => review.files.map((f) => f.path);
async function readJson<T>(file: string): Promise<T | undefined> {
	try {
		return JSON.parse(await readFile(file, "utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

export class RestoreService {
	readonly store: TurnHistory;
	private readonly plans = new Map<string, Plan>();
	constructor(store: TurnHistory) {
		this.store = store;
	}
	private paths(root: string) {
		const base = join(this.store.dir, "restore", digest(root));
		const session = join(base, digest(this.store.sessionKey));
		return {
			pending: join(base, "pending.json"),
			progress: join(base, "progress.json"),
			head: join(session, "head.json"),
			log: join(session, "log"),
		};
	}
	private async records(branch: Branch, root: string) {
		const result: StoredReview[] = [];
		for (const entry of branch.entries) {
			const item = await this.store.load(entry);
			if (item?.workspaceId === digest(root)) result.push(item);
		}
		return result;
	}
	async checkpoints(branch: Branch) {
		const root = await realpath(branch.cwd);
		const records = await this.records(branch, root);
		return records
			.filter((r) => r.checkpointId)
			.map((r) => ({
				entry: r.endEntryId,
				checkpointId: r.checkpointId ?? "",
				savedAt: r.savedAt ?? 0,
				summary: r.summary ?? "",
				count: r.files.length,
				skipped: r.skipped.length,
			}))
			.reverse();
	}
	async lastRestore(cwd: string) {
		const root = await realpath(cwd);
		return (await readJson<Journal>(this.paths(root).head))?.result;
	}
	start(cwd: string, summary = "") {
		return this.store.start(cwd, summary, (root) => this.recover(root));
	}
	/** One shared initialization per reply, including when the first tool calls race. */
	track(cwd: string, summary: string) {
		let pending: ReturnType<RestoreService["start"]> | undefined;
		return {
			get started() {
				return pending !== undefined;
			},
			beforeTool: async (name: string, input: Record<string, unknown>) => {
				pending ??= this.start(cwd, summary);
				try {
					await (await pending).trackTool(name, input);
				} catch (error) {
					// Other capture failures are reported by finish, including when the tool was cancelled.
					if (error instanceof WorkspaceBlocked) return error.message;
				}
				return undefined;
			},
			finish: async (entry: string | undefined, outcome: string) => {
				if (pending) return this.store.finish(await pending, entry, outcome);
				return undefined;
			},
			release: async () => {
				// start releases its own lease on failure; only successful starts need cleanup.
				const run = await pending?.catch(() => undefined);
				await run?.release();
			},
		};
	}
	async candidates(branch: Branch, entry: string) {
		const root = await realpath(branch.cwd);
		const records = await this.records(branch, root);
		const index = records.findIndex((r) => r.endEntryId === entry);
		const record = records[index];
		if (!record?.checkpointId) throw new Error("当前分支没有此回复的完整快照");
		const current = await this.store.scan(root);
		const paths = new Set([...Object.keys(record.after.files), ...changes(record), ...Object.keys(current.files)]);
		const skipped = new Set([...record.skipped, ...current.skipped]);
		const files = [];
		for (const path of [...paths].sort()) {
			let status = "unavailable";
			if (!skipped.has(path)) {
				try {
					const actual = isAbsolute(path)
						? version(await this.store.inspect(root, path))
						: value(current.files, path);
					status = actual === value(record.after.files, path) ? "same" : "different";
				} catch {
					// An external path may have become inaccessible since the snapshot.
				}
			}
			files.push({ fileId: digest(path), path, status });
		}
		const order = ["different", "unavailable", "same"];
		return files.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
	}
	private async build(branch: Branch, root: string, request: RestoreRequest, preview = false) {
		const { entry, scope, fileIds } = request;
		if (!["rollback", "selected", "since", "workspace"].includes(scope)) throw new Error("无效的恢复范围");
		const records = await this.records(branch, root);
		const index = records.findIndex((item) => item.endEntryId === entry);
		const source = records[index];
		const last = records.at(-1);
		if (!source || !last) throw new Error("目标回复不在当前工作区的活动分支");
		const rollback = scope === "rollback";
		if (!rollback && !source.checkpointId) throw new Error("此回复没有完整快照，无法恢复历史");
		const latest = last.taskId;
		const head = await readJson<Journal>(this.paths(root).head);
		const headIndex = records.findIndex((item) => item.taskId === head?.latest);
		const overrides = head && headIndex >= 0 ? { ...head.overrides } : {};
		for (const item of records.slice(headIndex + 1)) for (const file of item.files) delete overrides[file.path];
		const target = rollback ? source.before.files : source.after.files;
		const current = scope === "workspace" || scope === "selected" ? await this.store.scan(root) : undefined;
		const later = records.slice(index + 1);
		// Only task deltas and explicit restores authorize replacing a later version.
		// A manual change between replies can appear in a full snapshot without being a task delta.
		const known = new Map<string, string>();
		for (const item of later) for (const file of item.files) known.set(file.path, value(item.after.files, file.path));
		const paths = new Set<string>();
		if (scope === "workspace") {
			for (const p of [
				...Object.keys(target),
				...Object.keys(current?.files ?? {}),
				...Object.keys(last.after.files),
			])
				if (!isAbsolute(p)) paths.add(p);
		} else if (scope === "since") {
			for (const record of later) for (const p of changes(record)) if (!isAbsolute(p)) paths.add(p);
		} else {
			const candidates = rollback
				? changes(source)
				: [...Object.keys(target), ...changes(source), ...Object.keys(current?.files ?? {})];
			const ids = new Set(fileIds);
			if (!ids.size || (rollback && ids.size !== 1)) throw new Error("请选择文件");
			for (const path of candidates) if (ids.has(digest(path))) paths.add(path);
			if (paths.size !== ids.size) throw new Error("文件不在此回复可恢复范围内");
		}
		const skipped = new Set(source.skipped);
		const unavailable = new Set(current?.skipped);
		const steps: Step[] = [];
		const comparisons: { fileId: string; currentText: string; targetText: string }[] = [];
		for (const path of [...paths].sort()) {
			const external = isAbsolute(path);
			const desired = value(target, path);
			if (!external && current && value(current.files, path) === desired && !unavailable.has(path)) continue;
			let expected = known.get(path) ?? value(source.after.files, path);
			if (Object.hasOwn(overrides, path)) expected = overrides[path];
			if (rollback) expected = value(source.after.files, path);
			let actual = "";
			let conflict = "";
			try {
				if (skipped.has(path) || unavailable.has(path)) throw new Error("快照中跳过的文件不可恢复");
				const bytes = await this.store.inspect(root, path);
				actual = version(bytes);
				if (actual === desired) continue;
				if (actual !== expected)
					conflict = rollback ? "任务后文件又有变化，请改用历史恢复" : "存在未记录的修改，请先备份并处理";
				const targetBytes = desired ? await this.store.blob(desired) : undefined;
				if (preview && comparisons.length < 20) {
					comparisons.push({
						fileId: digest(path),
						currentText: excerpt(bytes),
						targetText: excerpt(targetBytes),
					});
				}
				let parent = dirname(resolve(root, path));
				while (parent !== dirname(parent)) {
					try {
						await access(parent, constants.W_OK);
						break;
					} catch (error) {
						if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
						parent = dirname(parent);
					}
				}
			} catch (error) {
				conflict = String(error);
			}
			steps.push({
				fileId: digest(path),
				path,
				current: actual,
				target: desired,
				external,
				action: !desired ? "删除" : !actual ? "重建" : "覆盖",
				conflict,
			});
		}
		const revision = digest(
			JSON.stringify([
				this.store.sessionKey,
				branch.entries,
				source.taskId,
				source.checkpointId,
				records.map((record) => record.taskId),
				latest,
				head?.result.operationId,
				steps,
				scope === "workspace" ? Object.entries(current?.files ?? {}).sort(([a], [b]) => a.localeCompare(b)) : null,
			]),
		);
		return { revision, steps, latest, overrides, target, comparisons };
	}
	async preview(branch: Branch, request: RestoreRequest) {
		const root = await realpath(branch.cwd);
		const release = await workspaceLock(root);
		try {
			await this.recover(root);
			const { steps, revision, latest, comparisons } = await this.build(branch, root, request, true);
			const planId = randomUUID(),
				token = randomUUID(),
				expiresAt = Date.now() + 120000;
			const ready = steps.length > 0 && !steps.some((s) => s.conflict);
			for (const [id, plan] of this.plans)
				if (plan.expiresAt < Date.now() || this.plans.size >= 16) this.plans.delete(id);
			if (ready)
				this.plans.set(planId, {
					request: structuredClone(request),
					root,
					revision,
					latest,
					steps: structuredClone(steps),
					token,
					expiresAt,
				});
			return { planId, confirmationToken: ready ? token : "", expiresAt, steps, comparisons };
		} finally {
			await release();
		}
	}
	private plan(planId: string) {
		const plan = this.plans.get(planId);
		if (!plan || plan.expiresAt <= Date.now()) throw new Error("预览已失效，请重新预览");
		return plan;
	}
	async previewDiff(planId: string, fileId: string) {
		const plan = this.plan(planId);
		const step = plan.steps.find((s) => s.fileId === fileId);
		if (!step) throw new Error("文件不在恢复计划中");
		const bytes = await this.store.inspect(plan.root, step.path);
		if (version(bytes) !== step.current) throw new Error("文件已变化，请重新预览");
		return patchFor(
			step.path,
			bytes ?? Buffer.alloc(0),
			step.target ? await this.store.blob(step.target) : Buffer.alloc(0),
			!step.current,
			!step.target,
		);
	}
	private async replace(root: string, step: Step, from: string, to: string) {
		const path = resolve(root, step.path);
		const check = async () => {
			if (version(await this.store.inspect(root, step.path)) !== from) throw new Error(`文件已变化 ${step.path}`);
		};
		await check();
		if (!to) {
			await unlink(path);
			return;
		}
		const bytes = await this.store.blob(to);
		await mkdir(dirname(path), { recursive: true });
		await check();
		if (!from) {
			await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
			return;
		}
		const mode = (await lstat(path)).mode;
		const temp = join(dirname(path), `.pi-restore-${randomUUID()}`);
		try {
			await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
			await chmod(temp, mode & 0o777);
			await check();
			await rename(temp, path);
		} finally {
			await rm(temp, { force: true });
		}
	}
	private async recover(root: string) {
		const paths = this.paths(root);
		const pending = await readJson<Journal>(paths.pending);
		if (!pending) return;
		if (pending.sessionKey !== this.store.sessionKey || pending.root !== root)
			throw new Error("其他会话存在未完成恢复，请先返回原会话处理");
		const head = await readJson<Journal>(paths.head);
		if (head?.result.operationId === pending.result.operationId) {
			await publish(join(paths.log, `${head.result.operationId}.json`), JSON.stringify(head));
		} else {
			const progress = await readJson<{ operationId: string; applied: number }>(paths.progress);
			const applied = progress?.operationId === pending.result.operationId ? progress.applied : 0;
			for (const step of pending.steps.slice(0, applied).reverse()) {
				const hash = version(await this.store.inspect(root, step.path));
				if (hash === step.current) continue;
				if (hash !== step.target) throw new Error(`恢复中断后文件发生变化，已停止补偿。请检查 ${step.path}`);
				await this.replace(root, step, step.target, step.current);
			}
		}
		await rm(paths.pending, { force: true });
		await rm(paths.progress, { force: true });
	}
	async execute(
		branch: Branch,
		planId: string,
		confirmationToken: string,
		operationId: string,
		ensureIdle: () => void = () => {},
	) {
		if (!/^[a-zA-Z0-9_-]{1,100}$/.test(operationId)) throw new Error("无效操作编号");
		const root = await realpath(branch.cwd);
		const release = await workspaceLock(root);
		let releaseContents: (() => Promise<void>) | undefined;
		try {
			await this.recover(root);
			const paths = this.paths(root);
			const log = join(paths.log, `${operationId}.json`);
			const previous = await readJson<Journal>(log);
			const authorization = digest(JSON.stringify([planId, confirmationToken]));
			if (previous) {
				if (previous.authorization !== authorization) throw new Error("操作编号已用于另一个计划");
				return previous.result;
			}
			const plan = this.plan(planId);
			if (plan.token !== confirmationToken || plan.root !== root) throw new Error("确认令牌或目录不匹配");
			this.plans.delete(planId);
			const { revision, overrides, target } = await this.build(branch, root, plan.request);
			if (revision !== plan.revision) throw new Error("文件或分支已变化，请重新预览");
			releaseContents = await this.store.lockContents();
			const result: RestoreResult = {
				operationId,
				entry: plan.request.entry,
				scope: plan.request.scope,
				count: plan.steps.length,
				time: Date.now(),
				paths: plan.steps.map((s) => s.path),
			};
			const journal: Journal = {
				authorization,
				before: await this.store.scan(root, true),
				sessionKey: this.store.sessionKey,
				root,
				result,
				steps: plan.steps,
				latest: plan.latest,
				overrides: { ...overrides, ...Object.fromEntries(plan.steps.map((s) => [s.path, s.target])) },
			};
			for (const step of plan.steps) {
				const bytes = await this.store.inspect(root, step.path);
				if (version(bytes) !== step.current) throw new Error("备份前文件已变化");
				if (bytes) await this.store.save(bytes);
			}
			ensureIdle();
			if (Date.now() >= plan.expiresAt) throw new Error("确认已过期，请重新预览");
			await publish(paths.pending, JSON.stringify(journal));
			try {
				for (const [index, step] of plan.steps.entries()) {
					await publish(paths.progress, JSON.stringify({ operationId, applied: index + 1 }));
					await this.replace(root, step, step.current, step.target);
				}
				for (const step of plan.steps)
					if (version(await this.store.inspect(root, step.path)) !== step.target)
						throw new Error(`恢复校验失败 ${step.path}`);
				journal.after = await this.store.scan(root, true);
				if (plan.request.scope === "workspace") {
					for (const path of new Set([...Object.keys(target), ...Object.keys(journal.after.files)])) {
						if (!isAbsolute(path) && value(target, path) !== value(journal.after.files, path))
							throw new Error(`工作区复核失败 ${path}`);
					}
				}
				await publish(paths.head, JSON.stringify(journal));
			} catch (error) {
				await this.recover(root);
				throw error;
			}
			await publish(log, JSON.stringify(journal));
			await rm(paths.pending, { force: true });
			await rm(paths.progress, { force: true });
			return result;
		} finally {
			try {
				await releaseContents?.();
			} finally {
				await release();
			}
		}
	}
}

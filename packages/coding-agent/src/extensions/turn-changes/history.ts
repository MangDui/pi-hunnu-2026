import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createTwoFilesPatch, diffLines } from "diff";
import ignore from "ignore";
import lockfile from "proper-lockfile";
import { toolTargets } from "./targets.ts";

export type Snapshot = { files: Record<string, string>; skipped: string[] };
export type Change = {
	fileId: string;
	path: string;
	kind: "added" | "modified" | "deleted";
	additions: number;
	deletions: number;
	truncated: boolean;
};
export type Review = {
	version: 1;
	sessionKey: string;
	workspaceId: string;
	taskId: string;
	endEntryId: string;
	outcome: string;
	files: Change[];
	skipped: string[];
};
export type StoredReview = Review & {
	before: Snapshot;
	after: Snapshot;
	checkpointId?: string;
	savedAt?: number;
	summary?: string;
};
const maxBytes = 10 * 1024 * 1024;
// Bound line tokenization before diff's edit and time limits take effect.
function tooManyLines(bytes: Buffer | undefined) {
	if (!bytes || bytes.length <= 250000) return false;
	let lines = 0;
	for (const byte of bytes) {
		if (byte === 10 && ++lines > 250000) return true;
	}
	return false;
}
const excluded =
	/^(?:\.git|\.hg|\.svn|node_modules|dist|build|coverage|\.cache|\.next|\.venv|__pycache__|\.artifacts|\.ssh|\.aws|\.gnupg|\.npm|\.npmrc|\.netrc|\.env(?:\..*)?|auth\.json|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:key|p12|pem|pfx|log|tsbuildinfo))$/i;
export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const safeId = /^[a-f0-9]{64}$/;

function inside(base: string, path: string) {
	const rel = relative(base, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function missing(error: unknown) {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// Do not follow symlinks, junctions, special files or ignored paths outside the project.
async function externalText(path: string): Promise<Buffer | undefined | null> {
	let exists = true;
	for (let current = path; current !== dirname(current); current = dirname(current)) {
		try {
			const info = await lstat(current);
			if (info.isSymbolicLink() || (current === path && (!info.isFile() || info.size > maxBytes))) return null;
		} catch (error) {
			if (!missing(error)) throw error;
			exists = false;
		}
	}
	for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
		const rules = join(dir, ".gitignore");
		try {
			const stat = await lstat(rules);
			if (!stat.isFile() || stat.size > maxBytes) return null;
			if (
				ignore()
					.add(await readFile(rules, "utf8"))
					.ignores(relative(dir, path).split(sep).join("/"))
			)
				return null;
		} catch (error) {
			if (!missing(error)) throw error;
		}
	}
	if (!exists) return undefined;
	if (relative(await realpath(path), path) !== "") return null;
	return readText(path);
}

async function readText(path: string) {
	const handle = await open(path, "r");
	try {
		const info = await handle.stat();
		if (!info.isFile() || info.size > maxBytes) return null;
		const bytes = await handle.readFile();
		if (bytes.length !== info.size || (await handle.stat()).mtimeMs !== info.mtimeMs)
			throw new Error("扫描期间文件变化，请重试");
		return bytes.includes(0) || !isUtf8(bytes) ? null : bytes;
	} finally {
		await handle.close();
	}
}

export async function publish(path: string, bytes: Buffer | string) {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${randomUUID()}`;
	try {
		await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

export function patchFor(path: string, before: Buffer, after: Buffer, added: boolean, deleted: boolean) {
	if (tooManyLines(before) || tooManyLines(after)) return "文件行数过多，暂无法显示差异。";
	const patch = createTwoFilesPatch(
		added ? "/dev/null" : `a/${path}`,
		deleted ? "/dev/null" : `b/${path}`,
		before.toString(),
		after.toString(),
		"",
		"",
		{ context: 3, maxEditLength: 3000, timeout: 300 },
	);
	if (!patch) return "差异过大，暂无法显示。";
	return patch.length > 64000 ? `${patch.slice(0, 64000)}\n… 差异已截断` : patch;
}

/** Writes cannot proceed while a restore or another writer owns the workspace. */
export class WorkspaceBlocked extends Error {}

/** Share the same advisory lock across CLI and p2, even with separate data directories. */
export async function workspaceLock(
	root: string,
	retries: number | { retries: number; minTimeout: number; maxTimeout: number } = 0,
) {
	const key = join(tmpdir(), `pi-workspace-${digest(root)}`);
	try {
		return await lockfile.lock(key, { realpath: false, stale: 30000, retries });
	} catch {
		throw new WorkspaceBlocked("工作区正忙，请在其他任务结束后重试");
	}
}

/** Content-addressed reply snapshots. Older reviews only contain changed files. */
export class TurnHistory {
	readonly dir: string;
	readonly sessionKey: string;
	private readonly writing = new Map<string, Promise<string>>();
	constructor(dataDir: string, sessionKey: string) {
		this.dir = resolve(dataDir, "turn-changes-v1");
		this.sessionKey = sessionKey;
	}
	private recordPath(entry: string) {
		return join(this.dir, "reviews", digest(this.sessionKey), `${digest(entry)}.json`);
	}

	async lockContents() {
		return workspaceLock(this.dir, { retries: 100, minTimeout: 50, maxTimeout: 250 });
	}

	async pruneCandidates(root: string, entries: readonly string[]) {
		const workspaceId = digest(await realpath(root));
		const candidates: string[] = [];
		for (const entry of entries) {
			const review = await this.load(entry);
			if (review?.workspaceId === workspaceId) candidates.push(entry);
		}
		return candidates;
	}

	async prune(root: string, entries: readonly string[], expected: readonly string[]) {
		const releaseWorkspace = await workspaceLock(await realpath(root));
		try {
			const releaseContents = await this.lockContents();
			try {
				const candidates = await this.pruneCandidates(root, entries);
				if (candidates.length !== expected.length || candidates.some((entry, index) => entry !== expected[index]))
					throw new Error("恢复点已变化，请重新预览");
				if (!candidates.length) return { count: 0, bytes: 0 };
				return await this.removeReviews(candidates);
			} finally {
				await releaseContents();
			}
		} finally {
			await releaseWorkspace();
		}
	}

	private async removeReviews(entries: readonly string[]) {
		const removed = new Set(entries.map((entry) => this.recordPath(entry)));
		const referenced = new Set<string>();
		const readReferences = async (dir: string, keep: (name: string) => boolean) => {
			await walkHistory(dir, async (path, name) => {
				if (removed.has(path) || !keep(name)) return;
				let raw: string;
				try {
					raw = await readFile(path, "utf8");
				} catch (error) {
					if (missing(error)) return;
					throw error;
				}
				const record: {
					before?: Snapshot;
					after?: Snapshot;
					steps?: { current: string; target: string }[];
					overrides?: Record<string, string>;
				} = JSON.parse(raw);
				for (const snapshot of [record.before, record.after]) {
					for (const hash of Object.values(snapshot?.files ?? {})) referenced.add(hash);
				}
				for (const step of record.steps ?? []) {
					referenced.add(step.current);
					referenced.add(step.target);
				}
				for (const hash of Object.values(record.overrides ?? {})) referenced.add(hash);
			});
		};
		await readReferences(join(this.dir, "reviews"), (name) => name.endsWith(".json"));
		// Completed receipts answer retries using their result and authorization alone.
		await readReferences(join(this.dir, "restore"), (name) => name === "head.json" || name === "pending.json");
		let bytes = 0;
		for (const path of removed) {
			const size = (await lstat(path)).size;
			await rm(path);
			bytes += size;
		}
		await walkHistory(join(this.dir, "blobs"), async (path, name) => {
			if (!safeId.test(name) || referenced.has(name)) return;
			const size = (await lstat(path)).size;
			await rm(path);
			bytes += size;
		});
		return { count: removed.size, bytes };
	}

	async start(cwd: string, summary = "", recover?: (root: string) => Promise<void>) {
		const root = await realpath(cwd);
		if (root === parse(root).root || root === (await realpath(homedir())))
			throw new Error("请在具体项目目录中使用改动审阅");
		const release = await workspaceLock(root);
		try {
			try {
				await recover?.(root);
			} catch (error) {
				throw new WorkspaceBlocked(`恢复中断检查失败 · ${String(error)}`, { cause: error });
			}
			const before = await this.capture(root);
			const external = new Map<string, string>();
			// Serialize preimages so parallel calls cannot replace the first version of a file.
			let queue = Promise.resolve();
			const trackTool = (name: string, input: Record<string, unknown>) => {
				queue = queue
					.then(async () => {
						for (const path of toolTargets(root, name, input)) {
							if (
								inside(root, path) ||
								inside(this.dir, path) ||
								path.split(sep).some((part) => excluded.test(part) || part.toLowerCase() === ".pi")
							)
								continue;
							if (/^[\\/]{2}/.test(path) || (process.platform === "win32" && path.slice(2).includes(":")))
								continue;
							const id = process.platform === "win32" ? path.toLowerCase() : path;
							if (external.has(id)) continue;
							const key = path.split(sep).join("/");
							if (external.size >= 256) {
								before.skipped.add(key);
								continue;
							}
							external.set(id, path);
							await this.captureExternal(before, path);
						}
					})
					.catch((error) => {
						process.emitWarning(`无法识别外部文件目标 ${String(error)}`);
					});
				return queue;
			};
			return {
				root,
				before,
				taskId: randomUUID(),
				external,
				tracked: () => queue,
				trackTool,
				release,
				summary: summary.replace(/\s+/g, " ").slice(0, 100),
			};
		} catch (error) {
			await release();
			throw error;
		}
	}

	async scan(root: string, persist = false) {
		const state = await this.capture(root);
		if (persist) {
			const buffers = [...state.content.values()];
			for (let i = 0; i < buffers.length; i += 12)
				await Promise.all(buffers.slice(i, i + 12).map((bytes) => this.save(bytes)));
		}
		return {
			files: Object.fromEntries([...state.content].map(([name, bytes]) => [name, digest(bytes)])),
			skipped: [...state.skipped].sort(),
		};
	}

	async inspect(root: string, path: string) {
		const target = resolve(root, path);
		if (
			!path ||
			path.includes("\\") ||
			path
				.split("/")
				.some(
					(part) =>
						part === ".." ||
						part === "." ||
						excluded.test(part) ||
						(isAbsolute(path) && part.toLowerCase() === ".pi"),
				) ||
			/^\.pi\/(?:agent|pi-agent|hf-sessions[^/]*|settings\.json)(?:\/|$)/i.test(path) ||
			/^[/]{2}|[\x00-\x1f]/.test(path) ||
			(process.platform === "win32" && target.slice(2).includes(":")) ||
			(!isAbsolute(path) && !inside(root, target)) ||
			inside(this.dir, target) ||
			(isAbsolute(path) ? target : relative(root, target)).split(sep).join("/") !== path
		)
			throw new Error(`不安全的文件路径 ${path}`);
		const data = await externalText(target);
		if (data === null) throw new Error(`路径已排除、类型冲突或文件不可用 ${path}`);
		return data;
	}

	async save(bytes: Buffer) {
		const id = digest(bytes);
		// Several workspace paths may share one blob, including within the same parallel batch.
		const existing = this.writing.get(id);
		if (existing) return existing;
		const writing = this.saveBlob(id, bytes);
		this.writing.set(id, writing);
		try {
			return await writing;
		} finally {
			this.writing.delete(id);
		}
	}

	private async saveBlob(id: string, bytes: Buffer) {
		const file = join(this.dir, "blobs", id);
		const matches = async () => {
			try {
				const existing = await lstat(file);
				return existing.isFile() && existing.size === bytes.length && digest(await readFile(file)) === id;
			} catch (error) {
				if (!missing(error)) throw error;
				return false;
			}
		};
		for (let attempt = 0; ; attempt++) {
			try {
				if (!(await matches())) await publish(file, bytes);
				return id;
			} catch (error) {
				// A different session may have published the blob, or Windows may still hold a handle.
				if (
					!(
						error instanceof Error &&
						"code" in error &&
						["EPERM", "EBUSY", "EACCES", "EEXIST"].includes(String(error.code))
					)
				)
					throw error;
				if (attempt >= 3) {
					if (await matches()) return id;
					throw error;
				}
				await delay(25 * 2 ** attempt);
			}
		}
	}

	async blob(id: string) {
		if (!safeId.test(id)) throw new Error("快照编号无效");
		const data = await readFile(join(this.dir, "blobs", id));
		if (digest(data) !== id) throw new Error("快照校验失败");
		return data;
	}

	private async captureExternal(
		snapshot: { content: Map<string, Buffer>; skipped: Set<string>; size: number },
		path: string,
	) {
		const key = path.split(sep).join("/");
		try {
			const bytes = await externalText(path);
			if (bytes === undefined) return;
			if (bytes === null || snapshot.size + bytes.length > 128 * 1024 * 1024 || snapshot.content.size >= 20000) {
				snapshot.skipped.add(key);
				return;
			}
			snapshot.size += bytes.length;
			snapshot.content.set(key, bytes);
		} catch {
			snapshot.skipped.add(key);
		}
	}

	private async capture(root: string, rules = new Map<string, ReturnType<typeof ignore>>(), initial = true) {
		const content = new Map<string, Buffer>();
		const skipped = new Set<string>();
		let size = 0;
		const keyOf = (path: string) => relative(root, path).split(sep).join("/");
		const walk = async (dir: string, parents: string[]): Promise<void> => {
			const entries = await readdir(dir, { withFileTypes: true });
			if (initial && entries.some((e) => e.isFile() && e.name === ".gitignore")) {
				rules.set(dir, ignore().add(await readFile(join(dir, ".gitignore"), "utf8")));
			}
			const scopes = rules.has(dir) ? [...parents, dir] : parents;
			const pending = entries.filter((e) => {
				const path = join(dir, e.name);
				if (
					excluded.test(e.name) ||
					path === this.dir ||
					/^\.pi\/(?:agent|pi-agent|hf-sessions[^/]*|settings\.json)$/.test(keyOf(path))
				)
					return false;
				if (
					scopes.some((base) =>
						rules.get(base)?.ignores(relative(base, path).split(sep).join("/") + (e.isDirectory() ? "/" : "")),
					)
				)
					return false;
				if (e.isSymbolicLink()) skipped.add(keyOf(path));
				return !e.isSymbolicLink();
			});
			for (const entry of pending) {
				const path = join(dir, entry.name);
				if (entry.isDirectory()) await walk(path, scopes);
			}
			const files = pending.filter((e) => e.isFile());
			for (let i = 0; i < files.length; i += 12) {
				await Promise.all(
					files.slice(i, i + 12).map(async (entry) => {
						const path = join(dir, entry.name);
						const key = keyOf(path);
						if ((await realpath(path)) !== path) {
							skipped.add(key);
							return;
						}
						const bytes = await readText(path);
						if (bytes === null) {
							skipped.add(key);
							return;
						}
						size += bytes.length;
						if (size > 128 * 1024 * 1024 || content.size >= 20000)
							throw new Error("项目超过快照上限（128 MiB 或 20,000 个文件），请选择子目录");
						content.set(key, bytes);
					}),
				);
			}
		};
		await walk(root, []);
		return { content, skipped, rules, size };
	}

	async finish(
		run: Awaited<ReturnType<TurnHistory["start"]>>,
		endEntryId: string | undefined,
		outcome: string,
	): Promise<Review> {
		let releaseContents: (() => Promise<void>) | undefined;
		try {
			await run.tracked();
			const after = await this.capture(run.root, run.before.rules, false);
			for (const path of run.external.values()) await this.captureExternal(after, path);
			const skipped = new Set([...run.before.skipped, ...after.skipped]);
			const files: Change[] = [];
			for (const path of [...new Set([...run.before.content.keys(), ...after.content.keys()])].sort()) {
				const old = run.before.content.get(path),
					next = after.content.get(path);
				if (skipped.has(path) || (old && next && old.equals(next))) continue;
				const lines =
					tooManyLines(old) || tooManyLines(next)
						? undefined
						: diffLines(old?.toString() ?? "", next?.toString() ?? "", { maxEditLength: 3000, timeout: 120 });
				let additions = 0,
					deletions = 0;
				for (const line of lines ?? []) {
					if (line.added) additions += line.count;
					if (line.removed) deletions += line.count;
				}
				files.push({
					fileId: digest(path),
					path,
					kind: !old ? "added" : !next ? "deleted" : "modified",
					additions,
					deletions,
					truncated: !lines,
				});
			}
			if (endEntryId === undefined)
				throw new Error(files.length ? "文件已变化，但没有可关联的持久化回复" : "没有可关联的持久化回复");
			const review: Review = {
				version: 1,
				workspaceId: digest(run.root),
				sessionKey: this.sessionKey,
				taskId: run.taskId,
				endEntryId,
				outcome,
				files,
				skipped: [...skipped].sort(),
			};
			if (!files.length) return review;
			const oldVersions = new Map<string, string>(),
				newVersions = new Map<string, string>();
			releaseContents = await this.lockContents();
			// A workspace restore needs even the files this reply left untouched.
			const all = [...after.content]
				.filter(([path]) => !skipped.has(path))
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			for (let i = 0; i < all.length; i += 12) {
				const batch = all.slice(i, i + 12);
				const ids = await Promise.all(batch.map(([, bytes]) => this.save(bytes)));
				for (const [index, [name]] of batch.entries()) newVersions.set(name, ids[index]);
			}
			for (const { path } of files) {
				const old = run.before.content.get(path);
				if (old) oldVersions.set(path, await this.save(old));
			}
			const record: StoredReview = {
				...review,
				before: { files: Object.fromEntries(oldVersions), skipped: review.skipped },
				after: { files: Object.fromEntries(newVersions), skipped: review.skipped },
				savedAt: Date.now(),
				summary: run.summary,
			};
			record.checkpointId = digest(JSON.stringify(record));
			await publish(this.recordPath(endEntryId), JSON.stringify(record));
			return review;
		} finally {
			try {
				await releaseContents?.();
			} finally {
				await run.release();
			}
		}
	}

	async load(entry: string): Promise<StoredReview | undefined> {
		try {
			const record: StoredReview = JSON.parse(await readFile(this.recordPath(entry), "utf8"));
			if (record.version !== 1 || record.sessionKey !== this.sessionKey || record.endEntryId !== entry)
				throw new Error("改动记录不匹配");
			const { checkpointId, ...body } = record;
			if (checkpointId && digest(JSON.stringify(body)) !== checkpointId) throw new Error("回复快照校验失败");
			return record;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
			throw error;
		}
	}

	async diff(entry: string, fileId: string) {
		const record = await this.load(entry);
		const file = record?.files.find((item) => item.fileId === fileId);
		if (!record || !file) throw new Error("未找到文件记录");
		const read = async (snapshot: Snapshot) => {
			if (!Object.hasOwn(snapshot.files, file.path)) return Buffer.alloc(0);
			const id = snapshot.files[file.path];
			return this.blob(id);
		};
		const [before, after] = await Promise.all([read(record.before), read(record.after)]);
		return patchFor(file.path, before, after, file.kind === "added", file.kind === "deleted");
	}
}

async function walkHistory(dir: string, visit: (path: string, name: string) => Promise<void>) {
	const entries = await readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
		if (missing(error)) return [];
		throw error;
	});
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) await walkHistory(path, visit);
		if (entry.isFile()) await visit(path, entry.name);
	}
}

// A worker-local watcher over the project plan file and the project/global skill directories.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readProjectStore, type SkillCandidate, viewForSession } from "./project-store.ts";

export type PlanWatchView = {
	plans: ReturnType<typeof viewForSession>["plans"];
	current: ReturnType<typeof viewForSession>["current"];
	skills: SkillCandidate[];
	errors: string[];
};

const POLL_MS = 400;
const MAX_SKILLS = 300;

async function readSkillFile(path: string): Promise<{ name: string; description: string } | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return undefined;
	}
	if (!text.startsWith("---")) return undefined;
	const end = text.indexOf("\n---", 3);
	if (end < 0) return undefined;
	const fields = new Map<string, string>();
	for (const line of text.slice(3, end).split(/\r?\n/)) {
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const key = line.slice(0, colon).trim();
		const value = line
			.slice(colon + 1)
			.trim()
			.replace(/^['"]|['"]$/g, "");
		fields.set(key, value);
	}
	const name = fields.get("name")?.trim();
	const description = fields.get("description")?.trim();
	return name && description ? { name, description } : undefined;
}

async function scanSkills(
	root: string,
	source: SkillCandidate["source"],
	seen: Map<string, SkillCandidate>,
): Promise<void> {
	let remaining = MAX_SKILLS - seen.size;
	const walk = async (dir: string, relative: string, depth: number): Promise<void> => {
		if (depth > 4 || remaining <= 0) return;
		let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[];
		try {
			const names = await readdir(dir, { withFileTypes: true });
			entries = names
				.filter((entry) => !entry.name.startsWith(".") && entry.name !== "node_modules")
				.sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.isFile() && entry.name === "SKILL.md") {
				const parsed = await readSkillFile(join(dir, entry.name));
				if (!parsed || seen.has(parsed.name)) continue;
				seen.set(parsed.name, {
					name: parsed.name,
					description: parsed.description,
					source,
					path: `${relative}/SKILL.md`,
				});
				remaining--;
				continue;
			}
			if (entry.isDirectory()) await walk(join(dir, entry.name), `${relative}/${entry.name}`, depth + 1);
		}
	};
	const relativeRoot = source === "project" ? ".pi/skills" : "skills";
	await walk(join(root, relativeRoot), relativeRoot, 0);
}

/** Project skills come first; a same-named user skill does not replace the project's loaded skill. */
export async function discoverSkills(root: string, dataDir: string): Promise<SkillCandidate[]> {
	const seen = new Map<string, SkillCandidate>();
	await scanSkills(root, "project", seen);
	await scanSkills(dataDir, "global", seen);
	return [...seen.values()];
}

export class PlanWatch {
	private readonly root: string;
	private readonly dataDir: string;
	private readonly sessionKey: string;
	private readonly listeners = new Set<() => void>();
	private state: PlanWatchView;
	private timer: ReturnType<typeof setInterval> | undefined;
	private closed = false;
	private refreshing: Promise<void> | undefined;

	constructor(root: string, dataDir: string, sessionKey: string) {
		this.root = root;
		this.dataDir = dataDir;
		this.sessionKey = sessionKey;
		this.state = { plans: [], current: null, skills: [], errors: [] };
	}

	value(): PlanWatchView {
		return this.state;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	start(): void {
		this.timer = setInterval(() => void this.refresh(), POLL_MS);
		this.timer.unref?.();
	}

	close(): void {
		this.closed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.listeners.clear();
	}

	/** Read the latest file and skills; emit one new value if anything the UI sees changed. */
	refresh(): Promise<void> {
		if (this.refreshing) return this.refreshing;
		this.refreshing = this.load().finally(() => {
			this.refreshing = undefined;
		});
		return this.refreshing;
	}

	private async load(): Promise<void> {
		if (this.closed) return;
		let next: PlanWatchView;
		try {
			const store = await readProjectStore(this.root);
			const viewed = viewForSession(store, this.sessionKey);
			const skills = await discoverSkills(this.root, this.dataDir);
			next = {
				plans: viewed.plans,
				current: viewed.current,
				skills,
				errors: [],
			};
		} catch (error) {
			next = { ...this.state, errors: [error instanceof Error ? error.message : String(error)] };
		}
		if (this.closed) return;
		const changed = JSON.stringify(next) !== JSON.stringify(this.state);
		this.state = next;
		if (changed) for (const listener of [...this.listeners]) listener();
	}
}

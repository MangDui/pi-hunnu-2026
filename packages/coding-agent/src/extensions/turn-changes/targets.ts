import { homedir } from "node:os";
import { resolve } from "node:path";
import { resolveToCwd } from "../../core/tools/path-utils.ts";

// Recognize literal operands only. Never evaluate shell input or expand globs.
function shellTargets(command: string, cwd: string) {
	const paths: string[] = [];
	let words: string[] = [];
	let dir = cwd;
	const consume = () => {
		const [name, ...args] = words;
		words = [];
		if (!name) return;
		const pathOf = (arg: string) => {
			if (!arg || /[$*?[\]{}<>\x60]/.test(arg)) return;
			if (arg.startsWith("~/")) return resolve(homedir(), arg.slice(2));
			if (process.platform === "win32" && /^\/[a-z]\//i.test(arg)) return resolve(`${arg[1]}:${arg.slice(2)}`);
			return resolve(dir, arg);
		};
		const add = (arg?: string) => {
			const path = arg && pathOf(arg);
			if (path) paths.push(path);
		};
		for (const [i, arg] of args.entries()) {
			if (arg === ">" || arg === ">>") add(args[i + 1]);
		}
		const op = name.toLowerCase();
		const operands = args.filter((arg) => !arg.startsWith("-"));
		if (op === "cd" || op === "set-location") {
			dir = pathOf(operands[0]) ?? cwd;
		} else if (/^(rm|unlink|touch|del|erase|remove-item|ri|tee)$/.test(op)) {
			for (const arg of operands) add(arg);
		} else if (/^(set-content|add-content|out-file|clear-content|new-item|sc|ac)$/.test(op)) {
			const idx = args.findIndex((arg) => /^-(literalpath|filepath|path)$/i.test(arg));
			add(idx < 0 ? operands[0] : args[idx + 1]);
		} else if (/^(mv|move|move-item|rename-item)$/.test(op)) {
			add(operands[0]);
			add(operands[1]);
		} else if (/^(cp|copy|copy-item)$/.test(op)) {
			add(operands.at(-1));
		}
	};
	for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|&&|\|\||[;|\n]|>>?|[^\s"';&|>]+/g)) {
		if (/^(&&|\|\||[;|\n])$/.test(match[0])) consume();
		else words.push(match[1] ?? match[2] ?? match[0]);
	}
	consume();
	return paths;
}

export function toolTargets(cwd: string, name: string, input: Record<string, unknown>): string[] {
	if ((name === "write" || name === "edit") && typeof input.path === "string") {
		return [resolveToCwd(input.path, cwd)];
	}
	if ((name === "bash" || name === "powershell") && typeof input.command === "string") {
		return shellTargets(input.command, cwd);
	}
	return [];
}

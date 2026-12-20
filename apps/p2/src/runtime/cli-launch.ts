// Starts the checkout's loopback p2 server when the CLI needs it.
import { type ChildProcess, spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

/** Waits for p2 readiness and returns the process only when this call launched it. */
export async function ensureLocalP2(base: URL): Promise<ChildProcess | undefined> {
	const status = await health(base);
	if (status === "ready") return undefined;
	const child =
		status === "absent"
			? spawn(process.execPath, ["--import", "./src/source.ts", "src/hosts/server.ts"], {
					cwd: fileURLToPath(new URL("../../", import.meta.url)),
					env: { ...process.env, PORT: base.port || "80" },
					detached: true,
					windowsHide: true,
					stdio: "ignore",
				})
			: undefined;
	let startupError: Error | undefined;
	child?.once("error", (error) => {
		startupError = error;
	});
	child?.unref();
	const deadline = Date.now() + 30_000;
	try {
		while (Date.now() < deadline) {
			if (startupError) throw startupError;
			const current = await health(base);
			if (current === "ready") return child?.exitCode === null ? child : undefined;
			// Another CLI can win the port during startup. Its listening socket may still be loading plugins.
			if (current === "absent" && child?.exitCode != null)
				throw new Error(`p2 启动失败（退出码 ${child.exitCode}）。可在 apps/p2 中运行 npm start 查看错误。`);
			await wait(250);
		}
		throw new Error(`等待 p2 启动超时：${base.origin}`);
	} catch (error) {
		child?.kill();
		throw error;
	}
}

async function health(base: URL): Promise<"ready" | "absent" | "starting"> {
	try {
		const response = await fetch(new URL("/health", base), {
			redirect: "manual",
			signal: AbortSignal.timeout(1000),
		});
		const data: unknown = response.ok ? await response.json() : undefined;
		if (data && typeof data === "object" && "ok" in data && data.ok === true && "name" in data && data.name === "p2")
			return "ready";
	} catch (error) {
		if (error instanceof Error) {
			if (error.name === "TimeoutError") return "starting";
			const cause = error.cause;
			if (cause instanceof Error && "code" in cause && cause.code === "ECONNREFUSED") return "absent";
		}
	}
	throw new Error(`无法连接到 ${base.origin} 上的 p2，请检查端口是否被占用。`);
}

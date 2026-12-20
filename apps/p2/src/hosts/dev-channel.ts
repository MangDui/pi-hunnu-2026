// A local command channel, deliberately separate from the public HTTP server/proxy.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request } from "node:http";
import { join } from "node:path";
import { type DevCommand, type DevResult, parseDevCommand } from "../runtime/dev-protocol.ts";
import { sendJson } from "../runtime/http.ts";
import { takeProcessLock } from "../runtime/process-lock.ts";

const WINDOWS_DESCRIPTOR = "dev-pipe";
const TOKEN_HEADER = "x-p2-dev-token";

function windowsEndpoint(descriptor: string) {
	if (!/^[a-f0-9]{128}$/.test(descriptor)) throw new Error("Invalid dev pipe descriptor");
	return {
		path: `\\\\.\\pipe\\p2-dev-${descriptor.slice(0, 64)}`,
		token: descriptor.slice(64),
	};
}

export async function readDevCommand(request: IncomingMessage): Promise<DevCommand> {
	let body = "";
	for await (const chunk of request) {
		body += String(chunk);
		if (Buffer.byteLength(body) > 16 * 1024) throw new Error("Dev command too large");
	}
	let value: unknown;
	try {
		value = JSON.parse(body);
	} catch {
		throw new Error("Invalid dev command JSON");
	}
	return parseDevCommand(value);
}

export async function serveDevChannel(dataDir: string, execute: (command: DevCommand) => Promise<DevResult>) {
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const directory = await realpath(dataDir);
	const unlock = await takeProcessLock(`p2:dev-control:${directory}`);
	const descriptor = process.platform === "win32" ? randomBytes(64).toString("hex") : undefined;
	const pipe = descriptor ? windowsEndpoint(descriptor) : undefined;
	const path = pipe?.path ?? join(directory, "dev.sock");
	const publishedPath = pipe ? join(directory, WINDOWS_DESCRIPTOR) : path;
	let ownsPath = false;
	const server = createServer((request, response) => {
		void (async () => {
			if (pipe) {
				// A named pipe is discoverable. Reading the data directory's descriptor proves access to this run.
				const token = request.headers[TOKEN_HEADER];
				if (
					typeof token !== "string" ||
					!/^[a-f0-9]{64}$/.test(token) ||
					!timingSafeEqual(Buffer.from(token, "hex"), Buffer.from(pipe.token, "hex"))
				) {
					sendJson(response, 403, { ok: false, message: "Dev channel authentication failed" });
					return;
				}
			}
			try {
				if (request.method !== "POST" || request.url !== "/") throw new Error("POST / required");
				const result = await execute(await readDevCommand(request));
				sendJson(response, result.ok ? 200 : 409, result);
			} catch (error) {
				sendJson(response, 400, { ok: false, message: error instanceof Error ? error.message : String(error) });
			}
		})();
	});
	server.requestTimeout = 120_000;
	try {
		if (!pipe) {
			const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				return undefined;
			});
			if (existing && !existing.isSocket()) throw new Error("Dev control path is not a Unix socket");
			await rm(path, { force: true });
		}
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, resolve);
		});
		if (descriptor) {
			const temporary = `${publishedPath}.${randomBytes(12).toString("hex")}`;
			try {
				await writeFile(temporary, descriptor, { flag: "wx", mode: 0o600 });
				await rename(temporary, publishedPath);
				ownsPath = true;
			} finally {
				await rm(temporary, { force: true });
			}
		} else {
			ownsPath = true;
			await chmod(path, 0o600);
		}
	} catch (error) {
		server.close();
		try {
			if (ownsPath) await rm(publishedPath, { force: true });
		} finally {
			await unlock();
		}
		throw error;
	}
	return async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		try {
			await rm(publishedPath, { force: true });
		} finally {
			await unlock();
		}
	};
}

export async function sendDevCommand(dataDir: string, command: DevCommand, signal?: AbortSignal): Promise<DevResult> {
	const pipe =
		process.platform === "win32"
			? windowsEndpoint(await readFile(join(dataDir, WINDOWS_DESCRIPTOR), "utf8"))
			: undefined;
	return new Promise((resolve, reject) => {
		const req = request(
			{
				socketPath: pipe?.path ?? join(dataDir, "dev.sock"),
				signal,
				path: "/",
				method: "POST",
				headers: { "Content-Type": "application/json", ...(pipe ? { [TOKEN_HEADER]: pipe.token } : {}) },
			},
			(response) => {
				let body = "";
				response.on("data", (chunk: Buffer) => {
					body += chunk.toString();
					if (Buffer.byteLength(body) > 256 * 1024) response.destroy(new Error("Dev result too large"));
				});
				response.on("error", reject);
				response.on("end", () => {
					try {
						const value: unknown = JSON.parse(body);
						if (
							!value ||
							typeof value !== "object" ||
							!("ok" in value) ||
							typeof value.ok !== "boolean" ||
							!("message" in value) ||
							typeof value.message !== "string"
						)
							throw new Error("Invalid dev result");
						resolve(value as DevResult);
					} catch (error) {
						reject(error);
					}
				});
			},
		);
		req.setTimeout(120_000, () => req.destroy(new Error("Dev command timed out")));
		req.on("error", reject);
		req.end(JSON.stringify(command));
	});
}

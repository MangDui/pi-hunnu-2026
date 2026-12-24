import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sendDevCommand, serveDevChannel } from "../../src/hosts/dev-channel.ts";

test("the local dev channel accepts commands and can reopen in the same data directory", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "p2-dev-channel-"));
	try {
		let calls = 0;
		const serve = () =>
			serveDevChannel(dataDir, async (command) => {
				calls++;
				return { ok: true, message: command.action };
			});
		const close = await serve();
		try {
			if (process.platform === "win32") {
				const descriptor = await readFile(join(dataDir, "dev-pipe"), "utf8");
				const status = await new Promise<number | undefined>((resolve, reject) => {
					const client = request(
						{ socketPath: `\\\\.\\pipe\\p2-dev-${descriptor.slice(0, 64)}`, method: "POST" },
						(response) => {
							response.resume();
							resolve(response.statusCode);
						},
					);
					client.on("error", reject);
					client.end(JSON.stringify({ action: "restart" }));
				});
				assert.equal(status, 403);
				assert.equal(calls, 0);
			}
			assert.deepEqual(await sendDevCommand(dataDir, { action: "reload" }), { ok: true, message: "reload" });
		} finally {
			await close();
		}
		const closeReplacement = await serve();
		try {
			assert.deepEqual(await sendDevCommand(dataDir, { action: "restart" }), { ok: true, message: "restart" });
			assert.equal(calls, 2);
		} finally {
			await closeReplacement();
		}
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
});

import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Chat } from "../../plugins/chat/contract.ts";
import { ensureLocalP2 } from "../../src/runtime/cli-launch.ts";
import { requestOwnerLink } from "../../src/runtime/owner-link.ts";
import { Browser, browserTests, COMPOSER, setComposer } from "./browser.ts";
import { BACKGROUND_CONTEXT, holdIn, poll, startFixture, until } from "./helpers.ts";

test("starts p2 on demand and reuses the listening server", async (t) => {
	const socket = createServer().listen(0, "127.0.0.1");
	await once(socket, "listening");
	const address = socket.address();
	assert.ok(address && typeof address === "object");
	await new Promise<void>((resolve) => socket.close(() => resolve()));
	const directory = await mkdtemp(join(tmpdir(), "p2-cli-launch-"));
	const dataDir = process.env.P2_DATA_DIR;
	const fake = process.env.P2_FAKE;
	process.env.P2_DATA_DIR = directory;
	process.env.P2_FAKE = "1";
	t.after(async () => {
		if (dataDir === undefined) delete process.env.P2_DATA_DIR;
		else process.env.P2_DATA_DIR = dataDir;
		if (fake === undefined) delete process.env.P2_FAKE;
		else process.env.P2_FAKE = fake;
		await rm(directory, { recursive: true, force: true, maxRetries: 5 });
	});
	const origin = new URL(`http://127.0.0.1:${address.port}`);
	const child = await ensureLocalP2(origin);
	assert.ok(child);
	try {
		assert.equal(await ensureLocalP2(origin), undefined);
	} finally {
		child.ref();
		const exited = once(child, "exit");
		child.kill();
		await exited;
	}
});

test("two CLI handoffs with the same title keep web updates separate", async (t) => {
	const fixture = await startFixture({ web: browserTests });
	try {
		const endpoint = new URL("/cli-handoff", `http://127.0.0.1:${fixture.server.port}`);
		const headers = { Origin: endpoint.origin, Cookie: fixture.owner.cookie, "Content-Type": "application/json" };
		const create = async () => {
			const response = await fetch(endpoint, {
				method: "POST",
				headers,
				body: JSON.stringify({ cwd: fixture.workspace, title: "Same title", messages: [] }),
			});
			assert.equal(response.status, 201);
			const { session, cursor } = await response.json();
			const updates = new URL(endpoint);
			updates.searchParams.set("session", session);
			updates.searchParams.set("after", String(cursor));
			const chat = await holdIn(fixture.browser(), Chat, { session, conversation: 1 }, "participant");
			return { session, updates, chat };
		};
		const [a, b] = await Promise.all([create(), create()]);
		assert.notEqual(a.session, b.session);
		const sendFromCli = (session: string, text: string) =>
			fetch(new URL("/cli-handoff/send", endpoint), {
				method: "POST",
				headers,
				body: JSON.stringify({ session, text, requestId: "same-cli-id" }),
			});
		const backfill = () =>
			fetch(new URL("/cli-handoff/backfill", endpoint), {
				method: "POST",
				headers,
				body: JSON.stringify({
					session: a.session,
					messages: [
						{ role: "user", timestamp: 1, content: [{ type: "text", text: "legacy-cli-question" }] },
						{ role: "assistant", timestamp: 2, content: [{ type: "text", text: "legacy-cli-answer" }] },
					],
				}),
			});
		assert.equal((await backfill()).status, 204);
		assert.equal((await backfill()).status, 204);
		const before = await until(a.chat.view, (view) => JSON.stringify(view).includes("legacy-cli-answer"));
		assert.equal(JSON.stringify(before).match(/legacy-cli-answer/g)?.length, 1);
		await Promise.all([
			sendFromCli(a.session, "json alpha-only").then((response) => assert.equal(response.status, 202)),
			b.chat.send({ text: "json beta-only", requestId: "first" }, BACKGROUND_CONTEXT),
		]);
		assert.equal((await sendFromCli(a.session, "json alpha-only")).status, 202);
		await Promise.all([
			until(a.chat.view, (view) => JSON.stringify(view).includes('"text":"alpha-only"')),
			until(b.chat.view, (view) => JSON.stringify(view).includes('"text":"beta-only"')),
		]);
		await a.chat.send({ text: "json alpha-from-web", requestId: "next-from-web" }, BACKGROUND_CONTEXT);
		await until(a.chat.view, (view) => JSON.stringify(view).includes('"text":"alpha-from-web"'));
		const sameSession = await (await fetch(a.updates, { headers })).json();
		assert.match(JSON.stringify(sameSession.rows), /alpha-only.*alpha-from-web/);
		assert.equal(sameSession.rows.filter((row: { text: string }) => row.text === "alpha-only").length, 1);
		for (const [link, own, other] of [
			[a, "alpha-only", "beta-only"],
			[b, "beta-only", "alpha-only"],
		] as const) {
			const response = await fetch(link.updates, { headers });
			assert.equal(response.status, 200);
			const rows = JSON.stringify((await response.json()).rows);
			assert.ok(rows.includes(own));
			assert.ok(!rows.includes(other));
			assert.ok(!rows.includes("legacy-cli-answer"));
		}
		await t.test("both handoffs can be opened from the same browser sidebar", { skip: !browserTests }, async () => {
			const browser = await Browser.start();
			try {
				await browser.metrics(1280, 900);
				await browser.signIn(fixture.owner);
				const on = (session: string, text: string) =>
					`location.pathname === ${JSON.stringify(`/s/${session}`)} && document.body.textContent.includes(${JSON.stringify(text)})`;
				await browser.open(`${endpoint.origin}/s/${a.session}`);
				await browser.wait(on(a.session, "alpha-only"));
				await browser.click(`.session-row[data-session="${b.session}"] .session-main`);
				await browser.wait(on(b.session, "beta-only"));
				await browser.click(`.session-row[data-session="${a.session}"] .session-main`);
				await browser.wait(on(a.session, "alpha-only"));
			} finally {
				await browser.close();
			}
		});
	} finally {
		await fixture.close();
	}
});

test("imports the CLI history and continues work in its directory", async (t) => {
	const requestDir = await mkdtemp(join(tmpdir(), "p2-cli-requests-"));
	t.after(() => rm(requestDir, { recursive: true, force: true }));
	const requestLog = join(requestDir, "requests.jsonl");
	const fixture = await startFixture({ web: browserTests, workerEnv: { P2_FAKE_REQUESTS: requestLog } });
	try {
		const origin = `http://127.0.0.1:${fixture.server.port}`;
		const post = (body: object, cookie?: string) =>
			fetch(`${origin}/cli-handoff`, {
				method: "POST",
				headers: { Origin: origin, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
				body: JSON.stringify(body),
			});
		const input = {
			cwd: fixture.workspace,
			title: "CLI task",
			messages: [
				{ role: "user", timestamp: 1, content: [{ type: "text", text: "Please prepare the workspace" }] },
				{ role: "assistant", timestamp: 2, content: [{ type: "text", text: "The workspace is ready" }] },
				{ role: "user", timestamp: 3, content: [{ type: "text", text: "What did the old tool do?" }] },
				{
					role: "assistant",
					timestamp: 4,
					content: [
						{
							type: "toolCall",
							id: "completed",
							name: "write",
							arguments: { path: "historical.txt", content: "old" },
						},
						{
							type: "toolCall",
							id: "unfinished",
							name: "write",
							arguments: { path: "never.txt", content: "unpaired" },
						},
					],
				},
				{
					role: "toolResult",
					timestamp: 5,
					toolCallId: "completed",
					toolName: "write",
					isError: false,
					content: [{ type: "text", text: "Historical tool result" }],
				},
			],
		};
		assert.equal((await post(input)).status, 403);
		assert.equal(
			(
				await fetch(`${origin}/cli-handoff`, {
					method: "HEAD",
					headers: { Origin: origin, Cookie: fixture.owner.cookie },
				})
			).status,
			204,
		);
		assert.equal((await post({ ...input, messages: [null] }, fixture.owner.cookie)).status, 400);
		const result = await post(input, fixture.owner.cookie);
		const { session, cursor, error } = await result.json();
		assert.equal(result.status, 201, error);
		const updatesUrl = `${origin}/cli-handoff?session=${session}&after=${cursor}`;
		const updates = () => fetch(updatesUrl, { headers: { Origin: origin, Cookie: fixture.owner.cookie } });
		assert.equal((await fetch(updatesUrl, { headers: { Origin: origin } })).status, 403);
		assert.deepEqual(await (await updates()).json(), { cursor, more: false, rows: [] });
		const chat = await holdIn(fixture.browser(), Chat, { session, conversation: 1 }, "participant");
		await until(chat.view, (view) => JSON.stringify(view).includes("Historical tool result"));
		const imported = JSON.stringify(chat.view.value);
		assert.match(imported, /Please prepare the workspace/);
		assert.match(imported, /The workspace is ready/);
		assert.match(imported, /historical.txt/);
		assert.doesNotMatch(imported, /never.txt/);
		await assert.rejects(access(join(fixture.workspace, "historical.txt")), { code: "ENOENT" });
		await assert.rejects(access(requestLog), { code: "ENOENT" });
		await t.test("first browser sign-in returns to the imported chat", { skip: !browserTests }, async () => {
			const browser = await Browser.start();
			try {
				const path = `/s/${session}`;
				const base = new URL(origin);
				const link = await requestOwnerLink(base, fixture.owner.cookie, base);
				link.searchParams.set("next", path);
				await browser.open(link.href);
				await browser.wait(
					`location.pathname === ${JSON.stringify(path)} && !location.hash && document.body.textContent.includes("The workspace is ready")`,
				);
				await browser.wait(`document.querySelector(${JSON.stringify(COMPOSER)})`);
				await browser.evaluate(setComposer("Continue from the CLI"));
				await browser.call("Input.dispatchKeyEvent", {
					type: "keyDown",
					key: "Enter",
					code: "Enter",
					windowsVirtualKeyCode: 13,
				});
				await until(chat.view, (view) => JSON.stringify(view).includes("Continue from the CLI"));
			} finally {
				await browser.close();
			}
		});
		await chat.send(
			{ text: 'write {"path":"continued.txt","content":"web"}', requestId: "continued" },
			BACKGROUND_CONTEXT,
		);
		const continued = join(fixture.workspace, "continued.txt");
		await poll(
			() =>
				access(continued).then(
					() => true,
					() => false,
				),
			20_000,
			"web writes in the CLI directory",
		);
		assert.equal(await readFile(continued, "utf8"), "web");
		await assert.rejects(access(join(fixture.workspace, "historical.txt")), { code: "ENOENT" });
		const [firstRequest] = (await readFile(requestLog, "utf8")).split("\n");
		assert.match(firstRequest, /The workspace is ready/);
		assert.match(firstRequest, /"role":"toolResult","content":\[\{"type":"text","text":"Historical tool result"/);
		const synced = await (await updates()).json();
		assert.ok(synced.cursor > cursor);
		assert.match(JSON.stringify(synced.rows), /continued.txt/);
		assert.doesNotMatch(JSON.stringify(synced.rows), /Historical tool result/);
	} finally {
		await fixture.close();
	}
});

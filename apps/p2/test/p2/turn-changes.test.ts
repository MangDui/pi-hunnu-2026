import assert from "node:assert/strict";
import { mkdir, readFile, realpath, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { LiveState } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { TurnChanges } from "../../plugins/turn-changes/contract.ts";
import { Browser, browserTests } from "./browser.ts";
import { holdIn, startFixture, until } from "./helpers.ts";

test("100 chat replies create no checkpoints", async () => {
	const fixture = await startFixture();
	try {
		const owner = fixture.browser();
		const cwd = join(fixture.workspace, "chat-only");
		await mkdir(cwd);
		await writeFile(join(cwd, "sample.txt"), "original");
		const { id: session } = await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd }, BACKGROUND_CONTEXT);
		const params = { session, conversation: 1 };
		const chat = await holdIn(owner, Chat, params, "participant");
		const review = await holdIn(owner, TurnChanges, params, "owner");
		let last: string | undefined;
		for (let i = 0; i < 100; i++) {
			await chat.send({ text: `chat ${i}`, requestId: `chat-${i}` }, BACKGROUND_CONTEXT);
			last = await until(review.last, (v) => !!v && v !== last, 30000);
			await until(chat.view, (v) => !!v && !(v.docs["pi.live"] as LiveState | undefined)?.run, 10000);
		}
		assert.equal((await review.listCheckpoints(BACKGROUND_CONTEXT)).length, 0);
		await chat.send({ text: 'read {"path":"sample.txt"}', requestId: "read" }, BACKGROUND_CONTEXT);
		const read = await until(review.last, (v) => !!v && v !== last, 30000);
		assert.equal((await review.list({ entry: Number(read?.split(":")[1]) }, BACKGROUND_CONTEXT)).available, false);
	} finally {
		await fixture.close();
	}
});

test("review a write on the final answer in its conversation", async () => {
	const fixture = await startFixture();
	try {
		const owner = fixture.browser();
		const cwd = join(fixture.workspace, "project");
		await mkdir(cwd);
		const outside = join(await realpath(fixture.workspace), "external.txt");
		await writeFile(outside, "previous");
		const { id: session } = await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd }, BACKGROUND_CONTEXT);
		const params = { session, conversation: 1 };
		const chat = await holdIn(owner, Chat, params, "participant");
		const review = await holdIn(owner, TurnChanges, params, "owner");
		await chat.send({ text: 'write {"path":"demo.txt","content":"hello"}', requestId: "edit" }, BACKGROUND_CONTEXT);
		const signal = await until(review.last, (value) => !!value, 30000);
		const entry = Number(signal?.split(":")[1]);
		const data = await review.list({ entry }, BACKGROUND_CONTEXT);
		assert.equal(data.available, true);
		await until(chat.view, (view) => !!view && !(view.docs["pi.live"] as LiveState | undefined)?.run, 10000);
		const checkpoints = await review.listCheckpoints(BACKGROUND_CONTEXT);
		assert.equal(checkpoints[0]?.checkpointId, data.checkpointId);
		const file = data.files.find((f) => f.path === "demo.txt");
		assert.ok(file);
		assert.equal(file.kind, "added");
		assert.match((await review.diff({ entry, fileId: file.fileId }, BACKGROUND_CONTEXT)).patch, /\+hello/);
		assert.equal((await review.list({ entry: entry + 1 }, BACKGROUND_CONTEXT)).available, false);
		await chat.send(
			{ text: `write ${JSON.stringify({ path: outside, content: "updated" })}`, requestId: "outside" },
			BACKGROUND_CONTEXT,
		);
		const next = await until(review.last, (value) => !!value && value !== signal, 30000);
		const id = Number(next?.split(":")[1]);
		const result = await review.list({ entry: id }, BACKGROUND_CONTEXT);
		assert.equal(result.files[0]?.path, outside.replaceAll("\\", "/"));
		assert.equal(result.files[0]?.kind, "modified");
		assert.match(
			(await review.diff({ entry: id, fileId: result.files[0].fileId }, BACKGROUND_CONTEXT)).patch,
			/-previous/,
		);
		const plan = await review.previewFileRollback({ entry: id, fileId: result.files[0].fileId }, BACKGROUND_CONTEXT);
		assert.ok(plan.confirmationToken);
		assert.ok(plan.steps[0].external);
		await review.executeRestore(
			{ planId: plan.planId, operationId: plan.planId, confirmationToken: plan.confirmationToken },
			BACKGROUND_CONTEXT,
		);
		assert.equal(await readFile(outside, "utf8"), "previous");
		await chat.send({ text: 'write {"path":"demo.txt","content":"later"}', requestId: "third" }, BACKGROUND_CONTEXT);
		await until(review.last, (value) => !!value && value !== next, 30000);
		const restore = await review.previewReplyRestore({ entry, scope: "since", fileIds: [] }, BACKGROUND_CONTEXT);
		assert.equal(restore.steps.length, 1);
		assert.equal(restore.steps[0].path, "demo.txt");
		await review.executeRestore(
			{ planId: restore.planId, confirmationToken: restore.confirmationToken, operationId: restore.planId },
			BACKGROUND_CONTEXT,
		);
		assert.equal(await readFile(join(cwd, "demo.txt"), "utf8"), "hello");
	} finally {
		await fixture.close();
	}
});

test("select only web-a.txt and verify the Version 3 to Version 2 restore", { skip: !browserTests }, async () => {
	const fixture = await startFixture({ web: true });
	let browser: Browser | undefined;
	try {
		const owner = fixture.browser();
		const cwd = join(fixture.workspace, "versions");
		await mkdir(cwd);
		await writeFile(join(cwd, "a.txt"), "unchanged");
		const oversized = join(cwd, "oversized.txt");
		await writeFile(oversized, "");
		await truncate(oversized, 10 * 1024 * 1024 + 1);
		const { id: session } = await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd }, BACKGROUND_CONTEXT);
		const params = { session, conversation: 1 };
		const chat = await holdIn(owner, Chat, params, "participant");
		const review = await holdIn(owner, TurnChanges, params, "owner");
		const replies: number[] = [];
		let last: string | undefined;
		const prompts = [
			'write {"path":"web-a.txt","content":"Version 1"}',
			'write {"path":"web-a.txt","content":"Version 2"}',
			"Just a chat reply",
			'write {"path":"web-a.txt","content":"Version 2"}',
			'write {"path":"web-a.txt","content":"Version 3"}',
		];
		for (const [index, text] of prompts.entries()) {
			await chat.send({ text, requestId: `version-${index}` }, BACKGROUND_CONTEXT);
			last = await until(review.last, (v) => !!v && v !== last, 30000);
			assert.ok(last);
			replies.push(Number(last.split(":")[1]));
			await until(chat.view, (v) => !!v && !(v.docs["pi.live"] as LiveState | undefined)?.run, 10000);
		}
		assert.deepEqual(
			(await review.listCheckpoints(BACKGROUND_CONTEXT)).map((record) => Number(record.entry)),
			[replies[4], replies[1], replies[0]],
		);
		browser = await Browser.start();
		const tab = browser;
		await tab.metrics(1280, 1000);
		await tab.signIn(fixture.owner);
		await tab.open(`http://127.0.0.1:${fixture.server.port}/s/${session}`);
		const second = `.assistant[data-entry="${replies[1]}"] .turn-review`;
		const click = async (selector: string) => {
			const target = `${second} ${selector}`;
			await tab.wait(`document.querySelector('${target}')`);
			await tab.evaluate(`document.querySelector('${target}').scrollIntoView({block:'center'})`);
			await tab.click(target);
		};
		await click("[data-testid=restore-history]");
		await click("[data-testid=choose-files]");
		await tab.wait(`document.querySelector('${second} .tr-options label')?.textContent.includes('web-a.txt')`);
		await click("[data-status=same] input");
		await click("[data-testid=preview-selected]");
		await tab.wait(`document.querySelector('${second} [data-testid=apply-restore]')?.disabled`);
		await tab.wait(`document.querySelector('${second} .tr-same')?.textContent.includes('a.txt')`);
		await click("[data-status=same] input");
		assert.equal(await tab.evaluate(`!!document.querySelector('${second} .tr-plan')`), false);
		await click("[data-status=different] input");
		await click("[data-testid=preview-selected]");
		await tab.wait(`document.querySelector('${second} .tr-compare')?.textContent.includes('Version 3')`);
		await tab.wait(`document.querySelector('${second} .tr-compare')?.textContent.includes('Version 2')`);
		assert.equal(await readFile(join(cwd, "web-a.txt"), "utf8"), "Version 3");
		await click("[data-testid=apply-restore]");
		await tab.wait(`document.querySelector('${second} .tr-receipt')?.textContent.includes('Version 2')`);
		assert.equal(await readFile(join(cwd, "web-a.txt"), "utf8"), "Version 2");
		assert.equal(await readFile(join(cwd, "a.txt"), "utf8"), "unchanged");
		for (const entry of replies) assert.ok(chat.view.value?.entries.some((item) => item.id === entry));
		for (const index of [2, 3]) {
			const answer = `.assistant[data-entry="${replies[index]}"]`;
			await tab.wait(`document.querySelector('${answer}')`);
			assert.equal(await tab.evaluate(`!!document.querySelector('${answer} [data-testid=turn-changes]')`), false);
		}
		assert.equal(
			await tab.evaluate("document.querySelector('.messages')?.textContent.includes('个文件未覆盖')"),
			true,
		);
		const sheet = "[data-testid=prune-checkpoints]";
		await click("[data-testid=open-prune]");
		await tab.wait(`document.querySelector('${sheet}')?.textContent.includes('永久清除这条回复之前的 1 个恢复点')`);
		await tab.evaluate("history.back()");
		await tab.wait(`!document.querySelector('${sheet}')`);
		assert.equal((await review.list({ entry: replies[0] }, BACKGROUND_CONTEXT)).available, true);
		await click("[data-testid=open-prune]");
		await tab.click(`${sheet} [data-testid=confirm-prune]`);
		await tab.wait(`document.querySelector('${sheet} output')?.textContent.includes('已清除 1 个恢复点')`);
		assert.equal((await review.list({ entry: replies[0] }, BACKGROUND_CONTEXT)).available, false);
		for (const entry of replies.slice(1)) {
			assert.equal(
				(await review.list({ entry }, BACKGROUND_CONTEXT)).available,
				[replies[1], replies[4]].includes(entry),
			);
		}
		assert.equal(await readFile(join(cwd, "web-a.txt"), "utf8"), "Version 2");

		const largeText = Buffer.alloc(10 * 1024 * 1024, "a");
		await tab.evaluate("history.back()");
		await tab.wait(`!document.querySelector('${sheet}')`);
		for (let index = 0; index < 13; index++) {
			await writeFile(join(cwd, `large-${index}.txt`), largeText);
		}
		await chat.send(
			{ text: 'write {"path":"limit.txt","content":"changed"}', requestId: "snapshot-limit" },
			BACKGROUND_CONTEXT,
		);
		await until(review.failure, (failure) => !!failure?.message.includes("128 MiB"));
		await tab.evaluate("document.querySelector('.to-bottom')?.click()");
		await tab.wait(
			"Array.from(document.querySelectorAll('.assistant .tr-status')).some(el=>el.textContent.includes('本轮未建立恢复点') && el.textContent.includes('128 MiB'))",
		);
	} finally {
		await browser?.close();
		await fixture.close();
	}
});

test("review and roll back a long diff in the side panel and phone sheet", { skip: !browserTests }, async () => {
	const fixture = await startFixture({ web: true });
	let browser: Browser | undefined;
	try {
		const owner = fixture.browser();
		const project = join(fixture.workspace, "browser-project");
		await mkdir(project);
		const { id: session } = await (await holdIn(owner, Sessions, {}, "owner")).create(
			{ cwd: project },
			BACKGROUND_CONTEXT,
		);
		const chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		browser = await Browser.start();
		await browser.metrics(1280, 900);
		await browser.signIn(fixture.owner);
		const url = `http://127.0.0.1:${fixture.server.port}/s/${session}`;
		await browser.open(url);
		await browser.wait("document.querySelector('.session-stats')");
		const contents = ["hello", ...Array.from({ length: 79 }, (_, i) => `Line ${i + 2}`), ""].join("\n");
		await chat.send(
			{ text: `write ${JSON.stringify({ path: "../demo.txt", content: contents })}`, requestId: "edit" },
			BACKGROUND_CONTEXT,
		);
		const row = "[data-testid=open-file-change]";
		const panel = "[data-testid=file-change-panel]";
		const tab = browser;
		const click = async (selector: string) => {
			await tab.wait(`document.querySelector('${selector}')`);
			await tab.evaluate(`document.querySelector('${selector}').scrollIntoView({block:"center"})`);
			await tab.click(selector);
		};
		await browser.wait(`document.querySelector('${row}')?.textContent.includes('[外部]')`);
		await browser.wait(`document.querySelector('${row}')?.textContent.includes('demo.txt')`);
		await browser.wait("document.querySelector('.tr-header .tr-stats')?.textContent === '+80−0'");
		await click(".tr-header");
		await browser.wait(`document.querySelector('${row}')?.getClientRects().length === 0`);
		await click(".tr-header");
		await browser.click(row);
		await browser.wait(`document.querySelector('#side-dock ${panel} pre')?.textContent.includes('Line 80')`);
		assert.equal(
			await browser.evaluate(`(() => {
			const body = document.querySelector('${panel} .side-panel-body');
			return body.scrollHeight > body.clientHeight;
		})()`),
			true,
		);
		assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=turn-changes] pre')"), false);
		await browser.click("[data-testid=rollback-file]");
		await browser.wait(`document.querySelector('${panel} .danger')?.textContent.includes('确认回退')`);
		await browser.click(`${panel} .inline-form button:first-child`);
		assert.equal(await readFile(join(fixture.workspace, "demo.txt"), "utf8"), contents);
		await browser.click("[data-testid=rollback-file]");
		await click(`${panel} .danger`);
		await browser.wait(`document.querySelector('${panel} output')?.textContent.includes('已恢复 1')`);
		await assert.rejects(readFile(join(fixture.workspace, "demo.txt")), { code: "ENOENT" });
		await browser.evaluate("history.back()");
		await browser.wait(`!document.querySelector('${panel}')`);
		await click("[data-testid=restore-history]");
		await click("[data-testid=restore-all]");
		await browser.wait("document.querySelector('[data-testid=restore-plan]')?.textContent.includes('无需恢复')");
		await click("[data-testid=choose-files]");
		const checkbox = "[data-testid=turn-changes] input[type=checkbox]";
		await browser.wait(`document.querySelector('${checkbox}')`);
		await click(checkbox);
		await click("[data-testid=preview-selected]");
		await browser.wait("document.querySelector('[data-testid=restore-plan]')?.textContent.includes('重建')");
		await click("[data-testid=restore-plan] summary");
		await browser.wait("document.querySelector('[data-testid=restore-plan] pre')?.textContent.includes('+hello')");
		await click("[data-testid=apply-restore]");
		await browser.wait(
			"document.querySelector('[data-testid=turn-changes] output')?.textContent.includes('已恢复 1')",
		);
		assert.equal(await readFile(join(fixture.workspace, "demo.txt"), "utf8"), contents);
		await browser.metrics(390, 844);
		await browser.open(url);
		await browser.wait(`document.querySelector('${row}')?.textContent.includes('demo.txt')`);
		await click(row);
		await browser.wait(`document.querySelector('.sheet-layer ${panel} pre')?.textContent.includes('hello')`);
		await browser.evaluate("history.back()");
		await browser.wait(`!document.querySelector('${panel}')`);
		await browser.wait("document.querySelector('[data-testid=turn-changes]')?.textContent.includes('最近恢复')");
		await click("[data-testid=open-prune]");
		await browser.wait(
			"document.querySelector('[data-testid=prune-checkpoints]')?.textContent.includes('没有可清除的更早恢复点')",
		);
		assert.equal(await browser.evaluate("!!document.querySelector('[data-testid=confirm-prune]')"), false);
		await browser.evaluate("history.back()");
		await browser.wait("!document.querySelector('[data-testid=prune-checkpoints]')");
		assert.equal(
			await browser.evaluate(
				"document.querySelector('.turn-review').scrollWidth <= document.querySelector('.turn-review').clientWidth",
			),
			true,
		);
		await click("[data-testid=restore-history]");
		await click("[data-testid=restore-all]");
		await browser.wait("document.querySelector('[data-testid=restore-plan]')?.textContent.includes('无需恢复')");
		await click("[data-testid=cancel-restore]");
	} finally {
		await browser?.close();
		await fixture.close();
	}
});

test("stopping a script preserves changes already written and releases the workspace", async () => {
	const fixture = await startFixture({ web: browserTests });
	let browser: Browser | undefined;
	try {
		const owner = fixture.browser();
		const cwd = join(fixture.workspace, "stop");
		await mkdir(cwd);
		const { id: session } = await (await holdIn(owner, Sessions, {}, "owner")).create({ cwd }, BACKGROUND_CONTEXT);
		const params = { session, conversation: 1 };
		const chat = await holdIn(owner, Chat, params, "participant");
		const review = await holdIn(owner, TurnChanges, params, "owner");
		const command =
			process.platform === "win32"
				? "Set-Content changed.txt saved -NoNewline; Write-Output ready; Start-Sleep 8"
				: "printf saved > changed.txt; printf ready; sleep 8";
		await chat.send({ text: `bash ${JSON.stringify({ command })}`, requestId: "stop" }, BACKGROUND_CONTEXT);
		await until(
			chat.view,
			(v) =>
				(v?.docs["pi.live"] as LiveState | undefined)?.tools?.some((t) => t.output?.trim() === "ready") === true,
			15000,
		);
		assert.equal(await readFile(join(cwd, "changed.txt"), "utf8"), "saved");
		await chat.stop(BACKGROUND_CONTEXT);
		const last = await until(review.last, (v) => !!v, 15000);
		const entry = Number(last?.split(":")[1]);
		const data = await review.list({ entry }, BACKGROUND_CONTEXT);
		assert.equal(data.files[0]?.path, "changed.txt");
		if (browserTests) {
			browser = await Browser.start();
			await browser.signIn(fixture.owner);
			await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${session}`);
			await browser.wait(
				"document.querySelector('[data-testid=open-file-change]')?.textContent.includes('changed.txt')",
			);
		}
		const plan = await review.previewFileRollback({ entry, fileId: data.files[0].fileId }, BACKGROUND_CONTEXT);
		assert.equal(await readFile(join(cwd, "changed.txt"), "utf8"), "saved");
		await review.executeRestore(
			{ planId: plan.planId, confirmationToken: plan.confirmationToken, operationId: plan.planId },
			BACKGROUND_CONTEXT,
		);
		await assert.rejects(readFile(join(cwd, "changed.txt")), { code: "ENOENT" });
	} finally {
		await browser?.close();
		await fixture.close();
	}
});

// Team discussion, selected model context and staged task drafts in a real browser with the fake provider.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, whenLive } from "@p2/app/v1";
import { ChatMode } from "../../plugins/chat-mode/contract.ts";
import { Discussions } from "../../plugins/chat-mode/discussion-contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Browser, browserTests, composerText, setComposer } from "./browser.ts";
import { expectChord, holdIn, startFixture, until } from "./helpers.ts";

const panel = "[data-testid=team-chat]";
const rows = `${panel} .team-chat-message`;
const rightInput = (value: string) =>
	`(()=>{const input=document.querySelector('${panel} .team-chat-compose textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}));})()`;

test("shares only chosen team messages, and stages a task without sending it", { skip: !browserTests }, async (t) => {
	const scratch = await mkdtemp(join(tmpdir(), "p2-team-chat-"));
	t.after(() => rm(scratch, { recursive: true, force: true }));
	const log = join(scratch, "requests.jsonl");
	const fixture = await startFixture({ web: true, workerEnv: { P2_FAKE_REQUESTS: log } });
	t.after(() => fixture.close());
	const owner = fixture.browser();
	const sessions = await holdIn(owner, Sessions, {}, "owner");
	const one = await sessions.create({ cwd: fixture.workspace, title: "Team A" }, BACKGROUND_CONTEXT);
	const two = await sessions.create({ cwd: fixture.workspace, title: "Team B" }, BACKGROUND_CONTEXT);
	const here = { session: one.id, conversation: 1 };
	const there = { session: two.id, conversation: 1 };
	const otherMode = await holdIn(owner, ChatMode, there, "owner");
	const other = await holdIn(owner, Discussions, there, "owner");
	await otherMode.set({ enabled: true }, BACKGROUND_CONTEXT);
	await other.createDiscussion({ id: "other-team", name: "其他讨论" }, BACKGROUND_CONTEXT);
	await other.post({ discussionId: "other-team", messageId: "other", text: "Other team only" }, BACKGROUND_CONTEXT);
	await other.post({ discussionId: "other-team", messageId: "other-2", text: "Second message" }, BACKGROUND_CONTEXT);

	const alice = fixture.as({
		kind: "guest",
		id: "alice",
		name: "Alice",
		sessions: { [one.id]: "full" },
		home: one.id,
		revision: 1,
	});
	const guest = await holdIn(alice, Discussions, here, "participant");
	const viewOnly = fixture.as({
		kind: "guest",
		id: "viewer",
		name: "Viewer",
		sessions: { [one.id]: "view" },
		home: one.id,
		revision: 1,
	});
	const reader = await holdIn(viewOnly, Discussions, here, "reader");
	const browser = await Browser.start();
	t.after(() => browser.close());
	await browser.metrics(1440, 960);
	await browser.signIn(fixture.owner);
	const origin = `http://127.0.0.1:${fixture.server.port}`;
	await browser.open(`${origin}/s/${one.id}`);
	await browser.click(".composer button.chat-mode");
	await browser.wait(`document.querySelector('${panel} .team-chat-compose textarea')`);
	const ownerTeam = await holdIn(owner, Discussions, here, "owner");
	const opened = await until(ownerTeam.snapshot, (value) => value?.discussions.length === 1);
	const discussionId = opened!.discussions[0]!.id;
	const waiting = await holdIn(alice, Discussions, here, "participant");
	assert.equal(waiting.variant, "participant");
	await browser.evaluate(rightInput("Steps to reproduce"));
	await browser.click(`${panel} button[type=submit]`);
	await browser.wait(`document.querySelector('${rows}[data-own=true]')?.textContent.includes('Steps to reproduce')`);
	await guest.post({ discussionId, messageId: "alice-1", text: "Private side note" }, BACKGROUND_CONTEXT);
	await guest.post({ discussionId, messageId: "alice-2", text: "Guest reproduction detail" }, BACKGROUND_CONTEXT);
	await browser.wait(
		`[...document.querySelectorAll('${rows}')].some(e=>e.textContent.includes('Alice') && e.textContent.includes('Private side note'))`,
	);
	const seen = await until(reader.snapshot, (value) => value?.discussions[0]?.messages.length === 3);
	const detail = seen?.discussions[0]?.messages.find((message) => message.text === "Guest reproduction detail");
	assert.ok(detail);
	assert.equal(existsSync(log), false, "ordinary discussion does not call the model");
	const otherTeam = alice.hold(Discussions, there, BACKGROUND_CONTEXT);
	await expectChord(whenLive(otherTeam), "forbidden");
	otherTeam.release();
	await expectChord(
		guest.ask(
			{ discussionId, questionId: "invalid-entry", text: "Should fail", selected: ["missing-message"] },
			BACKGROUND_CONTEXT,
		),
		"invalid",
	);

	await browser.evaluate(rightInput("@pi What should we check?"));
	await browser.wait(`document.querySelector('${rows}[data-own=true] .team-chat-select')`);
	await browser.evaluate(
		`document.querySelector('${rows}[data-own=true] .team-chat-select').scrollIntoView({block:'center'})`,
	);
	await browser.click(`${rows}[data-own=true] .team-chat-select`);
	await browser.evaluate(
		`document.querySelector('${rows}[data-message="alice-2"] .team-chat-select').scrollIntoView({block:'center'})`,
	);
	await browser.click(`${rows}[data-message="alice-2"] .team-chat-select`);
	await browser.click(`${panel} button[type=submit]`);
	await browser.wait(
		`document.querySelector('${rows}[data-kind=answer]')?.textContent.includes('Echo: What should we check?')`,
	);
	const advisory = (await readFile(log, "utf8")).trim().split("\n");
	assert.equal(advisory.length, 1);
	assert.match(advisory[0]!, /Steps to reproduce/);
	assert.match(advisory[0]!, /Guest reproduction detail/);
	assert.match(advisory[0]!, /What should we check/);
	assert.doesNotMatch(advisory[0]!, /Private side note|Other team only/);
	assert.equal(await browser.evaluate("document.querySelectorAll('.messages .assistant').length"), 0);

	await browser.evaluate(setComposer("Existing task draft"));
	await browser.click("[data-testid=team-select]");
	await browser.evaluate(
		`document.querySelector('${rows}[data-own=true][data-kind=person] .team-chat-select').scrollIntoView({block:'center'})`,
	);
	await browser.click(`${rows}[data-own=true][data-kind=person] .team-chat-select`);
	await browser.click("[data-testid=team-stage]");
	await browser.wait(`${composerText}.includes('Steps to reproduce')`);
	const staged = await browser.evaluate<string>(composerText);
	assert.match(staged, /Existing task draft/);
	assert.doesNotMatch(staged, /Private side note|Other team only/);
	assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1, "staging does not call the model");

	await browser.open(`${origin}/s/${two.id}`);
	await browser.wait(`document.querySelector('.composer .draft-editor')`);
	assert.equal(await browser.evaluate<string>(composerText), "");
	await browser.open(`${origin}/s/${one.id}`);
	await browser.wait(`document.querySelector('.composer .draft-editor')`);
	await browser.wait(`${composerText}.includes('Steps to reproduce')`);
	await browser.click(".composer button[aria-label=Send]");
	await browser.wait(`document.querySelector('.messages .assistant')?.textContent.includes('Steps to reproduce')`);
	const requests = (await readFile(log, "utf8")).trim().split("\n");
	assert.equal(requests.length, 2);
	assert.match(requests[1]!, /Existing task draft/);
	assert.doesNotMatch(requests[1]!, /Private side note|Other team only|What should we check/);
	await browser.click(".composer button.chat-mode");
	await browser.wait(`!document.querySelector('${panel}')`);
	await browser.click(".composer button.chat-mode");
	await browser.wait(`document.querySelector('${panel}')?.textContent.includes('Guest reproduction detail')`);

	await browser.metrics(390, 844);
	await browser.open(`${origin}/s/${two.id}`);
	await browser.click(".composer button.on[aria-pressed=false]");
	await browser.wait(`document.querySelector('${rows}')?.textContent.includes('Other team only')`);
	assert.equal(
		await browser.evaluate(`document.querySelector('${panel}').textContent.includes('Steps to reproduce')`),
		false,
	);
});

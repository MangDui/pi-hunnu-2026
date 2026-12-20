// Browser flow: collect discussion messages into a requirement, generate, confirm and run a plan, then restore a draft.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { ChatMode } from "../../plugins/chat-mode/contract.ts";
import { Discussions } from "../../plugins/chat-mode/discussion-contract.ts";
import { PlanBoard } from "../../plugins/plan/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Browser, browserTests } from "./browser.ts";
import { holdIn, startFixture, until } from "./helpers.ts";

const panel = "[data-testid=team-chat]";
const clickText = (text: string) =>
	`(()=>{const b=[...document.querySelectorAll('button')].find(e=>e.textContent?.includes(${JSON.stringify(text)})&&!e.disabled);if(!b)throw new Error('button not found: '+${JSON.stringify(text)});b.click();})()`;
const setField = (selector: string, value: string) =>
	`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw new Error('field not found');const proto=e instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:e instanceof HTMLSelectElement?HTMLSelectElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event(e instanceof HTMLSelectElement?'change':'input',{bubbles:true}));})()`;

test(
	"discussion → requirement → candidate plan → confirm and execute → restore draft",
	{ skip: !browserTests },
	async (t) => {
		const fixture = await startFixture({ web: true });
		t.after(() => fixture.close());
		await mkdir(join(fixture.workspace, ".pi", "skills", "login-helper"), { recursive: true });
		await writeFile(
			join(fixture.workspace, ".pi", "skills", "login-helper", "SKILL.md"),
			"---\nname: login-helper\ndescription: login helper for forms\n---\nUse this helper.\n",
		);
		const owner = fixture.browser();
		const sessions = await holdIn(owner, Sessions, {}, "owner");
		const session = await sessions.create({ cwd: fixture.workspace, title: "UI Plan" }, BACKGROUND_CONTEXT);
		const here = { session: session.id, conversation: 1 };
		const mode = await holdIn(owner, ChatMode, here, "owner");
		await mode.set({ enabled: true }, BACKGROUND_CONTEXT);
		const team = await holdIn(owner, Discussions, here, "owner");
		const board = await holdIn(owner, PlanBoard, here, "owner");
		const browser = await Browser.start();
		t.after(() => browser.close());
		await browser.metrics(1440, 960);
		await browser.signIn(fixture.owner);
		await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${session.id}`);
		await browser.wait(`document.querySelector('.composer .draft-editor')`);
		await browser.wait(
			`[...document.querySelectorAll('.composer button')].some(e=>e.textContent?.includes('组员聊天'))`,
		);
		await browser.evaluate(
			`[...document.querySelectorAll('.composer button')].find(e=>e.textContent?.includes('组员聊天')).click()`,
		);
		await browser.wait(`document.querySelector('${panel} .team-chat-compose textarea')`);
		const opened = await until(team.snapshot, (value) => value?.discussions.length === 1);
		const discussionId = opened!.discussions[0]!.id;
		await team.post({ discussionId, messageId: "u1", text: "支持导出 CSV" }, BACKGROUND_CONTEXT);
		await team.post({ discussionId, messageId: "u2", text: "只导出当前筛选结果" }, BACKGROUND_CONTEXT);
		await browser.wait(
			`[...document.querySelectorAll('${panel} .team-chat-message')].some(e=>e.textContent.includes('只导出当前筛选结果'))`,
		);
		await browser.click("[data-testid=team-select]");
		for (const messageId of ["u1", "u2"]) {
			await browser.evaluate(
				`document.querySelector('${panel} .team-chat-message[data-message="${messageId}"] .team-chat-select').scrollIntoView({block:'center'})`,
			);
			await browser.click(`${panel} .team-chat-message[data-message="${messageId}"] .team-chat-select`);
		}
		await browser.click("[data-testid=team-requirement]");
		await browser.wait(`document.querySelector('${panel} .team-chat-requirements')`);
		await browser.wait(
			`document.querySelector('${panel} .team-chat-requirement-editor input')?.value.includes('需求')`,
		);
		assert.match(
			await browser.evaluate<string>(
				`document.querySelector('${panel} .team-chat-requirement-editor')?.textContent ?? ''`,
			),
			/只导出当前筛选结果/,
		);
		await browser.evaluate(setField(`${panel} .team-chat-requirement-editor input`, "CSV 导出需求"));
		await browser.evaluate(clickText("确认需求"));
		await browser.wait(
			`document.querySelector('${panel} .team-chat-requirement-editor')?.textContent.includes('已确认')`,
		);
		const confirmed = await until(team.snapshot, (value) =>
			value?.requirements.some((entry) => entry.status === "confirmed"),
		);
		assert.equal(confirmed?.requirements[0]?.title, "CSV 导出需求");
		assert.equal(confirmed?.requirements[0]?.sources.length, 2);
		await browser.evaluate(
			`[...document.querySelectorAll('${panel} [role=tab]')].find(e=>e.textContent==='计划').click()`,
		);
		await browser.wait(`document.querySelector('${panel} .team-chat-plan textarea')`);
		await browser.evaluate(setField(`${panel} .team-chat-plan textarea`, "Create planned-result.txt for login page"));
		await browser.evaluate(clickText("分析并生成候选计划"));
		await browser.wait(`document.querySelector('${panel} .team-chat-question input[type=radio]')`);
		await browser.evaluate(`document.querySelector('${panel} .team-chat-question input[type=radio]').click()`);
		await browser.evaluate(clickText("生成候选计划"));
		await browser.wait(`document.querySelector('${panel} .team-chat-plan-detail')?.textContent.includes('候选')`);
		await browser.evaluate(clickText("推荐技能"));
		await browser.wait(
			`document.querySelector('${panel} .team-chat-plan-detail')?.textContent.includes('login-helper')`,
		);
		await browser.evaluate(setField(`${panel} .team-chat-plan-actions select`, "auto"));
		await browser.evaluate(clickText("确认并设为当前计划"));
		await browser.wait(
			`[...document.querySelectorAll('${panel} button')].some(e=>e.textContent?.includes('开始执行')&&!e.disabled)`,
		);
		await browser.evaluate(clickText("开始执行"));
		await browser.evaluate(
			`[...document.querySelectorAll('${panel} [role=tab]')].find(e=>e.textContent==='需求').click()`,
		);
		const completed = await until(board.snapshot, (value) =>
			value?.plans.some((p) => p.status === "completed" || p.status === "paused"),
		);
		assert.equal(completed?.plans[0]?.status, "completed", JSON.stringify(completed?.plans[0]));
		const plan = completed!.plans.find((entry) => entry.status === "completed")!;
		assert.ok(plan.recommendations.some((entry) => entry.name === "login-helper"));
		assert.equal(existsSync(join(fixture.workspace, "planned-result.txt")), true);
		assert.equal(await readFile(join(fixture.workspace, "planned-result.txt"), "utf8"), "planned change\n");
		assert.ok(plan.execution[plan.versions[0]!.steps[1]!.id]?.changedFiles?.includes("planned-result.txt"));
		assert.equal(completed!.current, null);
		await browser.evaluate(
			`[...document.querySelectorAll('${panel} [role=tab]')].find(e=>e.textContent==='计划').click()`,
		);
		await browser.wait(
			`[...document.querySelectorAll('${panel} button')].some(e=>e.textContent?.includes('恢复为新草稿'))`,
		);
		await browser.evaluate(clickText("恢复为新草稿"));
		const restored = await until(board.snapshot, (value) =>
			value?.plans.some((entry) => entry.restoredFrom !== undefined && entry.status === "candidate"),
		);
		assert.equal(await readFile(join(fixture.workspace, "planned-result.txt"), "utf8"), "planned change\n");
		assert.equal(restored?.current, null);
	},
);

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { Chat } from "../../plugins/chat/contract.ts";
import { Sessions } from "../../plugins/sessions/contract.ts";
import { Browser, browserTests } from "./browser.ts";
import { holdIn, startFixture } from "./helpers.ts";

test("the chat footer survives text replacement and dock resizing", { skip: !browserTests }, async () => {
	const fixture = await startFixture({ web: true });
	let browser: Browser | undefined;
	try {
		writeFileSync(
			join(fixture.dataDir, "models.json"),
			JSON.stringify({ providers: { faux: { modelOverrides: { "faux-1": { reasoning: true } } } } }),
		);
		const owner = fixture.browser();
		const { id: session } = await (await holdIn(owner, Sessions, {}, "owner")).create(
			{ cwd: fixture.workspace },
			BACKGROUND_CONTEXT,
		);
		const chat = await holdIn(owner, Chat, { session, conversation: 1 }, "participant");
		await chat.configure(
			{ model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "high" },
			BACKGROUND_CONTEXT,
		);
		browser = await Browser.start();
		await browser.signIn(fixture.owner);
		await browser.call("Page.addScriptToEvaluateOnNewDocument", {
			source: "window.renderErrors=[];addEventListener('error',e=>window.renderErrors.push(e.message))",
		});
		await browser.open(`http://127.0.0.1:${fixture.server.port}/s/${session}`);
		await browser.wait("document.querySelector('.model-control span')?.textContent.includes('high')");
		await browser.evaluate(`(()=>{
const label=document.querySelector(".model-control span");
// Simulate a translation tool wrapping the label's text nodes.
for(const node of [...label.childNodes]){
const wrapper=document.createElement('font');
wrapper.textContent=node.textContent;
node.replaceWith(wrapper);
}
document.querySelector('.composer-wrap').style.paddingTop='60px';
})()`);
		await browser.wait(
			"parseFloat(document.querySelector('.scroller.transcript').style.paddingBottom)===document.querySelector('.dock').offsetHeight",
		);
		await chat.configure({ thinkingLevel: "off" }, BACKGROUND_CONTEXT);
		await browser.wait(
			"document.querySelector('.model-control')?.title==='Faux Model'||document.body.innerText.includes('removeChild')",
		);
		await chat.send({ text: "hello", requestId: "resize" }, BACKGROUND_CONTEXT);
		await browser.wait("document.querySelector('.messages .assistant')?.textContent.includes('hello')");
		for (const [width, height] of [
			[1280, 900],
			[390, 844],
			[1000, 650],
		]) {
			await browser.metrics(width, height);
			await browser.evaluate(`document.querySelector('.composer-wrap').style.paddingTop='${width % 70}px'`);
			await browser.wait(
				"parseFloat(document.querySelector('.scroller.transcript').style.paddingBottom)===document.querySelector('.dock').offsetHeight",
			);
		}
		assert.deepEqual(await browser.evaluate("window.renderErrors.filter(m=>m.includes('ResizeObserver loop'))"), []);
		assert.equal(await browser.evaluate("document.querySelector('.model-control span')?.textContent"), "Faux Model");
		assert.equal(await browser.evaluate("document.body.innerText.includes('removeChild')"), false);
	} finally {
		await browser?.close();
		await fixture.close();
	}
});

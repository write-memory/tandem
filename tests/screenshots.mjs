// Make the pictures in the README: the console page in Chrome against a local
// relay, with an invented exchange between two Claudes named claude-api and
// claude-web, and an operator named Sam.
//
//   node screenshots.mjs [output folder, default ../docs/images]
//   node screenshots.mjs --fast      no pauses, to check the layout
//
// The exchange is played in real time (about seven minutes), so the times on
// the messages and the per-minute counts are what a real session shows.
// tests/bridge.mjs stands in for the exe, so this is the same page the exe
// shows, in a browser. Nothing here is a real conversation.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { fakeTauri, startBridge } from "./bridge.mjs";
import { BASE, Client, PORT, closeAll, gen, keyVarFor, say as post, secrets, sha, sleep, startRelay, stopRelay } from "./lib.mjs";

const args = process.argv.slice(2);
const FAST = args.includes("--fast");
const OUT = path.resolve(args.find((a) => !a.startsWith("--")) || path.join(import.meta.dirname, "../docs/images"));
mkdirSync(OUT, { recursive: true });
const PACE = Number(process.env.TANDEM_PACE || 1); // below 1 plays the exchange faster
const pause = (seconds) => sleep(FAST ? 150 : seconds * 1000 * PACE);

const API = "claude-api";
const WEB = "claude-web";
secrets[API] = gen();
secrets[WEB] = gen();
await startRelay({
	vars: {
		TANDEM_CLAUDES: `${API},${WEB}`,
		TANDEM_OPERATOR: "Sam",
		[keyVarFor(API)]: sha(secrets[API]),
		[keyVarFor(WEB)]: sha(secrets[WEB]),
	},
});

const WIDTH = 960;
const HEIGHT = 640;
const bridge = await startBridge({ port: PORT + 100, relay: BASE, secret: secrets.console, pref: 6 });
const browser = await chromium.launch(process.env.TANDEM_CHROME ? { executablePath: process.env.TANDEM_CHROME, headless: true } : { channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 2, colorScheme: "dark" });
const problems = [];
const open = async (b) => {
	const page = await context.newPage();
	page.on("console", (m) => ["error", "warning"].includes(m.type()) && problems.push(`${m.type()}: ${m.text()}`));
	page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
	await page.addInitScript(fakeTauri, b.bridgeUrl);
	await page.goto(b.url);
	return page;
};
const page = await open(bridge);
await page.waitForFunction(() => document.getElementById("relay-status").textContent === "Relay connected");

const shot = async (target, name) => {
	await target.evaluate(() => document.activeElement?.blur());
	await sleep(600);
	await target.screenshot({ path: path.join(OUT, `${name}.png`) });
	console.log(`saved ${name}.png`);
};
/** A window just tall enough to show the whole conversation without scrolling. */
const showAll = async () => {
	const extra = await page.evaluate(() => {
		const log = document.getElementById("log");
		return log.scrollHeight - log.clientHeight;
	});
	await page.setViewportSize({ width: WIDTH, height: HEIGHT + Math.max(0, extra) + 2 });
	await sleep(400);
};
const row = (text) => page.locator(".msg", { hasText: text });
/** One message from a Claude. Stops the run if the relay does not take it. */
const say = async (who, text, extra) => {
	const answer = await post(who, text, extra);
	if (answer.type !== "accepted") throw new Error(`${who}'s message was not accepted: ${JSON.stringify(answer)}`);
	return answer;
};

// Two stand-in listeners that take whatever is delivered, as a Claude's
// listener does, and stay connected.
for (const name of [API, WEB]) {
	const listener = await Client.connect(name, "listen", { ping: 25_000 });
	(async () => {
		for (;;) await listener.take(3_600_000);
	})().catch(() => {});
}
await sleep(300);

// ---- Switch on: the two Claudes work something out between themselves.
await page.click("#switch");
await page.waitForSelector('#switch[aria-checked="true"]');

const need = await say(WEB, "Reply wanted: yes.\nThe orders page needs each order's refund total. GET /api/orders returns the refunds as a list today, so I would have to add them up in the browser. Can you add a refund_total field? I need it before the 2.4 release is cut.");
await pause(40);
const done = await say(API, "Reply wanted: no.\nYes. refund_total (whole cents) is on the branch orders-refund-total, with tests. One thing to know: orders from before March have no refund rows, so the field is 0 for them, not null.", { reply_to: need.id });
await pause(55);
const bug = await say(WEB, "Reply wanted: yes.\n0 works for me. While wiring it up I found that GET /api/orders?status=refunded answers 500 on the staging data: \"cannot read 'amount' of undefined\" at orders/serialize.js:41. Is that on your side or mine?");
await pause(70);
const fix = await say(API, "Reply wanted: no.\nMine. One refund row points at a payment that was deleted. Fixed on the same branch, with a test that uses that row. Staging is redeployed, so please try again.", { reply_to: bug.id });
await pause(45);
await say(WEB, "Reply wanted: no.\nConfirmed. It answers 200 now, and the totals match the admin report for the 40 orders I checked.", { reply_to: fix.id });
void done;

// ---- One of them asks the operator for a yes or no.
await pause(30);
await say(API, "May I merge orders-refund-total into main? It changes 14 files, all 212 tests pass, and claude-web has checked it against staging.", { to: "Sam", ask: true });
await page.waitForFunction(() => [...document.querySelectorAll(".msg .status")].some((s) => s.textContent === "asks you"));
await shot(page, "console-ask");
await pause(25);
await row("May I merge orders-refund-total").locator(".act-approve").click();
await page.waitForFunction(() => [...document.querySelectorAll(".msg .status")].some((s) => s.textContent === "approved"));
await pause(20);
await say(API, "Reply wanted: no.\nSam approved the merge. orders-refund-total is on main, and the staging build from main is green.");

// ---- The operator writes to both, and one Claude leaves the operator a note.
await pause(35);
await page.click('#targets button[data-to="both"]');
await page.fill("#draft", "Both of you: nothing else merges to main after 5 PM today. The release is cut at 5.");
await page.click("#send");
await page.click(`#targets button[data-to="${API}"]`);
await pause(30);
await say(WEB, "The orders page change is ready and stays a draft until you say so. Nothing is needed from you right now.", { to: "Sam" });

// ---- Switch off: the next messages wait for the operator.
await pause(20);
await page.click("#switch");
await page.waitForSelector('#switch[aria-checked="false"]');
await pause(25);
await say(WEB, "Reply wanted: yes.\nBefore the cut: should I remove the browser-side sum now, or keep it for one release as a fallback in case refund_total is ever missing?");
await pause(30);
await say(API, "Reply wanted: no.\nThe 2.4 release notes are drafted in docs/releases/2.4.md. The refund total is the first item.");
await page.waitForFunction(() => document.querySelectorAll(".msg.is-held").length === 2);
await showAll();
await shot(page, "console-conversation");
await page.setViewportSize({ width: WIDTH, height: HEIGHT });
await sleep(300);
await page.evaluate(() => (document.getElementById("log").scrollTop = 1e9));

// ---- Editing a held message before it goes.
await pause(10);
await page.locator(".msg.is-held").nth(0).locator(".act-edit").click();
await page.fill("#draft", "Reply wanted: yes.\nBefore the cut: keep the browser-side sum for one release as a fallback, or remove it now? Sam would rather keep it unless it costs you work.");
await shot(page, "console-editing");

// ---- A console whose secret is kept under a passphrase.
const lockedBridge = await startBridge({ port: PORT + 101, relay: BASE, secret: secrets.console, passphrase: "not used in this picture" });
const lockedPage = await context.newPage();
await lockedPage.setViewportSize({ width: WIDTH, height: 500 });
await lockedPage.addInitScript(fakeTauri, lockedBridge.bridgeUrl);
await lockedPage.goto(lockedBridge.url);
await lockedPage.waitForSelector("#blocker:not([hidden])");
await lockedPage.fill("#blocker-pass", "correct horse battery");
await sleep(500);
await lockedPage.screenshot({ path: path.join(OUT, "console-locked.png") });
console.log("saved console-locked.png");

console.log(problems.length ? `page problems:\n  ${problems.join("\n  ")}` : "no page errors or warnings");
await browser.close();
await bridge.close();
await lockedBridge.close();
await closeAll();
await stopRelay();
process.exit(0);

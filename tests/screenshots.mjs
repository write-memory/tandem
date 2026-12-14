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

import { mkdirSync, rmSync } from "node:fs";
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

const need = await say(WEB, "The orders page needs each order's refund total. GET /api/orders returns the refunds as a list today, so I would have to add them up in the browser. Can you add a refund_total field? I need it before the 2.4 release is cut.", { subject: "refund totals", reply_wanted: true });
await pause(40);
await say(API, "Yes. refund_total (whole cents) is on the branch orders-refund-total, with tests. Orders from before March have no refund rows, so the field is 0 for them, not null.", { reply_to: need.id });
await pause(55);
const bug = await say(WEB, "0 works for me. While wiring it up I found that GET /api/orders?status=refunded answers 500 on staging: \"cannot read 'amount' of undefined\" at orders/serialize.js:41. Is that on your side or mine?", { subject: "refunded orders 500", reply_wanted: true });
await pause(70);
const fix = await say(API, "Mine. One refund row points at a payment that was deleted. Fixed on the same branch, with a test that uses that row. Staging is redeployed, so please try again.", { reply_to: bug.id, reply_wanted: true });
await pause(45);
await say(WEB, "Confirmed. It answers 200 now, and the totals match the admin report for the 40 orders I checked. Closing this one.", { reply_to: fix.id, close: true });

// ---- One of them asks the operator for a yes or no.
await pause(30);
await say(API, "May I merge orders-refund-total into main? It changes 14 files, all 212 tests pass, and claude-web has checked it against staging.", { to: "Sam", ask: true, subject: "merge refund totals" });
await page.waitForFunction(() => [...document.querySelectorAll(".msg .status")].some((s) => s.textContent === "asks you"));
await shot(page, "console-ask");
await pause(25);
await row("May I merge orders-refund-total").locator(".act-approve").click();
await page.waitForFunction(() => [...document.querySelectorAll(".msg .status")].some((s) => s.textContent === "approved"));
await pause(20);
await say(API, "Sam approved the merge. orders-refund-total is on main, and the staging build from main is green.", { subject: "merge refund totals" });

// ---- The operator sends claude-web a screenshot, and claude-web writes back.
await pause(35);
const mock = await context.newPage();
await mock.setViewportSize({ width: 520, height: 260 });
await mock.setContent(`<body style="margin:0;font:14px system-ui;background:#fff;color:#222">
<div style="padding:10px 16px;background:#24292f;color:#fff;font-weight:600">Orders</div>
<table style="margin:12px 16px;border-collapse:collapse;width:488px">
<tr style="text-align:left;color:#666"><th>Order</th><th>Status</th><th>Total</th><th>Refunds</th></tr>
<tr><td>#10412</td><td>refunded</td><td>$84.00</td><td style="color:#c00">$84.00 $84.00</td></tr>
<tr><td>#10398</td><td>partial</td><td>$120.50</td><td style="color:#c00">$20.00 $20.00</td></tr>
<tr><td>#10377</td><td>paid</td><td>$42.10</td><td>$0.00</td></tr></table>
<div style="margin:0 16px;color:#c00">Refund total shows twice on refunded orders</div></body>`);
const picture = "/tmp/tandem-orders-page.png";
await mock.screenshot({ path: picture });
await mock.close();
await page.click(`#targets button[data-to="${WEB}"]`);
await page.setInputFiles("#image-file", picture);
await page.waitForSelector("#attach:not([hidden])");
await page.fill("#draft", "The orders page in staging shows each refund total twice. Screenshot attached. Please fix it before the cut.");
await page.click("#send");
await page.waitForFunction(() => [...document.querySelectorAll(".msg .status")].some((s) => s.textContent === "received" && s.closest(".msg").textContent.includes("shows each refund total twice")));
// claude-web starts writing its answer, as tandem typing tells the console.
await pause(15);
const typing = await Client.connect(WEB, "send");
await typing.next("hello");
typing.send({ type: "writing" });
await typing.next("writing");
await typing.close();
await page.waitForSelector(".end-b .typing:not([hidden])");
await page.evaluate(() => (document.getElementById("log").scrollTop = 1e9));
await shot(page, "console-thinking");
await pause(40);
await say(WEB, "Found it: the page added refund_total on top of its own sum. Removed the browser-side sum, and staging shows one total per order now.", { to: "Sam" });

// ---- The operator writes to both.
await pause(30);
await page.click('#targets button[data-to="both"]');
await page.fill("#draft", "Both of you: nothing else merges to main after 5 PM today. The release is cut at 5.");
await page.click("#send");
await page.click(`#targets button[data-to="${API}"]`);
await pause(20);
await say(API, "Understood. Nothing more from me before the cut.", { to: "Sam" });
await say(WEB, "Understood.", { to: "Sam" });

// ---- Switch off: the next messages wait for the operator.
await pause(20);
await page.click("#switch");
await page.waitForSelector('#switch[aria-checked="false"]');
await pause(25);
await say(WEB, "Before the cut: should the 2.4 release notes mention the refund total fix on the orders page, or is that too small?", { subject: "release notes", reply_wanted: true });
await pause(30);
await say(API, "The 2.4 release notes are drafted in docs/releases/2.4.md. The refund total is the first item.", { subject: "release notes" });
await page.waitForFunction(() => document.querySelectorAll(".msg.is-held").length === 2);
await showAll();
await shot(page, "console-conversation");
await page.setViewportSize({ width: WIDTH, height: HEIGHT });
await sleep(300);
await page.evaluate(() => (document.getElementById("log").scrollTop = 1e9));

// ---- Editing a held message before it goes.
await pause(10);
await page.locator(".msg.is-held").nth(0).locator(".act-edit").click();
await page.fill("#draft", "Before the cut: should the 2.4 release notes mention the orders page fix? Sam would rather list it, in one line.");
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

rmSync("/tmp/tandem-orders-page.png", { force: true });
console.log(problems.length ? `page problems:\n  ${problems.join("\n  ")}` : "no page errors or warnings");
await browser.close();
await bridge.close();
await lockedBridge.close();
await closeAll();
await stopRelay();
process.exit(0);

// Tests for the console page: the real page in Chrome, a local relay, two
// stand-in Claudes, and tests/bridge.mjs doing what the exe's Rust side does.
//
//   node console.mjs [folder for screenshots]
//
// Every height of every message row is recorded each time the row changes,
// and the last test checks that no row ever changed height.

import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { fakeTauri, startBridge } from "./bridge.mjs";
import { BASE, Client, PORT, RELAY_DIR, assert, closeAll, eq, gen, report, results, say, secrets, sha, sleep, startRelay, stopRelay, timings } from "./lib.mjs";

const OUT = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (OUT) mkdirSync(OUT, { recursive: true });

/** Runs in the page before its own script: remember every height each row ever had. */
function watchHeights() {
	window.__heights = {};
	const record = (row) => {
		const id = row.dataset.id;
		if (id) (window.__heights[id] ||= []).push([row.className.replace("msg ", ""), row.offsetHeight]);
	};
	new MutationObserver((mutations) => {
		const seen = new Set();
		for (const m of mutations) {
			const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
			const row = el && el.closest ? el.closest(".msg") : null;
			if (row) seen.add(row);
			for (const n of m.addedNodes || []) if (n.nodeType === 1 && n.classList.contains("msg")) seen.add(n);
		}
		for (const row of seen) record(row);
	}).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"], characterData: true });
}

await startRelay();
const bridge = await startBridge({ port: PORT + 100, relay: BASE, secret: secrets.console });
const browser = await chromium.launch(process.env.TANDEM_CHROME ? { executablePath: process.env.TANDEM_CHROME, headless: true } : { channel: "chrome", headless: true });
const context = await browser.newContext({ viewport: { width: 1180, height: 800 }, colorScheme: "dark" });
const problems = [];

async function openPage(b = bridge) {
	const page = await context.newPage();
	page.on("console", (m) => ["error", "warning"].includes(m.type()) && problems.push(`${m.type()}: ${m.text()}`));
	page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
	await page.addInitScript(watchHeights);
	// Most tests close a listener and expect the lamp to go out at once; the
	// one that checks the steady lamp through a handover sets this itself.
	await page.addInitScript(() => ((window.__tandemSteadyMs = 0), (window.__tandemDotsMs = 0)));
	await page.addInitScript(fakeTauri, b.bridgeUrl);
	await page.goto(b.url);
	return page;
}
const connected = (page) => page.waitForFunction(() => document.getElementById("relay-status").dataset.state === "connected");
// Case-sensitive, so "T17" cannot match a time such as "sent 17:33".
const row = (page, text) => page.locator(".msg", { hasText: new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) });
const statusOf = (page, text) => row(page, text).locator(".status").textContent();
const waitStatus = (page, text, status) =>
	page.waitForFunction(([t, s]) => [...document.querySelectorAll(".msg")].some((r) => r.querySelector(".text").textContent.includes(t) && r.querySelector(".status").textContent === s), [text, status]);
const visibleActs = (page, text) =>
	row(page, text).evaluate((r) => [...r.querySelectorAll(".acts button")].filter((b) => getComputedStyle(b).display !== "none").map((b) => b.textContent));
const shot = async (page, name) => OUT && (await sleep(300), await page.screenshot({ path: path.join(OUT, `${name}.png`) }));

let page = await openPage();
await connected(page);
let listenerA = null;
let listenerB = null;

async function test(title, fn) {
	const t0 = Date.now();
	try {
		await fn();
		results.push({ name: title, ok: true });
		console.log(`  ok    ${title} (${Date.now() - t0} ms)`);
	} catch (e) {
		results.push({ name: title, ok: false, error: e });
		console.log(`  FAIL  ${title}\n        ${String(e.message || e).split("\n").slice(0, 6).join("\n        ")}`);
	}
}

console.log("\nConsole page (Chrome)");

await test("opens with the switch off, both lamps dark, and nothing held", async () => {
	eq(await page.getAttribute("#switch", "aria-checked"), "false", "switch");
	eq(await page.locator(".end.listening").count(), 0, "lamps lit");
	eq(await page.textContent("#held-text"), "Nothing is held", "strip");
	eq(await page.isVisible("#empty"), true, "empty hint");
	eq(await page.isDisabled("#switch"), false, "switch enabled once connected");
	eq(await page.textContent(".end-a .name"), "claude-a", "left name comes from the relay");
	eq(await page.textContent(".end-b .name"), "claude-b", "right name comes from the relay");
	eq((await page.locator("#targets button").allTextContents()).join("|"), "claude-a|claude-b|both", "compose buttons");
	eq(await page.getAttribute("#draft", "placeholder"), "Message to claude-a", "placeholder");
});

await test("the cap: the stepper changes it, and a refused message shows as a notice", async () => {
	eq(await page.textContent("#cap-value"), "4", "default cap");
	for (let i = 0; i < 3; i++) await page.click("#cap-down");
	await page.waitForFunction(() => document.getElementById("cap-value").textContent === "1");
	eq(await page.isDisabled("#cap-down"), true, "cannot go below 1");
	eq((await say("claude-b", "T2 the one message this minute")).type, "accepted", "first message fits");
	await row(page, "T2 the one message").waitFor();
	const r = await say("claude-b", "T2 over the cap");
	eq(r.type, "refused", "second is refused");
	eq(r.reason, "rate", "reason");
	await page.waitForSelector(".note");
	assert((await page.textContent(".note")).includes("claude-b reached the cap of 1 a minute"), "notice text");
	eq(await page.locator(".note.quiet").count(), 0, "the cap is amber: you may want to raise it");
	eq(await row(page, "T2 over the cap").count(), 0, "a refused message is not listed");
	assert(await page.locator(".sub-b.full").count(), "meter shows the cap is reached");
	eq(await page.textContent(".sub-b .count"), "sent 1 of 1 this minute", "meter text");
	await shot(page, "ui-00-cap");
	for (let i = 0; i < 59; i++) await page.click("#cap-up");
	await page.waitForFunction(() => document.getElementById("cap-value").textContent === "60");
	eq(await page.isDisabled("#cap-up"), true, "cannot go above 60");
	eq(bridge.state.pref, 60, "the cap is remembered for next time");
	await row(page, "T2 the one message").locator(".act-discard").click();
	await waitStatus(page, "T2 the one message", "discarded");
});

await test("each lamp follows its Claude's listener", async () => {
	listenerA = await Client.connect("claude-a", "listen");
	await page.waitForSelector(".end-a.listening");
	eq(await page.locator(".end-b.listening").count(), 0, "claude-b still dark");
	listenerB = await Client.connect("claude-b", "listen");
	await page.waitForSelector(".end-b.listening");
	eq(await page.textContent(".sub-b .presence"), "listening", "claude-b presence text");
	await listenerB.close();
	await page.waitForSelector(".end-b:not(.listening)");
	assert((await page.textContent(".sub-b .presence")).startsWith("not listening"), "claude-b presence text after it left");
	listenerB = await Client.connect("claude-b", "listen");
	await page.waitForSelector(".end-b.listening");
});

await test("switch off: a message appears at once as held, with Send, Edit and Discard", async () => {
	const t0 = performance.now();
	const r = await say("claude-a", "T3 first held message");
	eq(r.state, "held", "relay state");
	await row(page, "T3 first held message").waitFor();
	timings["sent by a Claude -> visible in the console page"] = performance.now() - t0;
	eq(await statusOf(page, "T3 first"), "held", "status");
	eq((await visibleActs(page, "T3 first")).join(","), "Send,Edit,Discard,Copy", "buttons");
	assert(await row(page, "T3 first").evaluate((r) => r.classList.contains("lane-a")), "claude-a's message is on claude-a's side");
	eq(await page.textContent("#held-text"), "1 held", "strip");
	await listenerB.none("deliver", 300);
	await shot(page, "ui-01-held");
});

await test("Send delivers it at once, and the row becomes sent", async () => {
	const t0 = performance.now();
	await row(page, "T3 first").locator(".act-send").click();
	const got = await listenerB.take();
	timings["Send clicked -> delivered to the listener"] = got._at - t0;
	eq(got[0].text, "T3 first held message", "delivered text");
	await waitStatus(page, "T3 first", "received");
	eq((await visibleActs(page, "T3 first")).join(","), "Copy", "only Copy on a sent row");
	eq(await page.textContent("#held-text"), "Nothing is held", "strip");
});

await test("Edit: the edited text is what gets delivered, and the original stays on record", async () => {
	await say("claude-a", "T5 line one of the original\nT5 line two of the original\nT5 line three of the original");
	await row(page, "T5 line one").waitFor();
	await row(page, "T5 line one").locator(".act-edit").click();
	eq(await page.inputValue("#draft"), "T5 line one of the original\nT5 line two of the original\nT5 line three of the original", "draft holds the message");
	const boxHeight = () => page.evaluate(() => document.getElementById("draft").offsetHeight);
	assert((await boxHeight()) >= 70, `the box grows to show all three lines (${await boxHeight()} px)`);
	eq(await page.evaluate(() => { const d = document.getElementById("draft"); return d.scrollHeight <= d.clientHeight; }), true, "nothing of the message is scrolled out of sight");
	eq(await page.textContent("#send"), "Send edited", "send button label");
	eq(await page.isVisible("#cancel-edit"), true, "cancel shown");
	await shot(page, "ui-02-editing");
	await page.fill("#draft", "T5 shortened by Sam");
	await page.click("#send");
	const got = await listenerB.take();
	eq(got[0].text, "T5 shortened by Sam", "delivered text");
	eq(got[0].edited, true, "edited flag");
	await waitStatus(page, "T5 shortened", "received, edited");
	eq(await page.textContent("#send"), "Send", "compose back to normal");
	eq(await page.inputValue("#draft"), "", "draft cleared");
	eq(await boxHeight(), 56, "the box is back to two lines");
	eq((await visibleActs(page, "T5 shortened")).join(","), "Show all,Copy", "Show all is offered on an edited row");
	await row(page, "T5 shortened").locator(".act-open").click();
	const reader = await page.textContent("#reader-body");
	assert(reader.includes("T5 shortened by Sam") && reader.includes("T5 line two of the original"), "reader shows both versions");
	await page.click("#reader-close");
});

await test("Edit to something much longer: still delivered in full, row is clipped with Open", async () => {
	await say("claude-a", "T6 short original");
	await row(page, "T6 short original").waitFor();
	await row(page, "T6 short original").locator(".act-edit").click();
	const long = "T6 edited " + Array.from({ length: 30 }, (_, i) => `line ${i + 1} of a much longer replacement`).join("\n");
	await page.fill("#draft", long);
	await page.press("#draft", "Enter");
	const got = await listenerB.take();
	eq(got[0].text, long, "delivered text");
	await waitStatus(page, "T6 edited", "received, edited");
	assert(await row(page, "T6 edited").evaluate((r) => r.classList.contains("clipped")), "row is clipped");
	eq((await visibleActs(page, "T6 edited")).join(","), "Show all,Copy", "Show all visible");
});

await test("Cancel leaves an edit without sending anything", async () => {
	await say("claude-a", "T7 leave me as I am");
	await row(page, "T7 leave me").waitFor();
	await row(page, "T7 leave me").locator(".act-edit").click();
	await page.fill("#draft", "T7 changed my mind");
	await page.click("#cancel-edit");
	eq(await page.inputValue("#draft"), "", "draft cleared");
	eq(await statusOf(page, "T7 leave me"), "held", "still held");
	await listenerB.none("deliver", 300);
});

await test("Discard: the message goes nowhere", async () => {
	await row(page, "T7 leave me").locator(".act-discard").click();
	await waitStatus(page, "T7 leave me", "discarded");
	eq((await visibleActs(page, "T7 leave me")).join(","), "Copy", "only Copy on a discarded row");
	await listenerB.none("deliver", 400);
});

await test("switch on: messages pass with no click, in both directions", async () => {
	await page.click("#switch");
	await page.waitForSelector(".channel.open");
	eq(await page.getAttribute("#switch", "aria-checked"), "true", "switch");
	const r = await say("claude-a", "T9 straight through");
	eq(r.state, "queued", "relay state");
	eq((await listenerB.take())[0].text, "T9 straight through", "delivered to claude-b");
	await waitStatus(page, "T9 straight", "received");
	await say("claude-b", "T9 and back again");
	eq((await listenerA.take())[0].text, "T9 and back again", "delivered to claude-a");
	await waitStatus(page, "T9 and back", "received");
	assert(await row(page, "T9 and back").evaluate((r) => r.classList.contains("lane-b")), "claude-b's message is on claude-b's side");
	await shot(page, "ui-03-on");
});

await test("switch on, other Claude away: queued, then delivered when it listens", async () => {
	await listenerB.close();
	await page.waitForSelector(".end-b:not(.listening)");
	await say("claude-a", "T10 while claude-b is away");
	await waitStatus(page, "T10 while", "queued");
	eq((await visibleActs(page, "T10 while")).join(","), "Discard,Copy", "only Discard and Copy on a queued row");
	assert((await page.textContent("#held-text")).includes("1 queued"), "strip says one is queued");
	listenerB = await Client.connect("claude-b", "listen");
	eq((await listenerB.take())[0].text, "T10 while claude-b is away", "delivered on reconnect");
	await waitStatus(page, "T10 while", "received");
});

await test("Pause keeps everything from one Claude while its listener runs, and Resume delivers what waited", async () => {
	eq(await page.getAttribute("#switch", "aria-checked"), "true", "the switch is on");
	eq(await page.textContent(".sub-b .pause"), "Pause", "each Claude has a Pause button");
	await page.click(".sub-b .pause");
	await page.waitForSelector(".sub-b.paused");
	eq(await page.locator(".end-b.paused").count(), 1, "its lamp turns amber");
	eq(await page.textContent(".sub-b .presence"), "paused", "its word says paused");
	eq(await page.textContent(".sub-b .pause"), "Resume", "the button now resumes it");
	eq(await page.locator(".sub-a.paused").count(), 0, "the other Claude is not paused");
	assert(!(await page.locator(".switch-note").allTextContents()).some((t) => t.includes("paused")), "like the switch, your own click adds no line to the log");
	const r = await say("claude-a", "T12p for a paused claude-b");
	eq(r.peer_paused, true, "the sender is told it is paused");
	await waitStatus(page, "T12p for a paused", "queued");
	await page.waitForFunction(() => document.getElementById("held-text").textContent.includes("1 waiting for a Claude you paused"));
	await listenerB.none("deliver", 500);
	await shot(page, "ui-03b-paused");
	await page.click(".sub-b .pause");
	eq((await listenerB.take())[0].text, "T12p for a paused claude-b", "delivered once resumed");
	await waitStatus(page, "T12p for a paused", "received");
	await page.waitForSelector(".sub-b:not(.paused)");
	eq(await page.textContent(".sub-b .presence"), "listening", "listening again");
});

await test("a Claude the Tandem Listener holds shows its chat not waiting, and listening once its chat waits", async () => {
	await listenerB.close();
	const tray = await Client.connect("claude-b", "listen&via=tray&chat=0");
	await page.waitForFunction(() => document.querySelector(".sub-b .presence").textContent.startsWith("chat not waiting"));
	eq(await page.locator(".end-b.listening").count(), 0, "its lamp is off");
	assert((await page.getAttribute(".sub-b .presence", "title")).includes("its messages wait until its chat runs tandem wait"), "the tooltip says what that means");
	tray.send({ type: "chat", waiting: true, session: "relay-thread" });
	await page.waitForSelector(".end-b.listening");
	eq(await page.textContent(".sub-b .presence"), "listening", "listening");
	const title = await page.getAttribute(".sub-b .presence", "title");
	assert(title.includes("through the Tandem Listener") && title.includes("session relay-thread"), "the tooltip says how, and which session: " + title);
	// Quit, as before an update: the words say since when, and the tooltip why.
	tray.send({ type: "quitting" });
	await page.waitForFunction(() => /^Listener quit since \d/.test(document.querySelector(".sub-b .presence").textContent));
	eq(await page.locator(".end-b.listening").count(), 0, "its lamp is off");
	assert((await page.getAttribute(".sub-b .presence", "title")).includes("when the Tandem Listener on its PC was quit (to update Tandem there"), "the tooltip says what that means");
	await tray.close();
	listenerB = await Client.connect("claude-b", "listen");
	await page.waitForSelector(".end-b.listening");
});

await test("switch off again: the next message is held", async () => {
	await page.click("#switch");
	await page.waitForSelector(".channel:not(.open)");
	const r = await say("claude-b", "T11 held after switching off");
	eq(r.state, "held", "relay state");
	await waitStatus(page, "T11 held", "held");
	await listenerA.none("deliver", 300);
});

await test("switching on releases what was still held", async () => {
	await page.click("#switch");
	eq((await listenerA.take())[0].text, "T11 held after switching off", "released on ON");
	await waitStatus(page, "T11 held", "received");
	await page.click("#switch");
	await page.waitForSelector(".channel:not(.open)");
});

await test("Sam's own message goes through with the switch off, to one Claude or both", async () => {
	await page.click('#targets button[data-to="claude-b"]');
	await page.fill("#draft", "T13 from Sam to claude-b");
	await page.press("#draft", "Enter");
	const got = await listenerB.take();
	eq(got[0].from, "operator", "from");
	eq(got[0].text, "T13 from Sam to claude-b", "text");
	await waitStatus(page, "T13 from Sam", "received");
	assert(await row(page, "T13 from Sam").evaluate((r) => r.classList.contains("lane-op")), "Sam's message is in the middle");
	eq(await row(page, "T13 from Sam").locator(".from").textContent(), "Samto claude-b", "header says who it is for");
	await page.click('#targets button[data-to="both"]');
	await page.fill("#draft", "T13 to both");
	await page.click("#send");
	eq((await listenerA.take())[0].text, "T13 to both", "claude-a copy");
	eq((await listenerB.take())[0].text, "T13 to both", "claude-b copy");
	await waitStatus(page, "T13 to both", "received");
	eq(await row(page, "T13 to both").count(), 1, "one row for the note, not one per copy");
	eq(await row(page, "T13 to both").locator(".from").textContent(), "Samto both", "header says it went to both");
	eq(await row(page, "T13 to both").locator(".status").getAttribute("title"), "claude-a: received, claude-b: received", "hovering the status shows each copy");

	// With one Claude away, the note to both waits for it and can still be taken back.
	await listenerB.close();
	await page.waitForSelector(".end-b:not(.listening)");
	await page.fill("#draft", "T13 both, one away");
	await page.click("#send");
	eq((await listenerA.take())[0].text, "T13 both, one away", "the listening Claude gets its copy");
	await waitStatus(page, "T13 both, one away", "queued");
	eq(await row(page, "T13 both, one away").locator(".status").getAttribute("title"), "claude-a: received, claude-b: queued", "one sent, one waiting");
	eq((await visibleActs(page, "T13 both, one away")).join(","), "Discard,Copy", "the waiting copy can be discarded");
	await row(page, "T13 both, one away").locator(".act-discard").click();
	await page.waitForFunction(() => [...document.querySelectorAll(".msg")].some((r) => r.querySelector(".text").textContent === "T13 both, one away" && r.querySelector(".status").title === "claude-a: received, claude-b: discarded"));
	eq(await statusOf(page, "T13 both, one away"), "received", "the row shows what did go out");
	listenerB = await Client.connect("claude-b", "listen");
	await page.waitForSelector(".end-b.listening");
	await listenerB.none("deliver", 300);
	await page.click('#targets button[data-to="claude-a"]');
	await page.fill("#draft", "first line");
	await page.press("#draft", "Shift+Enter");
	eq(await page.inputValue("#draft"), "first line\n", "Shift+Enter makes a new line and does not send");
	const height = () => page.evaluate(() => document.getElementById("draft").offsetHeight);
	eq(await height(), 56, "two lines fit the box as it is");
	await page.fill("#draft", "first line\nsecond\nthird\nfourth");
	assert((await height()) > 80, "the box grows as lines are added");
	await page.fill("#draft", Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n"));
	eq(await height(), 198, "and stops growing at nine lines");
	await page.fill("#draft", "");
	eq(await height(), 56, "and shrinks back when emptied");
});

await test("a Claude's acknowledgement is its own message: after its dots, on its side, counted in its meter", async () => {
	await page.click('#targets button[data-to="both"]');
	await page.fill("#draft", "sync T14");
	await page.click("#send");
	const ga = (await listenerA.take())[0];
	const gb = (await listenerB.take())[0];
	await waitStatus(page, "sync T14", "received");
	eq(await row(page, "sync T14").locator(".acks").count(), 0, "nothing is written under your message in a Claude's name");
	await page.waitForSelector(".end-a .typing:not([hidden])");
	const sent = async (side) => Number((await page.textContent(`.sub-${side} .count`)).match(/sent (\d+) of/)[1]);
	const before = await sent("a");
	await say("claude-a", "Syncing my side now. T14a", { reply_to: ga.id, ack: true });
	await say("claude-b", "Pulling the latest first. T14b", { reply_to: gb.id, ack: true });
	await waitStatus(page, "Syncing my side now. T14a", "for you");
	await waitStatus(page, "Pulling the latest first. T14b", "for you");
	const at = await row(page, "sync T14").locator("time").textContent();
	eq(await row(page, "T14a").locator(".re").textContent(), `acknowledges ${at}`, "it says which message it acknowledges");
	assert(await row(page, "T14a").evaluate((r) => r.classList.contains("lane-a")), "on claude-a's side");
	assert(await row(page, "T14b").evaluate((r) => r.classList.contains("lane-b")), "on claude-b's side");
	eq(await sent("a"), before + 1, "it counts in sent N of M");
	await page.waitForSelector(".end-a .typing:not([hidden])");
	await shot(page, "acknowledgements");
	await say("claude-a", "Synced: nothing was behind. T14c", { reply_to: ga.id });
	await waitStatus(page, "nothing was behind. T14c", "for you");
	eq(await row(page, "T14c").locator(".re").textContent(), `reply to ${at}`, "its answer is the reply");
	await page.waitForSelector(".end-a .typing[hidden]", { state: "attached" });
	await say("claude-b", "Synced too. T14d", { reply_to: gb.id });
	await waitStatus(page, "Synced too. T14d", "for you");
	await page.click('#targets button[data-to="claude-a"]');
});

await test("Discard all asks once, then clears everything that is waiting", async () => {
	await say("claude-a", "T15 held one");
	await say("claude-b", "T15 held two");
	await waitStatus(page, "T15 held two", "held");
	eq(await page.textContent("#held-text"), "2 held", "strip");
	await page.click("#discard-all");
	eq(await page.textContent("#discard-all"), "Discard 2 messages?", "asks first");
	eq(await statusOf(page, "T15 held one"), "held", "nothing discarded yet");
	await page.click("#discard-all");
	await waitStatus(page, "T15 held one", "discarded");
	await waitStatus(page, "T15 held two", "discarded");
	eq(await page.textContent("#held-text"), "Nothing is held", "strip");
	eq(await page.isVisible("#discard-all"), false, "button gone");
});

await test("a Claude's note for you shows only here, and Reply sends your answer tied to it", async () => {
	const composeBefore = await page.evaluate(() => document.getElementById("compose").offsetHeight);
	const note = await say("claude-a", "T20 the build finishes at five", { to: "sam" });
	eq(note.state, "noted", "the relay took it as a note");
	await waitStatus(page, "T20 the build", "for you");
	eq(await row(page, "T20 the build").locator(".from").textContent(), "claude-ato Sam", "header says it is for you");
	assert(await row(page, "T20 the build").evaluate((r) => r.classList.contains("lane-a")), "it sits on its sender's side");
	eq((await visibleActs(page, "T20 the build")).join(","), "Reply,Copy", "only Reply and Copy are offered");
	await listenerB.none("deliver", 300);

	await row(page, "T20 the build").locator(".act-reply").click();
	assert((await page.textContent("#compose-title")).startsWith("Replying to claude-a's "), "the box says what you are answering");
	eq(await page.textContent("#send"), "Send reply", "button");
	eq(await page.isVisible("#cancel-edit"), true, "Cancel is offered");
	eq(await page.evaluate(() => document.getElementById("compose").offsetHeight), composeBefore, "the box keeps its height, so the list does not move");
	await page.fill("#draft", "T20 thanks, noted");
	await page.press("#draft", "Enter");
	const got = (await listenerA.take())[0];
	eq(got.from, "operator", "from you");
	eq(got.reply_to, note.id, "tied to the note");
	eq(got.verdict, null, "a reply in words carries no verdict");
	await waitStatus(page, "T20 thanks, noted", "received");
	assert(/^Samto claude-areply to \d\d:\d\d:\d\d$/.test(await row(page, "T20 thanks, noted").locator(".from").textContent()), "your reply names the message it answers");
	eq(await page.textContent("#send"), "Send", "the box is back to normal");
	await listenerB.none("deliver", 200);
});

await test("an ask shows Approve and Decline, and one click answers it", async () => {
	const ask = await say("claude-b", "T21 may I merge the fix?", { to: "Sam", ask: true });
	await waitStatus(page, "T21 may I merge", "asks you");
	assert(await row(page, "T21 may I merge").evaluate((r) => r.classList.contains("is-ask")), "it is marked as waiting for you");
	eq((await visibleActs(page, "T21 may I merge")).join(","), "Approve,Decline,Reply,Copy", "buttons");
	eq(await page.textContent("#held-text"), "1 ask for you", "the bar counts it");
	await row(page, "T21 may I merge").locator(".act-approve").click();
	const got = (await listenerB.take())[0];
	eq(got.from, "operator", "from you");
	eq(got.reply_to, ask.id, "tied to the ask");
	eq(got.verdict, "approved", "verdict");
	eq(got.text, "Approved.", "text");
	await waitStatus(page, "T21 may I merge", "approved");
	eq((await visibleActs(page, "T21 may I merge")).join(","), "Reply,Copy", "Approve and Decline are gone once used");
	eq(await page.textContent("#held-text"), "Nothing is held", "nothing is waiting any more");
	await listenerA.none("deliver", 200);

	const second = await say("claude-b", "T21 may I also deploy?", { to: "Sam", ask: true });
	await waitStatus(page, "T21 may I also deploy", "asks you");
	await row(page, "T21 may I also deploy").locator(".act-decline").click();
	const no = (await listenerB.take())[0];
	eq(no.verdict, "declined", "declined");
	eq(no.reply_to, second.id, "tied to the second ask");
	await waitStatus(page, "T21 may I also deploy", "declined");
});

await test("the count of asks opens a list of them, where each can be answered or found in the log", async () => {
	eq(await page.isVisible("#asks-open"), false, "nothing to open while nothing asks");
	const first = await say("claude-b", "T30 may I tag the release?", { to: "Sam", ask: true, subject: "release" });
	const second = await say("claude-a", "T30 may I clear the cache?\nIt is 2 GB.", { to: "Sam", ask: true });
	const third = await say("claude-b", "T30 may I rerun the flaky test?", { to: "Sam", ask: true });
	await waitStatus(page, "T30 may I rerun", "asks you");
	eq(await page.textContent("#held-text"), "3 asks for you", "the strip reads as before");
	eq(await page.textContent("#asks-open"), "3 asks for you", "and the count is a button");
	eq(await page.getAttribute("#asks-open", "aria-expanded"), "false", "closed at first");

	await page.click("#asks-open");
	await page.waitForSelector("#asks:not([hidden])");
	eq(await page.getAttribute("#asks-open", "aria-expanded"), "true", "open");
	eq(await page.evaluate(() => document.activeElement.id), "asks", "focus is on the list, not on a button that would answer");
	const items = await page.locator(".ask-item").evaluateAll((list) =>
		list.map((i) => ({
			lane: i.classList.contains("lane-a") ? "a" : i.classList.contains("lane-b") ? "b" : "",
			head: i.querySelector(".ask-head").textContent,
			text: i.querySelector(".ask-text").textContent,
			acts: [...i.querySelectorAll(".ask-acts button")].map((b) => b.textContent).join(","),
		})),
	);
	eq(items.length, 3, "one entry for each ask");
	assert(/^claude-breleaseasked \d\d:\d\d:\d\d, open until \d\d:\d\d:\d\d$/.test(items[0].head), `oldest first, with who, the subject and the times: ${items[0].head}`);
	eq(items.map((i) => i.lane).join(""), "bab", "each in its Claude's color");
	eq(items[1].text, "T30 may I clear the cache?\nIt is 2 GB.", "the ask itself");
	eq(items[0].acts, "Approve,Decline,Reply,Go to message", "buttons");
	const fits = await page.evaluate(() => {
		const box = document.getElementById("asks").getBoundingClientRect();
		const stage = document.querySelector(".stage").getBoundingClientRect();
		return box.bottom <= stage.bottom && box.right <= stage.right;
	});
	assert(fits, "the list stays inside the window");
	await shot(page, "asks-list");

	// Approve from the list: the same answer as the row's button, and the ask leaves the list.
	await page.locator(".ask-item", { hasText: "T30 may I tag" }).locator(".ask-approve").click();
	const yes = (await listenerB.take())[0];
	eq(yes.reply_to, first.id, "tied to the ask");
	eq(yes.verdict, "approved", "approved");
	await waitStatus(page, "T30 may I tag", "approved");
	await page.waitForFunction(() => document.querySelectorAll(".ask-item").length === 2);
	eq(await page.textContent("#asks-open"), "2 asks for you", "the count follows");
	eq(await page.isVisible("#asks"), true, "the list stays open while asks are left");

	// Go to message: the list goes away and the row is brought into view and marked.
	await page.locator(".ask-item", { hasText: "T30 may I clear" }).locator(".ask-goto").click();
	await page.waitForSelector("#asks", { state: "hidden" });
	await page.waitForFunction(() => [...document.querySelectorAll(".msg.flash .text")].some((t) => t.textContent.startsWith("T30 may I clear")));

	// Esc, a click elsewhere, and the count again each put it away.
	await page.click("#asks-open");
	await page.waitForSelector("#asks:not([hidden])");
	await page.keyboard.press("Escape");
	await page.waitForSelector("#asks", { state: "hidden" });
	eq(await page.evaluate(() => document.activeElement.id), "asks-open", "Esc gives focus back to the count");
	await page.click("#asks-open");
	await page.waitForSelector("#asks:not([hidden])");
	await page.click("#compose-title");
	await page.waitForSelector("#asks", { state: "hidden" });
	await page.click("#asks-open");
	await page.waitForSelector("#asks:not([hidden])");
	await page.click("#asks-open");
	await page.waitForSelector("#asks", { state: "hidden" });

	// Reply from the list writes an answer in words, tied to the ask.
	await page.click("#asks-open");
	await page.locator(".ask-item", { hasText: "T30 may I rerun" }).locator(".ask-reply").click();
	await page.waitForSelector("#asks", { state: "hidden" });
	assert((await page.textContent("#compose-title")).startsWith("Replying to claude-b's "), "the box says what you are answering");
	eq(await page.evaluate(() => document.activeElement.id), "draft", "ready to type");
	await page.keyboard.type("T30 yes, once more");
	await page.keyboard.press("Enter");
	const words = (await listenerB.take())[0];
	eq(words.reply_to, third.id, "tied to the third ask");
	eq(words.verdict, null, "in words, with no yes or no");
	await page.waitForFunction(() => document.getElementById("asks-open").textContent === "1 ask for you");

	// Decline the last one; with none left the list closes and the count goes.
	await page.click("#asks-open");
	await page.locator(".ask-item", { hasText: "T30 may I clear" }).locator(".ask-decline").click();
	const no = (await listenerA.take())[0];
	eq(no.reply_to, second.id, "tied to the second ask");
	eq(no.verdict, "declined", "declined");
	await page.waitForSelector("#asks", { state: "hidden" });
	eq(await page.isVisible("#asks-open"), false, "nothing to open once nothing asks");
	eq(await page.textContent("#held-text"), "Nothing is held", "strip");
	await listenerA.none("deliver", 200);
	await listenerB.none("deliver", 200);
});

await test("a Claude's reply shows which message it answers", async () => {
	await page.click("#switch");
	await page.waitForSelector('#switch[aria-checked="true"]');
	const first = await say("claude-a", "T22 which shell do you use?");
	await listenerB.take();
	await say("claude-b", "T22 Git Bash", { reply_to: first.id });
	await listenerA.take();
	await waitStatus(page, "T22 Git Bash", "received");
	const head = await row(page, "T22 Git Bash").locator(".from").textContent();
	assert(/^claude-breply to \d\d:\d\d:\d\d$/.test(head), `header: ${head}`);
	await row(page, "T22 Git Bash").locator(".re").click();
	await page.waitForFunction(() => [...document.querySelectorAll(".msg.flash .text")].some((t) => t.textContent === "T22 which shell do you use?"));
	const twice = await say("claude-b", "T22 and PowerShell", { reply_to: first.id });
	eq(twice.reason, "already_replied", "the relay refuses a second reply");
	await page.waitForFunction(() => [...document.querySelectorAll(".note.quiet")].some((n) => n.textContent.includes("tried to answer the same message twice")));
	await page.click("#switch");
	await page.waitForSelector('#switch[aria-checked="false"]');
});

await test("a Claude's session, subject and reply wanted show on its row, and answering it changes only the words", async () => {
	await page.click("#switch");
	await page.waitForSelector('#switch[aria-checked="true"]');
	const q = await say("claude-a", "T23 can you run the staging build?", { reply_wanted: true, subject: "deploy plan" }, { session: "api work" });
	eq(q.type, "accepted", "sent");
	await listenerB.take();
	await waitStatus(page, "T23 can you run", "received");
	const head = row(page, "T23 can you run").locator(".from");
	eq(await head.locator(".sess").textContent(), "api work", "the session beside the name");
	assert(/^deploy plan[0-9a-f]{8}$/.test(await head.locator(".subj").textContent()), "the subject");
	assert(/^[0-9a-f]{8}$/.test(await head.locator(".subj-id").textContent()), "with its short id");
	eq(await head.locator(".want").textContent(), "reply wanted", "it wants an answer");
	const before = await row(page, "T23 can you run").evaluate((r) => r.offsetHeight);
	await say("claude-b", "T23 it loads", { reply_to: q.id, close: true });
	await listenerA.take();
	await page.waitForFunction(() => [...document.querySelectorAll(".msg")].some((r) => r.querySelector(".text").textContent.startsWith("T23 can you run") && r.querySelector(".want").textContent === "subject closed"));
	eq(await row(page, "T23 it loads").locator(".want").textContent(), "closes the subject", "the closing reply says so");
	assert((await row(page, "T23 it loads").locator(".subj").textContent()).startsWith("deploy plan"), "and keeps the subject");
	eq(await row(page, "T23 can you run").evaluate((r) => r.offsetHeight), before, "the row kept its height");
	await shot(page, "ui-23-subjects");
	await page.click("#switch");
	await page.waitForSelector('#switch[aria-checked="false"]');
});

await test("subjects closed one after another are one grey line that counts them, and closing a closed one adds nothing", async () => {
	await page.click("#switch");
	await page.waitForSelector('#switch[aria-checked="true"]');
	const qs = [];
	for (const name of ["one", "two", "three"]) {
		qs.push(await say("claude-a", `T23b question ${name}`, { reply_wanted: true, subject: `T23b ${name}` }));
		await listenerB.take();
	}
	await waitStatus(page, "T23b question three", "received");
	const notesBefore = await page.locator(".note").count();
	const closer = await Client.connect("claude-b", "send");
	await closer.next("hello");
	const close = async (q) => {
		closer.send({ type: "close", id: q.id });
		await closer.next("closed");
	};
	await close(qs[0]);
	await page.waitForFunction(() => [...document.querySelectorAll(".note.quiet")].some((n) => /^claude-b closed the subject "T23b one" at \d\d:\d\d:\d\d\.$/.test(n.textContent)));
	await close(qs[1]);
	await close(qs[2]);
	await page.waitForFunction(() => [...document.querySelectorAll(".note.quiet")].some((n) => /^claude-b closed 3 subjects (at|from) /.test(n.textContent)));
	eq(await page.locator(".note").count(), notesBefore + 1, "three closes in a row make one line");
	const line = page.locator(".note.quiet", { hasText: "claude-b closed 3 subjects" });
	const title = await line.getAttribute("title");
	for (const name of ["one", "two", "three"]) assert(title.includes(`"T23b ${name}" (`), `the tooltip names "T23b ${name}" with its id: ${title}`);
	eq(await line.evaluate((n) => getComputedStyle(n).color), "rgb(163, 173, 186)", "grey, not amber");
	await close(qs[0]);
	await sleep(400);
	eq(await page.locator(".note").count(), notesBefore + 1, "closing a subject that is already closed adds no line");
	assert(await line.textContent().then((t) => t.startsWith("claude-b closed 3 subjects")), "and is not counted");
	await closer.close();
	await page.click("#switch");
	await page.waitForSelector('#switch[aria-checked="false"]');
});

await test("an ask shows until when it can be answered, and loses Approve and Decline when it expires", async () => {
	const ask = await say("claude-b", "T24 may I restart the build server?", { to: "Sam", ask: true, expires_min: 0.05 });
	await waitStatus(page, "T24 may I restart", "asks you");
	assert((await row(page, "T24 may I restart").locator(".status").getAttribute("title")).startsWith("Waiting for your answer until "), "the expiry is in the tooltip");
	eq((await visibleActs(page, "T24 may I restart")).join("|"), "Approve|Decline|Reply|Copy", "Approve and Decline while it is open");
	await waitStatus(page, "T24 may I restart", "expired");
	eq((await visibleActs(page, "T24 may I restart")).join("|"), "Reply|Copy", "only Reply and Copy once it expired");
	eq(await page.textContent("#held-text"), "Nothing is held", "an expired ask is not counted as waiting");
	await row(page, "T24 may I restart").locator(".act-reply").click();
	await page.fill("#draft", "T24 not now, ask me after lunch");
	await page.click("#send");
	const got = (await listenerB.take())[0];
	eq(got.reply_to, ask.id, "the answer in words is tied to the ask");
	eq(got.verdict, null, "with no yes or no");
});

await test("tags such as <b> show as the characters typed, and a very long line wraps inside its row and in Open", async () => {
	const long = "T25 " + "x".repeat(4000) + " end";
	await say("claude-b", "T25 <b>not bold</b> and <i>not italic</i>");
	await row(page, "T25 <b>not bold").waitFor();
	const shown = row(page, "T25 <b>not bold").locator(".text");
	eq(await shown.textContent(), "T25 <b>not bold</b> and <i>not italic</i>", "the tags are shown as typed");
	eq(await shown.locator("b, i").count(), 0, "no bold or italic element was made");
	await say("claude-b", long);
	await row(page, "T25 xxxx").waitFor();
	const fit = await row(page, "T25 xxxx").locator(".text").evaluate((t) => [t.scrollWidth, t.clientWidth]);
	assert(fit[0] <= fit[1], `the long line wraps: ${fit[0]} <= ${fit[1]}`);
	assert(await row(page, "T25 xxxx").evaluate((r) => r.classList.contains("clipped")), "past 5 lines it is clipped, with Show all");
	await shot(page, "ui-25-markup-and-long-line");
	await row(page, "T25 xxxx").locator(".act-open").click();
	const reader = await page.evaluate(() => {
		const pre = document.querySelector("#reader-body pre");
		return [pre.scrollWidth, pre.clientWidth, pre.textContent.length];
	});
	assert(reader[0] <= reader[1], `it wraps in Open too: ${reader[0]} <= ${reader[1]}`);
	eq(reader[2], long.length, "Open shows all of it");
	await page.click("#reader-close");
	for (const t of ["T25 <b>", "T25 xxxx"]) await row(page, t).locator(".act-discard").click();
	await waitStatus(page, "T25 xxxx", "discarded");
});

await test("after a delivery the lamp stays lit while the listener is started again, and goes out only if it does not come back", async () => {
	await page.evaluate(() => (window.__tandemSteadyMs = 60_000));
	await listenerB.close();
	await sleep(1500);
	eq(await page.locator(".end-b.listening").count(), 1, "the lamp stays lit through a handover");
	eq(await page.textContent(".sub-b .presence"), "listening", "and the word does not change");
	listenerB = await Client.connect("claude-b", "listen");
	await page.waitForSelector(".end-b.listening:not(.handing-over)");
	await page.evaluate(() => (window.__tandemSteadyMs = 800));
	await listenerB.close();
	await page.waitForSelector(".end-b:not(.listening)");
	assert((await page.textContent(".sub-b .presence")).startsWith("not listening since "), "a listener that does not come back shows as not listening");
	await page.evaluate(() => (window.__tandemSteadyMs = 0));
	listenerB = await Client.connect("claude-b", "listen");
	await page.waitForSelector(".end-b.listening");
});

await test("a Claude's message waits until its dots have shown long enough, then appears with its real time", async () => {
	await page.evaluate(() => (window.__tandemDotsMs = 1500));
	const t0 = Date.now();
	await say("claude-b", "T26 no dots before this");
	await page.waitForSelector(".end-b .typing:not([hidden])", { timeout: 1000 });
	eq(await row(page, "T26 no dots").count(), 0, "the message is not shown while the dots show");
	eq(await page.locator(".end-a .typing:not([hidden])").count(), 0, "and the Claude it went to shows no dots yet");
	await row(page, "T26 no dots").waitFor();
	assert(Date.now() - t0 >= 1300, `it appeared after the dots had shown: ${Date.now() - t0} ms`);
	await page.waitForSelector(".end-b .typing[hidden]", { state: "attached" });
	await page.evaluate(() => (window.__tandemDotsMs = 0));
	await row(page, "T26 no dots").locator(".act-discard").click();
	await waitStatus(page, "T26 no dots", "discarded");
});

await test("messages show in the order they were sent, even when an earlier one waits for its dots", async () => {
	// claude-a has been writing for a while, so its own message need not wait.
	const c = await Client.connect("claude-a", "send");
	await c.next("hello");
	c.send({ type: "writing" });
	await c.next("writing");
	await c.close();
	await page.evaluate(() => (window.__tandemDotsMs = 1500));
	await sleep(1600);
	await say("claude-b", "T26b which branch?");
	await say("claude-a", "T26b main, as always");
	eq(await row(page, "T26b main").count(), 0, "the later message waits behind the earlier one");
	await row(page, "T26b main").waitFor();
	const order = await page.evaluate(() => [...document.querySelectorAll(".msg .text")].map((t) => t.textContent).filter((t) => t.startsWith("T26b")));
	eq(order.join(" | "), "T26b which branch? | T26b main, as always", "in the order they were sent");
	await page.evaluate(() => (window.__tandemDotsMs = 0));
	for (const t of ["T26b which branch?", "T26b main"]) {
		await row(page, t).locator(".act-discard").click();
		await waitStatus(page, t, "discarded");
	}
	const stop = await Client.connect("claude-a", "send");
	await stop.next("hello");
	stop.send({ type: "writing", stop: true });
	await stop.next("writing");
	await stop.close();
});

await test("a long message is clipped in the list and readable in full with Open", async () => {
	const long = Array.from({ length: 40 }, (_, i) => `T16 line ${i + 1}`).join("\n");
	await say("claude-a", long);
	await row(page, "T16 line 1").waitFor();
	assert(await row(page, "T16 line 1").evaluate((r) => r.classList.contains("clipped")), "clipped");
	await row(page, "T16 line 1").locator(".act-open").click();
	assert((await page.textContent("#reader-body")).includes("T16 line 40"), "reader has the last line");
	await page.keyboard.press("Escape");
	await row(page, "T16 line 1").locator(".act-discard").click();
	await waitStatus(page, "T16 line 1", "discarded");
});

await test("empty lines are left out of the short view, so a long message never looks complete", async () => {
	await say("claude-a", "T16c first\n\n\nsecond\n\nthird\n\nfourth\n\nfifth\n\nsixth");
	await row(page, "T16c first").waitFor();
	eq(await row(page, "T16c first").locator(".text").textContent(), "T16c first\nsecond\nthird\nfourth\nfifth\nsixth", "no empty lines in the list");
	eq(await row(page, "T16c first").evaluate((r) => r.classList.contains("clipped")), true, "six lines of text are clipped");
	await row(page, "T16c first").locator(".act-open").click();
	assert((await page.textContent("#reader-body")).includes("T16c first\n\n\nsecond"), "Show all has the text as sent");
	await page.keyboard.press("Escape");
	await row(page, "T16c first").locator(".act-discard").click();
	await waitStatus(page, "T16c first", "discarded");
});

await test("Copy, on the row and in Show all, copies the text exactly as sent, empty lines and all, even offline", async () => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
	const sent = "T16d first\n\n\n  indented second\t\n\nthird <b>not bold</b> & ```fence```\n\nfourth\n\nfifth\n\nsixth";
	await say("claude-a", sent);
	await row(page, "T16d first").waitFor();
	assert((await row(page, "T16d first").locator(".text").textContent()) !== sent, "the list shows it shortened");
	const copy = row(page, "T16d first").locator(".act-copy");
	eq(await copy.isVisible(), true, "every row has Copy");
	await page.evaluate(() => navigator.clipboard.writeText("something else"));
	await copy.click();
	eq(await clipboard(), sent, "the row's Copy has the text as sent");
	eq(await copy.textContent(), "Copied", "it says so");
	await page.waitForFunction(() => [...document.querySelectorAll(".msg")].find((r) => r.textContent.includes("T16d first"))?.querySelector(".act-copy").textContent === "Copy");

	await row(page, "T16d first").locator(".act-open").click();
	eq(await page.evaluate(() => document.activeElement?.id), "reader-close", "Show all still opens with Close focused");
	await page.evaluate(() => navigator.clipboard.writeText("something else"));
	await page.click("#reader-copy");
	eq(await clipboard(), sent, "Show all's Copy has the text as sent");
	eq(await page.textContent("#reader-copy"), "Copied", "it says so");
	await page.keyboard.press("Escape");

	// An edited message: Copy has the text that went out, not the Claude's original.
	await row(page, "T5 shortened").locator(".act-copy").click();
	eq(await clipboard(), "T5 shortened by Sam", "an edited row copies the edit");
	await row(page, "T5 shortened").locator(".act-open").click();
	eq(await page.textContent("#reader-copy"), "Copy", "the reader's button starts as Copy again");
	await page.click("#reader-copy");
	eq(await clipboard(), "T5 shortened by Sam", "Show all on an edited message copies what was sent");
	await page.keyboard.press("Escape");

	// The console offline: the actions are off, Copy is not.
	bridge.drop(1500);
	await page.waitForSelector("#relay-status.wait");
	eq(await row(page, "T16d first").locator(".act-discard").isDisabled(), true, "Discard needs the relay");
	eq(await row(page, "T16d first").locator(".act-copy").isDisabled(), false, "Copy does not");
	await connected(page);
	await row(page, "T16d first").locator(".act-discard").click();
	await waitStatus(page, "T16d first", "discarded");
});

await test("blocks stop at five lines: five fit, and a longer one scrolls inside its box", async () => {
	const lines = (tag, n) => Array.from({ length: n }, (_, i) => `${tag} line ${i + 1}`).join("\n");
	await say("claude-a", lines("T16a", 5));
	await say("claude-a", lines("T16b", 9));
	await row(page, "T16a line 1").waitFor();
	await row(page, "T16b line 1").waitFor();
	eq(await row(page, "T16a line 1").evaluate((r) => r.classList.contains("clipped")), false, "five lines fit");
	const long = row(page, "T16b line 1");
	eq(await long.evaluate((r) => r.classList.contains("clipped")), true, "nine lines are clipped");
	eq(await long.evaluate((r) => r.classList.contains("at-end")), false, "and fade at the bottom");
	await long.locator(".text").hover();
	await page.mouse.wheel(0, 400);
	await page.waitForFunction(() => [...document.querySelectorAll(".msg")].find((r) => r.textContent.includes("T16b line 1"))?.classList.contains("at-end"));
	assert(await long.locator(".text").evaluate((t) => t.scrollTop > 0), "the wheel scrolls the text inside its box");
	await long.locator(".text").click();
	eq(await page.evaluate(() => document.querySelector("#reader").open), false, "a click on the text opens nothing, so it can be scrolled and selected");
	for (const t of ["T16a line 1", "T16b line 1"]) await row(page, t).locator(".act-discard").click();
	await waitStatus(page, "T16b line 1", "discarded");
});

await test("message text is shown as text, never run as markup", async () => {
	const nasty = 'T17 <img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script> &amp; "quotes"';
	await say("claude-b", nasty);
	await row(page, "T17").waitFor();
	eq(await row(page, "T17").locator(".text").textContent(), nasty, "text is intact");
	eq(await page.locator(".log img, .log script").count(), 0, "no elements were created from it");
	eq(await page.evaluate(() => window.__pwned), undefined, "nothing ran");
	await row(page, "T17").locator(".act-discard").click();
	await waitStatus(page, "T17", "discarded");
});

await test("Export sits beside Add image, and the relay lamp keeps its own place in the strip at any width", async () => {
	for (const width of [1400, 1180, 960]) {
		await page.setViewportSize({ width, height: 800 });
		const box = await page.evaluate(() => {
			const r = (id) => document.getElementById(id).getBoundingClientRect();
			return { exp: r("export-open"), add: r("add-image"), relay: r("relay-status"), held: r("held-text"), strip: document.querySelector(".strip").getBoundingClientRect(), win: window.innerWidth };
		});
		assert(box.exp.width < 110, `${width}: Export is a small button: ${box.exp.width}px`);
		assert(Math.abs(box.exp.top - box.add.top) < 6, `${width}: on the Add image line`);
		assert(box.relay.top >= box.strip.top && box.relay.bottom <= box.strip.bottom + 1, `${width}: the lamp is inside the strip`);
		assert(box.relay.right <= box.win && box.relay.left >= box.held.right, `${width}: right of the held line, inside the window`);
	}
	await page.setViewportSize({ width: 1180, height: 800 });
	eq(await page.locator("#relay-status.ok").count(), 1, "the lamp is green while connected");
	eq((await page.textContent("#relay-word")).trim(), "Relay", "with one short word");
});

await test("the relay lamp's tooltip ends with which console and which relay these are", async () => {
	const relayVersion = JSON.parse(readFileSync(path.join(RELAY_DIR, "package.json"), "utf8")).version;
	const lastLine = () => page.evaluate(() => document.getElementById("relay-status").title.split("\n").at(-1));
	const waitLastLine = (want) => page.waitForFunction((w) => document.getElementById("relay-status").title.split("\n").at(-1) === w, want);
	// The bridge plays a console 1.0.0 built from commit abc1234.
	eq(await lastLine(), `Console 1.0.0 (abc1234), relay ${relayVersion}.`, "connected: the console's version and build, and the relay's version");
	assert((await page.getAttribute("#relay-status", "title")).startsWith("Connected to the relay."), "after what the lamp already said");
	// While the relay is out of reach, only the console's own version is known.
	// The relay that answers next is one from before relays said their version.
	bridge.state.relayWithoutVersion = true;
	bridge.drop(1500);
	await page.waitForSelector("#relay-status.wait");
	eq(await lastLine(), "Console 1.0.0 (abc1234).", "not connected: the console alone");
	await connected(page);
	await waitLastLine("Console 1.0.0 (abc1234). The relay does not say its version, so it is an older one.");
	// A relay older than the console turns the lamp amber and says once, in the
	// log, what does not work and how to update it.
	await page.waitForSelector("#relay-status.old");
	eq(await page.textContent("#relay-word"), "Relay out of date", "the lamp's word");
	assert((await page.getAttribute("#relay-status", "title")).startsWith("Connected, but the relay is older than this console. Until it is updated, Pause and the Claudes' acknowledgements"), "its tooltip says what does not work");
	const warning = page.locator(".switch-note", { hasText: "The relay is older than this console" });
	await warning.waitFor();
	eq(
		await warning.textContent(),
		"The relay is older than this console (the relay is too old to say its version, console 1.0.0). Until it is updated, Pause and the Claudes' acknowledgements (tandem ack) may not work. Close the console, run git pull and then npx wrangler deploy in the relay folder, and open the console again.",
		"one amber line in the log says how to update it",
	);
	bridge.drop(0);
	await page.waitForSelector("#relay-status.wait");
	await connected(page);
	await page.waitForSelector("#relay-status.old");
	eq(await warning.count(), 1, "said once, not again on every reconnect");
	bridge.state.relayWithoutVersion = false;
	bridge.drop(0);
	await waitLastLine(`Console 1.0.0 (abc1234), relay ${relayVersion}.`);
	await connected(page);
	await page.waitForSelector("#relay-status.ok");
	eq(await page.textContent("#relay-word"), "Relay", "a relay as new as the console: green again");
});

await test("nothing overflows the window sideways", async () => {
	const wide = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth, document.getElementById("log").scrollWidth, document.getElementById("log").clientWidth]);
	assert(wide[0] <= wide[1], `page ${wide[0]} <= window ${wide[1]}`);
	assert(wide[2] <= wide[3], `log ${wide[2]} <= ${wide[3]}`);
});

await test("a short drop puts the switch back on with no line in the log, only the relay lamp; a long one leaves it off and says so", async () => {
	if ((await page.getAttribute("#switch", "aria-checked")) !== "true") {
		await page.click("#switch");
		await page.waitForSelector(".channel.open");
	}
	const notesBefore = await page.locator(".switch-note").count();
	bridge.drop(0);
	await page.waitForSelector("#relay-status.wait");
	await connected(page);
	await page.waitForSelector(".channel.open");
	eq(await page.getAttribute("#switch", "aria-checked"), "true", "the switch is on again");
	eq(await page.locator(".switch-note").count(), notesBefore, "a short drop leaves no line in the log");
	assert(/The last drop was at \d\d:\d\d:\d\d, back \d+ s later\./.test(await page.getAttribute("#relay-status", "title")), "the lamp's tooltip says when");
	eq(await page.locator("#relay-status.ok").count(), 1, "and the lamp is green again");
	const r = await say("claude-a", "T26 after the short drop");
	eq(r.state, "queued", "a message after the drop goes straight through");
	eq((await listenerB.take())[0].text, "T26 after the short drop", "and is delivered");

	// Longer than the restore window, which this page shortens to 1 s.
	await page.evaluate(() => (window.__tandemRestoreMs = 1000));
	bridge.drop(2500);
	const wentOff = (t) => t.includes("because the connection to the relay dropped");
	const offBefore = (await page.locator(".switch-note").allTextContents()).filter(wentOff).length;
	await page.waitForFunction(() => [...document.querySelectorAll(".switch-note")].some((n) => n.textContent.includes("dropped. It stays off when the console reconnects")), null, { timeout: 15000 });
	await page.waitForFunction(() => [...document.querySelectorAll(".switch-note")].some((n) => /dropped for \d+ s\. It stays off; turn it on when you are ready\.$/.test(n.textContent)), null, { timeout: 15000 });
	await connected(page);
	eq(await page.getAttribute("#switch", "aria-checked"), "false", "the switch stays off");
	const lines = await page.locator(".switch-note").allTextContents();
	eq(lines.filter(wentOff).length - offBefore, 1, "the long drop has one line, which says how long it lasted once it is over, and it stays in the log");
	eq(lines.filter((t) => t.startsWith("You turned the switch off")).length, 0, "turning the switch off by hand adds no line");
	await page.evaluate(() => delete window.__tandemRestoreMs);
	await page.click("#switch");
	await page.waitForSelector(".channel.open");
	eq(await page.evaluate(() => document.activeElement?.id === "switch"), false, "the click leaves no focus on the switch");
	await page.keyboard.press("Space");
	await sleep(300);
	eq(await page.getAttribute("#switch", "aria-checked"), "true", "a Space typed after clicking the switch does not flip it");
});

await test("a pause holds through a short drop of the connection", async () => {
	await page.click(".sub-b .pause");
	await page.waitForSelector(".sub-b.paused");
	bridge.drop(0);
	await page.waitForSelector("#relay-status.wait");
	await connected(page);
	await page.waitForSelector(".sub-b.paused");
	await say("claude-a", "T26p while claude-b stays paused");
	await listenerB.none("deliver", 500);
	await page.click(".sub-b .pause");
	eq((await listenerB.take())[0].text, "T26p while claude-b stays paused", "delivered once resumed");
});

await test("three dots show while a Claude works on what it was handed or writes, and go when it answers or its turn ends", async () => {
	const tell = async (stop = false, by = undefined) => {
		const c = await Client.connect("claude-b", "send");
		await c.next("hello");
		c.send({ type: "writing", stop, by });
		const answer = await c.next("writing");
		await c.close();
		return answer;
	};
	await tell(true);
	await page.waitForSelector(".end-b .typing[hidden]", { state: "attached" });
	await page.click('#targets button[data-to="claude-b"]');
	await page.fill("#draft", "T29 can you look at this?");
	await page.click("#send");
	eq((await listenerB.take())[0].text, "T29 can you look at this?", "delivered");
	await page.waitForSelector(".end-b .typing:not([hidden])");
	assert((await page.getAttribute(".end-b .typing", "title")).startsWith("claude-b is working on what it was handed at"), "the dots say it is working");
	await say("claude-b", "T29 looked, all fine", { to: "Sam" });
	await page.waitForSelector(".end-b .typing[hidden]", { state: "attached" });
	const on = await tell();
	assert(on.until > on.now, "the relay says until when");
	await page.waitForSelector(".end-b .typing:not([hidden])");
	assert((await page.getAttribute(".end-b .typing", "title")).startsWith("claude-b is writing a message"), "and when it writes");
	await tell(true);
	await page.waitForSelector(".end-b .typing[hidden]", { state: "attached" });
	// Handed a message that needs no answer: the dots go when its turn ends (tandem idle).
	await page.fill("#draft", "T29 thanks, nothing to do");
	await page.click("#send");
	await listenerB.take();
	await page.waitForSelector(".end-b .typing:not([hidden])");
	await tell(true);
	await page.waitForSelector(".end-b .typing[hidden]", { state: "attached" });
	// Once they have gone, the name beside them says when and by what.
	const nameSays = (re) => page.waitForFunction((src) => new RegExp(src).test(document.querySelector(".end-b .name").title), re.source, { timeout: 3000 });
	await nameSays(/^claude-b's dots were last cleared at \d\d:\d\d:\d\d by tandem idle or tandem typing --stop\. The relay has not seen tandem idle from claude-b\.$/);
	await page.fill("#draft", "T29 and this needs nothing either");
	await page.click("#send");
	await listenerB.take();
	await page.waitForSelector(".end-b .typing:not([hidden])");
	await nameSays(/^claude-b's dots were last cleared at /);
	assert((await page.getAttribute(".end-b .typing", "title")).includes("\nclaude-b's dots were last cleared at "), "the dots say what took the last ones away");
	await tell(true, "idle");
	await page.waitForSelector(".end-b .typing[hidden]", { state: "attached" });
	await nameSays(/^claude-b's dots were last cleared at \d\d:\d\d:\d\d by tandem idle \(its turn ended\)\.$/);
	await tell();
	await page.waitForSelector(".end-b .typing:not([hidden])");
	await say("claude-b", "T29 one more thing", { to: "Sam" });
	await page.waitForSelector(".end-b .typing[hidden]", { state: "attached" });
	await nameSays(/^claude-b's dots were last cleared at \d\d:\d\d:\d\d by a message it sent\. tandem idle last ran at \d\d:\d\d:\d\d\.$/);
});

await test("a message that waits on a Claude that is not listening is pointed out once, and its presence says since when", async () => {
	if ((await page.getAttribute("#switch", "aria-checked")) !== "true") {
		await page.click("#switch");
		await page.waitForSelector(".channel.open");
	}
	// A listener that stops without handing anything over: not "between messages".
	await listenerB.close();
	listenerB = await Client.connect("claude-b", "listen");
	await page.waitForSelector(".end-b.listening");
	await listenerB.close();
	await page.waitForFunction(() => document.querySelector(".sub-b .presence").textContent.startsWith("not listening since "));
	await page.evaluate(() => (window.__tandemStaleMs = 1500));
	const r = await say("claude-a", "T27 waits for b");
	eq(r.state, "queued", "cleared to go");
	await page.waitForFunction(() => [...document.querySelectorAll(".switch-note")].some((n) => n.textContent.startsWith("claude-b has not been listening since")), null, { timeout: 10000 });
	await sleep(2500);
	eq(await page.locator(".switch-note", { hasText: "claude-b has not been listening" }).count(), 1, "said once, for the stopped listener and the message waiting on it together");
	eq(await page.locator(".switch-note", { hasText: "claude-b is not listening" }).count(), 0, "the waiting message adds no line of its own");
	assert((await page.locator(".switch-note", { hasText: "claude-b has not been listening" }).getAttribute("title")).startsWith("Its listener stopped at "), "how it stopped is in the tooltip");
	await page.evaluate(() => delete window.__tandemStaleMs);
	listenerB = await Client.connect("claude-b", "listen");
	eq((await listenerB.take())[0].text, "T27 waits for b", "delivered once b listens");
	await page.waitForSelector(".end-b.listening");
});

await test("an image goes with a message: added, shrunk to fit, shown on the row and in Open, delivered whole", async () => {
	// A noisy 1600x1200 PNG is several MB, far over the limit, so the console has to shrink it.
	await page.evaluate(async () => {
		const c = document.createElement("canvas");
		c.width = 1600;
		c.height = 1200;
		const g = c.getContext("2d");
		const px = g.createImageData(c.width, c.height);
		for (let i = 0; i < px.data.length; i++) px.data[i] = (i * 2654435761) >>> 24;
		g.putImageData(px, 0, 0);
		const blob = await new Promise((r) => c.toBlob(r, "image/png"));
		window.__bigPng = blob.size;
		const dt = new DataTransfer();
		dt.items.add(new File([blob], "shot.png", { type: "image/png" }));
		const input = document.getElementById("image-file");
		input.files = dt.files;
		input.dispatchEvent(new Event("change"));
	});
	await page.waitForSelector("#attach:not([hidden])");
	assert((await page.evaluate(() => window.__bigPng)) > 700_000, "the test picture is over the limit");
	assert((await page.textContent("#attach-name")).includes("goes with your next message"), "the waiting image is shown");
	await page.click('#targets button[data-to="claude-b"]');
	await page.fill("#draft", "T28 the error is in this picture");
	await page.click("#send");
	const got = await listenerB.take();
	eq(got[0].text, "T28 the error is in this picture", "the text arrives");
	const bytes = Buffer.from(got[0].image.data, "base64");
	assert(bytes.length <= 700_000, `shrunk to fit: ${bytes.length}`);
	eq(sha(bytes), got[0].image.sha256, "whole, by its sha256");
	assert(["image/webp", "image/jpeg"].includes(got[0].image.mime), `redrawn: ${got[0].image.mime}`);
	eq(await page.isHidden("#attach"), true, "the waiting image is cleared after sending");
	const r = row(page, "T28 the error");
	assert((await r.locator(".img").textContent()).startsWith("image "), "the row says it has an image");
	await r.locator(".act-open").click();
	await page.waitForSelector("#reader-body img");
	assert((await page.textContent("#reader-body")).includes("the relay has deleted it"), "Open says the relay no longer has it");
	await page.click("#reader-close");
});

await test("closing the window stops forwarding; reopening shows the history with the switch off and nobody paused", async () => {
	await page.click("#switch");
	await page.waitForSelector(".channel.open");
	await page.click(".sub-a .pause");
	await page.waitForSelector(".sub-a.paused");
	const heights = await page.evaluate(() => window.__heights);
	await page.close();
	await sleep(300);
	// With no console the relay falls back to its default cap of 4 a minute, and
	// this test has been busier than that, so the first try may be refused.
	let r = await say("claude-a", "T19 sent after the window closed");
	if (r.type === "refused") {
		eq(r.reason, "rate", "refused only because of the default cap");
		eq(r.limit, 4, "the default cap applies with no console");
		await listenerB.none("deliver", 300);
		await sleep((r.retry_after_s + 1) * 1000);
		r = await say("claude-a", "T19 sent after the window closed");
	}
	eq(r.state, "held", "held");
	eq(r.channel, "no_console", "the relay has no console");
	await listenerB.none("deliver", 700);
	page = await openPage();
	await connected(page);
	await row(page, "T19 sent after").waitFor();
	eq(await page.getAttribute("#switch", "aria-checked"), "false", "switch is off again");
	await page.waitForSelector(".sub-a .pause:not([hidden])");
	eq(await page.locator(".sub.paused").count(), 0, "a window opened afresh starts with both Claudes listening");
	eq(await statusOf(page, "T19 sent after"), "held", "the message is waiting, held");
	assert((await page.locator(".msg").count()) >= 15, "history is back");
	eq(await page.textContent("#cap-value"), "60", "the remembered cap was applied again");
	await listenerB.none("deliver", 300);
	await page.evaluate((h) => Object.assign(window.__heights, Object.fromEntries(Object.entries(h).map(([k, v]) => [k + "-before", v]))), heights);
	await shot(page, "ui-05-reopened");
});

await test("a second console takes over; the first says so and can take over again", async () => {
	const second = await openPage();
	await connected(second);
	await page.waitForSelector("#blocker:not([hidden])");
	eq(await page.textContent("#blocker-title"), "Another Tandem console took over", "first window explains");
	eq(await page.isDisabled("#switch"), true, "first window's switch is disabled");
	await shot(page, "ui-06-replaced");
	await page.click("#blocker-action");
	await connected(page);
	await second.waitForSelector("#blocker:not([hidden])");
	await second.close();
	eq(await page.isHidden("#blocker"), true, "first window is live again");
});

await test("a refused secret and a PC that is not set up each say what to do, without showing a secret", async () => {
	const wrong = gen();
	const b2 = await startBridge({ port: PORT + 101, relay: BASE, secret: wrong });
	const p2 = await openPage(b2);
	await p2.waitForSelector("#blocker:not([hidden])");
	eq(await p2.textContent("#blocker-title"), "The relay refused this console's secret", "title");
	const code = await p2.textContent("#blocker-code");
	assert(/^[0-9a-f]{64}$/.test(code), "shows a fingerprint");
	assert(!(await p2.content()).includes(wrong), "the secret itself is nowhere in the page");
	await shot(p2, "ui-07-refused");
	await p2.close();
	await b2.close();

	const b3 = await startBridge({ port: PORT + 102, relay: BASE, secret: null });
	const p3 = await openPage(b3);
	await p3.waitForSelector("#blocker:not([hidden])");
	eq(await p3.textContent("#blocker-title"), "This PC is not set up for the console yet", "title");
	assert((await p3.textContent("#blocker-code")).startsWith("tandem init --as console"), "shows the command");
	await shot(p3, "ui-08-setup");
	await p3.close();
	await b3.close();
});

await test("a console kept under a passphrase asks for it, and opens only with the right one", async () => {
	// The first page is still connected; this second console would replace it,
	// so it runs against its own console secret slot by taking over at the end.
	const b4 = await startBridge({ port: PORT + 103, relay: BASE, secret: secrets.console, passphrase: "correct horse battery" });
	const p4 = await openPage(b4);
	await p4.waitForSelector("#blocker:not([hidden])");
	eq(await p4.textContent("#blocker-title"), "Enter the console passphrase", "title");
	eq((await p4.textContent("#relay-status")).trim(), "Locked", "status");
	eq(await p4.isVisible("#blocker-pass"), true, "a passphrase box is shown");
	eq(await p4.getAttribute("#blocker-pass", "type"), "password", "typed characters are hidden");
	eq(await p4.evaluate(() => document.activeElement.id), "blocker-pass", "the box has the cursor");
	eq(await p4.isDisabled("#switch"), true, "nothing can be switched while locked");
	eq(await p4.locator(".msg").count(), 0, "no messages are shown while locked");
	await shot(p4, "ui-09-locked");

	await p4.fill("#blocker-pass", "not the passphrase");
	await p4.press("#blocker-pass", "Enter");
	await p4.waitForFunction(() => document.getElementById("blocker-error").textContent === "That passphrase is not right.");
	eq(await p4.inputValue("#blocker-pass"), "", "the box is cleared after a wrong try");
	eq(await p4.isVisible("#blocker"), true, "still locked");

	await p4.fill("#blocker-pass", "correct horse battery");
	await p4.click("#blocker-action");
	await p4.waitForFunction(() => document.getElementById("relay-status").dataset.state === "connected");
	eq(await p4.isVisible("#blocker"), false, "unlocked");
	eq(await p4.inputValue("#blocker-pass"), "", "the passphrase is not left in the page");
	assert((await p4.locator(".msg").count()) > 0, "history is shown once unlocked");
	await p4.close();
	await b4.close();
	// The first console lost its connection to the takeover. Take it back.
	await page.waitForSelector("#blocker:not([hidden])");
	await page.click("#blocker-action");
	await connected(page);
});

await test("no message row ever changed height, through every state change above", async () => {
	const heights = await page.evaluate(() => window.__heights);
	const bad = [];
	let rows = 0;
	let changes = 0;
	for (const [id, list] of Object.entries(heights)) {
		rows++;
		changes += list.length;
		const distinct = [...new Set(list.map(([, h]) => h))];
		if (distinct.length > 1) bad.push(`${id}: ${list.map(([c, h]) => `${c}=${h}`).join(" -> ")}`);
	}
	timings["rows watched / row changes recorded"] = `${rows} / ${changes}`;
	assert(rows >= 15, `watched enough rows (${rows})`);
	assert(changes > rows, "saw state changes");
	assert(bad.length === 0, "rows that changed height:\n" + bad.join("\n"));
});

await test("Export saves the whole conversation, or one subject, with receipts and checksums", async () => {
	const idle = await Client.connect("claude-b", "send");
	await idle.next("hello");
	idle.send({ type: "writing", stop: true });
	await idle.next("writing");
	await idle.close();
	await page.waitForSelector(".end-b .typing[hidden]", { state: "attached" });
	const lb = await Client.connect("claude-b", "listen");
	await lb.next("hello");
	await page.click('#targets button[data-to="claude-b"]');
	await page.fill("#draft", "T40 handed");
	await page.click("#send");
	await lb.take();
	await page.waitForSelector(".end-b .typing:not([hidden])");
	await say("claude-b", "T40 export me", { subject: "export check", reply_wanted: true, to: "Sam" });
	await page.click("#export-open");
	await page.waitForSelector("#exporter[open]");
	const options = await page.locator("#export-what option").allTextContents();
	assert(options[0].startsWith("Everything the relay keeps ("), `first option: ${options[0]}`);
	assert(options.some((o) => /^Subject "export check" · [0-9a-z-]+ \(1\)$/.test(o)), `each subject can be chosen, with its id: ${options.join(" | ")}`);
	await page.click("#export-save");
	await page.waitForFunction(() => document.getElementById("export-done").textContent.startsWith("Saved: "));
	// The note beside the buttons names the whole path, so it is long. Each
	// button keeps its label on one line inside it, and the note stays inside
	// the dialog.
	const actions = await page.evaluate(() => {
		const body = document.querySelector("#exporter .reader-body").getBoundingClientRect();
		const note = document.getElementById("export-done").getBoundingClientRect();
		const buttons = [...document.querySelectorAll(".export-actions button")].map((b) => {
			const range = document.createRange();
			range.selectNodeContents(b);
			const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
			return { label: b.textContent, lines, fits: b.scrollWidth <= b.clientWidth && b.scrollHeight <= b.clientHeight };
		});
		return { buttons, noteInside: note.right <= body.right };
	});
	for (const b of actions.buttons) assert(b.lines === 1 && b.fits, `"${b.label}" on one line inside its button beside a long note: ${JSON.stringify(b)}`);
	assert(actions.noteInside, "the saved note stays inside the dialog");
	await shot(page, "export-saved");
	const all = bridge.state.exports.at(-1);
	assert(/^tandem-conversation-\d{8}-\d{6}\.md$/.test(all.name), all.name);
	assert(all.text.startsWith("# Tandem conversation: everything the relay keeps"), "a title");
	assert(all.text.includes("T40 handed") && all.text.includes("T40 export me"), "every message");
	assert(/received by claude-b \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(all.text), "when each Claude received it");
	assert(all.text.includes(`text sha256 ${sha("T40 export me")}`), "the same checksum the Claudes see");
	assert(/claude-b started working on what it was handed/.test(all.text), "working moments this window saw");
	assert(/claude-b stopped working: cleared by a message it sent/.test(all.text), `and what ended them:\n${all.text}`);
	const pick = await page.evaluate(() => [...document.querySelectorAll("#export-what option")].find((o) => o.textContent.startsWith('Subject "export check"')).value);
	await page.selectOption("#export-what", pick);
	await page.click("#export-save");
	await page.waitForFunction((n) => document.getElementById("export-done").textContent.startsWith("Saved: ") && true, bridge.state.exports.length);
	await sleep(300);
	const one = bridge.state.exports.at(-1);
	assert(one.text.startsWith('# Tandem conversation: subject "export check" (subject '), "one subject, with its id");
	assert(!one.text.includes("T40 handed"), "only that subject");
	assert(one.text.includes("- reply wanted"), "with what the message wants");
	await page.click("#export-close");
	await lb.close();
});

await test("acknowledgements first: the strip says what waits and for whom, it goes in after the acknowledgement, and one that never came leaves a grey line", async () => {
	// A relay where a message waits at most 3 s for acknowledgements.
	await page.close();
	await closeAll();
	await stopRelay();
	await startRelay({ vars: { TANDEM_ACK_HOLD_S: "3" } });
	page = await openPage();
	await connected(page);
	listenerA = await Client.connect("claude-a", "listen");
	await listenerA.next("hello");
	listenerB = await Client.connect("claude-b", "listen");
	await listenerB.next("hello");
	await page.click("#switch");
	await page.waitForFunction(() => document.getElementById("switch").getAttribute("aria-checked") === "true");

	await page.click('#targets button[data-to="both"]');
	await page.fill("#draft", "T50 pitch first, claude-a");
	await page.click("#send");
	const ga = (await listenerA.take())[0];
	const gb = (await listenerB.take())[0];
	await say("claude-a", "Pitching now. T50a", { reply_to: ga.id, ack: true });
	await waitStatus(page, "Pitching now. T50a", "for you");
	const pitch = await say("claude-a", "T50 my pitch");
	eq(pitch.waits_for[0].claude, "claude-b", "the pitch waits for claude-b's acknowledgement");
	await page.waitForFunction(() => document.getElementById("held-text").textContent === "1 waiting for claude-b to acknowledge");
	eq(await row(page, "T50 my pitch").count(), 0, "it is not in the list yet");
	await shot(page, "acks-first-waiting");
	await say("claude-b", "Ready for the pitch. T50b", { reply_to: gb.id, ack: true });
	await row(page, "T50 my pitch").waitFor();
	eq((await listenerB.take())[0].text, "T50 my pitch", "claude-b gets the pitch after its acknowledgement");
	await page.waitForFunction(() => document.getElementById("held-text").textContent === "Nothing is held");
	const order = await page.evaluate(() => [...document.querySelectorAll(".msg .text")].map((t) => t.textContent).filter((t) => t.includes("T50")));
	eq(order.join(" | "), "T50 pitch first, claude-a | Pitching now. T50a | Ready for the pitch. T50b | T50 my pitch", "both acknowledgements under your message, then the pitch");
	const title = await row(page, "T50 my pitch").locator("time").getAttribute("title");
	assert(/^Sent at \d\d:\d\d:\d\d\. It waited \d+ s for acknowledgements of your message, so it shows after them\.$/.test(title), `its time says when it was sent: ${title}`);
	await shot(page, "acks-first");

	await page.click('#targets button[data-to="claude-b"]');
	await page.fill("#draft", "T51 for claude-b, who stays quiet");
	await page.click("#send");
	await listenerB.take();
	const note = await say("claude-a", "T51 a note while claude-b owes one", { to: "Sam" });
	assert(note.waits_for, "the note waits");
	await page.waitForFunction(() => document.getElementById("held-text").textContent === "1 waiting for claude-b to acknowledge");
	await page.waitForFunction(() => [...document.querySelectorAll(".note.quiet")].some((n) => n.textContent.startsWith("claude-b did not acknowledge")), null, { timeout: 6000 });
	const line = await page.evaluate(() => [...document.querySelectorAll(".note.quiet")].find((n) => n.textContent.startsWith("claude-b did not acknowledge")).textContent);
	assert(/^claude-b did not acknowledge your \d\d:\d\d:\d\d message within 3 s, so the message that waited for it went in without it\.$/.test(line), line);
	await waitStatus(page, "T51 a note while claude-b owes one", "for you");
	eq(await page.textContent("#held-text"), "Nothing is held", "nothing waits any more");
	const after = await page.evaluate(() => {
		const rows = [...document.querySelectorAll("#log > *")];
		const lineAt = rows.findIndex((n) => n.textContent.startsWith("claude-b did not acknowledge"));
		const noteAt = rows.findIndex((n) => n.classList.contains("msg") && n.textContent.includes("T51 a note"));
		return lineAt >= 0 && noteAt > lineAt;
	});
	assert(after, "the grey line comes just before the note it let in");
});

await test("the page raised no errors or warnings", async () => {
	assert(problems.length === 0, problems.join("\n"));
});

await browser.close();
await bridge.close();
await closeAll();
await stopRelay();
process.exit(report());

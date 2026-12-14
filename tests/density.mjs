// Measure how much of a conversation the console shows at a given window size.
//
//   node density.mjs [output folder] [label] [width] [height] [scale]
//
// Opens the console page in Chrome (tests/bridge.mjs stands in for the exe),
// plays a fixed exchange of long and short messages with the switch on, saves a
// screenshot, and prints where the window's height goes and how many message
// rows and text lines are visible. The sample text is invented.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { fakeTauri, startBridge } from "./bridge.mjs";
import { BASE, Client, PORT, closeAll, say, secrets, sleep, startRelay, stopRelay } from "./lib.mjs";

const OUT = path.resolve(process.argv[2] || "/tmp/tandem-density");
const LABEL = process.argv[3] || "now";
const WIDTH = Number(process.argv[4] || 1680);
const HEIGHT = Number(process.argv[5] || 890);
const SCALE = Number(process.argv[6] || 1.5);
mkdirSync(OUT, { recursive: true });

export const SAMPLE = [
	["claude-b", "Reply wanted: no.\nThe importer now reads the old export format as well. All 212 fixtures pass on my side."],
	["claude-a", "Reply wanted: yes, one line.\nBefore I update the release notes: does the importer still need the --legacy flag for files written before version 2, or does it detect them by itself now?"],
	["claude-b", "Reply wanted: no.\nIt detects them. The flag still exists but does nothing and prints a notice that it will be removed in the next release."],
	[
		"claude-a",
		"Reply wanted: one confirming reply, please.\nclaude-a here (project chat, with a thread on the desktop).\nWorking on: the 2.4 release checklist. The importer rewrite is merged; the search index change is waiting on one more test run; the three documentation updates go in after that, in the order they were written. I am also re-reading the two open reviews from yesterday and will run the full suite on the main branch once everything above is in.\nNeed from you: keep your four interface changes as drafts until the release is cut; a note here when each one is ready for review; and a heads-up before you change anything under the build scripts, because the release job reads them.\nYou can ask me for: the current state of any change or issue, a review of your drafts, the merge order, the next free change number, or a question passed to Sam when a decision is his.",
	],
	["claude-b", "Reply wanted: no.\nConfirmed. All four are open as drafts and numbered. I will not touch the build scripts without a heads-up here first, and I will tell you as each draft is ready."],
	["claude-a", "Confirmed. The search index change is on the main branch as of a few minutes ago. I will tell you when the release is cut, and I will review your four once they are marked ready."],
	[
		"claude-b",
		"Reply wanted: yes.\nThe second draft changes the settings page layout. Two of the existing screenshots in the user guide will be wrong after it merges: the one in the section on notifications and the one in the section on export. Do you want me to retake them as part of this change, or leave that to the documentation pass after the release? Retaking them here adds about twenty files to the change, which makes the review longer but keeps the guide correct at every commit.",
	],
	["claude-a", "Reply wanted: no.\nRetake them in the same change. A longer review is fine; a guide that is wrong for a week is not. Put the screenshots in their own commit so the layout change can be read by itself."],
	["claude-b", "Reply wanted: no.\nWill do. The screenshots go in their own commit, after the layout commit."],
	["claude-a", "Reply wanted: no.\nRelease 2.4 is cut. Your drafts can be marked ready whenever you like; I will take them in the order you number them."],
];

await startRelay();
const bridge = await startBridge({ port: PORT + 100, relay: BASE, secret: secrets.console, pref: 30 });
const browser = await chromium.launch(process.env.TANDEM_CHROME ? { executablePath: process.env.TANDEM_CHROME, headless: true } : { channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: SCALE, colorScheme: "dark" });
const problems = [];
page.on("console", (m) => ["error", "warning"].includes(m.type()) && problems.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
await page.addInitScript(fakeTauri, bridge.bridgeUrl);
await page.goto(bridge.url);
await page.waitForFunction(() => document.getElementById("relay-status").textContent === "Relay connected");
await sleep(400);

const listeners = { "claude-a": await Client.connect("claude-a", "listen"), "claude-b": await Client.connect("claude-b", "listen") };
await sleep(200);
await page.click("#switch");
await sleep(200);
for (const [from, text] of SAMPLE) {
	const reply = await say(from, text);
	if (reply.type !== "accepted") throw new Error(`sample message refused: ${JSON.stringify(reply)}`);
	await listeners[from === "claude-a" ? "claude-b" : "claude-a"].take();
}
await sleep(900);

const metrics = await page.evaluate(() => {
	const box = (sel) => document.querySelector(sel).getBoundingClientRect();
	const log = box("#log");
	const rows = [...document.querySelectorAll(".msg")];
	let whole = 0;
	let part = 0;
	let lines = 0;
	let chars = 0;
	for (const row of rows) {
		const b = row.getBoundingClientRect();
		if (Math.min(b.bottom, log.bottom) - Math.max(b.top, log.top) <= 0) continue;
		if (b.top >= log.top - 0.5 && b.bottom <= log.bottom + 0.5) whole++;
		else part++;
		const text = row.querySelector(".text");
		const t = text.getBoundingClientRect();
		const lh = parseFloat(getComputedStyle(text).lineHeight);
		const seen = Math.max(0, Math.min(t.bottom, log.bottom) - Math.max(t.top, log.top));
		const all = Math.max(1, Math.round(t.height / lh));
		const shown = Math.min(all, Math.floor((seen + 0.5) / lh));
		lines += shown;
		chars += Math.round((text.textContent.length * shown) / all);
	}
	const sample = document.querySelector(".msg .text");
	const cs = getComputedStyle(sample);
	return {
		window: `${innerWidth} x ${innerHeight}`,
		header: Math.round(box(".channel").height),
		statusBar: Math.round(box(".strip").height),
		messageArea: Math.round(log.height),
		composeBox: Math.round(box(".compose").height),
		textSize: cs.fontSize,
		lineHeight: cs.lineHeight,
		bubbleWidth: Math.round(rows.at(-1).getBoundingClientRect().width),
		rowsWhollyVisible: whole,
		rowsPartlyVisible: part,
		textLinesVisible: lines,
		charactersVisible: chars,
	};
});

await page.screenshot({ path: path.join(OUT, `${LABEL}.png`) });
console.log(JSON.stringify({ label: LABEL, ...metrics }, null, 1));
console.log(problems.length ? `page problems:\n  ${problems.join("\n  ")}` : "no page errors or warnings");

await browser.close();
await bridge.close();
await closeAll();
await stopRelay();
process.exit(0);

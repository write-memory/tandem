// End-to-end tests for the Tandem Listener (run here as `tandem host`, the
// same thing the tray app runs) and `tandem wait`, against a local relay.
//
//   node tray.mjs
//
// One PC holds both Claudes' secrets, like a PC where two chats run. The
// Tandem Listener holds the relay connection for both; each chat's
// `tandem wait` gets its messages through it.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { BASE, Client, assert, enrolled, eq, group, report, secrets, sha, sleep } from "./lib.mjs";

const BIN = path.resolve(process.env.TANDEM_BIN || path.join(import.meta.dirname, "../target/debug/tandem"));
if (!existsSync(BIN)) {
	console.error(`no tandem binary at ${BIN}`);
	process.exit(2);
}

const root = mkdtempSync(path.join(tmpdir(), "tandem-tray-"));
const pc = path.join(root, "pc");

/** Run tandem on the PC. Returns the child, its output so far, and a promise for its end. */
function tandem(args, { env = {} } = {}) {
	const child = spawn(BIN, args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, TANDEM_CONFIG_DIR: pc, ...env }, stdio: ["ignore", "pipe", "pipe"] });
	const p = { child, stdout: "", stderr: "" };
	child.stdout.on("data", (d) => (p.stdout += d));
	child.stderr.on("data", (d) => (p.stderr += d));
	p.done = new Promise((resolve) => child.on("exit", (code) => setTimeout(() => resolve({ code, stdout: p.stdout, stderr: p.stderr }), 100)));
	p.running = () => child.exitCode === null && child.signalCode === null;
	p.stop = async () => {
		if (p.running()) child.kill("SIGINT");
		return p.done;
	};
	return p;
}

/** Run tandem with something on its standard input, as a Claude Code hook gets its JSON. */
function tandemWithInput(args, input) {
	const child = spawn(BIN, args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, TANDEM_CONFIG_DIR: pc }, stdio: ["pipe", "pipe", "pipe"] });
	const p = { stdout: "", stderr: "" };
	child.stdout.on("data", (d) => (p.stdout += d));
	child.stderr.on("data", (d) => (p.stderr += d));
	child.stdin.end(input);
	return new Promise((resolve) => child.on("exit", (code) => setTimeout(() => resolve({ code, stdout: p.stdout, stderr: p.stderr }), 100)));
}

/** Wait until `test()` is true, or fail after `ms` saying what was awaited. */
async function until(test, what, ms = 15_000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await test()) return;
		await sleep(100);
	}
	throw new Error(`timed out waiting for ${what}`);
}

const fingerprintOf = (out) => (out.match(/^fingerprint\s+([0-9a-f]{64})$/m) || [])[1];

// Both Claudes' secrets on the one PC, made by tandem init as for real.
for (const who of ["claude-a", "claude-b"]) {
	const init = await tandem(["init", "--as", who, "--relay", BASE]).done;
	if (init.code !== 0) {
		console.error("tandem init failed:\n" + init.stdout + init.stderr);
		process.exit(1);
	}
	enrolled[who] = fingerprintOf(init.stdout);
	// The test's own stand-ins for the Claudes send with the same secrets.
	secrets[who] = readFileSync(path.join(pc, `secret-${who}`), "utf8").trim();
	eq(sha(secrets[who]), enrolled[who], "fingerprint of the secret file");
}

const info = () => JSON.parse(readFileSync(path.join(pc, "listener.json"), "utf8"));

/** The Tandem Listener's control channel. */
async function control() {
	const ws = new WebSocket(`ws://127.0.0.1:${info().port}/control?token=${info().token}`);
	const c = { ws, state: null, states: 0 };
	ws.on("message", (d) => {
		const m = JSON.parse(String(d));
		if (m.type === "state") {
			c.state = m;
			c.states++;
		}
	});
	await new Promise((resolve, reject) => {
		ws.on("open", resolve);
		ws.on("error", reject);
	});
	c.of = (name) => c.state?.claudes.find((x) => x.name === name);
	c.cmd = (cmd, claude) => ws.send(JSON.stringify(claude ? { cmd, claude } : { cmd }));
	c.close = () => ws.close();
	await until(() => c.state, "the first state");
	return c;
}

let con;
let host;
let ctl;

async function openConsole() {
	con = await Client.connect("console", "");
	await con.next("hello");
	con.send({ type: "limit", per_minute: 60 });
	con.send({ type: "gate", open: true });
	await con.next("state");
}

/** Wait until the console's latest view of one Claude passes `test`. */
async function presence(name, test, what, ms = 15_000) {
	let last = null;
	const end = Date.now() + ms;
	for (;;) {
		for (const s of con.queue.filter((m) => m.type === "state")) last = s.presence[name];
		con.drop("state");
		if (last && test(last)) return last;
		if (Date.now() >= end) break;
		const s = await con.next("state", Math.max(100, end - Date.now())).catch(() => null);
		if (s) con.queue.push(s);
	}
	throw new Error(`console never saw ${name} ${what}; last: ${JSON.stringify(last)}`);
}

async function startHost() {
	host = tandem(["host"]);
	await until(() => /Tandem Listener on 127\.0\.0\.1:\d+/.test(host.stdout), "tandem host to start");
	ctl = await control();
	await until(() => ctl.of("claude-a")?.state === "listening" && ctl.of("claude-b")?.state === "listening", "both Claudes listening in the Tandem Listener");
}

/** A message from claude-b to claude-a, as the test's stand-in sends it. */
async function fromB(text, extra = {}) {
	const c = await Client.connect("claude-b", "send");
	await c.next("hello");
	c.send({ type: "send", text, ...extra });
	const reply = await c.next("accepted");
	await c.close();
	return reply;
}

await group("Tandem Listener and tandem wait", [
	["it finds both Claudes on this PC, listens for them, and the console shows no chat waiting yet", async () => {
		await openConsole();
		await startHost();
		const a = await presence("claude-a", (p) => p.tray === true, "held by the Tandem Listener");
		eq(a.listening, false, "not listening while no chat waits");
		const port = info().port;
		assert(port > 0, "listener.json names a port");
		assert(/claude-a, claude-b/.test(host.stdout), "says which Claudes");
	}],
	["a message stays queued on the relay until the chat waits, and counts as read only once the chat has it", async () => {
		const sent = await fromB("hello through the tray");
		eq(sent.state, "queued", "queued");
		await sleep(600);
		eq(ctl.of("claude-a").held, 0, "nothing is handed to the Tandem Listener while no chat waits");
		const before = con.queue.filter((m) => m.type === "update" && m.message?.id === sent.id && m.message?.state === "delivered");
		eq(before.length, 0, "not marked delivered while no chat waits");
		const w = tandem(["wait", "--as", "claude-a", "--session", "chat-one"]);
		const r = await w.done;
		eq(r.code, 0, "exit code");
		assert(r.stdout.includes("hello through the tray"), "printed the message");
		assert(r.stderr.includes("waiting as claude-a, through the Tandem Listener"), "says it waits through the Tandem Listener");
		await until(() => con.queue.some((m) => m.type === "update" && m.message?.id === sent.id && m.message?.state === "delivered"), "the console to see it delivered");
		await until(() => ctl.of("claude-a")?.held === 0, "the Tandem Listener to let it go");
	}],
	["a waiting chat shows as listening in the console, with its session, and as gone a few seconds after it stops", async () => {
		con.drop("state");
		const w = tandem(["wait", "--as", "claude-a", "--session", "chat-two"]);
		const p = await presence("claude-a", (x) => x.listening, "listening");
		eq(p.session, "chat-two", "session");
		eq(p.tray, true, "through the Tandem Listener");
		await until(() => ctl.of("claude-a")?.chat === true, "the tray to show the chat waiting");
		const status = await tandem(["status", "--as", "claude-b"]).done;
		assert(/listening \(session chat-two\), through the Tandem Listener/.test(status.stdout), "status says so: " + status.stdout);
		const t0 = Date.now();
		await w.stop();
		await presence("claude-a", (x) => !x.listening && x.tray, "no longer listening", 15_000);
		assert(Date.now() - t0 >= 3000, "not before the grace period");
	}],
	["stopping a Claude in the Tandem Listener closes its connection; a waiting chat is told, keeps waiting, and gets what came once it is started", async () => {
		const w = tandem(["wait", "--as", "claude-a"]);
		await until(() => ctl.of("claude-a")?.chat, "the chat to wait");
		ctl.cmd("stop", "claude-a");
		await until(() => /claude-a is stopped in the Tandem Listener/.test(w.stderr), "the chat to be told");
		await presence("claude-a", (x) => !x.tray && !x.listening, "without the Tandem Listener");
		eq(ctl.of("claude-b").state, "listening", "claude-b keeps listening");
		const sent = await fromB("sent while stopped");
		await sleep(800);
		assert(w.running(), "the chat keeps waiting");
		ctl.cmd("start", "claude-a");
		const r = await w.done;
		eq(r.code, 0, "exit code");
		assert(r.stdout.includes("sent while stopped"), "got what waited");
		assert(r.stdout.includes(sent.id), "with its id");
	}],
	["toggle stops everything when anything listens, and starts everything otherwise", async () => {
		ctl.cmd("toggle");
		await until(() => !ctl.of("claude-a").on && !ctl.of("claude-b").on, "both stopped");
		eq(ctl.of("claude-a").state, "stopped", "word");
		ctl.cmd("toggle");
		await until(() => ctl.of("claude-a").state === "listening" && ctl.of("claude-b").state === "listening", "both listening again");
	}],
	["the newest wait for a Claude takes over, and the older one ends with code 4", async () => {
		const first = tandem(["wait", "--as", "claude-b"]);
		await until(() => ctl.of("claude-b")?.chat, "the first chat to wait");
		const second = tandem(["wait", "--as", "claude-b"]);
		const r = await first.done;
		eq(r.code, 4, "exit code of the older one");
		assert(r.stderr.includes("another listener for claude-b took over"), "says why");
		assert(second.running(), "the newer one keeps waiting");
		await second.stop();
	}],
	["only a chat with the secret gets in, and only the token controls it", async () => {
		const refused = (url) =>
			new Promise((resolve) => {
				const ws = new WebSocket(url);
				ws.on("unexpected-response", (_q, res) => resolve(res.statusCode));
				ws.on("open", () => {
					ws.close();
					resolve(101);
				});
				ws.on("error", () => resolve(0));
			});
		const port = info().port;
		const nonce = "ab".repeat(16);
		eq(await refused(`ws://127.0.0.1:${port}/wait?client=claude-a&nonce=${nonce}&proof=${"0".repeat(64)}`), 401, "a wrong proof");
		const proof = sha(`tandem-wait-v1\n${secrets["claude-a"]}\n${nonce}`);
		const other = "cd".repeat(16);
		eq(await refused(`ws://127.0.0.1:${port}/wait?client=claude-zz&nonce=${other}&proof=${sha(`tandem-wait-v1\n${secrets["claude-a"]}\n${other}`)}`), 404, "a Claude this PC has no secret for");
		eq(await refused(`ws://127.0.0.1:${port}/control?token=${"0".repeat(64)}`), 401, "a wrong token");
		// The right proof works once, and the host proves itself back.
		const ws = new WebSocket(`ws://127.0.0.1:${port}/wait?client=claude-a&nonce=${nonce}&proof=${proof}`);
		const first = await new Promise((resolve, reject) => {
			ws.on("message", (d) => resolve(JSON.parse(String(d))));
			ws.on("error", reject);
		});
		eq(first.type, "host", "first frame");
		eq(first.proof, sha(`tandem-host-v1\n${secrets["claude-a"]}\n${nonce}`), "the Tandem Listener's proof");
		ws.close();
		eq(await refused(`ws://127.0.0.1:${port}/wait?client=claude-a&nonce=${nonce}&proof=${proof}`), 401, "the same proof again");
	}],
	["a second tandem host asks the first to start listening, and leaves", async () => {
		ctl.cmd("stop", "claude-a");
		await until(() => ctl.of("claude-a").state === "stopped", "claude-a stopped");
		const second = await tandem(["host"]).done;
		eq(second.code, 0, "exit code");
		assert(second.stdout.includes("already runs"), "says one already runs");
		await until(() => ctl.of("claude-a").state === "listening", "claude-a listening again");
		assert(host.running(), "the first one keeps running");
	}],
	["tandem listen goes through the Tandem Listener while it runs", async () => {
		const l = tandem(["listen", "--as", "claude-a"]);
		await until(() => ctl.of("claude-a")?.chat, "the listen to wait through it");
		assert(l.stderr.includes("the Tandem Listener runs on this PC"), "says so: " + l.stderr);
		await fromB("for the listen");
		const r = await l.done;
		eq(r.code, 0, "exit code");
		assert(r.stdout.includes("for the listen"), "printed it");
	}],
	["quitting the Tandem Listener ends every waiting chat's wait with code 9, and what comes meanwhile waits on the relay", async () => {
		const wa = tandem(["wait", "--as", "claude-a"]);
		const wb = tandem(["wait", "--as", "claude-b"]);
		await until(() => ctl.of("claude-a")?.chat && ctl.of("claude-b")?.chat, "both chats to wait");
		// One of them stopped in the Tandem Listener: its wait ends too.
		ctl.cmd("stop", "claude-b");
		await until(() => ctl.of("claude-b")?.state === "stopped", "claude-b stopped");
		ctl.close();
		const end = await host.stop();
		eq(end.code, 0, "tandem host exit code");
		assert(!existsSync(path.join(pc, "listener.json")), "listener.json is removed");
		for (const [who, w] of [["claude-a", wa], ["claude-b", wb]]) {
			const r = await w.done;
			eq(r.code, 9, `${who}'s wait exit code`);
			assert(r.stderr.includes("the Tandem Listener on this PC was quit, and this listener stopped with it"), `${who} says why: ` + r.stderr);
			assert(r.stderr.includes("Do not start the listener again until you are asked to"), `${who} is told not to start again`);
		}
		const quit = await presence("claude-a", (x) => !x.listening && !x.tray, "gone");
		eq(quit.stopped_how, "quit", "the relay knows the Tandem Listener was quit, as for an update");
		assert(existsSync(path.join(pc, "listener-quit.json")), "the Quit is noted on this PC");
		const sent = await fromB("while the tray was quit");
		eq(sent.peer_stopped_how, "quit", "the other Claude is told its Tandem Listener was quit");
		// A chat that missed its exit code 9 cannot start listening again by mistake.
		for (const cmd of ["wait", "listen"]) {
			const again = await tandem([cmd, "--as", "claude-a", "--timeout", "20"]).done;
			eq(again.code, 9, `tandem ${cmd} after the Quit ends at once with code 9`);
			assert(/was quit at .* and has not been started since/.test(again.stderr), `tandem ${cmd} says since when: ` + again.stderr);
			assert(again.stderr.includes("Do not start the listener again until you are asked to"), `tandem ${cmd} says not to start again`);
		}
		const statusHere = await tandem(["status", "--as", "claude-a"]).done;
		assert(/on this PC\s+the Tandem Listener was quit at .* and has not been started since/.test(statusHere.stdout), "status on this PC says so: " + statusHere.stdout);
		const statusOther = await tandem(["status", "--as", "claude-b"]).done;
		assert(/claude-a, not listening.*when the Tandem Listener on its PC was quit/.test(statusOther.stdout), "the other Claude's status says so: " + statusOther.stdout);
		await startHost();
		assert(!existsSync(path.join(pc, "listener-quit.json")), "starting the Tandem Listener again clears it");
		const back = await presence("claude-a", (x) => x.tray, "held by the Tandem Listener again");
		eq(back.stopped_how, "back", "the relay knows it is back");
		const w = tandem(["wait", "--as", "claude-a"]);
		const r = await w.done;
		eq(r.code, 0, "the next wait's exit code");
		assert(r.stdout.includes(sent.id), "gets what came meanwhile");
	}],
	["tandem idle clears the dots of the Claude whose wait runs in this chat, whatever --as says", async () => {
		const w = tandem(["wait", "--as", "claude-a", "--session", "dkchat01"]);
		await until(() => ctl.of("claude-a")?.chat, "the chat to wait");
		const shown = await tandem(["typing", "--as", "claude-a"]).done;
		eq(shown.code, 0, "dots shown for claude-a");
		// A Stop hook on a shared PC names the other Claude, and gets the chat's session on its input.
		const hook = await tandemWithInput(["idle", "--as", "claude-b"], JSON.stringify({ session_id: "dkchat01-0000-4000-8000-000000000000", hook_event_name: "Stop" }));
		eq(hook.code, 0, "exit code");
		assert(hook.stdout.includes("no longer shows claude-a"), "claude-a's dots go: " + hook.stdout + hook.stderr);
		assert(hook.stderr.includes("this chat runs tandem wait as claude-a"), "and it says why");
		// From another chat, the hook leaves claude-a's dots alone, even with --as claude-a.
		await tandem(["typing", "--as", "claude-a"]).done;
		const other = await tandemWithInput(["idle", "--as", "claude-a"], JSON.stringify({ session_id: "otherchat-1", hook_event_name: "Stop" }));
		eq(other.code, 0, "exit code from another chat");
		assert(other.stdout.includes("runs in another chat (session dkchat01)"), "says it is another chat: " + other.stdout);
		const status = await tandem(["status", "--as", "claude-a"]).done;
		assert(/dots\s+yours: shown/.test(status.stdout), "claude-a's dots are still up: " + status.stdout);
		// With --session, as outside Claude Code.
		const plain = await tandem(["idle", "--as", "claude-b", "--session", "dkchat01"]).done;
		assert(plain.stdout.includes("no longer shows claude-a"), "--session works the same: " + plain.stdout);
		await w.stop();
	}],
	["when the Tandem Listener dies without quitting, a waiting chat waits for it to come back, and gets what came meanwhile", async () => {
		const w = tandem(["wait", "--as", "claude-a"]);
		await until(() => ctl.of("claude-a")?.chat, "the chat to wait");
		ctl.close();
		host.child.kill("SIGKILL");
		await host.done;
		await until(() => /the Tandem Listener ended the connection/.test(w.stderr), "the chat to notice: " + w.stderr);
		await presence("claude-a", (x) => !x.listening && !x.tray, "gone");
		const sent = await fromB("while the tray was down");
		await sleep(2500);
		assert(w.running(), "keeps waiting");
		await startHost();
		const r = await w.done;
		eq(r.code, 0, "exit code");
		assert(r.stdout.includes(sent.id), "got what came meanwhile");
		assert(r.stderr.includes("the Tandem Listener is back"), "says it is back");
	}],
	["with no Tandem Listener, tandem wait waits for one and tandem listen goes straight to the relay; a listen that was running is taken over and waits through it", async () => {
		// Gone without a Quit (after a Quit, both refuse to start: see above).
		ctl.close();
		host.child.kill("SIGKILL");
		await host.done;
		const w = tandem(["wait", "--as", "claude-b", "--timeout", "4"]);
		const r = await w.done;
		eq(r.code, 3, "a wait with nothing ends at its timeout");
		assert(r.stderr.includes("the Tandem Listener is not running on this PC"), "says it is not running");
		con.drop("state");
		const l = tandem(["listen", "--as", "claude-a"]);
		const p = await presence("claude-a", (x) => x.listening, "listening straight to the relay");
		eq(p.tray, false, "not through the Tandem Listener");
		await startHost();
		await until(() => /holds the connection now/.test(l.stderr), "the listen to switch over");
		assert(l.running(), "the listen keeps going");
		await until(() => ctl.of("claude-a")?.chat, "and waits through it");
		await fromB("after the switch");
		const done = await l.done;
		eq(done.code, 0, "exit code");
		assert(done.stdout.includes("after the switch"), "printed it");
	}],
	["the relay refusing a Claude's secret stops it in the Tandem Listener, and a waiting chat ends with code 6", async () => {
		ctl.close();
		await host.stop();
		// A third Claude this relay does not know.
		const init = await tandem(["init", "--as", "claude-c"]).done;
		eq(init.code, 0, "init");
		await startHostAnyway();
		await until(() => ctl.of("claude-c")?.state === "refused", "claude-c refused");
		const w = tandem(["wait", "--as", "claude-c"]);
		const r = await w.done;
		eq(r.code, 6, "exit code");
		assert(r.stderr.includes("the relay refused this PC's secret for claude-c"), "says why");
		assert(r.stderr.includes("tandem forget --as claude-c"), "says how to take it off this PC");
		eq(ctl.of("claude-a").state, "listening", "the others keep listening");
	}],
	["tandem forget takes a refused Claude off this PC: its secret goes, the Tandem Listener drops it, and Start all does not bring it back", async () => {
		const states = ctl.states;
		const r = await tandem(["forget", "--as", "claude-c"]).done;
		eq(r.code, 0, "exit code");
		assert(r.stdout.includes("removed claude-c's secret from this PC"), "says the secret went: " + r.stdout);
		assert(r.stdout.includes("the Tandem Listener here no longer listens for claude-c"), "says the Listener dropped it");
		assert(r.stdout.includes("tandem init --as claude-c"), "says how to bring it back");
		assert(!existsSync(path.join(pc, "secret-claude-c")), "the secret file is gone");
		await until(() => ctl.states > states && !ctl.of("claude-c"), "claude-c to leave the Tandem Listener's state");
		ctl.cmd("start");
		ctl.cmd("start", "claude-c");
		await sleep(500);
		eq(ctl.of("claude-c"), undefined, "Start all and Start claude-c do not bring it back");
		eq(ctl.of("claude-a").state, "listening", "claude-a keeps listening");
		eq(ctl.of("claude-b").state, "listening", "claude-b keeps listening");
		const again = await tandem(["forget", "--as", "claude-c"]).done;
		eq(again.code, 0, "a second forget is no error");
		assert(again.stdout.includes("this PC held no secret for claude-c"), "and says there was none: " + again.stdout);
		const config = JSON.parse(readFileSync(path.join(pc, "config.json"), "utf8"));
		eq(config.client, "claude-a", "this PC's default Claude is left alone");
	}],
	["a chat still waiting for a Claude taken off this PC ends with code 6 and is told not to start again", async () => {
		const w = tandem(["wait", "--as", "claude-b"]);
		await until(() => ctl.of("claude-b")?.chat, "claude-b's chat to wait");
		const r = await tandem(["forget", "--as", "claude-b"]).done;
		eq(r.code, 0, "forget");
		const done = await w.done;
		eq(done.code, 6, "the wait's exit code");
		assert(done.stderr.includes("claude-b was taken off this PC"), "says why: " + done.stderr);
		assert(done.stderr.includes("Do not start it again on this PC"), "and not to start again");
		eq(ctl.of("claude-b"), undefined, "the Tandem Listener dropped claude-b");
		eq(ctl.of("claude-a").state, "listening", "claude-a keeps listening");
		const next = await tandem(["wait", "--as", "claude-b", "--timeout", "5"]).done;
		eq(next.code, 1, "a new wait for it does not start");
		assert(next.stderr.includes("no secret for claude-b"), "and says there is no secret: " + next.stderr);
	}],
]);

async function startHostAnyway() {
	host = tandem(["host"]);
	await until(() => /Tandem Listener on 127\.0\.0\.1:\d+/.test(host.stdout), "tandem host to start");
	ctl = await control();
}

ctl?.close();
await host?.stop();
process.exit(report());

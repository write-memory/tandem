// Shared helpers for the Tandem tests: a local relay (wrangler dev) and a
// small WebSocket client that speaks the relay protocol.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import WebSocket from "ws";

export const PORT = Number(process.env.TANDEM_TEST_PORT || 8799);
export const RELAY_DIR = path.resolve(import.meta.dirname, "../relay");
export const BASE = `ws://127.0.0.1:${PORT}`;

export const gen = () => randomBytes(32).toString("hex");
export const sha = (s) => createHash("sha256").update(s).digest("hex");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The relay's settings in these tests: the two Claude names and the operator's name. */
export const NAMES = ["claude-a", "claude-b"];
export const OPERATOR_NAME = "Sam";
export const keyVarFor = (client) => `TANDEM_KEY_${client.toUpperCase().replace(/-/g, "_")}`;

/** Secrets the test clients connect with. Tests may replace entries before the relay starts. */
export const secrets = { console: gen(), "claude-a": gen(), "claude-b": gen() };
/** Fingerprints the relay is started with. Defaults to the fingerprints of `secrets`. */
export const enrolled = {};

let relay = null;
let stateDir = null;

/**
 * Start a local relay. `keep` reuses the storage of the previous start (for
 * restart tests). `vars` replaces the default settings: give a value of null
 * to leave a setting out.
 */
export async function startRelay({ keep = false, vars = {}, dir = RELAY_DIR } = {}) {
	if (!keep || !stateDir) stateDir = mkdtempSync(path.join(tmpdir(), "tandem-relay-"));
	const key = (name) => enrolled[name] || sha(secrets[name]);
	const settings = {
		TANDEM_CLAUDES: NAMES.join(","),
		TANDEM_OPERATOR: OPERATOR_NAME,
		[keyVarFor("console")]: key("console"),
		[keyVarFor(NAMES[0])]: key(NAMES[0]),
		[keyVarFor(NAMES[1])]: key(NAMES[1]),
		// Acknowledgements first is off here: most tests check other rules, and
		// their Claudes never acknowledge the operator's messages. The tests of
		// it turn it on (null leaves the setting out: the relay's 60 s).
		TANDEM_ACK_HOLD_S: "0",
		...vars,
	};
	// The settings and fingerprints are handed to the local relay on its command
	// line, so no secrets file is ever written into the project.
	const varArgs = Object.entries(settings)
		.filter(([, value]) => value !== null)
		.flatMap(([name, value]) => ["--var", `${name}:${value}`]);
	relay = spawn(
		"npx",
		[
			"wrangler", "dev",
			"--port", String(PORT),
			"--ip", "127.0.0.1",
			"--inspector-port", String(PORT + 1000),
			"--persist-to", stateDir,
			...varArgs,
			"--show-interactive-dev-session=false",
		],
		{ cwd: dir, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", NO_COLOR: "1" }, detached: true },
	);
	let log = "";
	relay.stdout.on("data", (d) => (log += d));
	relay.stderr.on("data", (d) => (log += d));
	if (process.env.TANDEM_RELAY_LOG) { relay.stdout.on("data", (d) => process.stderr.write(d)); relay.stderr.on("data", (d) => process.stderr.write(d)); }
	const deadline = Date.now() + 90_000;
	while (Date.now() < deadline) {
		if (/Ready on/.test(log)) return;
		if (relay.exitCode !== null) break;
		await sleep(150);
	}
	throw new Error("relay did not start:\n" + log);
}

export async function stopRelay({ keep = false } = {}) {
	if (relay) {
		try {
			process.kill(-relay.pid, "SIGTERM");
		} catch {}
		await sleep(700);
		try {
			process.kill(-relay.pid, "SIGKILL");
		} catch {}
		relay = null;
	}
	if (!keep) {
		if (stateDir) rmSync(stateDir, { recursive: true, force: true });
		stateDir = null;
	}
}

const open = [];

export class Client {
	/** Resolves with a connected client, or rejects with { status } when the handshake is refused. */
	static connect(client, mode, opts = {}) {
		const secret = "secret" in opts ? opts.secret : secrets[client];
		const url = `${BASE}/ws?client=${encodeURIComponent(client)}${mode ? `&mode=${mode}` : ""}${opts.session ? `&session=${encodeURIComponent(opts.session)}` : ""}`;
		const headers = secret === null ? {} : { Authorization: `Bearer ${secret}` };
		return new Promise((resolve, reject) => {
			const ws = new WebSocket(url, { headers });
			const c = new Client(ws, client);
			ws.on("unexpected-response", (_req, res) => {
				res.resume();
				reject({ status: res.statusCode });
			});
			ws.on("error", (err) => reject(err));
			ws.on("open", () => {
				if (opts.ping) c.pinger = setInterval(() => ws.readyState === 1 && ws.send("ping"), opts.ping);
				open.push(c);
				resolve(c);
			});
		});
	}

	constructor(ws, name) {
		this.ws = ws;
		this.name = name;
		this.queue = [];
		this.waiters = [];
		this.pongs = 0;
		this.closed = new Promise((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: String(reason) })));
		ws.on("message", (data) => {
			const text = String(data);
			if (text === "pong") return void this.pongs++;
			const msg = JSON.parse(text);
			msg._at = performance.now();
			const i = this.waiters.findIndex((w) => w.type === msg.type);
			if (i >= 0) this.waiters.splice(i, 1)[0].resolve(msg);
			else this.queue.push(msg);
		});
	}

	send(obj) {
		this.ws.send(JSON.stringify(obj));
		return performance.now();
	}

	/** The next message of this type (already received or yet to come). */
	next(type, ms = 3000) {
		const i = this.queue.findIndex((m) => m.type === type);
		if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0]);
		return new Promise((resolve, reject) => {
			const w = { type, resolve };
			this.waiters.push(w);
			setTimeout(() => {
				const j = this.waiters.indexOf(w);
				if (j >= 0) {
					this.waiters.splice(j, 1);
					reject(new Error(`${this.name}: no "${type}" within ${ms} ms`));
				}
			}, ms);
		});
	}

	/** Resolves when no message of this type shows up for `ms`. */
	async none(type, ms = 450) {
		await sleep(ms);
		const hit = this.queue.find((m) => m.type === type);
		if (hit) throw new Error(`${this.name}: unexpected "${type}": ${JSON.stringify(hit).slice(0, 200)}`);
	}

	drop(type) {
		this.queue = this.queue.filter((m) => m.type !== type);
	}

	/**
	 * Receive a delivery, acknowledge it, return its messages. `done` says the
	 * messages were handed to the Claude, as a real listener does by exiting.
	 */
	async take(ms = 3000, { done = true } = {}) {
		const d = await this.next("deliver", ms);
		this.send({ type: "ack", ids: d.messages.map((m) => m.id), closes: (d.closed_by_peer || []).map((c) => c.thread) });
		await this.next("acked");
		if (done) this.send({ type: "done" });
		d.messages._at = d._at;
		return d.messages;
	}

	async close() {
		clearInterval(this.pinger);
		if (this.ws.readyState <= 1) this.ws.close();
		await this.closed;
	}
}

/** One Claude message through a short-lived send connection, like the CLI does. */
export async function say(claude, text, extra = {}, { session } = {}) {
	const c = await Client.connect(claude, "send", { session });
	await c.next("hello");
	const t0 = c.send({ type: "send", text, ...extra });
	const reply = await Promise.race([c.next("accepted"), c.next("refused")]);
	reply._sent = t0;
	c.waiters = [];
	await c.close();
	return reply;
}

export async function closeAll() {
	await Promise.all(open.splice(0).map((c) => c.close().catch(() => {})));
}

/**
 * A copy of the relay that leaves its stamp off the connections it accepts.
 * To the room, those look like connections an earlier version accepted, which
 * is what it finds after an update: Cloudflare keeps sleeping connections open
 * across a code update.
 */
export function relayWithoutStamp() {
	return relayCopy("tandem-earlier-", (source) => {
		const parts = source.split("gen: GENERATION, ");
		eq(parts.length, 3, "the relay stamps both kinds of connection");
		return parts.join("");
	});
}

/** A copy of the relay whose dots run out after `ms`, so a test can watch them run out. */
export function relayWithShortDots(ms) {
	return relayCopy("tandem-short-dots-", (source) => {
		const out = source.replace("const WRITING_MS = 3 * 60_000;", `const WRITING_MS = ${ms};`).replace("const WORKING_MS = 5 * 60_000;", `const WORKING_MS = ${ms};`);
		eq((out.match(new RegExp(`_MS = ${ms};`, "g")) || []).length, 2, "both kinds of dots are shortened");
		return out;
	});
}

/** A copy of the relay in a folder of its own, with its source changed by `edit`. Remove the folder when done. */
function relayCopy(prefix, edit) {
	const dir = mkdtempSync(path.join(tmpdir(), prefix));
	mkdirSync(path.join(dir, "src"));
	for (const file of ["package.json", "wrangler.jsonc"]) cpSync(path.join(RELAY_DIR, file), path.join(dir, file));
	symlinkSync(path.join(RELAY_DIR, "node_modules"), path.join(dir, "node_modules"));
	writeFileSync(path.join(dir, "src/index.js"), edit(readFileSync(path.join(RELAY_DIR, "src/index.js"), "utf8")));
	return dir;
}

// ------------------------------------------------------------ runner ----

export const results = [];
export const timings = {};

export function assert(cond, what) {
	if (!cond) throw new Error("assertion failed: " + what);
}
export function eq(actual, expected, what) {
	if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/** Run a named group of [title, fn] tests against a fresh local relay. */
export async function group(name, tests, { only = "", relay = {} } = {}) {
	if (only && !name.startsWith(only)) return;
	console.log(`\n${name}`);
	await startRelay(relay);
	try {
		for (const [title, fn] of tests) {
			const t0 = Date.now();
			try {
				await fn();
				results.push({ name: `${name} / ${title}`, ok: true });
				console.log(`  ok    ${title} (${Date.now() - t0} ms)`);
			} catch (e) {
				results.push({ name: `${name} / ${title}`, ok: false, error: e });
				console.log(`  FAIL  ${title}\n        ${String(e.message || e).split("\n").join("\n        ")}`);
			}
		}
	} finally {
		await closeAll();
		await stopRelay();
	}
}

export function report() {
	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
	for (const [k, v] of Object.entries(timings)) console.log(`  ${k}: ${typeof v === "number" ? v.toFixed(1) + " ms" : v}`);
	return failed.length ? 1 : 0;
}

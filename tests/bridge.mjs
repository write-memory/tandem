// Stand-in for the console's Rust side, so the console page can be opened in an
// ordinary browser for tests and screenshots.
//
// It serves console/ui over HTTP and gives the page a fake `window.__TAURI__`
// that talks to this process over a local WebSocket. This process then does
// what the exe does: it holds the console secret, keeps the relay connection,
// pings every 10 s, and passes relay messages through. Closing the page closes
// the relay connection, exactly as closing the window does.

import { createHash } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";

const UI_DIR = path.resolve(import.meta.dirname, "../console/ui");
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8" };
const ALLOWED = new Set(["gate", "limit", "sync", "release", "discard", "discard_all", "say", "pause"]);

/** The script the test injects into the page before anything else runs. */
export function fakeTauri(bridgeUrl) {
	const listeners = {};
	const pending = new Map();
	let seq = 0;
	const ws = new WebSocket(bridgeUrl);
	ws.onmessage = (event) => {
		const m = JSON.parse(event.data);
		if (m.event) {
			for (const callback of listeners[m.event] || []) callback({ payload: m.payload });
		} else if (pending.has(m.reply)) {
			const p = pending.get(m.reply);
			pending.delete(m.reply);
			"error" in m ? p.reject(m.error) : p.resolve(m.value);
		}
	};
	window.__TAURI__ = {
		core: {
			invoke(cmd, args) {
				return new Promise((resolve, reject) => {
					const id = ++seq;
					pending.set(id, { resolve, reject });
					const go = () => ws.send(JSON.stringify({ id, cmd, args }));
					ws.readyState === 1 ? go() : ws.addEventListener("open", go, { once: true });
				});
			},
		},
		event: {
			listen(name, callback) {
				(listeners[name] ||= []).push(callback);
				return Promise.resolve(() => {});
			},
		},
	};
}

/**
 * @param {{ port: number, relay: string, secret: string | null, pref?: number | null, passphrase?: string | null }} options
 *   `secret: null` plays a PC that has not been set up.
 *   `passphrase` plays a console whose secret is kept under that passphrase.
 */
export async function startBridge({ port, relay, secret, pref = null, passphrase = null }) {
	const state = { pref, secret, relay, passphrase };

	const server = http.createServer((req, res) => {
		const name = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "") || "index.html";
		const file = path.join(UI_DIR, name);
		if (!file.startsWith(UI_DIR) || !existsSync(file) || !statSync(file).isFile()) {
			res.writeHead(404).end("not found");
			return;
		}
		res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
		createReadStream(file).pipe(res);
	});
	const wss = new WebSocketServer({ server, path: "/bridge" });

	// Test hook: cut every page's relay connection, as a network drop would, and keep
	// it from coming back for holdMs.
	const droppers = new Set();
	// Test hook: a choice in the tray menu, which the exe passes to the page as a "tray" event.
	const trayers = new Set();
	wss.on("connection", (page) => {
		let link = null; // relay socket
		let holdUntil = 0;
		const dropper = (holdMs) => {
			holdUntil = Date.now() + holdMs;
			if (link) link.close();
		};
		droppers.add(dropper);
		const trayer = (payload) => emit("tray", payload);
		trayers.add(trayer);
		let pinger = null;
		let stopped = false;
		let unlocked = false;
		let retryTimer = null;
		let lastState = { state: "connecting", detail: "" };
		const emit = (event, payload) => page.readyState === 1 && page.send(JSON.stringify({ event, payload }));
		const setState = (s, detail = "") => {
			lastState = { state: s, detail };
			emit("link", lastState);
		};

		const connect = () => {
			clearTimeout(retryTimer);
			if (stopped) return;
			if (Date.now() < holdUntil) {
				retryTimer = setTimeout(connect, holdUntil - Date.now());
				return;
			}
			setState("connecting");
			if (!state.secret) {
				setState("setup", "no secret for console on this PC yet. Run: tandem init --as console --relay <address>");
				retryTimer = setTimeout(connect, 5000);
				return;
			}
			if (state.passphrase && !unlocked) {
				// Wait for the passphrase. The `unlock` command calls connect again.
				setState("locked");
				return;
			}
			const ws = new WebSocket(`${state.relay}/ws?client=console`, { headers: { Authorization: `Bearer ${state.secret}` } });
			link = ws;
			ws.on("unexpected-response", (_req, response) => {
				response.resume();
				if (response.statusCode === 401) setState("unauthorized", createHash("sha256").update(state.secret).digest("hex"));
				else setState("offline", `the relay answered HTTP ${response.statusCode}`);
				retryTimer = setTimeout(connect, 15000);
			});
			ws.on("error", (e) => {
				if (ws.readyState !== 1) {
					setState("offline", String(e.message || e));
					retryTimer = setTimeout(connect, 2000);
				}
			});
			ws.on("open", () => {
				setState("connected", state.relay.split("://")[1]);
				pinger = setInterval(() => ws.readyState === 1 && ws.send("ping"), 10_000);
			});
			ws.on("message", (data) => {
				const text = String(data);
				if (text === "pong") return;
				const m = JSON.parse(text);
				// Test hook: play a relay from before relays said their version.
				if (state.relayWithoutVersion && m.type === "hello") delete m.version;
				emit("relay", m);
			});
			ws.on("close", (code) => {
				clearInterval(pinger);
				if (link === ws) link = null;
				if (stopped) return;
				if (code === 4001) return setState("replaced");
				setState("offline", `connection closed (${code})`);
				retryTimer = setTimeout(connect, 2000);
			});
		};

		page.on("message", (data) => {
			const { id, cmd, args } = JSON.parse(String(data));
			const reply = (value) => page.send(JSON.stringify({ reply: id, value }));
			const fail = (error) => page.send(JSON.stringify({ reply: id, error }));
			if (cmd === "start") {
				if (link) link.close();
				else connect();
				return reply({ version: "1.0.0", commit: "abc1234", rate_per_minute: state.pref, link: lastState });
			}
			if (cmd === "retry") {
				if (!link) connect();
				return reply(null);
			}
			if (cmd === "unlock") {
				if (!state.passphrase || unlocked) return reply(null);
				if (args.passphrase !== state.passphrase) return fail("That passphrase is not right.");
				unlocked = true;
				reply(null);
				return connect();
			}
			if (cmd === "save_rate") {
				state.pref = Math.max(1, Math.min(60, args.perMinute));
				return reply(null);
			}
			if (cmd === "tray_state") {
				// What the tray icon would show: the switch, each Claude's lamp, the menu.
				state.tray = args.view;
				state.trayCalls = (state.trayCalls || 0) + 1;
				return reply(null);
			}
			if (cmd === "save_export") {
				state.exports = [...(state.exports || []), { name: args.name, text: args.text }];
				return reply(`C:\\Users\\test\\Downloads\\${args.name}`);
			}
			if (cmd === "relay_send") {
				if (!ALLOWED.has(args.message?.type)) return fail(`"${args.message?.type}" is not something the console sends`);
				if (!link || link.readyState !== 1) return fail("not connected to the relay");
				link.send(JSON.stringify(args.message));
				return reply(null);
			}
			fail(`unknown command ${cmd}`);
		});

		// Closing the page is closing the window: the relay connection goes with it.
		page.on("close", () => {
			droppers.delete(dropper);
			trayers.delete(trayer);
			stopped = true;
			clearTimeout(retryTimer);
			clearInterval(pinger);
			if (link) link.close();
		});
	});

	await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${port}/index.html`,
		bridgeUrl: `ws://127.0.0.1:${port}/bridge`,
		state,
		drop: (holdMs = 0) => {
			for (const d of droppers) d(holdMs);
		},
		tray: (payload) => {
			for (const t of trayers) t(payload);
		},
		close: () =>
			new Promise((resolve) => {
				for (const c of wss.clients) c.terminate();
				server.close(() => resolve());
				// A closed page can leave a connection behind in the browser's pool.
				server.closeAllConnections();
			}),
	};
}

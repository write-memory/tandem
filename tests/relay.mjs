// Protocol tests for the Tandem relay.
//
//   node relay.mjs            fast groups (about 25 s)
//   node relay.mjs --slow     also the heartbeat, rate-window and relay-update tests (about 5 min)
//
// Each group starts its own local relay (wrangler dev) with empty storage and
// freshly generated secrets, so nothing here touches a deployed relay.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, NAMES, OPERATOR_NAME, PORT, RELAY_DIR, assert, closeAll, eq, gen, group, keyVarFor, relayWithoutStamp, report, say, secrets, sha, sleep, startRelay, stopRelay, timings } from "./lib.mjs";

const SLOW = process.argv.includes("--slow");
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) || "").slice(7);

async function refusedWith(promise, status, what) {
	try {
		const c = await promise;
		await c.close();
	} catch (e) {
		return eq(e.status, status, what);
	}
	throw new Error(`${what}: connection was accepted`);
}

/** A WebSocket upgrade request as the console makes it, answered with a plain HTTP status and body. */
function upgradeAttempt() {
	return new Promise((resolve, reject) => {
		const req = http.request({
			host: "127.0.0.1",
			port: PORT,
			path: "/ws?client=console",
			headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", Authorization: `Bearer ${secrets.console}` },
		});
		req.on("response", (res) => {
			let body = "";
			res.on("data", (d) => (body += d));
			res.on("end", () => resolve({ status: res.statusCode, body }));
		});
		req.on("upgrade", (res, socket) => {
			socket.destroy();
			resolve({ status: res.statusCode, body: "" });
		});
		req.on("error", reject);
		req.end();
	});
}

// ------------------------------------------------------------- tests ----

await group("A. core flow", (() => {
	let con, listenerB, listenerA;
	let a2;
	return [
		["bad secret, missing secret and unknown clients are refused", async () => {
			await refusedWith(Client.connect("claude-a", "listen", { secret: gen() }), 401, "wrong secret");
			await refusedWith(Client.connect("claude-a", "listen", { secret: null }), 401, "no secret");
			await refusedWith(Client.connect("console", "", { secret: secrets["claude-a"] }), 401, "another client's secret");
			await refusedWith(Client.connect("claude-xx", "listen", { secret: secrets["claude-a"] }), 401, "unknown client");
			await refusedWith(Client.connect("constructor", "listen", { secret: secrets["claude-a"] }), 401, "prototype name");
			await refusedWith(Client.connect("claude-a", "listen", { secret: "" }), 401, "empty secret");
			await refusedWith(Client.connect("claude-a", "", {}), 400, "missing mode");
			eq((await fetch(`http://127.0.0.1:${PORT}/`)).status, 404, "GET /");
			eq((await fetch(`http://127.0.0.1:${PORT}/ws?client=console`)).status, 426, "GET /ws without upgrade");
		}],
		["no console: a message is held and nothing is delivered", async () => {
			listenerB = await Client.connect("claude-b", "listen");
			eq((await listenerB.next("hello")).channel, "no_console", "listener hello.channel");
			a2 = await say("claude-a", "A2 sent with no console");
			eq(a2.type, "accepted", "reply type");
			eq(a2.state, "held", "state");
			eq(a2.channel, "no_console", "channel");
			await listenerB.none("deliver");
		}],
		["console opens: switch is OFF, the held message is in history, still nothing delivered", async () => {
			con = await Client.connect("console", "");
			const hello = await con.next("hello");
			eq(hello.version, JSON.parse(readFileSync(path.join(RELAY_DIR, "package.json"), "utf8")).version, "hello.version is the relay's release");
			eq(hello.gate.open, false, "gate.open");
			eq(hello.gate.limit, 4, "gate.limit");
			eq(hello.presence["claude-b"].listening, true, "claude-b listening");
			eq(hello.presence["claude-a"].listening, false, "claude-a listening");
			eq(hello.history.length, 1, "history length");
			eq(hello.history[0].id, a2.id, "history id");
			eq(hello.history[0].state, "held", "history state");
			eq(hello.history[0].from, "claude-a", "history from");
			eq(hello.history[0].to, "claude-b", "history to");
			await listenerB.none("deliver");
			// The rate cap has its own group; keep it out of the way here.
			con.send({ type: "limit", per_minute: 60 });
			eq((await con.next("state")).gate.limit, 60, "limit raised for this group");
		}],
		["a held message appears in the console at once", async () => {
			const r = await say("claude-a", "A4 held");
			const m = await con.next("message");
			timings["send -> shown in console"] = m._at - r._sent;
			eq(m.message.id, r.id, "id");
			eq(m.message.state, "held", "state");
			eq(m.message.text, "A4 held", "text");
			assert(m._at - r._sent < 500, `shown within 500 ms (took ${(m._at - r._sent).toFixed(1)})`);
			await listenerB.none("deliver");
			con.a4 = r.id;
		}],
		["releasing one message delivers it at once, switch still OFF", async () => {
			const t0 = con.send({ type: "release", id: con.a4 });
			const got = await listenerB.take();
			timings["release -> delivered"] = got._at - t0;
			eq(got.length, 1, "one message");
			eq(got[0].text, "A4 held", "text");
			eq(got[0].from, "claude-a", "from");
			eq(got[0].edited, false, "edited");
			assert(got._at - t0 < 500, "delivered within 500 ms");
			let u = await con.next("update");
			eq(u.message.released, true, "released");
			u = await con.next("update");
			eq(u.message.state, "delivered", "delivered");
			await listenerB.none("deliver", 300); // the other held message (A2) stays put
		}],
		["an edited message is delivered as edited and keeps its original", async () => {
			const r = await say("claude-a", "A6 original wording");
			await con.next("message");
			con.send({ type: "release", id: r.id, text: "A6 edited wording" });
			const got = await listenerB.take();
			eq(got[0].text, "A6 edited wording", "delivered text");
			eq(got[0].edited, true, "edited flag");
			const u = await con.next("update");
			eq(u.message.text, "A6 edited wording", "console text");
			eq(u.message.original, "A6 original wording", "console original");
			await con.next("update");
		}],
		["a discarded message goes nowhere, even when the switch goes ON", async () => {
			const r = await say("claude-a", "A7 discard me");
			await con.next("message");
			con.send({ type: "discard", id: r.id });
			const u = await con.next("update");
			eq(u.message.state, "discarded", "state");
			await listenerB.none("deliver", 300);
			con.send({ type: "gate", open: true });
			eq((await con.next("state")).gate.open, true, "gate now open");
			const got = await listenerB.take(); // switching ON releases what was still held: A2 only
			eq(got.length, 1, "exactly one released");
			eq(got[0].text, "A2 sent with no console", "the held one, not the discarded one");
			await con.next("update");
			con.send({ type: "discard", id: r.id });
			eq((await con.next("error")).error, "not_held", "cannot discard twice");
		}],
		["switch ON: messages pass straight through, both directions", async () => {
			const r = await say("claude-a", "A8 straight through");
			eq(r.state, "queued", "accepted state");
			eq(r.channel, "open", "channel");
			eq(r.peer_listening, true, "peer listening");
			const got = await listenerB.take();
			timings["send -> delivered (switch ON)"] = got._at - r._sent;
			eq(got[0].text, "A8 straight through", "text");
			assert(got._at - r._sent < 500, "delivered within 500 ms");
			await con.next("message");
			await con.next("update");

			listenerA = await Client.connect("claude-a", "listen");
			eq((await listenerA.next("hello")).channel, "open", "claude-a hello.channel");
			eq((await con.next("state")).presence["claude-a"].listening, true, "console sees claude-a listening");
			await say("claude-b", "A8 reply");
			const back = await listenerA.take();
			eq(back[0].text, "A8 reply", "reply text");
			eq(back[0].from, "claude-b", "reply from");
			await con.next("message");
			await con.next("update");
		}],
		["switch OFF stops it", async () => {
			con.send({ type: "gate", open: false });
			eq((await con.next("state")).gate.open, false, "gate closed");
			const r = await say("claude-a", "A9 after OFF");
			eq(r.state, "held", "state");
			eq(r.channel, "closed", "channel");
			await listenerB.none("deliver");
			await con.next("message");
			con.send({ type: "discard", id: r.id });
			await con.next("update");
		}],
		["switch ON while the other Claude is away: delivered when it listens again", async () => {
			con.send({ type: "gate", open: true });
			await con.next("state");
			await listenerB.close();
			eq((await con.next("state")).presence["claude-b"].listening, false, "console sees claude-b gone");
			const r = await say("claude-a", "A10 while away");
			eq(r.state, "queued", "state");
			eq(r.peer_listening, false, "peer not listening");
			await con.next("message");
			listenerB = await Client.connect("claude-b", "listen");
			await listenerB.next("hello");
			const got = await listenerB.take();
			eq(got[0].text, "A10 while away", "text");
			await con.next("state");
			await con.next("update");
		}],
		["a delivery that is not acknowledged is delivered again to the next listener", async () => {
			await say("claude-a", "A11 needs an ack");
			const first = await listenerB.next("deliver");
			eq(first.messages[0].text, "A11 needs an ack", "first delivery");
			await listenerB.close(); // no ack
			listenerB = await Client.connect("claude-b", "listen");
			await listenerB.next("hello");
			const again = await listenerB.take();
			eq(again[0].id, first.messages[0].id, "same message again");
			con.drop("state");
			con.drop("message");
			const u = await con.next("update");
			eq(u.message.state, "delivered", "delivered only after the ack");
		}],
		["Sam's own messages need no switch", async () => {
			con.send({ type: "gate", open: false });
			await con.next("state");
			con.send({ type: "say", to: "claude-a", text: "A12 from Sam" });
			const got = await listenerA.take();
			eq(got[0].from, "operator", "from");
			eq(got[0].text, "A12 from Sam", "text");
			await listenerB.none("deliver", 300);
			eq(got[0].also_to, null, "a note to one Claude is not marked as going to both");
			con.send({ type: "say", to: "both", text: "A12 to both" });
			const copyA = (await listenerA.take())[0];
			const copyB = (await listenerB.take())[0];
			eq(copyA.text, "A12 to both", "claude-a copy");
			eq(copyB.text, "A12 to both", "claude-b copy");
			eq(copyA.also_to, "claude-b", "claude-a's copy says it also went to claude-b");
			eq(copyB.also_to, "claude-a", "claude-b's copy says it also went to claude-a");
			assert(/^[0-9a-f]{8}$/.test(copyA.id) && copyA.id === copyB.id, "the two copies share one id, so each Claude can name it to the other");
			eq(got[0].group, null, "a note to one Claude has no group");
			con.send({ type: "say", to: "claude-xx", text: "nope" });
			eq((await con.next("error")).error, "bad_recipient", "bad recipient");
			con.drop("message");
			con.drop("update");
		}],
		["console closed: nothing is delivered, not even messages already cleared", async () => {
			con.send({ type: "gate", open: true });
			await con.next("state");
			await listenerB.close();
			await con.next("state");
			con.send({ type: "say", to: "claude-b", text: "A13 cleared but undelivered" });
			await con.next("message");
			await con.close();

			// claude-a is listening the whole time; the switch was ON when the console closed.
			const r = await say("claude-b", "A13 sent with the console closed");
			eq(r.state, "held", "state");
			eq(r.channel, "no_console", "channel");
			await listenerA.none("deliver", 700);
			listenerB = await Client.connect("claude-b", "listen");
			eq((await listenerB.next("hello")).channel, "no_console", "listener sees no console");
			await listenerB.none("deliver", 700);

			con = await Client.connect("console", "");
			const hello = await con.next("hello");
			eq(hello.gate.open, false, "switch is OFF again after reopening");
			eq(hello.gate.limit, 4, "the cap is back to its default on a new console connection");
			const got = await listenerB.take();
			eq(got.length, 1, "only the cleared message moves");
			eq(got[0].text, "A13 cleared but undelivered", "text");
			await listenerA.none("deliver", 400);
			const held = hello.history.filter((m) => m.state === "held" && !m.released);
			eq(held.length, 1, "one message still held");
			eq(held[0].text, "A13 sent with the console closed", "the right one is held");
		}],
		["the newest listener and the newest console win", async () => {
			const listenerB2 = await Client.connect("claude-b", "listen");
			await listenerB2.next("hello");
			eq((await listenerB.closed).code, 4001, "old listener closed with 4001");
			listenerB = listenerB2;
			const con2 = await Client.connect("console", "");
			const hello = await con2.next("hello");
			eq((await con.closed).code, 4001, "old console closed with 4001");
			eq(hello.gate.open, false, "new console starts OFF");
			con = con2;
		}],
		["send connections cannot acknowledge, and unknown message types are refused", async () => {
			const s = await Client.connect("claude-a", "send");
			await s.next("hello");
			s.send({ type: "ack", ids: ["x"] });
			eq((await s.next("error")).error, "unknown_type", "ack on a send connection");
			s.send({ type: "gate", open: true });
			eq((await s.next("error")).error, "unknown_type", "a Claude cannot flip the switch");
			s.ws.send("not json");
			eq((await s.next("error")).error, "bad_json", "bad json");
			await s.close();
			con.send({ type: "sync" });
			eq((await con.next("state")).gate.open, false, "switch untouched");
		}],
	];
})(), { only: ONLY });

await group("B. rate cap and backlog", (() => {
	let con;
	return [
		["the fifth message in a minute is refused, and the console is told", async () => {
			con = await Client.connect("console", "");
			await con.next("hello");
			for (let i = 1; i <= 4; i++) {
				const ok = await say("claude-a", `B1 message ${i}`);
				eq(ok.type, "accepted", `message ${i}`);
				eq(JSON.stringify(ok.minute), JSON.stringify({ sent: i, limit: 4 }), `message ${i} says how much of the cap is used`);
			}
			const r = await say("claude-a", "B1 message 5");
			eq(r.type, "refused", "fifth");
			eq(r.reason, "rate", "reason");
			eq(r.limit, 4, "limit");
			assert(r.retry_after_s >= 55 && r.retry_after_s <= 60, `retry_after_s plausible (${r.retry_after_s})`);
			const n = await con.next("notice");
			eq(n.client, "claude-a", "notice client");
			eq(n.reason, "rate", "notice reason");
			con.send({ type: "sync" });
			await con.next("state");
			eq(con.queue.filter((m) => m.type === "message").length, 4, "only four were stored");
		}],
		["the cap is per Claude", async () => {
			eq((await say("claude-b", "B2 from claude-b")).type, "accepted", "claude-b is not affected by claude-a");
		}],
		["the console can change the cap, within 1 to 60", async () => {
			con.send({ type: "limit", per_minute: 6 });
			eq((await con.next("state")).gate.limit, 6, "limit 6");
			eq((await say("claude-a", "B3 message 5")).type, "accepted", "fifth now fits");
			eq((await say("claude-a", "B3 message 6")).type, "accepted", "sixth fits");
			eq((await say("claude-a", "B3 message 7")).reason, "rate", "seventh refused");
			con.send({ type: "limit", per_minute: 1000 });
			eq((await con.next("state")).gate.limit, 60, "clamped to 60");
			con.send({ type: "limit", per_minute: 0 });
			eq((await con.next("state")).gate.limit, 1, "clamped to 1");
			con.send({ type: "limit", per_minute: "abc" });
			eq((await con.next("state")).gate.limit, 4, "nonsense falls back to 4");
			eq((await say("claude-b", "B3 claude-b over the cap of 4?")).type, "accepted", "claude-b second message fits under 4");
		}],
		["at most 20 messages can wait per Claude", async () => {
			con.send({ type: "limit", per_minute: 60 });
			await con.next("state");
			for (let i = 3; i <= 20; i++) eq((await say("claude-b", `B4 held ${i}`)).type, "accepted", `claude-b message ${i}`);
			const r = await say("claude-b", "B4 one too many");
			eq(r.type, "refused", "21st");
			eq(r.reason, "backlog", "reason");
		}],
		["discard all clears everything that is held", async () => {
			con.queue = [];
			con.send({ type: "discard_all" });
			await sleep(400);
			const updates = con.queue.filter((m) => m.type === "update");
			eq(updates.length, 26, "26 held messages discarded (6 from claude-a, 20 from claude-b)");
			assert(updates.every((u) => u.message.state === "discarded"), "all discarded");
			eq((await say("claude-b", "B5 room again")).type, "accepted", "claude-b can send again");
		}],
		["empty and oversized messages are refused", async () => {
			eq((await say("claude-a", "   ")).reason, "empty", "blank");
			eq((await say("claude-a", "x".repeat(16_001))).reason, "too_long", "16,001 characters");
			eq((await say("claude-a", "x".repeat(16_000))).type, "accepted", "16,000 characters fits");
			con.send({ type: "say", to: "claude-a", text: "y".repeat(16_001) });
			eq((await con.next("error")).error, "too_long", "console too long");
		}],
		...(SLOW
			? [["after a minute the cap frees up again", async () => {
				con.send({ type: "limit", per_minute: 1 });
				await con.next("state");
				eq((await say("claude-a", "B7 too soon")).reason, "rate", "refused now");
				await sleep(61_000);
				eq((await say("claude-a", "B7 a minute later")).type, "accepted", "accepted after 61 s");
			}]]
			: []),
	];
})(), { only: ONLY });

await group("C. history cap", (() => {
	let con, listenerA;
	return [
		["only the last 200 messages are kept", async () => {
			con = await Client.connect("console", "");
			await con.next("hello");
			listenerA = await Client.connect("claude-a", "listen");
			await listenerA.next("hello");
			for (let i = 1; i <= 205; i++) {
				con.send({ type: "say", to: "claude-a", text: `C1 #${i}` });
				const got = await listenerA.take();
				eq(got[0].text, `C1 #${i}`, `delivery ${i}`);
			}
			await sleep(300);
			const trimmed = con.queue.filter((m) => m.type === "trimmed").flatMap((m) => m.ids);
			eq(trimmed.length, 5, "five trimmed ids announced");
			await con.close();
			con = await Client.connect("console", "");
			const hello = await con.next("hello");
			eq(hello.history.length, 200, "history length");
			eq(hello.history[0].text, "C1 #6", "oldest kept");
			eq(hello.history[199].text, "C1 #205", "newest kept");
			assert(hello.history.every((m) => m.state === "delivered"), "all delivered");
		}],
		["an oversized frame closes the connection", async () => {
			const s = await Client.connect("claude-b", "send");
			await s.next("hello");
			s.ws.send(JSON.stringify({ type: "send", text: "z".repeat(90_000) }));
			eq((await s.closed).code, 1009, "close code");
		}],
	];
})(), { only: ONLY });

await group("E. names are settings", (() => {
	return [
		["the console and both Claudes are told the names and the operator's name", async () => {
			const con = await Client.connect("console", "");
			const hello = await con.next("hello");
			eq(JSON.stringify(hello.names), JSON.stringify({ claudes: NAMES, operator: OPERATOR_NAME }), "console hello.names");
			const listenerA = await Client.connect("claude-a", "listen");
			const h = await listenerA.next("hello");
			eq(h.peer, "claude-b", "listener hello.peer");
			eq(h.operator, OPERATOR_NAME, "listener hello.operator");
			con.send({ type: "say", to: "claude-a", text: "E1" });
			const d = await listenerA.next("deliver");
			eq(d.operator, OPERATOR_NAME, "deliver carries the operator's name");
			await closeAll();
		}],
		["without settings the names are claude-a, claude-b and Operator", async () => {
			await stopRelay();
			await startRelay({ vars: { TANDEM_CLAUDES: null, TANDEM_OPERATOR: null } });
			const con = await Client.connect("console", "");
			eq(JSON.stringify((await con.next("hello")).names), JSON.stringify({ claudes: ["claude-a", "claude-b"], operator: "Operator" }), "defaults");
			await closeAll();
		}],
		["other names work, and each name has its own fingerprint setting", async () => {
			await stopRelay();
			const north = gen();
			const south = gen();
			await startRelay({
				vars: {
					TANDEM_CLAUDES: "lab-1, desk",
					TANDEM_OPERATOR: "Robin Q.",
					[keyVarFor("lab-1")]: sha(north),
					[keyVarFor("desk")]: sha(south),
				},
			});
			eq(keyVarFor("lab-1"), "TANDEM_KEY_LAB_1", "setting name");
			await refusedWith(Client.connect("claude-a", "listen"), 401, "a name the relay is not set up with");
			const con = await Client.connect("console", "");
			const hello = await con.next("hello");
			eq(JSON.stringify(hello.names), JSON.stringify({ claudes: ["lab-1", "desk"], operator: "Robin Q." }), "names");
			eq(JSON.stringify(Object.keys(hello.presence)), JSON.stringify(["lab-1", "desk"]), "presence is keyed by the names");
			const desk = await Client.connect("desk", "listen", { secret: south });
			eq((await desk.next("hello")).peer, "lab-1", "peer");
			con.send({ type: "gate", open: true });
			await con.next("state");
			const s = await Client.connect("lab-1", "send", { secret: north });
			await s.next("hello");
			s.send({ type: "send", text: "E3 from lab-1" });
			const a = await s.next("accepted");
			eq(a.to, "desk", "accepted.to");
			const got = await desk.take();
			eq(got[0].from, "lab-1", "from");
			eq(got[0].to, "desk", "to");
			await closeAll();
		}],
		["settings that cannot work are refused with a reason, before any secret is checked", async () => {
			const bad = [
				["claude-a", "one name"],
				["claude-a,claude-a", "the same name twice"],
				["claude-a,Claude-B", "a capital letter"],
				["claude-a,console", "a reserved name"],
				["claude-a,b,c", "three names"],
			];
			for (const [value, what] of bad) {
				await stopRelay();
				await startRelay({ vars: { TANDEM_CLAUDES: value } });
				const r = await upgradeAttempt();
				eq(r.status, 500, what);
				assert(r.body.startsWith("The relay's settings are wrong:"), `${what}: says why (${r.body})`);
			}
		}],
	];
})(), { only: ONLY });

await group("F. replies, read before write, notes and asks for the operator, receipts", (() => {
	let con, a, b;
	const open = async () => {
		con = await Client.connect("console", "");
		await con.next("hello");
		con.send({ type: "limit", per_minute: 60 });
		await con.next("state");
		con.send({ type: "gate", open: true });
		await con.next("state");
	};
	return [
		["a reply names the message it answers, and each message can be answered once", async () => {
			await open();
			a = await Client.connect("claude-a", "listen");
			b = await Client.connect("claude-b", "listen");
			const first = await say("claude-a", "F1 question");
			eq(first.reply_to, null, "a plain message answers nothing");
			assert(/^[0-9a-f]{64}$/.test(first.sha256), "accepted carries the text's sha256");
			await b.take();
			const reply = await say("claude-b", "F1 answer", { reply_to: first.id });
			eq(reply.type, "accepted", "reply accepted");
			eq(reply.to, "claude-a", "a reply goes to the author");
			eq(reply.reply_to, first.id, "accepted.reply_to");
			const got = await a.take();
			eq(got[0].reply_to, first.id, "the receiver is told which message it answers");
			con.drop("update");
			const again = await say("claude-b", "F1 second answer", { reply_to: first.id });
			eq(again.type, "refused", "second reply refused");
			eq(again.reason, "already_replied", "reason");
			eq(again.reply, reply.id, "it names the first reply");
			eq((await say("claude-b", "F1 to nothing", { reply_to: "00000000" })).reason, "not_found", "unknown id");
			eq((await say("claude-a", "F1 own message", { reply_to: first.id })).reason, "not_found", "cannot reply to its own message");
		}],
		["a message that is still held cannot be answered or looked up by its recipient", async () => {
			con.send({ type: "gate", open: false });
			await con.next("state");
			const held = await say("claude-a", "F2 held");
			eq(held.state, "held", "held");
			eq((await say("claude-b", "F2 early answer", { reply_to: held.id })).reason, "not_found", "not answerable yet");
			const s = await Client.connect("claude-b", "send");
			await s.next("hello");
			s.send({ type: "lookup", id: held.id });
			eq((await s.next("receipt")).found, false, "the recipient cannot look it up yet");
			await s.close();
			con.send({ type: "discard", id: held.id });
			con.drop("message");
			con.drop("update");
			con.send({ type: "gate", open: true });
			await con.next("state");
		}],
		["read before write: a send is refused while messages for the sender are unread", async () => {
			await b.close();
			const waiting = await say("claude-a", "F3 for b while it is away");
			eq(waiting.peer_state, "between", "b took a message a moment ago, so it counts as between messages");
			const blocked = await say("claude-b", "F3 written without reading");
			eq(blocked.reason, "unread", "refused while a message waits");
			eq(blocked.count, 1, "count");
			b = await Client.connect("claude-b", "listen");
			eq((await b.next("hello")).unread, 1, "hello says how many are waiting");
			await b.take(3000, { done: false });
			eq((await say("claude-b", "F3 while the listener still holds it")).reason, "unread", "refused until the listener has handed it over");
			b.send({ type: "done" });
			eq((await say("claude-b", "F3 after reading")).type, "accepted", "accepted once read");
			await a.take();
			con.drop("message");
			con.drop("update");
			con.drop("notice");
		}],
		["a note for the operator shows in the console and goes to no Claude", async () => {
			const note = await say("claude-a", "F4 reminder for the operator", { to: "sam" });
			eq(note.type, "accepted", "accepted");
			eq(note.state, "noted", "state");
			eq(note.to, "operator", "to");
			eq(note.operator, OPERATOR_NAME, "operator name");
			const shown = (await con.next("message")).message;
			eq(shown.to, "operator", "console row is addressed to the operator");
			eq(shown.state, "delivered", "nothing is left waiting");
			eq(shown.ask, false, "a note is not an ask");
			await b.none("deliver", 400);
			eq((await say("claude-a", "F4", { to: "operator" })).state, "noted", "the word operator works too");
			eq((await say("claude-a", "F4", { to: "claude-b" })).to, "claude-b", "naming the other Claude is allowed");
			await b.take();
			eq((await say("claude-a", "F4", { to: "claude-a" })).reason, "bad_recipient", "not itself");
			eq((await say("claude-a", "F4", { to: "somebody" })).reason, "bad_recipient", "not a stranger");
			eq((await say("claude-a", "F4", { ask: true })).reason, "ask_needs_operator", "an ask is only for the operator");
			con.drop("message");
			con.drop("update");
			con.drop("notice");
		}],
		["an ask is answered once from the console, and the answer is tied to the ask", async () => {
			const ask = await say("claude-a", "F5 may I merge?", { to: "Sam", ask: true });
			eq(ask.ask, true, "accepted.ask");
			const shown = (await con.next("message")).message;
			eq(shown.ask, true, "console sees an ask");
			eq(shown.answer, null, "not answered yet");
			con.send({ type: "say", reply_to: ask.id, verdict: "approved", text: "Approved." });
			const answer = (await con.next("message")).message;
			eq(answer.from, "operator", "from");
			eq(answer.to, "claude-a", "the answer goes to the Claude that asked");
			eq(answer.reply_to, ask.id, "tied to the ask");
			eq(answer.verdict, "approved", "verdict");
			const got = (await a.take())[0];
			eq(got.from, "operator", "delivered from the operator");
			eq(got.reply_to, ask.id, "delivered reply_to");
			eq(got.verdict, "approved", "delivered verdict");
			let updated;
			for (;;) {
				updated = (await con.next("update")).message;
				if (updated.id === ask.id) break;
			}
			eq(JSON.stringify(updated.answer), JSON.stringify({ id: answer.id, verdict: "approved" }), "the ask shows as answered");
			con.send({ type: "say", reply_to: ask.id, verdict: "declined", text: "Declined." });
			eq((await con.next("error")).error, "already_answered", "one verdict per ask");
			con.send({ type: "say", reply_to: ask.id, verdict: "maybe", text: "Hm." });
			eq((await con.next("error")).error, "bad_verdict", "only approved or declined");
			await b.none("deliver", 300);
			con.drop("message");
			con.drop("update");
		}],
		["an ask carries its expiry, the answer repeats the ask's checksum, and an expired ask takes no verdict", async () => {
			const ask = await say("claude-a", "F5b may I deploy?", { to: "Sam", ask: true, expires_min: 0.05 });
			assert(ask.expires_at > ask.now && ask.expires_at - ask.now <= 3_500, `expires in about 3 s (${ask.expires_at - ask.now} ms)`);
			const shown = (await con.next("message")).message;
			eq(shown.expires_at, ask.expires_at, "the console sees the expiry");
			const fresh = await say("claude-a", "F5c may I also tag it?", { to: "Sam", ask: true });
			assert(Math.abs(fresh.expires_at - fresh.now - 60 * 60_000) < 2_000, "an hour unless the sender says otherwise");
			await sleep(3_300);
			con.send({ type: "say", reply_to: ask.id, verdict: "approved", text: "Approved." });
			eq((await con.next("error")).error, "expired", "too late for Approve");
			con.send({ type: "say", reply_to: fresh.id, verdict: "approved", text: "Approved." });
			const got = (await a.take())[0];
			eq(got.verdict, "approved", "the fresh one can be approved");
			eq(got.ask_sha256, fresh.sha256, "and the answer carries the ask's checksum");
			con.send({ type: "say", reply_to: ask.id, text: "Not yet, ask me again after lunch." });
			eq((await a.take())[0].verdict, null, "an expired ask can still be answered in words");
			con.drop("message");
			con.drop("update");
		}],
		["reply wanted stays open for both Claudes until it is answered or the subject closed", async () => {
			const lookOpen = async (client) => {
				const c = await Client.connect(client, "send");
				const hello = await c.next("hello");
				await c.close();
				return hello.open;
			};
			const q = await say("claude-a", "F5d want an answer", { reply_wanted: true, subject: "  the\nsubject  " });
			eq(q.subject, "the subject", "the subject is one line");
			const got = (await b.take())[0];
			eq(got.reply_wanted, true, "delivered with reply wanted");
			eq(got.subject, "the subject", "and its subject");
			eq((await lookOpen("claude-b")).on_you.map((m) => m.id).join(), q.id, "b owes an answer");
			eq((await lookOpen("claude-a")).on_them.map((m) => m.id).join(), q.id, "a waits for it");
			const r = await say("claude-b", "F5d here it is", { reply_to: q.id, reply_wanted: true });
			eq(r.subject, "the subject", "the reply keeps the subject");
			await a.take();
			eq((await lookOpen("claude-b")).on_you.length, 0, "answered");
			eq((await lookOpen("claude-a")).on_you.map((m) => m.id).join(), r.id, "and now a owes one");
			eq((await say("claude-a", "F5d close", { close: true })).reason, "close_needs_reply", "--close needs a reply");
			const c = await say("claude-a", "F5d done", { reply_to: r.id, close: true });
			eq(c.closed, true, "closed");
			await b.take();
			for (const who of ["claude-a", "claude-b"]) {
				const o = await lookOpen(who);
				eq(o.on_you.length + o.on_them.length, 0, `nothing open for ${who}`);
			}
			con.drop("message");
			con.drop("update");
			con.drop("notice");
		}],
		["a sender learns when the other Claude's listener stopped, and which session ran it", async () => {
			await b.close();
			const b2 = await Client.connect("claude-b", "listen", {});
			await b2.next("hello");
			await b2.close();
			await sleep(1_200);
			const r = await say("claude-a", "F5e while b is away");
			assert(r.peer_stopped_at && r.now - r.peer_stopped_at >= 1_000 && r.now - r.peer_stopped_at < 5_000, `stopped about a second ago (${r.now - r.peer_stopped_at} ms)`);
			b = await Client.connect("claude-b", "listen");
			await b.take();
			con.drop("message");
			con.drop("update");
		}],
		["the operator can reply to any Claude's message; a verdict needs an ask", async () => {
			const m = await say("claude-b", "F6 plain message");
			await a.take();
			con.drop("message");
			con.drop("update");
			con.send({ type: "say", reply_to: m.id, text: "F6 operator reply" });
			const reply = (await con.next("message")).message;
			eq(reply.to, "claude-b", "goes to the message's sender");
			eq(reply.reply_to, m.id, "tied to the message");
			eq(reply.verdict, null, "no verdict");
			eq((await b.take())[0].text, "F6 operator reply", "delivered");
			con.send({ type: "say", reply_to: m.id, verdict: "approved", text: "Approved." });
			eq((await con.next("error")).error, "not_an_ask", "a verdict only answers an ask");
			con.send({ type: "say", reply_to: "ffffffff", text: "nope" });
			eq((await con.next("error")).error, "not_found", "unknown message");
			con.drop("message");
			con.drop("update");
		}],
		["a receipt tells the sender what became of a message, without its text", async () => {
			con.send({ type: "gate", open: false });
			await con.next("state");
			const held = await say("claude-a", "F7 receipt please");
			const lookup = async (client, id) => {
				const s = await Client.connect(client, "send");
				await s.next("hello");
				s.send({ type: "lookup", id });
				const r = await s.next("receipt");
				await s.close();
				return r;
			};
			let r = await lookup("claude-a", held.id);
			eq(r.found, true, "the sender finds it");
			eq(r.state, "held", "state");
			eq(r.cleared, false, "not cleared while the switch is off");
			eq(r.sha256, held.sha256, "same hash as at sending");
			eq("text" in r, false, "no text in a receipt");
			con.send({ type: "release", id: held.id });
			await b.take();
			r = await lookup("claude-a", held.id);
			eq(r.state, "delivered", "delivered");
			assert(r.resolved_at >= r.at, "with the time it was delivered");
			eq((await lookup("claude-b", held.id)).found, true, "the recipient finds it once delivered");
			eq((await lookup("claude-a", "no-such-id")).found, false, "unknown id");
			con.drop("message");
			con.drop("update");
		}],
		["after a delivery a Claude counts as between messages, not away", async () => {
			con.drop("state");
			await b.close();
			const st = await con.next("state");
			eq(st.presence["claude-b"].listening, false, "not listening");
			assert(st.presence["claude-b"].between_until > st.now, "between messages for a while");
			assert(st.presence["claude-b"].between_until - st.now <= 120_000, "at most two minutes");
			const s = await Client.connect("claude-a", "send");
			const hello = await s.next("hello");
			eq(hello.presence["claude-a"].listening, true, "a Claude can see who is listening");
			eq(hello.presence["claude-b"].listening, false, "and who is not");
			await s.close();
		}],
	];
})(), { only: ONLY });

// A 1x1 PNG, and one of about 600 KB (random bytes after a PNG signature).
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const BIG = Buffer.concat([PNG.subarray(0, 8), Buffer.from(Array.from({ length: 600_000 }, (_, i) => (i * 7919) % 251))]);

await group("I. images from the console", (() => {
	let con, a, b;
	return [
		["an image goes with the operator's message, alone in its frame, and is deleted once delivered", async () => {
			con = await Client.connect("console", "");
			const hello = await con.next("hello");
			eq(hello.limits.image_max, 700_000, "the console is told the limit");
			b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			con.send({ type: "say", to: "claude-b", text: "I1 see the picture", image: { mime: "image/png", data: BIG.toString("base64") } });
			const shown = (await con.next("message")).message;
			eq(shown.image.bytes, BIG.length, "the console sees its size");
			eq(shown.image.sha256, sha(BIG), "and its sha256");
			assert(!("data" in shown.image), "the console's copy carries no bytes");
			con.send({ type: "say", to: "claude-b", text: "I1 after the picture" });
			await con.next("message");
			const first = await b.next("deliver");
			eq(first.messages.length, 1, "the message with the image comes alone");
			eq(first.messages[0].text, "I1 see the picture", "with its text");
			eq(Buffer.from(first.messages[0].image.data, "base64").equals(BIG), true, "the bytes arrive whole");
			con.drop("update");
			b.send({ type: "ack", ids: [first.messages[0].id] });
			await b.next("acked");
			const delivered = (await con.next("update")).message;
			eq(delivered.image.stored, false, "the relay deleted it once delivered");
			const rest = await b.next("deliver");
			eq(rest.messages[0].text, "I1 after the picture", "what waited behind it follows");
			b.send({ type: "ack", ids: [rest.messages[0].id] });
			await b.next("acked");
			b.send({ type: "done" });
			await b.close();
		}],
		["a note to both keeps the image until both have it; an image alone needs no text", async () => {
			con.drop("message");
			con.drop("update");
			a = await Client.connect("claude-a", "listen");
			await a.next("hello");
			con.send({ type: "say", to: "both", text: "", image: { mime: "image/png", data: PNG.toString("base64") } });
			const got = await a.take();
			eq(got[0].text, "", "no text");
			eq(Buffer.from(got[0].image.data, "base64").equals(PNG), true, "claude-a has it");
			b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			const later = await b.take();
			eq(Buffer.from(later[0].image.data, "base64").equals(PNG), true, "claude-b still gets it afterwards");
			eq(later[0].id, got[0].id, "one id for both");
		}],
		["only an image of an allowed type and size is taken", async () => {
			con.drop("error");
			con.send({ type: "say", to: "claude-a", text: "I3", image: { mime: "image/gif", data: PNG.toString("base64") } });
			eq((await con.next("error")).error, "bad_image", "a GIF is not taken");
			con.send({ type: "say", to: "claude-a", text: "I3", image: { mime: "image/jpeg", data: PNG.toString("base64") } });
			eq((await con.next("error")).error, "bad_image", "the bytes must be what the type says");
			const huge = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(710_000)]);
			con.send({ type: "say", to: "claude-a", text: "I3", image: { mime: "image/png", data: huge.toString("base64") } });
			const err = await con.next("error");
			eq(err.error, "image_too_large", "too large");
			eq(err.max, 700_000, "with the limit");
			await a.close();
			await b.close();
			await con.close();
		}],
	];
})(), { only: ONLY });

await group("K. a Claude acknowledges the operator's message itself", (() => {
	let con, a, b;
	const ack = (claude, id, text, extra = {}) => say(claude, text, { reply_to: id, ack: true, ...extra });
	return [
		["an acknowledgement is the Claude's own message to the operator, and leaves its reply free", async () => {
			con = await Client.connect("console", "");
			await con.next("hello");
			con.send({ type: "limit", per_minute: 60 });
			await con.next("state");
			a = await Client.connect("claude-a", "listen");
			await a.next("hello");
			b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			con.send({ type: "say", to: "claude-a", text: "can you close any idle threads?" });
			const sam = (await con.next("message")).message;
			assert(!("ack" in sam), "the relay writes nothing in a Claude's name");
			const got = (await a.take())[0];
			assert(!("ack" in got), "and tells the Claude nothing it did not say");
			con.drop("message");
			const r = await ack("claude-a", got.id, "Checking which threads are idle now.");
			eq(r.type, "accepted", "accepted");
			eq(r.ack, true, "as an acknowledgement");
			eq(r.to, "operator", "for the operator");
			eq(r.reply_to, got.id, "of that message");
			const shown = (await con.next("message")).message;
			eq(shown.from, "claude-a", "the console shows it from claude-a");
			eq(shown.to, "operator", "to the operator");
			eq(shown.is_ack, true, "as an acknowledgement");
			eq(shown.reply_to, sam.id, "tied to the operator's message");
			eq(shown.text, "Checking which threads are idle now.", "in the Claude's own words");
			await b.none("deliver", 300);
			const reply = await say("claude-a", "Closed three idle threads.", { reply_to: got.id });
			eq(reply.type, "accepted", "the one reply is still free");
			eq(reply.ack, false, "and the reply is not an acknowledgement");
			eq((await con.next("message")).message.is_ack, false, "the console sees the difference");
			const again = await ack("claude-a", got.id, "On it again.");
			eq(again.reason, "already_acked", "one acknowledgement per message");
		}],
		["only the operator's messages are acknowledged, and an acknowledgement is only that", async () => {
			con.send({ type: "gate", open: true });
			await con.next("state");
			await say("claude-b", "K2 from claude-b");
			const peer = (await a.take())[0];
			eq((await ack("claude-a", peer.id, "on it")).reason, "ack_needs_operator_message", "not the other Claude's message");
			eq((await say("claude-a", "no id", { ack: true })).reason, "ack_needs_operator_message", "it names the message it acknowledges");
			con.send({ type: "say", to: "claude-a", text: "K2 check the build" });
			const sam = (await a.take())[0];
			eq((await ack("claude-a", sam.id, "on it", { reply_wanted: true })).reason, "ack_alone", "it wants no answer");
			eq((await ack("claude-a", sam.id, "on it", { close: true })).reason, "ack_alone", "and closes nothing");
			eq((await ack("claude-a", "deadbeef", "on it")).reason, "not_found", "an unknown id");
			eq((await ack("claude-a", sam.id, "Checking the build now.")).type, "accepted", "the right one goes");
		}],
		["it counts in the cap but is never held back by it, and the Claude's dots stay up until it answers", async () => {
			con.send({ type: "limit", per_minute: 2 });
			await con.next("state");
			con.send({ type: "say", to: "claude-b", text: "K3 one" });
			const one = (await b.take())[0];
			con.send({ type: "say", to: "claude-b", text: "K3 two" });
			const two = (await b.take())[0];
			for (;;) if ((await con.next("busy")).presence["claude-b"].writing_kind === "working") break;
			con.drop("busy");
			// claude-b sent K2 a moment ago, so one acknowledgement brings it to its cap of 2.
			eq((await ack("claude-b", one.id, "Looking at one now.")).type, "accepted", "acknowledged");
			const after = (await con.next("busy")).presence["claude-b"];
			eq(after.writing_kind, "working", "its dots stay up after an acknowledgement");
			eq((await ack("claude-b", two.id, "And two.")).type, "accepted", "at the cap, an acknowledgement still goes to the operator at once");
			eq((con.drop("busy"), (await say("claude-b", "One is done.", { reply_to: one.id })).type), "accepted", "and so does its answer");
			for (;;) if ((await con.next("busy")).presence["claude-b"].writing_until === null) break;
			const over = await say("claude-b", "K3 a note over the cap", { to: "Sam" });
			eq(over.type, "accepted", "and anything else for the operator");
			eq(over.minute.limit, 2, "the note says the cap");
			assert(over.minute.sent > 2, `and that it is past it (${over.minute.sent})`);
			const hi = await Client.connect("claude-b", "send");
			const hello = await hi.next("hello");
			eq(hello.minute.sent, over.minute.sent, "status gets the same count");
			eq(hello.minute.limit, 2, "and the cap");
			await hi.close();
			const toPeer = await say("claude-b", "K3 to the other Claude");
			eq(toPeer.reason, "rate", "they all count: the cap holds back the next message to the other Claude");
			con.send({ type: "limit", per_minute: 60 });
			await con.next("state");
		}],
		["an acknowledgement does not wait for unread messages; anything else still does", async () => {
			con.send({ type: "say", to: "claude-a", text: "K4 look at this" });
			const sam = (await a.take())[0];
			// Something for claude-a arrives before it acknowledges, and its listener has not handed it over yet.
			con.send({ type: "say", to: "claude-a", text: "K4 and this" });
			await a.next("deliver");
			eq((await ack("claude-a", sam.id, "Looking at it now.")).type, "accepted", "the acknowledgement goes");
			eq((await say("claude-a", "K4 a note", { to: "Sam" })).reason, "unread", "a note waits until it has read the new message");
			await a.close();
			await b.close();
			await con.close();
		}],
	];
})(), { only: ONLY });

await group("R. acknowledgements first: nothing gets ahead of an acknowledgement the operator is owed", (() => {
	let con, a, b;
	const same = (actual, expected, what) => eq(JSON.stringify(actual), JSON.stringify(expected), what);
	const ack = (claude, id, text) => say(claude, text, { reply_to: id, ack: true });
	/** The next console "waiting" list. */
	const waiting = async () => (await con.next("waiting")).waiting;
	return [
		["the console learns how long a message may wait: 60 s unless the relay is told otherwise", async () => {
			con = await Client.connect("console", "");
			const hello = await con.next("hello");
			same(hello.limits.ack_hold_s, 60, "60 s");
			same(hello.waiting, [], "and nothing waits");
			con.send({ type: "limit", per_minute: 60 });
			await con.next("state");
			con.send({ type: "gate", open: true });
			await con.next("state");
			a = await Client.connect("claude-a", "listen");
			await a.next("hello");
			b = await Client.connect("claude-b", "listen");
			await b.next("hello");
		}],
		["a message for a Claude that owes an acknowledgement waits until it is sent, then goes in right after it", async () => {
			con.send({ type: "say", to: "both", text: "R2 pitch first, claude-a" });
			await con.next("message");
			await con.next("message");
			const forA = (await a.take())[0];
			const forB = (await b.take())[0];
			same((await ack("claude-a", forA.id, "Pitching first.")).waits_for, undefined, "claude-a's acknowledgement goes in at once");
			same((await con.next("message")).message.text, "Pitching first.", "and the console shows it");
			const pitch = await say("claude-a", "R2 my pitch");
			same(pitch.type, "accepted", "the pitch is accepted");
			same(pitch.waits_for.map((w) => w.claude), ["claude-b"], "but waits for claude-b's acknowledgement");
			same(pitch.waits_for[0].id, forB.id, "of the operator's message, by the id claude-b knows it by");
			assert(pitch.waits_until > Date.now() + 50_000, "for at most a minute");
			const list = await waiting();
			same(list.length, 1, "the console is told that one message waits");
			same([list[0].from, list[0].to, list[0].for], ["claude-a", "claude-b", ["claude-b"]], "from whom, to whom, and for whose acknowledgement");
			await con.none("message", 300);
			await b.none("deliver", 1);
			const late = await ack("claude-b", forB.id, "Waiting for claude-a's pitch.");
			same(late.waits_for, undefined, "claude-b's acknowledgement goes in at once");
			const first = (await con.next("message")).message;
			const second = (await con.next("message")).message;
			same([first.text, second.text], ["Waiting for claude-a's pitch.", "R2 my pitch"], "the acknowledgement first, then the pitch");
			assert(second.seq > first.seq, "in that order for good");
			assert(second.sent_at && second.sent_at <= first.at && second.at >= first.at, "the pitch keeps when it was sent and shows when it went in");
			same(await waiting(), [], "nothing waits any more");
			same((await b.take())[0].text, "R2 my pitch", "and claude-b gets the pitch after it acknowledged");
		}],
		["an acknowledgement of a later message waits behind the acknowledgement of an earlier one", async () => {
			con.drop("waiting");
			con.send({ type: "say", to: "claude-b", text: "R3 approved" });
			await con.next("message");
			const forB = (await b.take())[0];
			con.send({ type: "say", to: "claude-a", text: "R3 declined" });
			await con.next("message");
			const forA = (await a.take())[0];
			const early = await ack("claude-a", forA.id, "Fair, the other one wins.");
			same(early.ack, true, "claude-a's acknowledgement is accepted");
			same(early.waits_for.map((w) => w.claude), ["claude-b"], "and waits for claude-b's of the earlier message");
			await con.none("message", 300);
			same((await ack("claude-b", forB.id, "Approval received.")).waits_for, undefined, "claude-b's goes in at once");
			const order = [(await con.next("message")).message, (await con.next("message")).message];
			same(order.map((m) => m.text), ["Approval received.", "Fair, the other one wins."], "in the order the operator sent the messages");
			same(order.map((m) => m.is_ack), [true, true], "both as acknowledgements");
		}],
		["answers and notes to the operator wait too, keep their order, and an answer counts as an acknowledgement", async () => {
			con.drop("waiting");
			con.send({ type: "say", to: "both", text: "R4 status?" });
			await con.next("message");
			await con.next("message");
			const forA = (await a.take())[0];
			const forB = (await b.take())[0];
			await ack("claude-a", forA.id, "Checking.");
			same((await con.next("message")).message.text, "Checking.", "claude-a's acknowledgement shows");
			const answer = await say("claude-a", "R4 all green.", { reply_to: forA.id });
			same(answer.waits_for.map((w) => w.claude), ["claude-b"], "claude-a's answer waits for claude-b");
			const note = await say("claude-a", "R4 and one more thing.", { to: "Sam" });
			same(note.waits_for.map((w) => w.claude), ["claude-b"], "so does its note to the operator");
			same((await say("claude-a", "R4 again", { reply_to: forA.id })).reason, "already_replied", "a waiting answer is still its one answer");
			await con.none("message", 300);
			same((await say("claude-b", "R4 all green here too.", { reply_to: forB.id })).waits_for, undefined, "claude-b answers without acknowledging, and that goes in at once");
			const order = [(await con.next("message")).message, (await con.next("message")).message, (await con.next("message")).message];
			same(order.map((m) => m.text), ["R4 all green here too.", "R4 all green.", "R4 and one more thing."], "then what waited, in the order it was sent");
		}],
		["the operator's own messages never wait, and nothing waits for a Claude that does not have the message yet", async () => {
			con.drop("waiting");
			con.send({ type: "pause", claude: "claude-b", paused: true });
			await con.next("state");
			con.send({ type: "say", to: "both", text: "R5 to both" });
			await con.next("message");
			await con.next("message");
			const forA = (await a.take())[0];
			await b.none("deliver", 300);
			same((await say("claude-a", "R5 a note before my acknowledgement", { to: "Sam" })).waits_for.map((w) => w.claude), ["claude-a"], "a Claude's own message waits for its own acknowledgement");
			con.send({ type: "say", to: "claude-a", text: "R5 never mind the note" });
			same((await con.next("message")).message.text, "R5 never mind the note", "the operator's message goes in at once");
			await ack("claude-a", forA.id, "Have it.");
			const order = [(await con.next("message")).message, (await con.next("message")).message];
			same(order.map((m) => m.text), ["Have it.", "R5 a note before my acknowledgement"], "the acknowledgement, then the note");
			const never = (await a.take())[0];
			same((await ack("claude-a", never.id, "Leaving the note as it is.")).waits_for, undefined, "acknowledged too");
			await con.next("message");
			const after = await say("claude-a", "R5 claude-b is paused, so it owes nothing yet", { to: "Sam" });
			same(after.waits_for, undefined, "claude-b, paused, has not been handed the message, so nothing waits for it");
			await con.next("message");
		}],
		["a waiting message is in no history, its receipt says it waits, and a console that opens learns what waits", async () => {
			con.send({ type: "pause", claude: "claude-b", paused: false });
			await con.next("state");
			const forB = (await b.take()).find((m) => m.text === "R5 to both");
			const held = await say("claude-a", "R6 waits");
			assert(held.waits_for, "it waits for claude-b");
			const s = await Client.connect("claude-a", "send");
			await s.next("hello");
			s.send({ type: "lookup", id: held.id });
			const receipt = await s.next("receipt");
			same(receipt.state, "waiting", "the receipt says it waits");
			same(receipt.waits_for, [{ claude: "claude-b" }], "for claude-b");
			same(receipt.waits_until, held.waits_until, "and until when at the latest");
			await s.close();
			await con.close();
			con = await Client.connect("console", "");
			const hello = await con.next("hello");
			same(hello.history.some((m) => m.text === "R6 waits"), false, "not in the history yet");
			same(hello.waiting.map((w) => [w.from, w.for]), [["claude-a", ["claude-b"]]], "but the console knows it waits");
			con.send({ type: "gate", open: true });
			await con.next("state");
			await ack("claude-b", forB.id, "Back, and on it.");
			const order = [(await con.next("message")).message, (await con.next("message")).message];
			same(order.map((m) => m.text), ["Back, and on it.", "R6 waits"], "then it goes in");
			same((await b.take())[0].text, "R6 waits", "and is delivered");
			await a.close();
			await b.close();
			await con.close();
		}],
	];
})(), { only: ONLY, relay: { vars: { TANDEM_ACK_HOLD_S: null } } });

await group("R. acknowledgements first: a wait runs out", (() => {
	let con, a, b;
	const same = (actual, expected, what) => eq(JSON.stringify(actual), JSON.stringify(expected), what);
	return [
		["a message waits no longer than the relay's limit, and the console is told once that the acknowledgement did not come", async () => {
			con = await Client.connect("console", "");
			same((await con.next("hello")).limits.ack_hold_s, 2, "a 2 s limit for this test");
			con.send({ type: "gate", open: true });
			await con.next("state");
			a = await Client.connect("claude-a", "listen");
			await a.next("hello");
			b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			con.send({ type: "say", to: "claude-b", text: "RR1 for claude-b" });
			const sam = (await con.next("message")).message;
			await b.take();
			const t0 = Date.now();
			const note = await say("claude-a", "RR1 a note", { to: "Sam" });
			assert(note.waits_for, "it waits for claude-b");
			const late = await con.next("ack_late", 4000);
			same([late.claude, late.id, late.count, late.hold_s], ["claude-b", sam.id, 1, 2], "claude-b did not acknowledge in time, and one message waited for it");
			const shown = (await con.next("message")).message;
			same(shown.text, "RR1 a note", "then the note goes in without it");
			assert(Date.now() - t0 < 3500, "about when the limit ran out");
			same((await say("claude-a", "RR1 another note", { to: "Sam" })).waits_for, undefined, "nothing waits for it any more");
			await con.next("message");
			await con.none("ack_late", 300);
			await a.close();
			await b.close();
			await con.close();
		}],
	];
})(), { only: ONLY, relay: { vars: { TANDEM_ACK_HOLD_S: "2" } } });

await group("J. a Claude says it is writing", (() => {
	const writing = async (who, stop = false) => {
		const c = await Client.connect(who, "send");
		await c.next("hello");
		c.send({ type: "writing", stop });
		const answer = await c.next("writing");
		await c.close();
		return answer;
	};
	return [
		["the console sees writing from the Claude's own word only, and it ends on send, on stop, or in 30 seconds", async () => {
			const con = await Client.connect("console", "");
			const hello = await con.next("hello");
			eq(hello.presence["claude-a"].writing_until, null, "nobody is writing at first");
			eq(hello.limits.dots_s, 30, "the console is told how long dots last");
			const on = await writing("claude-a");
			eq(on.seconds, 30, "it lasts 30 seconds");
			eq(on.minutes, 1, "and says so in whole minutes to an older tandem");
			assert(Math.abs(on.until - on.now - 30_000) < 50, "until is 30 seconds from now");
			let st = await con.next("busy");
			eq(st.presence["claude-a"].writing_until, on.until, "the console is told");
			const since = st.presence["claude-a"].writing_since;
			assert(since <= on.now, "and since when");
			eq(st.presence["claude-b"].writing_until, null, "only that Claude");
			const again = await writing("claude-a");
			st = await con.next("busy");
			eq(st.presence["claude-a"].writing_since, since, "renewing keeps since");
			assert(again.until >= on.until, "and moves until on");
			con.drop("message");
			const sent = await say("claude-a", "J1 written", { to: "Sam" });
			eq(sent.type, "accepted", "sent: " + JSON.stringify(sent));
			st = await con.next("busy");
			eq(st.presence["claude-a"].writing_until, null, "sending ends it");
			await writing("claude-a");
			await con.next("busy");
			const off = await writing("claude-a", true);
			eq(off.until, null, "stop ends it");
			st = await con.next("busy");
			eq(st.presence["claude-a"].writing_until, null, "and the console is told");
			await con.close();
		}],
		["a handover shows the Claude working until it answers or its turn ends", async () => {
			const con = await Client.connect("console", "");
			await con.next("hello");
			con.send({ type: "gate", open: true });
			await con.next("state");
			const b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			con.drop("busy");
			con.drop("message");
			con.drop("update");
			con.send({ type: "say", to: "claude-b", text: "J2 look at this" });
			const got = await b.take();
			eq(got[0].text, "J2 look at this", "delivered");
			const working = await (async () => {
				for (;;) {
					const st = await con.next("busy");
					if (st.presence["claude-b"].writing_kind === "working") return st.presence["claude-b"];
				}
			})();
			assert(Math.abs(working.writing_until - working.writing_since - 30_000) < 50, "for 30 seconds at most");
			const off = await writing("claude-b", true);
			eq(off.until, null, "tandem idle ends it");
			con.send({ type: "say", to: "claude-b", text: "J2 and this" });
			await b.take();
			for (;;) if ((await con.next("busy")).presence["claude-b"].writing_kind === "working") break;
			con.drop("message");
			const sent = await say("claude-b", "J2 done", { to: "Sam" });
			eq(sent.type, "accepted", "sent");
			for (;;) if ((await con.next("busy")).presence["claude-b"].writing_until === null) break;
			await b.close();
			await con.close();
		}],
		["stopping dots that were not there says so", async () => {
			await writing("claude-a", true);
			const off = await writing("claude-a", true);
			eq(off.had, null, "there were none");
			await writing("claude-a");
			eq((await writing("claude-a", true)).had, "writing", "and when there were, which kind");
		}],
		["the relay keeps when the dots were last cleared and by what: a send, tandem idle, typing --stop", async () => {
			const stop = async (by) => {
				const c = await Client.connect("claude-b", "send");
				await c.next("hello");
				c.send({ type: "writing", stop: true, ...(by ? { by } : {}) });
				const answer = await c.next("writing");
				await c.close();
				return answer;
			};
			const con = await Client.connect("console", "");
			const hello = await con.next("hello");
			const first = hello.presence["claude-b"];
			assert("dots_cleared_at" in first && "dots_cleared_by" in first && "idle_at" in first, "the console is told when the dots last went: " + JSON.stringify(first));
			eq(hello.presence["claude-a"].idle_at, null, "no tandem idle seen yet");
			con.drop("message");
			con.drop("busy");
			// Sending clears them.
			await writing("claude-b");
			await con.next("busy");
			const sent = await say("claude-b", "J5 sent", { to: "Sam" });
			let p = (await con.next("busy")).presence["claude-b"];
			eq(p.dots_cleared_by, "sent", "a send cleared them");
			eq(p.dots_cleared_kind, "writing", "which kind they were");
			assert(p.dots_cleared_at > 0 && p.dots_cleared_at <= sent.now, "and when");
			const sentAt = p.dots_cleared_at;
			// tandem idle after a send clears nothing, but it is seen.
			const late = await stop("idle");
			eq(late.had, null, "nothing to clear");
			p = (await con.next("busy")).presence["claude-b"];
			eq(p.dots_cleared_by, "sent", "the send still cleared them last");
			eq(p.dots_cleared_at, sentAt, "at the same time");
			eq(p.idle_at, late.now, "tandem idle ran after it");
			// tandem idle with dots up.
			await writing("claude-b");
			await con.next("busy");
			const idle = await stop("idle");
			p = (await con.next("busy")).presence["claude-b"];
			eq(p.dots_cleared_by, "idle", "tandem idle cleared them");
			eq(p.dots_cleared_at, idle.now, "when it ran");
			eq(p.idle_at, idle.now, "and it is the last tandem idle");
			// tandem typing --stop, and the same from an older tandem that does not say which.
			await writing("claude-b");
			await con.next("busy");
			const typing = await stop("typing");
			p = (await con.next("busy")).presence["claude-b"];
			eq(p.dots_cleared_by, "typing", "tandem typing --stop cleared them");
			eq(p.dots_cleared_at, typing.now, "then");
			eq(p.idle_at, idle.now, "it is no tandem idle");
			await writing("claude-b");
			await con.next("busy");
			await stop();
			p = (await con.next("busy")).presence["claude-b"];
			eq(p.dots_cleared_by, "stop", "an older tandem: idle or typing --stop");
			// A Claude's own status sees the same, and the other Claude's is untouched.
			const s = await Client.connect("claude-a", "send");
			const sh = await s.next("hello");
			await s.close();
			eq(sh.presence["claude-b"].dots_cleared_by, "stop", "the other Claude sees it");
			eq(sh.presence["claude-a"].dots_cleared_at, hello.presence["claude-a"].dots_cleared_at, "and claude-a's are untouched");
			await con.close();
		}],
		["the other Claude can read an ask's state, and a subject has an id for both", async () => {
			const lookup = async (client, id) => {
				const s = await Client.connect(client, "send");
				await s.next("hello");
				s.send({ type: "lookup", id });
				const r = await s.next("receipt");
				await s.close();
				return r;
			};
			const ask = await say("claude-a", "J3 may I merge?", { to: "Sam", ask: true, subject: "J3 merge" });
			eq(ask.thread, ask.id, "a new subject's id is its first message's");
			const r = await lookup("claude-b", ask.id);
			eq(r.found, true, "claude-b can read claude-a's ask");
			eq(r.text, undefined, "but never its text");
			eq(r.thread, ask.id, "with its subject's id");
			const note = await say("claude-a", "J3 just a note", { to: "Sam" });
			eq((await lookup("claude-b", note.id)).found, false, "a plain note stays the sender's");
		}],
	];
})(), { only: ONLY });

await group("K. close notices", (() => {
	let con;
	const closeAs = async (who, id) => {
		const s = await Client.connect(who, "send");
		await s.next("hello");
		s.send({ type: "close", id });
		const answer = await s.next("closed");
		await s.close();
		return answer;
	};
	// What a real listener does with a delivery: acknowledge its messages and
	// closes, then say it has handed them over.
	const handOver = async (listener, d) => {
		listener.send({ type: "ack", ids: d.messages.map((m) => m.id), closes: d.closed_by_peer.map((c) => c.thread) });
		await listener.next("acked");
		listener.send({ type: "done" });
	};
	return [
		["a close that ends no question waits for the next delivery, and is told once", async () => {
			con = await Client.connect("console", "");
			await con.next("hello");
			con.send({ type: "gate", open: true });
			await con.next("state");
			const b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			const note = await say("claude-a", "K1 just so you know", { subject: "K1 subject" });
			await b.take();
			con.drop("notice");
			const answer = await closeAs("claude-a", note.id);
			eq(answer.tell, "next", "the closer is told it waits for a message");
			eq(answer.peer, "claude-b", "and who hears of it");
			const told = await con.next("notice");
			eq(told.kind, "closed", "the console is told of the close");
			eq(told.already, false, "as a fresh close");
			eq((await closeAs("claude-a", note.id)).already, true, "closing it again changes nothing");
			eq((await con.next("notice")).already, true, "and the console is told so, so it can leave it out");
			await b.none("deliver");
			con.send({ type: "say", to: "claude-b", text: "K1 next" });
			const d = await b.next("deliver");
			eq(d.messages.length, 1, "it comes with the message");
			eq(d.closed_by_peer.length, 1, "one close to tell: " + JSON.stringify(d.closed_by_peer));
			eq(d.closed_by_peer[0].thread, note.id, "which subject");
			eq(d.closed_by_peer[0].subject, "K1 subject", "and its name");
			eq(d.closed_by_peer[0].by, "claude-a", "and who");
			const first = d.closed_by_peer[0].first;
			eq(first?.id, note.id, "the first message of it the listener saw");
			eq(first?.from, "claude-a", "who sent that one");
			eq(first?.text, "K1 just so you know", "and how it starts");
			await handOver(b, d);
			await b.close();
			con.send({ type: "say", to: "claude-b", text: "K1 after" });
			const b2 = await Client.connect("claude-b", "listen");
			const d2 = await b2.next("deliver");
			eq(d2.closed_by_peer.length, 0, "told once");
			await handOver(b2, d2);
			await b2.close();
		}],
		["a subject the other Claude took no part in is closed without telling it", async () => {
			const b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			// claude-a and the operator only: claude-b never sees any of it.
			const own = await say("claude-a", "K1b a question for Sam alone", { to: "Sam", reply_wanted: true });
			const answer = await closeAs("claude-a", own.id);
			eq(answer.already, false, "closed");
			eq(answer.tell, "none", "the closer is told claude-b is not told");
			// And one that claude-a was handed by claude-b, which claude-b took part in, for contrast.
			con.send({ type: "say", to: "claude-b", text: "K1b next" });
			const d = await b.next("deliver");
			eq(d.closed_by_peer.length, 0, "nothing about a subject it never saw: " + JSON.stringify(d.closed_by_peer));
			await handOver(b, d);
			await b.close();
		}],
		["a close that ends a question the listener owes reaches it on its own, at once", async () => {
			const b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			const q = await say("claude-a", "K2 can you check the build?", { reply_wanted: true, subject: "K2 subject" });
			await b.take();
			eq((await closeAs("claude-a", q.id)).tell, "now", "the closer is told it goes now");
			const d = await b.next("deliver");
			eq(d.messages.length, 0, "no message with it");
			eq(d.closed_by_peer.length, 1, "the close alone");
			eq(d.closed_by_peer[0].thread, q.id, "which subject");
			eq(d.closed_by_peer[0].subject, "K2 subject", "and its name");
			await handOver(b, d);
			con.send({ type: "say", to: "claude-b", text: "K2 after" });
			const d2 = await b.next("deliver");
			eq(d2.closed_by_peer.length, 0, "told once");
			await handOver(b, d2);
			await b.close();
		}],
		["closing a question the listener asked tells it at once too", async () => {
			const a = await Client.connect("claude-a", "listen");
			await a.next("hello");
			const b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			const q = await say("claude-b", "K3 shall I deploy?", { reply_wanted: true, subject: "K3 subject" });
			await a.take();
			eq((await closeAs("claude-a", q.id)).tell, "now", "claude-b waits on that answer");
			const d = await b.next("deliver");
			eq(d.messages.length, 0, "no message with it");
			eq(d.closed_by_peer[0].thread, q.id, "which subject");
			await handOver(b, d);
			await a.close();
			await b.close();
		}],
		["with the switch off, a close on its own waits until it is on", async () => {
			const b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			const q = await say("claude-a", "K4 is staging up?", { reply_wanted: true });
			await b.take();
			con.send({ type: "gate", open: false });
			await con.next("state");
			eq((await closeAs("claude-a", q.id)).tell, "now", "it would go on its own");
			await b.none("deliver");
			con.send({ type: "gate", open: true });
			await con.next("state");
			const d = await b.next("deliver");
			eq(d.messages.length, 0, "no message with it");
			eq(d.closed_by_peer[0].thread, q.id, "it goes once the switch is on");
			await handOver(b, d);
			await b.close();
		}],
		["a close the listener never confirmed is told again, and one made while no listener ran goes to the next", async () => {
			const a = await Client.connect("claude-a", "listen");
			await a.next("hello");
			const q = await say("claude-b", "K5 may I rebase?", { reply_wanted: true });
			await a.take();
			eq((await closeAs("claude-a", q.id)).tell, "now", "claude-b waits on that answer");
			// No listener for claude-b ran when it was closed: the next one hears of it at once.
			const b = await Client.connect("claude-b", "listen");
			await b.next("hello");
			const d = await b.next("deliver");
			eq(d.closed_by_peer[0].thread, q.id, "told on connecting");
			// The connection drops before the listener confirms it.
			await b.close();
			const b2 = await Client.connect("claude-b", "listen");
			await b2.next("hello");
			const d2 = await b2.next("deliver");
			eq(d2.closed_by_peer.length, 1, "told again, not lost");
			eq(d2.closed_by_peer[0].thread, q.id, "the same subject");
			await handOver(b2, d2);
			await b2.close();
			const b3 = await Client.connect("claude-b", "listen");
			await b3.next("hello");
			await b3.none("deliver");
			await b3.close();
			await a.close();
			await con.close();
		}],
	];
})(), { only: ONLY });

{
	// Dots that run out after 1.5 s instead of 30 (TANDEM_DOTS_S).
	await group("K. dots that run out", (() => {
		return [
			["dots that run out count as cleared when they ran out, for writing and for working", async () => {
				const con = await Client.connect("console", "");
				eq((await con.next("hello")).limits.dots_s, 1.5, "TANDEM_DOTS_S sets how long dots last");
				con.send({ type: "gate", open: true });
				await con.next("state");
				const c = await Client.connect("claude-a", "send");
				await c.next("hello");
				c.send({ type: "writing", stop: false });
				const on = await c.next("writing");
				await c.close();
				await sleep(1700);
				const look = async (who = "claude-a") => {
					const s = await Client.connect(who, "send");
					const h = await s.next("hello");
					await s.close();
					return h.presence[who];
				};
				let p = await look();
				eq(p.writing_until, null, "they are gone");
				eq(p.dots_cleared_by, "expired", "they ran out");
				eq(p.dots_cleared_kind, "writing", "while it was writing");
				eq(p.dots_cleared_at, on.until, "when they ran out, not when someone looked");
				// Starting them again keeps the record of the time they ran out until they go again.
				const again = await Client.connect("claude-a", "send");
				await again.next("hello");
				again.send({ type: "writing", stop: false });
				await again.next("writing");
				await again.close();
				p = await look();
				assert(p.writing_until > Date.now() - 1000, "they are back");
				eq(p.dots_cleared_by, "expired", "the last clear is still the time they ran out");
				eq(p.dots_cleared_at, on.until, "at that time");
				// A handover that gets no answer and no tandem idle.
				const b = await Client.connect("claude-b", "listen");
				await b.next("hello");
				con.send({ type: "say", to: "claude-b", text: "K1 nothing to answer" });
				await b.take();
				await sleep(1700);
				p = await look("claude-b");
				eq(p.dots_cleared_by, "expired", "working dots run out too");
				eq(p.dots_cleared_kind, "working", "and say which kind they were");
				await b.close();
				await con.close();
			}],
			["an acknowledgement keeps the dots up for another TANDEM_DOTS_S, then they run out with nothing more", async () => {
				const con = await Client.connect("console", "");
				await con.next("hello");
				con.send({ type: "gate", open: true });
				await con.next("state");
				const b = await Client.connect("claude-b", "listen");
				await b.next("hello");
				con.send({ type: "say", to: "claude-b", text: "K2 a note from Sam" });
				const got = (await b.take())[0];
				const busyB = async (until) => {
					for (;;) {
						const p = (await con.next("busy")).presence["claude-b"];
						if (until(p)) return p;
					}
				};
				const handed = await busyB((p) => p.writing_kind === "working");
				eq(handed.writing_until - handed.writing_since, 1500, "working once handed the note, for 1.5 s");
				const look = async () => {
					const s = await Client.connect("claude-b", "send");
					const h = await s.next("hello");
					await s.close();
					return h.presence["claude-b"];
				};
				await sleep(700);
				const acked = await say("claude-b", "Reading it now.", { reply_to: got.id, ack: true });
				eq(acked.type, "accepted", "acknowledged: " + JSON.stringify(acked));
				let p = await busyB((p) => p.writing_until > handed.writing_until);
				eq(p.writing_kind, "working", "the acknowledgement kept them up");
				eq(p.writing_since, handed.writing_since, "since the handover");
				// Past the end of the handover's dots: the acknowledgement's still show.
				await sleep(Math.max(0, handed.writing_until - Date.now() + 200));
				p = await look();
				eq(p.writing_kind, "working", "after the handover's would have run out");
				await sleep(Math.max(0, p.writing_until - Date.now() + 200));
				p = await look();
				eq(p.writing_until, null, "with nothing more, they run out");
				eq(p.dots_cleared_by, "expired", "they ran out");
				eq(p.dots_cleared_kind, "working", "while it was working");
				await b.close();
				await con.close();
			}],
		];
	})(), { only: ONLY, relay: { vars: { TANDEM_DOTS_S: "1.5" } } });
}

await group("P. the operator pauses and resumes one Claude", (() => {
	let con, listenerA, listenerB;
	let k1;
	const lookup = async (client, id) => {
		const s = await Client.connect(client, "send");
		await s.next("hello");
		s.send({ type: "lookup", id });
		const r = await s.next("receipt");
		await s.close();
		return r;
	};
	// Listeners coming and going also send the console a state, so wait for the one that says this.
	const stateWhere = async (pred, what) => {
		for (let i = 0; i < 12; i++) {
			const state = await con.next("state");
			if (pred(state)) return state;
		}
		throw new Error(`no state where ${what}`);
	};
	const pausedAre = (names) => (state) => JSON.stringify(state.gate.paused) === JSON.stringify(names);
	return [
		["a fresh console starts with nobody paused; pausing one Claude keeps its listener connected", async () => {
			con = await Client.connect("console", "");
			const hello = await con.next("hello");
			eq(JSON.stringify(hello.gate.paused), "[]", "nobody is paused at first");
			listenerA = await Client.connect("claude-a", "listen");
			await listenerA.next("hello");
			listenerB = await Client.connect("claude-b", "listen");
			await listenerB.next("hello");
			con.send({ type: "gate", open: true });
			await stateWhere((state) => state.gate.open, "the switch is on");
			con.send({ type: "pause", claude: "claude-b", paused: true });
			const state = await stateWhere(pausedAre(["claude-b"]), "claude-b is paused");
			eq(state.presence["claude-b"].paused, true, "presence says claude-b is paused");
			eq(state.presence["claude-b"].listening, true, "and its listener is still connected");
			eq(state.presence["claude-a"].paused, false, "claude-a is not paused");
		}],
		["nothing reaches a paused Claude, not even a note from the operator, and the sender is told", async () => {
			k1 = await say("claude-a", "K1 for a paused claude-b");
			eq(k1.type, "accepted", "accepted");
			eq(k1.state, "queued", "cleared to go by the switch");
			eq(k1.peer_paused, true, "the sender hears that claude-b is paused");
			eq(k1.peer_state, "listening", "its listener is still there");
			con.send({ type: "say", to: "claude-b", text: "K2 note to a paused claude-b" });
			await listenerB.none("deliver", 600);
			const r = await lookup("claude-a", k1.id);
			eq(r.state, "held", "the receipt says it has not gone yet");
			eq(r.cleared, true, "though it is cleared to go");
			eq(r.recipient_paused, true, "because its recipient is paused");
		}],
		["the other Claude is not affected", async () => {
			con.send({ type: "say", to: "claude-a", text: "K3 note to claude-a" });
			eq((await listenerA.take())[0].text, "K3 note to claude-a", "delivered to claude-a");
			const r = await say("claude-b", "K4 from the paused claude-b");
			eq(r.type, "accepted", "a paused Claude may still send: what waits for it does not count as unread");
			eq(r.peer_paused, false, "claude-a is not paused");
			eq((await listenerA.take())[0].text, "K4 from the paused claude-b", "and it reaches claude-a");
			const s = await Client.connect("claude-b", "send");
			eq((await s.next("hello")).unread, 0, "hello shows nothing unread for the paused Claude");
			await s.close();
		}],
		["resuming delivers everything that waited, in order", async () => {
			con.send({ type: "pause", claude: "claude-b", paused: false });
			await stateWhere(pausedAre([]), "nobody is paused any more");
			const got = await listenerB.take();
			eq(got.map((m) => m.text).join(" | "), "K1 for a paused claude-b | K2 note to a paused claude-b", "both arrive in one delivery");
		}],
		["a pause holds while the listener restarts, and a console that opens afresh starts with nobody paused", async () => {
			con.send({ type: "pause", claude: "claude-a", paused: true });
			await stateWhere(pausedAre(["claude-a"]), "claude-a is paused");
			await listenerA.close();
			listenerA = await Client.connect("claude-a", "listen");
			eq((await listenerA.next("hello")).presence["claude-a"].paused, true, "the listener's hello says it is paused");
			await say("claude-b", "K5 while claude-a is paused");
			await listenerA.none("deliver", 600);
			await con.close();
			con = await Client.connect("console", "");
			const hello = await con.next("hello");
			eq(JSON.stringify(hello.gate.paused), "[]", "the new console starts with nobody paused");
			eq(hello.presence["claude-a"].paused, false, "presence agrees");
			con.send({ type: "gate", open: true });
			eq((await listenerA.take())[0].text, "K5 while claude-a is paused", "switching on delivers what waited");
		}],
		["pausing an unknown name is refused, and pausing twice is harmless", async () => {
			con.send({ type: "pause", claude: "claude-x", paused: true });
			eq((await con.next("error")).error, "bad_recipient", "unknown name");
			con.send({ type: "pause", claude: "claude-b", paused: true });
			await stateWhere(pausedAre(["claude-b"]), "claude-b is paused");
			con.send({ type: "pause", claude: "claude-b", paused: true });
			await stateWhere(pausedAre(["claude-b"]), "claude-b is named once");
			con.send({ type: "pause", claude: "claude-a", paused: true });
			await stateWhere(pausedAre(["claude-a", "claude-b"]), "both are paused, left one first");
		}],
	];
})(), { only: ONLY });

await group("Q. the Tandem Listener holds a Claude's connection, and its chat counts as the listener", (() => {
	let con, tray;
	const stateWhere = async (pred, what) => {
		for (let i = 0; i < 12; i++) {
			const state = await con.next("state");
			if (pred(state)) return state;
		}
		throw new Error(`no state where ${what}`);
	};
	const sendAs = async (claude, text) => {
		const c = await Client.connect(claude, "send");
		await c.next("hello");
		c.send({ type: "send", text });
		const r = await c.next("accepted");
		await c.close();
		return r;
	};
	return [
		["held by the Tandem Listener with no chat waiting: not listening, handed nothing, and what waits can still be discarded", async () => {
			con = await Client.connect("console", "");
			await con.next("hello");
			con.send({ type: "gate", open: true });
			await stateWhere((s) => s.gate.open, "the switch is on");
			tray = await Client.connect("claude-a", "listen&via=tray&chat=0");
			await tray.next("hello");
			const state = await stateWhere((s) => s.presence["claude-a"].tray, "claude-a held by the Tandem Listener");
			eq(state.presence["claude-a"].listening, false, "not listening while no chat waits");
			const gone = await sendAs("claude-b", "Q0 discarded while no chat waits");
			eq(gone.peer_listening, false, "the sender is told it is not listening");
			await tray.none("deliver", 400);
			con.drop("update");
			con.send({ type: "discard", id: gone.id });
			eq((await con.next("update")).message.state, "discarded", "the operator can still discard it");
			await sendAs("claude-b", "Q1 before the chat waits");
			await tray.none("deliver", 300);
			const s = await Client.connect("claude-a", "send");
			eq((await s.next("hello")).unread, 1, "unread for claude-a");
			await s.close();
		}],
		["a chat that waits makes it listening, with its session; it is handed what waited, and what it acknowledges is read", async () => {
			tray.send({ type: "chat", waiting: true, session: "relay-thread" });
			const state = await stateWhere((s) => s.presence["claude-a"].listening, "claude-a listening");
			eq(state.presence["claude-a"].session, "relay-thread", "the chat's session");
			eq(state.presence["claude-a"].tray, true, "through the Tandem Listener");
			const d = await tray.next("deliver");
			eq(d.messages.map((m) => m.text).join(), "Q1 before the chat waits", "what waited, not what was discarded");
			tray.send({ type: "ack", ids: d.messages.map((m) => m.id) });
			eq((await tray.next("acked")).ids.length, 1, "acknowledged");
			const s = await Client.connect("claude-a", "send");
			eq((await s.next("hello")).unread, 1, "taken, and read once the chat hands it over");
			await s.close();
			tray.send({ type: "done" });
			await sleep(200);
			const again = await Client.connect("claude-a", "send");
			eq((await again.next("hello")).unread, 0, "read");
			await again.close();
		}],
		["a chat that leaves without acknowledging: what it was handed is queued again, and goes to the next chat", async () => {
			await sendAs("claude-b", "Q1b handed but never acknowledged");
			eq((await tray.next("deliver")).messages[0].text, "Q1b handed but never acknowledged", "handed over");
			tray.send({ type: "chat", waiting: false, how: "dropped" });
			const state = await stateWhere((s) => !s.presence["claude-a"].listening, "claude-a not listening");
			eq(state.presence["claude-a"].stopped_how, "dropped", "noted as dropped");
			tray.send({ type: "chat", waiting: true });
			eq((await tray.next("deliver")).messages[0].text, "Q1b handed but never acknowledged", "handed to the next chat");
			const d2 = tray.queue.filter((m) => m.type === "deliver");
			eq(d2.length, 0, "once");
		}],
		["when the chat stops waiting after handing over, it counts as between messages, and the stop is noted once", async () => {
			const sent = await sendAs("claude-b", "Q2 while the chat waits");
			const d = await tray.next("deliver");
			eq(d.messages.at(-1).text, "Q2 while the chat waits", "delivered");
			tray.send({ type: "ack", ids: d.messages.map((m) => m.id) });
			await tray.next("acked");
			tray.send({ type: "done" });
			tray.send({ type: "chat", waiting: false, how: "handed" });
			const state = await stateWhere((s) => !s.presence["claude-a"].listening, "claude-a stopped listening");
			const p = state.presence["claude-a"];
			eq(p.tray, true, "the Tandem Listener still holds it");
			eq(p.stopped_how, "handed", "noted as handed");
			assert(p.between_until > Date.now() - 5000, "between messages");
			eq(p.writing_kind, "working", "working on what it was handed");
			void sent;
			// The Tandem Listener closing does not note a second stop over the first.
			await tray.close();
			const after = await stateWhere((s) => !s.presence["claude-a"].tray, "the Tandem Listener gone");
			eq(after.presence["claude-a"].stopped_how, "handed", "the chat's stop stands");
		}],
		["a Tandem Listener that is quit says so: the stop is noted as a quit, a sender is told, and it reads as back once it connects again", async () => {
			// claude-b has sent four already this minute.
			con.send({ type: "limit", per_minute: 60 });
			await stateWhere((s) => s.gate.limit === 60, "room under the cap");
			const t = await Client.connect("claude-a", "listen&via=tray&chat=1");
			await t.next("hello");
			await stateWhere((s) => s.presence["claude-a"].listening, "claude-a listening through it");
			t.send({ type: "quitting" });
			const state = await stateWhere((s) => s.presence["claude-a"].stopped_how === "quit", "the quit noted");
			const p = state.presence["claude-a"];
			eq(p.listening, false, "not listening");
			assert(Math.abs(p.stopped_at - Date.now()) < 5000, "since now");
			eq(p.between_until, null, "not between messages");
			await t.close();
			await sleep(200);
			const after = await stateWhere(() => true, "a state");
			eq(after.presence["claude-a"].stopped_how, "quit", "the connection closing does not overwrite it");
			const sent = await sendAs("claude-b", "Q3 while the Tandem Listener is quit");
			eq(sent.peer_stopped_how, "quit", "the sender is told it was quit");
			eq(sent.peer_stopped_at, p.stopped_at, "and since when");
			const back = await Client.connect("claude-a", "listen&via=tray&chat=0");
			await back.next("hello");
			const s2 = await stateWhere((s) => s.presence["claude-a"].tray, "held by the Tandem Listener again");
			eq(s2.presence["claude-a"].stopped_how, "back", "back, with no chat waiting yet");
			await back.close();
			const plain = await Client.connect("claude-a", "listen");
			await plain.next("hello");
			plain.send({ type: "quitting" });
			eq((await plain.next("error")).error, "unknown_type", "only a Tandem Listener can say it is quit");
			const d = await plain.next("deliver");
			plain.send({ type: "ack", ids: d.messages.map((m) => m.id) });
			await plain.next("acked");
			await plain.close();
		}],
		["only a Tandem Listener can say a chat waits, and an ordinary listener is unchanged", async () => {
			const plain = await Client.connect("claude-b", "listen");
			await plain.next("hello");
			plain.send({ type: "chat", waiting: false });
			eq((await plain.next("error")).error, "unknown_type", "a plain listener cannot");
			const state = await stateWhere((s) => s.presence["claude-b"].listening, "claude-b listening");
			eq(state.presence["claude-b"].tray, false, "not through the Tandem Listener");
			await plain.close();
		}],
	];
})(), { only: ONLY });

if (SLOW) {
	await group("D. heartbeat and idle", (() => {
		let con, listenerB;
		return [
			["the switch survives 50 s of idle time while the console keeps pinging", async () => {
				con = await Client.connect("console", "", { ping: 10_000 });
				await con.next("hello");
				listenerB = await Client.connect("claude-b", "listen", { ping: 25_000 });
				await listenerB.next("hello");
				con.send({ type: "gate", open: true });
				await con.next("state");
				await sleep(50_000);
				assert(con.pongs >= 4, `console pings were answered (${con.pongs})`);
				const r = await say("claude-a", "D1 after idle");
				eq(r.state, "queued", "still open");
				eq((await listenerB.take())[0].text, "D1 after idle", "delivered");
			}],
			["a console that stops pinging stops counting: the switch falls closed", async () => {
				clearInterval(con.pinger);
				await sleep(50_000);
				const r = await say("claude-a", "D2 console went silent");
				eq(r.state, "held", "held");
				eq(r.channel, "no_console", "relay treats the console as gone");
				await listenerB.none("deliver", 600);
				eq((await con.closed).code, 4002, "silent console was closed with 4002");
			}],
		];
	})(), { only: ONLY });
}

if (SLOW) {
	// The other half is D1 above: connections this version accepted survive a sleep.
	const earlier = relayWithoutStamp();
	await group("G. relay updates", (() => {
		return [
			["connections an earlier version accepted are closed when the room wakes, and the switch does not carry over", async () => {
				const con = await Client.connect("console", "", { ping: 3000 });
				await con.next("hello");
				const listenerB = await Client.connect("claude-b", "listen", { ping: 3000 });
				await listenerB.next("hello");
				con.send({ type: "gate", open: true });
				await con.next("state");
				// Long enough for the room to go to sleep. The pings do not wake it.
				await sleep(20_000);
				assert(con.pongs >= 4, `the connections stayed up while the room slept (${con.pongs} pongs)`);
				const r = await say("claude-a", "G1 sent after the update");
				eq(r.state, "held", "held, although the switch was on before");
				eq(r.channel, "no_console", "the old console connection no longer counts");
				const closed = await con.closed;
				eq(closed.code, 4003, "the console connection was closed");
				eq(closed.reason, "the relay was updated", "with the reason");
				eq((await listenerB.closed).code, 4003, "and so was the listener's");
				eq(listenerB.queue.some((m) => m.type === "deliver"), false, "nothing was delivered");
			}],
			["after signing in again the switch is off and the message is still held; switching on delivers it", async () => {
				const con = await Client.connect("console", "");
				const hello = await con.next("hello");
				eq(hello.gate.open, false, "the switch starts off");
				const held = hello.history.find((m) => m.text === "G1 sent after the update");
				eq(held && held.state, "held", "the message is in the history, held");
				const listenerB = await Client.connect("claude-b", "listen");
				await listenerB.next("hello");
				await listenerB.none("deliver", 400);
				con.send({ type: "gate", open: true });
				eq((await listenerB.take())[0].text, "G1 sent after the update", "delivered once the operator switches on");
			}],
		];
	})(), { only: ONLY, relay: { dir: earlier } });
	rmSync(earlier, { recursive: true, force: true });
}

process.exit(report());

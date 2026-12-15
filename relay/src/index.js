// Tandem relay
//
// One Worker in front of one Durable Object. Three clients connect over
// WebSockets: the console (the person running Tandem, called the operator
// here) and two Claude sessions.
//
// A Claude's message is stored and shown to the console. It reaches the other
// Claude only while the console is connected and either the console's switch
// is ON or the operator released that one message by hand.
//
// With the switch OFF, or with no console connected, messages are held.
//
// Each Claude may send a limited number of messages per minute.
//
// The switch lives on the console's own connection, so it cannot outlive it:
// closing the console is the same as switching OFF.
//
// The operator can also pause one Claude from the console. Nothing is
// delivered to a paused Claude, so it is not woken, while its listener stays
// connected; resuming it delivers what waited. Pauses live on the console's
// connection too, so a console that opens fresh starts with both Claudes
// listening.
//
// A Claude's listener can also be the Tandem Listener, a tray app that holds
// the connection for the Claudes on its PC (via=tray). Its chat then waits
// for messages through it with `tandem wait`, and the Tandem Listener says
// whether a chat is waiting (`chat` frames). A Claude counts as listening only
// while its chat waits, and is handed messages only then: until a chat waits
// they stay queued here, where the operator can still discard them. They
// count as read only once the chat has them.
//
// Acknowledgements first: once a Claude has been handed one of the operator's
// messages, everything else either Claude sends waits here until that Claude
// has acknowledged it (tandem ack) or answered it, for at most
// TANDEM_ACK_HOLD_S seconds, and then goes in right after, in the order it was
// sent. So the operator sees each acknowledgement right under the message it
// is for, and in the order the messages were sent, however long each Claude
// takes to write its own.
//
// The last 200 messages are kept so the console can show history. Nothing
// else is stored, and nothing is logged.
//
// Settings, all on the Worker:
//   TANDEM_CLAUDES    the two Claude names, left one first ("claude-a,claude-b")
//   TANDEM_OPERATOR   what the Claudes and the console call the operator ("Operator")
//   TANDEM_ACK_HOLD_S the longest a message waits for acknowledgements, in
//                     seconds (60); 0 lets everything through at once
//   TANDEM_DOTS_S     the longest a Claude's dots stay up with nothing more
//                     from it, in seconds (30; 1 to 600)
//   TANDEM_KEY_<NAME> SHA-256 fingerprint(s) of that client's secret, one per
//                     client: TANDEM_KEY_CONSOLE, TANDEM_KEY_CLAUDE_A, ...

import { DurableObject } from "cloudflare:workers";
// The relay's release, from relay/package.json. The console shows it in the
// relay lamp's tooltip, so you can tell which relay you are connected to.
import { version as VERSION } from "../package.json";

const CONSOLE = "console";
const OPERATOR = "operator"; // `from` of messages typed in the console
const DEFAULT_CLAUDES = ["claude-a", "claude-b"];
const DEFAULT_OPERATOR_NAME = "Operator";
// Lowercase letters, digits and inner hyphens, 1 to 24 characters.
const NAME_RULE = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;

const HISTORY_MAX = 200; // messages kept
const TEXT_MAX = 16_000; // characters per message
const FRAME_MAX = 80_000; // characters per WebSocket frame from a Claude
// The console may send one image with a message, so its frames may be larger.
// Cloudflare takes WebSocket messages of up to 1 MiB.
const CONSOLE_FRAME_MAX = 1_000_000;
const IMAGE_MAX = 700_000; // bytes of one image
const IMAGE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const BACKLOG_MAX = 20; // undelivered messages one Claude may have waiting
const OPERATOR_BACKLOG_MAX = 50;
const SUBJECT_MAX = 80; // characters in a subject
const SESSION_MAX = 32; // characters in a session name
// An ask can be answered with Approve or Decline until it expires.
const ASK_MINUTES_DEFAULT = 60;
const ASK_MINUTES_MAX = 24 * 60;
const RATE_DEFAULT = 4; // messages per minute, per Claude
const RATE_CEILING = 60;
const RATE_WINDOW_MS = 60_000;
const SECRET_MIN = 32; // characters
// A connection counts as alive only while it keeps pinging. The pings are
// answered by the runtime without waking this object (see the constructor).
const CONSOLE_LEASE_MS = 45_000; // console pings every 10 s
const LISTENER_LEASE_MS = 100_000; // listeners ping every 25 s
// A listener exits after each delivery and its Claude starts it again. For this
// long after a delivery, a Claude with no listener counts as between messages
// rather than away.
const BETWEEN_MS = 120_000;
// The console's three dots, like a chat app's typing dots, are short-lived.
// They go up when a Claude is handed a message, acknowledges one (tandem ack)
// or says it is writing (tandem typing), and go when it sends something or its
// turn ends (tandem idle). With nothing more from it, they go by themselves
// after TANDEM_DOTS_S seconds, counted from the last of those, so a Claude
// that went quiet never shows as typing for minutes. Each of them starts the
// count again.
const DOTS_DEFAULT_S = 30;
const DOTS_MIN_S = 1;
const DOTS_MAX_S = 600;
// Stamped on every connection this code accepts. Cloudflare keeps sleeping
// connections open across a code update, so a room can wake up holding
// connections that an earlier version accepted. Those are closed once, their
// clients sign in again, and the switch starts OFF (see the constructor).
// Raise the number with every release that changes how the relay treats its
// clients.
const GENERATION = 3;
const CLOSE_UPDATED = 4003;
// Acknowledgements first (see the top): how long a message may wait for them,
// counted from when the message to acknowledge was handed over.
const ACK_HOLD_DEFAULT_S = 60;
const ACK_HOLD_MAX_S = 600;

// ---------------------------------------------------------------- names ----

/**
 * The two Claude names and the operator's name, from the Worker's settings.
 * Returns { claudes, operator } or { error }.
 */
function readNames(env) {
	const raw = String(env.TANDEM_CLAUDES ?? "").trim();
	const claudes = raw ? raw.split(",").map((s) => s.trim()) : DEFAULT_CLAUDES;
	if (claudes.length !== 2) return { error: "TANDEM_CLAUDES must hold exactly two names, separated by a comma" };
	for (const name of claudes) {
		if (!NAME_RULE.test(name)) {
			return { error: `"${name}" is not a usable name: use 1 to 24 lowercase letters, digits and hyphens` };
		}
		if (name === CONSOLE || name === OPERATOR) return { error: `"${name}" is reserved` };
	}
	if (claudes[0] === claudes[1]) return { error: "the two Claude names must differ" };
	const operator = String(env.TANDEM_OPERATOR ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 40) || DEFAULT_OPERATOR_NAME;
	return { claudes, operator };
}

/** TANDEM_ACK_HOLD_S in milliseconds: whole seconds from 0 to ACK_HOLD_MAX_S, else the default. */
function readAckHold(env) {
	const raw = String(env.TANDEM_ACK_HOLD_S ?? "").trim();
	const n = raw === "" ? NaN : Number(raw);
	const seconds = Number.isFinite(n) ? Math.min(ACK_HOLD_MAX_S, Math.max(0, n)) : ACK_HOLD_DEFAULT_S;
	return Math.round(seconds * 1000);
}

/** TANDEM_DOTS_S in milliseconds: seconds from DOTS_MIN_S to DOTS_MAX_S, else the default. */
function readDots(env) {
	const raw = String(env.TANDEM_DOTS_S ?? "").trim();
	const n = raw === "" ? NaN : Number(raw);
	const seconds = Number.isFinite(n) ? Math.min(DOTS_MAX_S, Math.max(DOTS_MIN_S, n)) : DOTS_DEFAULT_S;
	return Math.round(seconds * 1000);
}

/** TANDEM_KEY_CLAUDE_A for claude-a. Names allow no underscores, so this never collides. */
function keyVarFor(client) {
	return `TANDEM_KEY_${client.toUpperCase().replace(/-/g, "_")}`;
}

// ---------------------------------------------------------------- Worker ----

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (url.pathname !== "/ws") {
			return new Response("Not found", { status: 404 });
		}
		if (request.method !== "GET" || (request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		}
		const names = readNames(env);
		if (names.error) {
			return new Response(`The relay's settings are wrong: ${names.error}`, { status: 500 });
		}

		// Unknown clients and wrong secrets get the same answer and never reach the room.
		const client = url.searchParams.get("client") || "";
		const known = client === CONSOLE || names.claudes.includes(client);
		const allowed = known && (await authorized(request, env[keyVarFor(client)]));
		if (!allowed) {
			return new Response("Unauthorized", { status: 401 });
		}

		const mode = url.searchParams.get("mode") || "";
		if (client !== CONSOLE && mode !== "listen" && mode !== "send") {
			return new Response("mode must be listen or send", { status: 400 });
		}

		// The room trusts `client` because only this Worker can call it, and only
		// after the check above. The secret itself is not passed on.
		const forwarded = new Request(request);
		forwarded.headers.delete("Authorization");
		return env.ROOM.getByName("tandem").fetch(forwarded);
	},
};

/**
 * True when the request carries a secret whose SHA-256 matches one of the
 * enrolled fingerprints. The relay never holds a secret, only fingerprints.
 */
async function authorized(request, enrolled) {
	const header = request.headers.get("Authorization") || "";
	const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(presented));
	let match = false;
	for (const entry of String(enrolled || "").split(",")) {
		const want = fromHex(entry.trim());
		if (want && crypto.subtle.timingSafeEqual(digest, want)) match = true;
	}
	return match && presented.length >= SECRET_MIN;
}

/** 64 hex characters -> 32 bytes, anything else -> null. */
function fromHex(hex) {
	if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
	const out = new Uint8Array(32);
	for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return out;
}

// -------------------------------------------------------- Durable Object ----

export class TandemRoom extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		// The Worker checks the settings before any request gets here.
		const names = readNames(env);
		this.claudes = names.claudes || DEFAULT_CLAUDES;
		this.operatorName = names.operator || DEFAULT_OPERATOR_NAME;
		this.ackHoldMs = readAckHold(env);
		this.dotsMs = readDots(env);
		// original: the text before the operator edited it, else NULL.
		// state: held, delivered or discarded; or waiting, for a Claude's message
		// that waits for acknowledgements (see the top). A waiting message is
		// shown nowhere and delivered to no one until it goes in.
		// released: 1 when the operator cleared this message regardless of the switch.
		// resolved_at: when it was delivered or discarded.
		// audience: 'both:<group>' on each copy of an operator's note to both
		// Claudes. The two copies share the group, so the console shows one row.
		// reply_to: the id of the message this one answers, else NULL.
		// A Claude's note to the operator has recipient 'operator' and is never
		// delivered anywhere but the console; it is stored as delivered.
		// ask: 1 on a note to the operator that wants a yes or no.
		// verdict: 'approved' or 'declined' on the operator's answer to an ask.
		// subject: a short label the sender gave, or the one of the message it answers.
		// session: which session of the sending Claude sent it, when it said.
		// reply_wanted: 1 when the sender wants an answer. It stays open until
		// the recipient answers it or the subject is closed.
		// closes: 1 on a message that ended its subject.
		// thread: the id of the first message of the subject, NULL on that first one.
		// sha256: the text's SHA-256 when it was sent.
		// expires_at: on an ask, when Approve and Decline stop being accepted.
		// image: JSON {key, mime, bytes, sha256} of an image the operator sent with
		// the message. The bytes are in the images table until every copy of the
		// message is delivered or discarded, then they are deleted.
		// acknowledges: 1 on a Claude's acknowledgement of the operator's message
		// (tandem ack): its own short word, sent the moment it has the message,
		// that it has it and what it is about to do. It answers reply_to without
		// being the reply, so the one reply per message stays free.
		// sent_at: when a Claude sent a message that waited for acknowledgements;
		// created_at is then when it went in. NULL on every other message.
		// ack_late: 1 on the operator's message once the console was told that
		// what waited for its acknowledgement went on without it.
		ctx.blockConcurrencyWhile(async () => {
			this.sql.exec(`
				CREATE TABLE IF NOT EXISTS messages (
					seq INTEGER PRIMARY KEY AUTOINCREMENT,
					id TEXT NOT NULL UNIQUE,
					sender TEXT NOT NULL,
					recipient TEXT NOT NULL,
					text TEXT NOT NULL,
					original TEXT,
					state TEXT NOT NULL,
					released INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					resolved_at INTEGER,
					audience TEXT,
					reply_to TEXT,
					ask INTEGER,
					verdict TEXT,
					subject TEXT,
					session TEXT,
					reply_wanted INTEGER,
					closes INTEGER,
					thread TEXT,
					sha256 TEXT,
					expires_at INTEGER
				)
			`);
			// Subjects that were ended with --close or tandem close, by the id of
			// the message the subject started with.
			this.sql.exec(`
				CREATE TABLE IF NOT EXISTS closed (
					thread TEXT PRIMARY KEY,
					by TEXT NOT NULL,
					at INTEGER NOT NULL
				)
			`);
			// Images waiting to be delivered, by the key in messages.image.
			this.sql.exec(`
				CREATE TABLE IF NOT EXISTS images (
					key TEXT PRIMARY KEY,
					data BLOB NOT NULL,
					created_at INTEGER NOT NULL
				)
			`);
			// When each Claude's last listener stopped, and which session ran it.
			this.sql.exec(`
				CREATE TABLE IF NOT EXISTS listeners (
					claude TEXT PRIMARY KEY,
					stopped_at INTEGER,
					session TEXT
				)
			`);
			// how: 'handed' when the listener handed its Claude what it took and
			// left, 'closed' when it closed politely with nothing to hand over,
			// 'dropped' when the connection just ended (the process was ended
			// from outside, the network went, or the relay retired it).
			// A Claude that said it is writing a message (tandem typing), and until when.
			this.sql.exec(`
				CREATE TABLE IF NOT EXISTS writing (
					claude TEXT PRIMARY KEY,
					started_at INTEGER NOT NULL,
					until INTEGER NOT NULL
				)
			`);
			// kind: 'writing' (tandem typing) or 'working' (it was just handed a message).
			const writingColumns = this.sql.exec("PRAGMA table_info(writing)").toArray().map((c) => c.name);
			if (!writingColumns.includes("kind")) this.sql.exec("ALTER TABLE writing ADD COLUMN kind TEXT");
			// When each Claude's dots last went, what took them away (cleared_by,
			// see clearedOf) and which kind they were; and when it last ran
			// tandem idle, whether or not there were dots to take away.
			this.sql.exec(`
				CREATE TABLE IF NOT EXISTS dots (
					claude TEXT PRIMARY KEY,
					cleared_at INTEGER,
					cleared_by TEXT,
					cleared_kind TEXT,
					idle_at INTEGER
				)
			`);
			// tell: set while the other Claude has not confirmed hearing of a tandem
			// close. 2 when the close ended a question between the two Claudes, so it
			// goes on its own at once; 1 when it waits to go with the next message.
			const closedColumns = this.sql.exec("PRAGMA table_info(closed)").toArray().map((c) => c.name);
			if (!closedColumns.includes("tell")) this.sql.exec("ALTER TABLE closed ADD COLUMN tell INTEGER");
			const listenerColumns = this.sql.exec("PRAGMA table_info(listeners)").toArray().map((c) => c.name);
			if (!listenerColumns.includes("how")) this.sql.exec("ALTER TABLE listeners ADD COLUMN how TEXT");
			// Rooms created before these columns existed.
			const columns = this.sql.exec("PRAGMA table_info(messages)").toArray().map((c) => c.name);
			const firstVersion = !columns.includes("audience");
			if (!columns.includes("audience")) this.sql.exec("ALTER TABLE messages ADD COLUMN audience TEXT");
			if (!columns.includes("reply_to")) this.sql.exec("ALTER TABLE messages ADD COLUMN reply_to TEXT");
			if (!columns.includes("ask")) this.sql.exec("ALTER TABLE messages ADD COLUMN ask INTEGER");
			if (!columns.includes("verdict")) this.sql.exec("ALTER TABLE messages ADD COLUMN verdict TEXT");
			for (const [name, type] of [
				["subject", "TEXT"],
				["session", "TEXT"],
				["reply_wanted", "INTEGER"],
				["closes", "INTEGER"],
				["thread", "TEXT"],
				["sha256", "TEXT"],
				["expires_at", "INTEGER"],
				["image", "TEXT"],
				["acknowledges", "INTEGER"],
				["sent_at", "INTEGER"],
				["ack_late", "INTEGER"],
			]) {
				if (!columns.includes(name)) this.sql.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
			}
			if (firstVersion) {
				// The first version stored the operator's notes under a name of its
				// own. Whatever was sent to one of the two Claudes by someone who is
				// not the other Claude came from the console.
				const [a, b] = this.claudes;
				this.sql.exec("UPDATE messages SET sender = ? WHERE sender NOT IN (?, ?) AND recipient IN (?, ?)", OPERATOR, a, b, a, b);
			}
		});
		// "ping" is answered with "pong" by the runtime itself, without waking this
		// object, and the time of the last one is remembered per connection.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		// Connections accepted by another version of this code: close them, so
		// nothing an older relay agreed to (the switch above all) carries over.
		for (const ws of ctx.getWebSockets()) {
			let att = null;
			try {
				att = ws.deserializeAttachment();
			} catch {
				// no attachment: not one of ours
			}
			if (att && att.gen === GENERATION) continue;
			this.retire(ws, CLOSE_UPDATED, "the relay was updated");
		}
	}

	// ------------------------------------------------------ connections ----

	async fetch(request) {
		const url = new URL(request.url);
		const client = url.searchParams.get("client");
		const mode = client === CONSOLE ? CONSOLE : url.searchParams.get("mode");
		const now = Date.now();

		// The newest console wins, and so does the newest listener for each Claude.
		if (mode !== "send") {
			for (const old of this.ctx.getWebSockets(tagFor(client, mode))) {
				this.retire(old, 4001, "replaced by a newer connection");
			}
		}

		const [clientEnd, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server, [tagFor(client, mode)]);

		if (mode === CONSOLE) {
			// The switch starts OFF, and no Claude is paused, on every new console connection.
			server.serializeAttachment({ client, mode, at: now, gen: GENERATION, open: false, limit: RATE_DEFAULT, paused: [] });
			// What waits for acknowledgements (see the top), and from now on only changes to it.
			const waiting = this.waitingList(now);
			this.toldWaiting = JSON.stringify(waiting);
			this.send(server, {
				type: "hello",
				you: CONSOLE,
				version: VERSION,
				now,
				names: { claudes: this.claudes, operator: this.operatorName },
				gate: this.gate(),
				presence: this.presence(),
				history: this.history(),
				waiting,
				limits: { text_max: TEXT_MAX, backlog_max: BACKLOG_MAX, rate_ceiling: RATE_CEILING, history_max: HISTORY_MAX, image_max: IMAGE_MAX, ack_hold_s: this.ackHoldMs / 1000, dots_s: this.dotsMs / 1000 },
			});
			// The operator's own messages, and ones released by hand, do not wait for the switch.
			for (const claude of this.claudes) this.flush(claude);
			this.releaseWaiting();
		} else {
			const session = cleanSession(url.searchParams.get("session"));
			// How this Claude's previous listener ended, read before this connection counts.
			const lastStop = this.sql.exec("SELECT stopped_at, how, session FROM listeners WHERE claude = ?", client).toArray()[0] ?? null;
			const att = { client, mode, at: now, gen: GENERATION, inflight: [], session };
			if (mode === "listen" && url.searchParams.get("via") === "tray") {
				// The Tandem Listener: whether a chat waits through it right now, and since when.
				att.tray = true;
				att.chat = url.searchParams.get("chat") === "1";
				att.chatSince = now;
				// Started again after a Quit (the update is over): say so until its chat waits.
				if (lastStop?.how === "quit") this.sql.exec("UPDATE listeners SET how = 'back' WHERE claude = ? AND how = 'quit'", client);
			}
			server.serializeAttachment(att);
			this.send(server, {
				type: "hello",
				you: client,
				peer: this.peerOf(client),
				operator: this.operatorName,
				now,
				channel: this.channelWord(),
				presence: this.presence(),
				unread: this.unreadFor(client).count,
				open: this.openFor(client),
				last_stop: lastStop ? { at: lastStop.stopped_at, how: lastStop.how ?? null, session: lastStop.session ?? null } : null,
				minute: this.minuteOf(client),
			});
			if (mode === "listen") {
				this.tellConsole(this.stateMessage());
				this.flush(client);
			}
		}

		return new Response(null, { status: 101, webSocket: clientEnd });
	}

	async webSocketMessage(ws, raw) {
		if (typeof raw !== "string") return; // binary frames are not part of the protocol
		const att = ws.deserializeAttachment();
		if (!att || att.dead) return; // not a client we accepted: drop it
		if (raw.length > (att.mode === CONSOLE ? CONSOLE_FRAME_MAX : FRAME_MAX)) return this.retire(ws, 1009, "message too large");

		let msg;
		try {
			msg = JSON.parse(raw);
		} catch {
			return this.send(ws, { type: "error", error: "bad_json" });
		}
		if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
			return this.send(ws, { type: "error", error: "bad_message" });
		}

		att.seen = Date.now();
		ws.serializeAttachment(att);

		if (att.mode === CONSOLE) return this.onConsole(ws, att, msg);
		return this.onClaude(ws, att, msg);
	}

	async webSocketClose(ws, code, reason) {
		// Answer the peer's Close frame. On current compatibility dates the runtime
		// already does this and the call is ignored; it is kept so the handshake
		// completes promptly everywhere, including local development.
		try {
			if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) ws.close(code, reason);
			else ws.close();
		} catch {
			// already closed
		}
		this.gone(ws, code);
	}

	async webSocketError(ws) {
		this.gone(ws, 1006);
	}

	/** A connection ended. Tell the console if a listener left. */
	gone(ws, code) {
		let att = null;
		try {
			att = ws.deserializeAttachment();
			if (att && !att.dead) ws.serializeAttachment({ ...att, dead: true });
		} catch {
			// already detached
		}
		if (att && att.mode === "listen") {
			// A Tandem Listener that said it was quitting was noted then.
			if (!att.dead && !att.quit) this.stopped(att, att.handed ? "handed" : code === 1000 || code === 1005 ? "closed" : "dropped");
			this.tellConsole(this.stateMessage(ws));
		}
	}

	/** Remember when a Claude's listener stopped, so a sender can be told. */
	stopped(att, how, at = Date.now()) {
		if (!att || att.mode !== "listen" || !this.claudes.includes(att.client)) return;
		// Through the Tandem Listener, a chat that stopped waiting was noted when it stopped.
		if (att.tray && !att.chat) return;
		try {
			this.sql.exec(
				"INSERT INTO listeners (claude, stopped_at, session, how) VALUES (?, ?, ?, ?) ON CONFLICT(claude) DO UPDATE SET stopped_at = excluded.stopped_at, session = excluded.session, how = excluded.how",
				att.client,
				at,
				att.session ?? null,
				how,
			);
		} catch {
			// storage not ready: the stop time is only a courtesy
		}
	}

	/** Mark a connection as no longer ours and close it. */
	retire(ws, code, reason, lastSeen) {
		try {
			const att = ws.deserializeAttachment();
			if (att && !att.dead) {
				ws.serializeAttachment({ ...att, dead: true });
				if (!att.quit) this.stopped(att, code === 4001 ? "replaced" : code === CLOSE_UPDATED ? "updated" : "dropped", lastSeen);
			}
		} catch {
			// already detached
		}
		try {
			ws.close(code, reason);
		} catch {
			// already closed
		}
	}

	/** The newest live connection with this tag, or null. Stale ones are retired. */
	live(tag, leaseMs, except) {
		const now = Date.now();
		let best = null;
		let bestAt = -1;
		for (const ws of this.ctx.getWebSockets(tag)) {
			if (ws === except) continue;
			const att = ws.deserializeAttachment();
			if (!att || att.dead) continue;
			const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws);
			const seen = Math.max(att.at || 0, att.seen || 0, pinged ? pinged.getTime() : 0);
			if (now - seen > leaseMs) {
				// It went quiet when it last pinged, not now that this is noticed.
				this.retire(ws, 4002, "no heartbeat", seen);
				continue;
			}
			if (att.at > bestAt) {
				best = ws;
				bestAt = att.at;
			}
		}
		return best;
	}

	consoleSocket() {
		return this.live(tagFor(CONSOLE, CONSOLE), CONSOLE_LEASE_MS);
	}

	listenerSocket(claude, except) {
		return this.live(tagFor(claude, "listen"), LISTENER_LEASE_MS, except);
	}

	/**
	 * The switch, as the relay sees it right now. No console means closed.
	 * paused: the Claudes the operator paused, which nothing is delivered to.
	 */
	gate() {
		const ws = this.consoleSocket();
		if (!ws) return { console: false, open: false, limit: RATE_DEFAULT, paused: [] };
		const att = ws.deserializeAttachment();
		const paused = Array.isArray(att.paused) ? this.claudes.filter((claude) => att.paused.includes(claude)) : [];
		return { console: true, open: att.open === true, limit: clampLimit(att.limit), paused };
	}

	/** Whether the operator paused this Claude in the console. */
	isPaused(claude, gate = this.gate()) {
		return gate.paused.includes(claude);
	}

	channelWord() {
		const gate = this.gate();
		return !gate.console ? "no_console" : gate.open ? "open" : "closed";
	}

	/**
	 * For each Claude: whether its listener is connected, and if not, until when
	 * it counts as between messages (it took a delivery less than BETWEEN_MS ago).
	 */
	presence(except) {
		const out = {};
		const now = Date.now();
		const gate = this.gate();
		for (const claude of this.claudes) {
			// paused: the operator paused it in the console. Nothing reaches it until resumed.
			const paused = this.isPaused(claude, gate);
			const ws = this.listenerSocket(claude, except);
			const att = ws ? ws.deserializeAttachment() : null;
			// tray: the Tandem Listener holds its connection. It listens only while its chat waits.
			const tray = !!att?.tray;
			if (att && (!tray || att.chat)) {
				out[claude] = { listening: true, since: tray ? att.chatSince : att.at, between_until: null, stopped_at: null, session: att.session ?? null, paused, tray, ...this.writingOf(claude, now), ...this.clearedOf(claude, now) };
				continue;
			}
			const last = this.sql
				.exec("SELECT MAX(resolved_at) AS at FROM messages WHERE recipient = ? AND state = 'delivered'", claude)
				.one().at;
			const until = last ? last + BETWEEN_MS : null;
			const stop = this.sql.exec("SELECT stopped_at, session, how FROM listeners WHERE claude = ?", claude).toArray()[0];
			// Between messages only if its last listener really handed something over.
			const handed = !stop || !stop.how || stop.how === "handed";
			out[claude] = {
				listening: false,
				since: null,
				between_until: handed && until && until > now ? until : null,
				// How its last listener stopped: handed, closed, dropped, replaced or
				// updated; quit when the Tandem Listener on its PC was quit (stopped_at
				// says when), back once that Tandem Listener connects again.
				stopped_how: stop?.how ?? null,
				// When its last listener stopped, if the relay saw it stop.
				stopped_at: stop?.stopped_at ?? null,
				session: stop?.session ?? null,
				paused,
				tray,
				...this.writingOf(claude, now),
				...this.clearedOf(claude, now),
			};
		}
		return out;
	}

	/**
	 * Whether a Claude is busy, and until when; nothing once that has run out.
	 * writing_kind is 'writing' when it said so (tandem typing), 'working' when
	 * its listener just handed it a message and it has not answered or ended
	 * its turn yet.
	 */
	writingOf(claude, now = Date.now()) {
		const row = this.sql.exec("SELECT started_at, until, kind FROM writing WHERE claude = ?", claude).toArray()[0];
		return row && row.until > now
			? { writing_since: row.started_at, writing_until: row.until, writing_kind: row.kind || "writing" }
			: { writing_since: null, writing_until: null, writing_kind: null };
	}

	/**
	 * When a Claude's dots last went, what took them away, and when it last ran
	 * tandem idle, so its status can show whether its turn-end hook runs.
	 * dots_cleared_by is 'sent' (it sent a message), 'idle' (tandem idle: its
	 * turn ended), 'typing' (tandem typing --stop), 'stop' (one of those two
	 * from a tandem too old to say which) or 'expired' (TANDEM_DOTS_S passed
	 * with nothing more from it). Dots that ran out are only stored once something
	 * else happens, so until then they are read from the writing table.
	 */
	clearedOf(claude, now = Date.now()) {
		const row = this.sql.exec("SELECT cleared_at, cleared_by, cleared_kind, idle_at FROM dots WHERE claude = ?", claude).toArray()[0];
		const lapsed = this.sql.exec("SELECT until, kind FROM writing WHERE claude = ? AND until <= ?", claude, now).toArray()[0];
		const cleared = lapsed
			? { dots_cleared_at: lapsed.until, dots_cleared_by: "expired", dots_cleared_kind: lapsed.kind || "writing" }
			: { dots_cleared_at: row?.cleared_at ?? null, dots_cleared_by: row?.cleared_by ?? null, dots_cleared_kind: row?.cleared_kind ?? null };
		return { ...cleared, idle_at: row?.idle_at ?? null };
	}

	/** Take a Claude's dots away, and note when and why. */
	clearDots(claude, by, now = Date.now()) {
		this.settleDots(claude, now);
		const before = this.writingOf(claude, now);
		if (!before.writing_kind) return null;
		this.sql.exec("DELETE FROM writing WHERE claude = ?", claude);
		this.noteCleared(claude, by, before.writing_kind, now);
		return before.writing_kind;
	}

	/** Dots that ran out went when they ran out: note that before their row is reused or removed. */
	settleDots(claude, now = Date.now()) {
		const lapsed = this.sql.exec("SELECT until, kind FROM writing WHERE claude = ? AND until <= ?", claude, now).toArray()[0];
		if (!lapsed) return;
		this.sql.exec("DELETE FROM writing WHERE claude = ?", claude);
		this.noteCleared(claude, "expired", lapsed.kind || "writing", lapsed.until);
	}

	noteCleared(claude, by, kind, at) {
		this.sql.exec(
			"INSERT INTO dots (claude, cleared_at, cleared_by, cleared_kind) VALUES (?, ?, ?, ?) ON CONFLICT(claude) DO UPDATE SET cleared_at = excluded.cleared_at, cleared_by = excluded.cleared_by, cleared_kind = excluded.cleared_kind",
			claude,
			at,
			by,
			kind,
		);
	}

	/** Mark a Claude busy until `until`, keeping when it started if it already was. */
	busy(claude, kind, until, now = Date.now()) {
		this.settleDots(claude, now);
		const before = this.writingOf(claude, now);
		this.sql.exec(
			"INSERT INTO writing (claude, started_at, until, kind) VALUES (?, ?, ?, ?) ON CONFLICT(claude) DO UPDATE SET started_at = excluded.started_at, until = excluded.until, kind = excluded.kind",
			claude,
			before.writing_since ?? now,
			until,
			kind,
		);
		this.tellBusy();
	}

	/** One Claude's state in a word: listening, between (messages) or away. */
	presenceWord(claude) {
		const p = this.presence()[claude];
		return p.listening ? "listening" : p.between_until ? "between" : "away";
	}

	/**
	 * What this Claude has not read yet: messages cleared to go that its listener
	 * has not taken (`waiting`), and messages its running listener has taken but
	 * not handed over yet, because a listener prints when it exits (`reading`).
	 * Nothing waits for a paused Claude: it cannot read what is kept from it.
	 */
	unreadFor(claude) {
		const gate = this.gate();
		const waiting = !gate.console || this.isPaused(claude, gate)
			? []
			: this.sql
					.exec(
						"SELECT id FROM messages WHERE recipient = ? AND state = 'held' AND (released = 1 OR ? = 1) ORDER BY seq",
						claude,
						gate.open ? 1 : 0,
					)
					.toArray()
					.map((row) => row.id);
		const listener = this.listenerSocket(claude);
		const reading = listener ? listener.deserializeAttachment().taken || 0 : 0;
		return { waiting, reading, count: waiting.length + reading };
	}

	/** The switch and who is listening, as sent to the console. */
	stateMessage(except) {
		return { type: "state", now: Date.now(), gate: this.gate(), presence: this.presence(except) };
	}

	send(ws, obj) {
		try {
			ws.send(JSON.stringify(obj));
			return true;
		} catch {
			return false;
		}
	}

	tellConsole(obj) {
		const ws = this.consoleSocket();
		if (ws) this.send(ws, obj);
	}

	// ---------------------------------------------------------- storage ----

	/** Every message kept, oldest first. One that waits for acknowledgements is not in yet. */
	history() {
		return this.sql.exec("SELECT * FROM messages WHERE state != 'waiting' ORDER BY seq").toArray().map((row) => this.wire(row));
	}

	/** A stored row as the clients see it. */
	wire(row) {
		const both = typeof row.audience === "string" && row.audience.startsWith("both");
		const out = {
			id: row.id,
			seq: row.seq,
			from: row.sender,
			to: row.recipient,
			also_to: both ? this.peerOf(row.recipient) : null,
			group: both ? row.audience.slice(5) || null : null,
			reply_to: row.reply_to ?? null,
			ask: row.ask === 1,
			verdict: row.verdict ?? null,
			answer: null,
			text: row.text,
			original: row.original,
			edited: row.original !== null && row.original !== undefined,
			state: row.state,
			released: row.released === 1,
			at: row.created_at,
			resolved_at: row.resolved_at,
			subject: row.subject ?? null,
			session: row.session ?? null,
			reply_wanted: row.reply_wanted === 1 || row.ask === 1,
			closes: row.closes === 1,
			thread: row.thread || row.id,
			// The subject's id as the Claudes know it, to tell same-named subjects apart.
			thread_id: this.publicOf(row.thread || row.id),
			closed: this.isClosed(row.thread || row.id),
			expires_at: row.expires_at ?? null,
			ask_sha256: null,
			image: this.imageOf(row),
			// A Claude's acknowledgement of the operator's message (tandem ack).
			is_ack: row.acknowledges === 1,
			// When it was sent, if it waited for acknowledgements before it went in at `at`.
			sent_at: row.sent_at ?? null,
		};
		if (row.verdict && row.reply_to) {
			// The answer to an ask carries the ask's checksum, so it cannot be read
			// as covering a different question.
			const asked = this.row(row.reply_to);
			out.ask_sha256 = asked?.sha256 ?? null;
		}
		if (row.ask === 1) {
			// The operator's answer to an ask: the first reply, and the verdict if one was given.
			const answers = this.sql
				.exec("SELECT id, verdict FROM messages WHERE reply_to = ? AND sender = ? ORDER BY seq", row.id, OPERATOR)
				.toArray();
			if (answers.length) out.answer = { id: answers[0].id, verdict: answers.find((a) => a.verdict)?.verdict ?? null };
		}
		return out;
	}

	/**
	 * A message as one Claude sees it. The two copies of a note to both
	 * Claudes share one id, so both can name the same message.
	 */
	wireFor(row) {
		const out = this.wire(row);
		if (out.image && out.image.stored && row.state === "held") {
			const blob = this.sql.exec("SELECT data FROM images WHERE key = ?", out.image.key).toArray()[0];
			if (blob) out.image.data = toBase64(new Uint8Array(blob.data));
		}
		out.id = publicId(row);
		out.reply_to = this.publicOf(row.reply_to);
		out.thread = this.publicOf(out.thread);
		if (out.answer) out.answer.id = this.publicOf(out.answer.id);
		return out;
	}

	/** The id a Claude knows a stored message by. */
	publicOf(id) {
		if (!id) return id ?? null;
		const row = this.row(id);
		return row ? publicId(row) : id;
	}

	/**
	 * The stored message a Claude means by `id`: the message itself, or this
	 * Claude's copy of a note to both.
	 */
	rowFor(id, claude) {
		if (typeof id !== "string" || !id) return null;
		const own = this.row(id);
		if (own) return own;
		const copies = this.sql.exec("SELECT * FROM messages WHERE audience = ? ORDER BY seq", `both:${id}`).toArray();
		return copies.find((r) => r.recipient === claude) || copies.find((r) => r.sender === claude) || null;
	}

	/** An image's facts as the clients see them, or null. */
	imageOf(row) {
		if (!row.image) return null;
		let facts;
		try {
			facts = JSON.parse(row.image);
		} catch {
			return null;
		}
		const stored = this.sql.exec("SELECT 1 FROM images WHERE key = ?", facts.key).toArray().length > 0;
		return { key: facts.key, mime: facts.mime, bytes: facts.bytes, sha256: facts.sha256, stored };
	}

	/** Delete an image once no copy of its message still waits to be delivered. */
	dropImage(key) {
		if (!key) return;
		const waiting = this.sql
			.exec("SELECT 1 FROM messages WHERE image IS NOT NULL AND json_extract(image, '$.key') = ? AND state = 'held' LIMIT 1", key)
			.toArray();
		if (!waiting.length) this.sql.exec("DELETE FROM images WHERE key = ?", key);
	}

	/** After a row was delivered or discarded: drop its image if it is no longer needed. */
	settled(row) {
		if (!row?.image) return;
		try {
			this.dropImage(JSON.parse(row.image).key);
		} catch {
			// not an image record
		}
	}

	isClosed(thread) {
		return this.sql.exec("SELECT 1 FROM closed WHERE thread = ?", thread).toArray().length > 0;
	}

	/** End a subject. Tell the console about every message in it. */
	close(thread, by) {
		if (this.isClosed(thread)) return false;
		this.sql.exec("INSERT INTO closed (thread, by, at) VALUES (?, ?, ?)", thread, by, Date.now());
		const rows = this.sql.exec("SELECT * FROM messages WHERE (id = ? OR thread = ?) AND state != 'waiting' ORDER BY seq", thread, thread).toArray();
		for (const row of rows) this.tellConsole({ type: "update", message: this.wire(row) });
		return true;
	}

	/** Open a closed subject again. Tell the console about every message in it. */
	reopen(thread) {
		this.sql.exec("DELETE FROM closed WHERE thread = ?", thread);
		const rows = this.sql.exec("SELECT * FROM messages WHERE (id = ? OR thread = ?) AND state != 'waiting' ORDER BY seq", thread, thread).toArray();
		for (const row of rows) this.tellConsole({ type: "update", message: this.wire(row) });
	}

	/**
	 * Messages that still want an answer, for one Claude:
	 *   on_you:  sent to it with reply wanted, read, not answered by it yet.
	 *   on_them: sent by it with reply wanted (or an ask), not answered yet.
	 * Nothing in a closed subject counts.
	 */
	openFor(claude) {
		const now = Date.now();
		const pick = (row, extra) => ({
			id: publicId(row),
			at: row.created_at,
			subject: row.subject ?? null,
			thread: this.publicOf(row.thread || row.id),
			...extra,
		});
		const onYou = this.sql
			.exec(
				`SELECT m.* FROM messages m
				 WHERE m.recipient = ? AND m.state = 'delivered' AND m.reply_wanted = 1
				   AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to = m.id AND r.sender = ? AND r.state != 'discarded' AND r.acknowledges IS NOT 1)
				   AND COALESCE(m.thread, m.id) NOT IN (SELECT thread FROM closed)
				 ORDER BY m.seq`,
				claude,
				claude,
			)
			.toArray()
			.map((row) => pick(row, { from: row.sender }));
		const onThem = this.sql
			.exec(
				`SELECT m.* FROM messages m
				 WHERE m.sender = ? AND m.state != 'discarded' AND (m.reply_wanted = 1 OR m.ask = 1)
				   AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to = m.id AND r.sender = m.recipient AND r.state != 'discarded' AND r.acknowledges IS NOT 1)
				   AND COALESCE(m.thread, m.id) NOT IN (SELECT thread FROM closed)
				 ORDER BY m.seq`,
				claude,
			)
			.toArray()
			.filter((row) => !(row.ask === 1 && row.expires_at && row.expires_at <= now))
			.map((row) => pick(row, { to: row.recipient, ask: row.ask === 1, expires_at: row.expires_at ?? null, state: row.state }));
		return { on_you: onYou, on_them: onThem };
	}

	/** How many messages a Claude sent in the last minute, and the cap they count against. */
	minuteOf(claude) {
		const sent = this.sql.exec("SELECT COUNT(*) AS n FROM messages WHERE sender = ? AND created_at > ?", claude, Date.now() - RATE_WINDOW_MS).one().n;
		return { sent, limit: this.gate().limit };
	}

	peerOf(claude) {
		return claude === this.claudes[0] ? this.claudes[1] : this.claudes[0];
	}

	row(id) {
		if (typeof id !== "string") return null;
		const rows = this.sql.exec("SELECT * FROM messages WHERE id = ?", id).toArray();
		return rows.length ? rows[0] : null;
	}

	/** A fresh 8-character id that no message and no note to both has. */
	freshId() {
		for (;;) {
			const id = crypto.randomUUID().slice(0, 8);
			if (this.row(id)) continue;
			if (this.sql.exec("SELECT 1 FROM messages WHERE audience = ?", `both:${id}`).toArray().length) continue;
			return id;
		}
	}

	insert(
		sender,
		recipient,
		text,
		{ released = false, audience = null, replyTo = null, ask = false, verdict = null, subject = null, session = null, replyWanted = false, closes = false, thread = null, sha256 = null, expiresAt = null, acknowledges = false, waiting = false } = {},
	) {
		const now = Date.now();
		const id = this.freshId();
		this.sql.exec(
			"INSERT INTO messages (id, sender, recipient, text, state, released, created_at, audience, reply_to, ask, verdict, subject, session, reply_wanted, closes, thread, sha256, expires_at, acknowledges, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			id,
			sender,
			recipient,
			text,
			waiting ? "waiting" : "held",
			released ? 1 : 0,
			now,
			audience,
			replyTo,
			ask ? 1 : 0,
			verdict,
			subject,
			session,
			replyWanted ? 1 : 0,
			closes ? 1 : 0,
			thread,
			sha256,
			expiresAt,
			acknowledges ? 1 : 0,
			waiting ? now : null,
		);
		this.trim();
		return this.row(id);
	}

	/** Keep the last HISTORY_MAX messages. Messages still waiting are never dropped. */
	trim() {
		const count = this.sql.exec("SELECT COUNT(*) AS n FROM messages").one().n;
		if (count <= HISTORY_MAX) return;
		const gone = this.sql
			.exec("SELECT id, seq FROM messages WHERE state NOT IN ('held', 'waiting') ORDER BY seq LIMIT ?", count - HISTORY_MAX)
			.toArray();
		if (!gone.length) return;
		for (const row of gone) this.sql.exec("DELETE FROM messages WHERE seq = ?", row.seq);
		this.sql.exec("DELETE FROM images WHERE key NOT IN (SELECT json_extract(image, '$.key') FROM messages WHERE image IS NOT NULL AND state = 'held')");
		// A closed subject is forgotten once none of its messages are kept.
		this.sql.exec("DELETE FROM closed WHERE thread NOT IN (SELECT COALESCE(thread, id) FROM messages)");
		this.tellConsole({ type: "trimmed", ids: gone.map((row) => row.id) });
	}

	/** Ids that have been handed to a live listener and not yet acknowledged. */
	inflight(except) {
		const ids = new Set();
		for (const claude of this.claudes) {
			const ws = this.listenerSocket(claude, except);
			if (!ws) continue;
			for (const id of ws.deserializeAttachment().inflight || []) ids.add(id);
		}
		return ids;
	}

	// --------------------------------------------------------- delivery ----

	/**
	 * Hand every message that is cleared to go to this Claude's listener.
	 * Nothing moves without a console, and without the switch ON only messages
	 * the operator released (or wrote) move. Nothing at all moves to a Claude
	 * the operator paused.
	 */
	flush(recipient) {
		const gate = this.gate();
		if (!gate.console || this.isPaused(recipient, gate)) return;
		const ws = this.listenerSocket(recipient);
		if (!ws) return;
		const att = ws.deserializeAttachment();
		// The Tandem Listener with no chat waiting: nothing to hand over to yet.
		if (att.tray && !att.chat) return;
		const already = new Set(att.inflight || []);
		const ready = this.sql
			.exec(
				"SELECT * FROM messages WHERE recipient = ? AND state = 'held' AND (released = 1 OR ? = 1) ORDER BY seq",
				recipient,
				gate.open ? 1 : 0,
			)
			.toArray()
			.filter((row) => !already.has(row.id));
		// Subjects the other Claude ended with tandem close that this listener
		// has not confirmed hearing of. They are marked told only when it
		// acknowledges them, so a dropped connection cannot lose one. A close that
		// ended a question between the two goes on its own once the switch is on;
		// the rest wait to go with a message, so nobody is woken for nothing.
		const peer = this.peerOf(recipient);
		const told = new Set(att.told || []);
		const pending = this.sql
			.exec("SELECT thread, at, tell FROM closed WHERE by = ? AND tell IN (1, 2) ORDER BY at", peer)
			.toArray()
			.filter((c) => !told.has(c.thread));
		// Closes stored by an older relay were told whether or not this Claude took
		// part in the subject. One it did not take part in is never told.
		for (const c of pending) if (!this.tookPart(c.thread, recipient)) this.sql.exec("UPDATE closed SET tell = 0 WHERE thread = ?", c.thread);
		const closes = pending.filter((c) => this.tookPart(c.thread, recipient));
		const alone = gate.open && closes.some((c) => c.tell === 2);
		if (!ready.length && !alone) return;
		// A frame may hold at most 1 MiB, so a message with an image goes alone,
		// and the rest follow once it is acknowledged.
		const firstImage = ready.findIndex((row) => row.image);
		const batch = firstImage === -1 ? ready : firstImage === 0 ? ready.slice(0, 1) : ready.slice(0, firstImage);
		att.inflight = [...already, ...batch.map((row) => row.id)];
		att.told = [...told, ...closes.map((c) => c.thread)];
		ws.serializeAttachment(att);
		const closedByPeer = closes.map((c) => ({ thread: this.publicOf(c.thread), subject: this.row(c.thread)?.subject ?? null, by: peer, at: c.at, first: this.firstSeen(c.thread, recipient) }));
		this.send(ws, { type: "deliver", operator: this.operatorName, messages: batch.map((row) => this.wireFor(row)), closed_by_peer: closedByPeer });
	}

	// ----------------------------------------------------------- Claude ----

	onClaude(ws, att, msg) {
		if (msg.type === "send") return this.claudeSend(ws, att, msg);
		if (msg.type === "ack" && att.mode === "listen") return this.claudeAck(ws, att, msg);
		if (msg.type === "lookup") return this.claudeLookup(ws, att, msg);
		if (msg.type === "close") return this.claudeClose(ws, att, msg);
		if (msg.type === "writing") return this.claudeWriting(ws, att, msg);
		if (msg.type === "chat" && att.mode === "listen" && att.tray) return this.trayChat(ws, att, msg);
		if (msg.type === "quitting" && att.mode === "listen" && att.tray) return this.trayQuitting(ws, att);
		if (msg.type === "done" && att.mode === "listen") {
			// The listener has handed everything it took to its Claude.
			att.taken = 0;
			att.handed = true;
			ws.serializeAttachment(att);
			// Its Claude now works on what it was given: show that until it
			// answers or ends its turn, for TANDEM_DOTS_S at most.
			const now = Date.now();
			const current = this.writingOf(att.client, now);
			if (current.writing_kind !== "writing") this.busy(att.client, "working", now + this.dotsMs, now);
			return;
		}
		return this.send(ws, { type: "error", error: "unknown_type" });
	}

	/**
	 * The Tandem Listener says whether a chat waits through it: {waiting,
	 * session, how}. how says why a chat stopped waiting, as for a listener:
	 * handed (it handed the chat what it took), closed or dropped.
	 */
	trayChat(ws, att, msg) {
		const waiting = msg.waiting === true;
		const session = cleanSession(typeof msg.session === "string" ? msg.session : null);
		const now = Date.now();
		if (att.chat && !waiting && ["handed", "closed", "dropped"].includes(msg.how)) this.stopped(att, msg.how, now);
		if (waiting !== !!att.chat) att.chatSince = now;
		att.chat = waiting;
		if (waiting || session) att.session = session;
		// What a chat took and did not hand over went with it, as when a listener exits.
		att.taken = 0;
		att.handed = false;
		// With no chat waiting, what was handed over and not acknowledged is
		// queued again, and goes to the next chat that waits.
		if (!waiting) {
			att.inflight = [];
			att.told = [];
		}
		ws.serializeAttachment(att);
		this.tellConsole(this.stateMessage());
		if (waiting) this.flush(att.client);
	}

	/**
	 * The Tandem Listener on this Claude's PC is being quit, which the operator
	 * does before updating Tandem there (or to take that PC off the channel).
	 * Noted as how its listener stopped, whether or not a chat was waiting, so
	 * the console, the other Claude and status can say since when: until the
	 * Tandem Listener connects for it again.
	 */
	trayQuitting(ws, att) {
		const now = Date.now();
		att.quit = true;
		att.chat = false;
		att.inflight = [];
		att.told = [];
		att.taken = 0;
		ws.serializeAttachment(att);
		try {
			this.sql.exec(
				"INSERT INTO listeners (claude, stopped_at, session, how) VALUES (?, ?, ?, 'quit') ON CONFLICT(claude) DO UPDATE SET stopped_at = excluded.stopped_at, session = excluded.session, how = excluded.how",
				att.client,
				now,
				att.session ?? null,
			);
		} catch {
			// storage not ready: the stop time is only a courtesy
		}
		this.tellConsole(this.stateMessage(ws));
	}

	/**
	 * A receipt for one message: its own, or one already delivered to it. The
	 * text is not included, so a receipt cannot show a message that is still held.
	 */
	async claudeLookup(ws, att, msg) {
		const id = typeof msg.id === "string" ? msg.id.slice(0, 40) : "";
		// An ask is a question for both Claudes' work, so the other Claude may
		// read its state too (never its text, which a receipt does not carry).
		const visible = (row) =>
			row && (row.sender === att.client || (row.recipient === att.client && row.state === "delivered") || (row.ask === 1 && this.claudes.includes(row.sender)));
		let row = this.rowFor(id, att.client);
		if (!visible(row)) return this.send(ws, { type: "receipt", id, found: false });
		const key = row.id;
		let sha256 = await sha256Hex(row.text);
		const now = this.row(key); // it may have changed while the hash was computed
		if (!visible(now)) return this.send(ws, { type: "receipt", id, found: false });
		if (now.text !== row.text) sha256 = await sha256Hex(now.text);
		row = this.row(key) || now;
		const wire = this.wireFor(row);
		const gate = this.gate();
		const wait = row.state === "waiting" ? this.waitingList().find((w) => w.id === row.id) : null;
		this.send(ws, {
			type: "receipt",
			id: wire.id,
			found: true,
			from: wire.from,
			to: wire.to,
			also_to: wire.also_to,
			at: wire.at,
			state: wire.state,
			resolved_at: wire.resolved_at,
			cleared: row.state === "held" ? row.released === 1 || (gate.console && gate.open) : null,
			edited: wire.edited,
			reply_to: wire.reply_to,
			ask: wire.ask,
			verdict: wire.verdict,
			answer: wire.answer,
			replies: this.sql.exec("SELECT * FROM messages WHERE reply_to = ? AND acknowledges IS NOT 1 ORDER BY seq", row.id).toArray().map((r) => publicId(r)),
			acked_by: this.sql.exec("SELECT sender FROM messages WHERE reply_to = ? AND acknowledges = 1 ORDER BY seq", row.id).toArray().map((r) => r.sender),
			sha256,
			subject: wire.subject,
			thread: wire.thread,
			session: wire.session,
			reply_wanted: wire.reply_wanted,
			closes: wire.closes,
			closed: wire.closed,
			expires_at: wire.expires_at,
			now: Date.now(),
			channel: this.channelWord(),
			recipient_presence: this.claudes.includes(row.recipient) ? this.presenceWord(row.recipient) : null,
			recipient_paused: this.claudes.includes(row.recipient) ? this.isPaused(row.recipient, gate) : null,
			operator: this.operatorName,
			// A message that waits for acknowledgements: whose, and until when at the latest.
			...(wait ? { waits_for: wait.for.map((claude) => ({ claude })), waits_until: wait.until } : {}),
		});
	}

	async claudeSend(ws, att, msg) {
		const sender = att.client;
		const peer = this.peerOf(sender);
		const text = typeof msg.text === "string" ? msg.text.replace(/\r\n/g, "\n").trim() : "";
		const refuse = (reason, extra = {}) => {
			this.send(ws, { type: "refused", reason, ...extra });
			this.tellConsole({ type: "notice", kind: "refused", client: sender, reason, at: Date.now(), ...extra });
		};

		if (!text) return refuse("empty");
		if (text.length > TEXT_MAX) return refuse("too_long", { max: TEXT_MAX });
		// The only await. Everything after it runs without a break, so nothing
		// can slip in between the checks below and the insert.
		const sha256 = await sha256Hex(text);
		// Whatever has stopped waiting for acknowledgements goes in first, so
		// nothing sent now can get ahead of it.
		this.releaseWaiting();
		const gate = this.gate();

		// Who it is for: the other Claude unless it says otherwise. A reply goes
		// back to whoever wrote the message it answers.
		const given = msg.to === undefined || msg.to === null || msg.to === "" ? null : String(msg.to).trim();
		const lower = given === null ? null : given.toLowerCase();
		let recipient = given === null ? null : lower === OPERATOR || lower === this.operatorName.toLowerCase() ? OPERATOR : given === peer ? peer : undefined;
		if (recipient === undefined) return refuse("bad_recipient", { to: given.slice(0, 40) });
		// An acknowledgement (tandem ack): the Claude's own short word to the
		// operator, sent as soon as it has the operator's message, that it has it
		// and what it is about to do. It is a real message from that Claude and
		// counts against its cap, but it is not the answer: the reply stays free.
		const isAck = msg.ack === true;
		const hasReplyTo = msg.reply_to !== undefined && msg.reply_to !== null && msg.reply_to !== "";
		if (isAck && !hasReplyTo) return refuse("ack_needs_operator_message");
		let replyTo = null;
		let original = null;
		if (hasReplyTo) {
			const wanted = String(msg.reply_to).slice(0, 40);
			original = this.rowFor(wanted, sender);
			// Only a message this Claude has actually been given can be answered.
			if (!original || original.recipient !== sender || original.state !== "delivered") return refuse("not_found", { id: wanted });
			if (isAck) {
				if (original.sender !== OPERATOR) return refuse("ack_needs_operator_message", { id: publicId(original) });
				const acked = this.sql
					.exec("SELECT id FROM messages WHERE sender = ? AND reply_to = ? AND acknowledges = 1 LIMIT 1", sender, original.id)
					.toArray();
				if (acked.length) return refuse("already_acked", { id: publicId(original), ack: acked[0].id });
			} else {
				const earlier = this.sql
					.exec("SELECT id FROM messages WHERE sender = ? AND reply_to = ? AND state != 'discarded' AND acknowledges IS NOT 1 LIMIT 1", sender, original.id)
					.toArray();
				if (earlier.length) return refuse("already_replied", { id: publicId(original), reply: earlier[0].id });
			}
			if (recipient !== null && recipient !== original.sender) return refuse("bad_recipient", { to: given.slice(0, 40) });
			recipient = original.sender;
			replyTo = original.id;
		}
		recipient ??= peer;
		const ask = msg.ask === true;
		if (ask && recipient !== OPERATOR) return refuse("ask_needs_operator");
		const closes = msg.close === true;
		if (closes && !original) return refuse("close_needs_reply");
		const replyWanted = msg.reply_wanted === true || ask;
		if (closes && replyWanted) return refuse("close_and_reply_wanted");
		if (isAck && (ask || closes || replyWanted)) return refuse("ack_alone");
		// A reply keeps the subject of the message it answers. Only a reply in a
		// subject that has none yet may name one.
		const subject = original?.subject ?? cleanSubject(msg.subject) ?? null;
		const thread = original ? original.thread || original.id : null;
		let expiresAt = null;
		if (ask) {
			// tandem send takes whole minutes; the relay takes down to 3 seconds, which the tests use.
			const n = Number(msg.expires_min ?? ASK_MINUTES_DEFAULT);
			const minutes = Number.isFinite(n) ? Math.min(ASK_MINUTES_MAX, Math.max(0.05, n)) : ASK_MINUTES_DEFAULT;
			expiresAt = Date.now() + Math.round(minutes * 60_000);
		}

		// Read first, then write, so two Claudes cannot talk past each other. An
		// acknowledgement only says the Claude has the operator's message, so it
		// never waits for that.
		const unread = this.unreadFor(sender);
		if (unread.count && !isAck) return refuse("unread", { count: unread.count });

		// The per-minute cap counts every accepted message, switch ON or OFF. It
		// holds back only messages to the other Claude: what a Claude sends the
		// operator always goes through at once, so the operator hears in real time.
		const now = Date.now();
		const recent = this.sql
			.exec("SELECT created_at FROM messages WHERE sender = ? AND created_at > ? ORDER BY created_at", sender, now - RATE_WINDOW_MS)
			.toArray();
		if (recipient !== OPERATOR && recent.length >= gate.limit) {
			const frees = recent[recent.length - gate.limit].created_at + RATE_WINDOW_MS;
			return refuse("rate", { limit: gate.limit, retry_after_s: Math.max(1, Math.ceil((frees - now) / 1000)) });
		}
		// How much of the cap this Claude has used, this message included, so it
		// can see how close it is (tandem send prints it).
		const minute = { sent: recent.length + 1, limit: gate.limit };

		// A question asked in a closed subject opens it again, so it cannot get lost.
		const reopened = replyWanted && thread !== null && this.isClosed(thread);
		const fields = { replyTo, subject, session: att.session ?? null, replyWanted, closes, thread, sha256, acknowledges: isAck };
		const about = (row) => ({
			subject,
			session: att.session ?? null,
			reply_wanted: replyWanted,
			closes,
			closed: closes && thread ? true : false,
			reopened,
			reply_to: replyTo ? publicId(original) : null,
			sha256,
			id: publicId(row),
			thread: this.publicOf(row.thread || row.id),
		});

		// Acknowledgements first: while a Claude owes one for a message of the
		// operator's that it has been handed, this one waits (see the top). The
		// acknowledgement itself waits only for those of earlier messages.
		const waitsFor = this.blockersOf(this.owedAcks(now), { sender, replyTo, sentAt: now });
		const waits = waitsFor.length > 0;
		const waitFacts = waits
			? {
					waits_for: waitsFor.map((m) => ({ claude: m.recipient, id: publicId(m), at: m.created_at })),
					waits_until: Math.max(...waitsFor.map((m) => m.resolved_at)) + this.ackHoldMs,
				}
			: {};

		// A note to the operator is for the console only: stored, shown, never delivered.
		if (recipient === OPERATOR) {
			let row;
			if (waits) {
				row = this.insert(sender, OPERATOR, text, { ...fields, ask, expiresAt, waiting: true });
			} else {
				if (reopened) this.reopen(thread);
				row = this.insert(sender, OPERATOR, text, { ...fields, ask, expiresAt });
				this.sql.exec("UPDATE messages SET state = 'delivered', resolved_at = ? WHERE id = ?", Date.now(), row.id);
				this.tellConsole({ type: "message", message: this.wire(this.row(row.id)) });
				if (closes) this.close(thread, sender);
			}
			// After an acknowledgement the Claude goes on working on the answer, so
			// its dots stay up; anything else it sends means it is done.
			if (isAck) this.keepWorking(sender);
			else this.doneWriting(sender);
			this.send(ws, {
				type: "accepted",
				to: OPERATOR,
				operator: this.operatorName,
				state: "noted",
				ack: isAck,
				ask,
				expires_at: expiresAt,
				now: Date.now(),
				channel: this.channelWord(),
				minute,
				...about(row),
				...waitFacts,
			});
			// An acknowledgement or an answer may be what others waited for.
			if (waits) this.waitingChanged();
			else this.releaseWaiting();
			return;
		}

		const waiting = this.sql.exec("SELECT COUNT(*) AS n FROM messages WHERE sender = ? AND state = 'held'", sender).one().n;
		if (waiting >= BACKLOG_MAX) return refuse("backlog", { max: BACKLOG_MAX });

		let row;
		if (waits) {
			row = this.insert(sender, recipient, text, { ...fields, waiting: true });
		} else {
			if (reopened) this.reopen(thread);
			row = this.insert(sender, recipient, text, fields);
			this.tellConsole({ type: "message", message: this.wire(row) });
			if (closes) this.close(thread, sender);
		}
		this.doneWriting(sender);
		const presence = this.presence()[recipient];
		this.send(ws, {
			type: "accepted",
			to: recipient,
			state: gate.console && gate.open ? "queued" : "held",
			channel: !gate.console ? "no_console" : gate.open ? "open" : "closed",
			peer_listening: !!presence?.listening,
			peer_state: this.presenceWord(recipient),
			peer_stopped_at: presence?.stopped_at ?? null,
			// How its listener stopped: "quit" when the Tandem Listener on its PC was
			// quit, as for an update of Tandem there.
			peer_stopped_how: presence?.stopped_how ?? null,
			// The operator paused the recipient: it gets the message once resumed.
			peer_paused: !!presence?.paused,
			now: Date.now(),
			minute,
			...about(row),
			...waitFacts,
		});
		if (waits) return this.waitingChanged();
		this.flush(recipient);
		this.releaseWaiting();
	}

	// ------------------------------------------------ acknowledgements first ----

	/**
	 * The operator's messages that a Claude has been handed and has neither
	 * acknowledged nor answered yet, handed over less than ackHoldMs ago, in the
	 * order the operator sent them. Nothing a Claude sends gets ahead of these
	 * acknowledgements. rank is that order: the two copies of a note to both
	 * share one. With `lapsed`, those whose time ran out instead.
	 */
	owedAcks(now = Date.now(), { lapsed = false } = {}) {
		if (!this.ackHoldMs) return [];
		return this.sql
			.exec(
				`SELECT m.*, COALESCE((SELECT MIN(g.seq) FROM messages g WHERE g.audience = m.audience), m.seq) AS rank
				 FROM messages m
				 WHERE m.sender = ? AND m.state = 'delivered' AND m.resolved_at IS NOT NULL
				   AND ${lapsed ? "m.resolved_at <= ? AND m.ack_late IS NULL" : "m.resolved_at > ?"}
				   AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to = m.id AND r.sender = m.recipient AND r.state NOT IN ('discarded', 'waiting'))
				 ORDER BY rank, m.seq`,
				OPERATOR,
				now - this.ackHoldMs,
			)
			.toArray();
	}

	/**
	 * The owed acknowledgements a Claude's message waits for: those of the
	 * operator's messages handed over before it was sent. When it is itself the
	 * acknowledgement (or the answer) of one of them, only those the operator
	 * sent earlier than that one, so acknowledgements keep the operator's order.
	 */
	blockersOf(owed, { sender, replyTo, sentAt }) {
		const own = replyTo ? owed.find((m) => m.id === replyTo && m.recipient === sender) : null;
		return owed.filter((m) => m !== own && m.resolved_at <= sentAt && (!own || m.rank < own.rank));
	}

	/** Messages that wait for acknowledgements, oldest first. */
	waitingRows() {
		return this.sql.exec("SELECT * FROM messages WHERE state = 'waiting' ORDER BY seq").toArray();
	}

	/** What waits, and for whom, as the console shows it. */
	waitingList(now = Date.now()) {
		const owed = this.owedAcks(now);
		return this.waitingRows().map((row) => {
			const blockers = this.blockersOf(owed, { sender: row.sender, replyTo: row.reply_to, sentAt: row.sent_at ?? row.created_at });
			return {
				id: row.id,
				from: row.sender,
				to: row.recipient,
				sent_at: row.sent_at ?? row.created_at,
				is_ack: row.acknowledges === 1,
				for: [...new Set(blockers.map((m) => m.recipient))],
				until: blockers.length ? Math.max(...blockers.map((m) => m.resolved_at)) + this.ackHoldMs : null,
			};
		});
	}

	/** Something started or stopped waiting: tell the console, and wake up when the next wait runs out. */
	waitingChanged() {
		const now = Date.now();
		const waiting = this.waitingList(now);
		// The console hears of a change only. The last list told lives in memory:
		// after the room has slept it is told again, which does no harm.
		const told = JSON.stringify(waiting);
		if (told !== this.toldWaiting) {
			this.toldWaiting = told;
			this.tellConsole({ type: "waiting", now, waiting });
		}
		const owed = this.owedAcks(now);
		let next = Infinity;
		for (const row of this.waitingRows()) {
			for (const m of this.blockersOf(owed, { sender: row.sender, replyTo: row.reply_to, sentAt: row.sent_at ?? row.created_at })) {
				next = Math.min(next, m.resolved_at + this.ackHoldMs);
			}
		}
		// A few milliseconds late, so the wait has surely run out when it wakes.
		if (next !== Infinity) this.ctx.storage.setAlarm(next + 5);
	}

	/** The room's alarm: a wait for an acknowledgement ran out. */
	async alarm() {
		this.releaseWaiting();
	}

	/**
	 * Let in, oldest first, every waiting message that has no acknowledgement
	 * left to wait for, each right after what went in before it. One going in
	 * may be the acknowledgement others waited for.
	 */
	releaseWaiting() {
		if (!this.waitingRows().length) return;
		const now = Date.now();
		// Acknowledgements that did not come in time, where something waited for
		// them: the console says so once, since what waited now goes in without them.
		for (const m of this.owedAcks(now, { lapsed: true })) {
			const held = this.waitingRows().filter((row) => {
				const sent = row.sent_at ?? row.created_at;
				const own = row.reply_to === m.id && row.sender === m.recipient;
				return !own && sent >= m.resolved_at && sent < m.resolved_at + this.ackHoldMs;
			});
			if (!held.length) continue;
			this.sql.exec("UPDATE messages SET ack_late = 1 WHERE id = ?", m.id);
			this.tellConsole({ type: "ack_late", claude: m.recipient, id: m.id, sent: m.created_at, count: held.length, hold_s: this.ackHoldMs / 1000, at: now });
		}
		for (let n = 0; n < 1000; n++) {
			const owed = this.owedAcks(now);
			const next = this.waitingRows().find((row) => !this.blockersOf(owed, { sender: row.sender, replyTo: row.reply_to, sentAt: row.sent_at ?? row.created_at }).length);
			if (!next) break;
			this.letIn(next);
		}
		this.waitingChanged();
	}

	/**
	 * A message that waited goes in now: it takes its place after everything
	 * in so far, as if it had just been sent, and is shown and delivered like
	 * any other. sent_at keeps when it was sent.
	 */
	letIn(row) {
		const now = Date.now();
		const toOperator = row.recipient === OPERATOR;
		const seq = this.sql.exec("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages").one().n;
		this.sql.exec(
			"UPDATE messages SET seq = ?, created_at = ?, state = ?, resolved_at = ? WHERE id = ?",
			seq,
			now,
			toOperator ? "delivered" : "held",
			toOperator ? now : null,
			row.id,
		);
		const thread = row.thread;
		const reopened = row.reply_wanted === 1 && thread && this.isClosed(thread);
		this.tellConsole({ type: "message", message: this.wire(this.row(row.id)) });
		if (reopened) this.reopen(thread);
		if (row.closes === 1 && thread) this.close(thread, row.sender);
		if (!toOperator) this.flush(row.recipient);
	}

	/**
	 * tandem typing: the Claude is writing a message. The console shows three
	 * dots beside its name until it sends something, says it stopped, or
	 * TANDEM_DOTS_S pass. Running it again starts that count again.
	 */
	claudeWriting(ws, att, msg) {
		const now = Date.now();
		const before = this.writingOf(att.client, now);
		if (msg.stop === true) {
			// tandem idle and tandem typing --stop say which they are; an older tandem does not.
			const by = msg.by === "idle" || msg.by === "typing" ? msg.by : "stop";
			this.clearDots(att.client, by, now);
			if (by === "idle") {
				this.sql.exec(
					"INSERT INTO dots (claude, idle_at) VALUES (?, ?) ON CONFLICT(claude) DO UPDATE SET idle_at = excluded.idle_at",
					att.client,
					now,
				);
			}
			this.tellBusy();
		} else {
			this.busy(att.client, "writing", now + this.dotsMs, now);
		}
		const w = this.writingOf(att.client, now);
		// minutes is for a tandem older than 1.6.2, which reads only whole minutes.
		const seconds = this.dotsMs / 1000;
		this.send(ws, { type: "writing", now, until: w.writing_until, seconds, minutes: Math.max(1, Math.round(seconds / 60)), had: before.writing_kind });
	}

	/** Who is busy, for the console's three dots. Its own type, so it never reads as a switch change. */
	tellBusy() {
		this.tellConsole({ type: "busy", now: Date.now(), presence: this.presence() });
	}

	/**
	 * A Claude acknowledged a message and works on: its dots stay, for
	 * TANDEM_DOTS_S from now, as writing if it had said it was writing.
	 */
	keepWorking(claude) {
		const now = Date.now();
		const kind = this.writingOf(claude, now).writing_kind === "writing" ? "writing" : "working";
		this.busy(claude, kind, now + this.dotsMs, now);
	}

	/** A Claude sent something, so whatever it was writing is done and the dots go. */
	doneWriting(claude) {
		if (this.clearDots(claude, "sent")) this.tellBusy();
	}

	/** End a subject without sending anything: tandem close <id>. */
	claudeClose(ws, att, msg) {
		const id = typeof msg.id === "string" ? msg.id.slice(0, 40) : "";
		const row = this.rowFor(id, att.client);
		const visible = row && (row.sender === att.client || (row.recipient === att.client && row.state === "delivered"));
		if (!visible) return this.send(ws, { type: "refused", reason: "not_found", id });
		const thread = row.thread || row.id;
		const peer = this.peerOf(att.client);
		// Read before the close, since nothing in a closed subject counts as open.
		const urgent = this.questionBetween(thread, att.client, peer);
		// The other Claude hears of it only if the subject is one it took part in.
		// A subject between this Claude and the operator alone means nothing to it.
		const involved = this.tookPart(thread, peer);
		const fresh = this.close(thread, att.client);
		if (fresh && involved) this.sql.exec("UPDATE closed SET tell = ? WHERE thread = ?", urgent ? 2 : 1, thread);
		this.tellConsole({ type: "notice", kind: "closed", client: att.client, id: row.id, already: !fresh, at: Date.now() });
		this.send(ws, { type: "closed", id: publicId(row), thread: this.publicOf(thread), already: !fresh, peer, tell: !involved ? "none" : urgent ? "now" : "next", subject: row.subject ?? null });
		if (fresh && involved && urgent) this.flush(peer);
	}

	/** Whether a Claude took part in a subject: it sent a message in it, or was handed one. */
	tookPart(thread, claude) {
		return (
			this.sql
				.exec("SELECT 1 FROM messages WHERE (id = ? OR thread = ?) AND (sender = ? OR (recipient = ? AND state = 'delivered')) LIMIT 1", thread, thread, claude, claude)
				.toArray().length > 0
		);
	}

	/**
	 * What a close notice says the subject was, for a Claude that took part in
	 * it: the first message of it that Claude saw (sent, or was handed), with
	 * the start of its first line. Never a message it was not given.
	 */
	firstSeen(thread, claude) {
		const row = this.sql
			.exec("SELECT * FROM messages WHERE (id = ? OR thread = ?) AND (sender = ? OR (recipient = ? AND state = 'delivered')) ORDER BY seq LIMIT 1", thread, thread, claude, claude)
			.toArray()[0];
		if (!row) return null;
		const line = String(row.text || "").split("\n").find((l) => l.trim()) || "";
		const start = line.trim().slice(0, 100);
		return { id: publicId(row), from: row.sender, to: row.recipient, at: row.created_at, text: start, cut: line.trim().length > start.length };
	}

	/**
	 * Whether a subject holds a question still open between the two Claudes:
	 * one `peer` waits to have answered by `closer`, or one `peer` has read and
	 * owes `closer` an answer to. Closing it changes what `peer` should do, so
	 * it is told at once rather than with its next message.
	 */
	questionBetween(thread, closer, peer) {
		const open = this.openFor(peer);
		const key = this.publicOf(thread);
		return open.on_you.some((m) => m.thread === key && m.from === closer) || open.on_them.some((m) => m.thread === key && m.to === closer);
	}

	claudeAck(ws, att, msg) {
		const wanted = new Set(Array.isArray(msg.ids) ? msg.ids : []);
		const done = [];
		const rest = [];
		for (const id of att.inflight || []) {
			const stored = this.row(id);
			if (!wanted.has(id) && !(stored && wanted.has(publicId(stored)))) {
				rest.push(id);
				continue;
			}
			const row = this.row(id);
			if (row && row.state === "held") {
				this.sql.exec("UPDATE messages SET state = 'delivered', resolved_at = ? WHERE id = ?", Date.now(), id);
				done.push(id);
			}
		}
		att.inflight = rest;
		// Taken by this listener, and read by its Claude only once the listener exits.
		att.taken = (att.taken || 0) + done.length;
		// Closes it printed: the other Claude's tandem close is told, never again.
		const heard = new Set(Array.isArray(msg.closes) ? msg.closes.slice(0, 200) : []);
		const told = att.told || [];
		const confirmed = told.filter((thread) => heard.has(this.publicOf(thread)));
		att.told = told.filter((thread) => !confirmed.includes(thread));
		for (const thread of confirmed) this.sql.exec("UPDATE closed SET tell = 0 WHERE thread = ?", thread);
		ws.serializeAttachment(att);
		for (const id of done) this.settled(this.row(id));
		for (const id of done) this.tellConsole({ type: "update", message: this.wire(this.row(id)) });
		this.send(ws, { type: "acked", ids: done.map((id) => this.publicOf(id)) });
		// Whatever waited behind a message with an image.
		this.flush(att.client);
	}

	// ---------------------------------------------------------- console ----

	onConsole(ws, att, msg) {
		switch (msg.type) {
			case "gate": {
				att.open = msg.open === true;
				ws.serializeAttachment(att);
				if (att.open) for (const claude of this.claudes) this.flush(claude);
				return this.send(ws, this.stateMessage());
			}
			case "limit": {
				att.limit = clampLimit(msg.per_minute);
				ws.serializeAttachment(att);
				return this.send(ws, this.stateMessage());
			}
			case "pause": {
				// Pause one Claude, or resume it. Its listener stays connected; it is
				// simply handed nothing until it is resumed.
				if (!this.claudes.includes(msg.claude)) return this.send(ws, { type: "error", error: "bad_recipient" });
				const before = Array.isArray(att.paused) ? att.paused : [];
				att.paused = msg.paused === true ? [...new Set([...before, msg.claude])] : before.filter((claude) => claude !== msg.claude);
				ws.serializeAttachment(att);
				if (msg.paused !== true) this.flush(msg.claude);
				return this.send(ws, this.stateMessage());
			}
			case "sync":
				return this.send(ws, this.stateMessage());
			case "release":
				return this.consoleRelease(ws, msg);
			case "discard":
				return this.consoleDiscard(ws, msg.id);
			case "discard_all":
				return this.consoleDiscardAll(ws);
			case "say":
				return this.consoleSay(ws, msg);
			default:
				return this.send(ws, { type: "error", error: "unknown_type" });
		}
	}

	/** Let one held message through, as written or as edited. */
	consoleRelease(ws, msg) {
		const row = this.row(msg.id);
		if (!row || row.state !== "held") return this.send(ws, { type: "error", error: "not_held", id: msg.id });
		if (this.inflight().has(row.id)) return this.send(ws, { type: "error", error: "already_on_its_way", id: row.id });
		if (typeof msg.text === "string") {
			const text = msg.text.replace(/\r\n/g, "\n").trim();
			if (!text) return this.send(ws, { type: "error", error: "empty", id: row.id });
			if (text.length > TEXT_MAX) return this.send(ws, { type: "error", error: "too_long", id: row.id });
			if (text !== row.text) {
				this.sql.exec("UPDATE messages SET text = ?, original = COALESCE(original, ?) WHERE id = ?", text, row.text, row.id);
			}
		}
		this.sql.exec("UPDATE messages SET released = 1 WHERE id = ?", row.id);
		this.send(ws, { type: "update", message: this.wire(this.row(row.id)) });
		this.flush(row.recipient);
	}

	consoleDiscard(ws, id) {
		const row = this.row(id);
		if (!row || row.state !== "held") return this.send(ws, { type: "error", error: "not_held", id });
		if (this.inflight().has(row.id)) return this.send(ws, { type: "error", error: "already_on_its_way", id });
		this.sql.exec("UPDATE messages SET state = 'discarded', released = 0, resolved_at = ? WHERE id = ?", Date.now(), row.id);
		this.settled(row);
		this.send(ws, { type: "update", message: this.wire(this.row(row.id)) });
	}

	consoleDiscardAll(ws) {
		const flying = this.inflight();
		const rows = this.sql.exec("SELECT id FROM messages WHERE state = 'held' ORDER BY seq").toArray();
		for (const { id } of rows) {
			if (flying.has(id)) continue;
			this.sql.exec("UPDATE messages SET state = 'discarded', released = 0, resolved_at = ? WHERE id = ?", Date.now(), id);
			this.settled(this.row(id));
			this.send(ws, { type: "update", message: this.wire(this.row(id)) });
		}
	}

	/**
	 * The operator's own message. No approval, no rate cap.
	 *   to: one Claude or "both". A note to both is one copy per Claude, each
	 *       marked as going to both.
	 *   reply_to: answers a Claude's message and goes to that Claude.
	 *   verdict: with reply_to on an ask, "approved" or "declined", once per ask.
	 */
	async consoleSay(ws, msg) {
		const fail = (error, extra = {}) => this.send(ws, { type: "error", error, ...extra });
		const text = typeof msg.text === "string" ? msg.text.replace(/\r\n/g, "\n").trim() : "";
		// One image may go with the message: { mime, data } with the bytes in base64.
		let image = null;
		if (msg.image !== undefined && msg.image !== null) {
			const mime = msg.image?.mime;
			if (!IMAGE_TYPES[mime] || typeof msg.image.data !== "string") return fail("bad_image");
			let bytes;
			try {
				bytes = fromBase64(msg.image.data);
			} catch {
				return fail("bad_image");
			}
			if (bytes.length > IMAGE_MAX) return fail("image_too_large", { max: IMAGE_MAX });
			if (!looksLike(mime, bytes)) return fail("bad_image");
			image = { mime, bytes };
		}
		if (!text && !image) return fail("empty");
		if (text.length > TEXT_MAX) return fail("too_long");
		// The only await. Everything after it runs without a break.
		const imageSha = image ? await sha256Bytes(image.bytes) : null;

		let targets;
		let audience = null;
		let replyTo = null;
		let verdict = null;
		let asked = null;
		let subject = null;
		let thread = null;
		if (msg.reply_to !== undefined && msg.reply_to !== null && msg.reply_to !== "") {
			const original = this.row(String(msg.reply_to).slice(0, 40));
			if (!original || !this.claudes.includes(original.sender)) return fail("not_found", { id: msg.reply_to });
			targets = [original.sender];
			replyTo = original.id;
			subject = original.subject ?? null;
			thread = original.thread || original.id;
			const isAsk = original.ask === 1 && original.recipient === OPERATOR;
			if (msg.verdict !== undefined && msg.verdict !== null) {
				if (msg.verdict !== "approved" && msg.verdict !== "declined") return fail("bad_verdict");
				if (!isAsk) return fail("not_an_ask", { id: original.id });
				const had = this.sql
					.exec("SELECT id FROM messages WHERE reply_to = ? AND sender = ? AND verdict IS NOT NULL LIMIT 1", original.id, OPERATOR)
					.toArray();
				if (had.length) return fail("already_answered", { id: original.id });
				// An ask that has expired can still be answered in words, but not with a bare yes or no.
				if (original.expires_at && Date.now() > original.expires_at) return fail("expired", { id: original.id });
				verdict = msg.verdict;
			}
			if (isAsk) asked = original.id;
		} else {
			const both = msg.to === "both";
			targets = both ? this.claudes : this.claudes.includes(msg.to) ? [msg.to] : [];
			if (!targets.length) return fail("bad_recipient");
			// The two copies share this id when a Claude sees them.
			audience = both ? `both:${this.freshId()}` : null;
		}

		const waiting = this.sql.exec("SELECT COUNT(*) AS n FROM messages WHERE sender = ? AND state = 'held'", OPERATOR).one().n;
		if (waiting + targets.length > OPERATOR_BACKLOG_MAX) return fail("backlog");
		const key = image ? crypto.randomUUID() : null;
		const imageFacts = image ? JSON.stringify({ key, mime: image.mime, bytes: image.bytes.length, sha256: imageSha }) : null;
		const ids = [];
		for (const recipient of targets) {
			const row = this.insert(OPERATOR, recipient, text, { released: true, audience, replyTo, verdict, subject, thread });
			if (imageFacts) this.sql.exec("UPDATE messages SET image = ? WHERE id = ?", imageFacts, row.id);
			ids.push(row.id);
		}
		// Stored after the messages, so trimming the history cannot take it first.
		if (image) this.sql.exec("INSERT INTO images (key, data, created_at) VALUES (?, ?, ?)", key, image.bytes.buffer, Date.now());
		for (const id of ids) {
			const row = this.row(id);
			this.send(ws, { type: "message", message: this.wire(row) });
			this.flush(row.recipient);
		}
		// The ask now shows as answered.
		if (asked) this.send(ws, { type: "update", message: this.wire(this.row(asked)) });
	}
}

// --------------------------------------------------------------- helpers ----

/** The id a Claude knows a message by: a note to both has one id for both copies. */
function publicId(row) {
	const both = typeof row.audience === "string" && row.audience.startsWith("both:");
	return both && row.audience.length > 5 ? row.audience.slice(5) : row.id;
}

/** A session name: letters, digits, spaces, dots, underscores and hyphens, at most 32. */
function cleanSession(value) {
	if (typeof value !== "string") return null;
	const out = value.replace(/[^A-Za-z0-9 ._-]/g, "").replace(/\s+/g, " ").trim().slice(0, SESSION_MAX).trim();
	return out || null;
}

/** A subject: one line of ordinary text, at most 80 characters. */
function cleanSubject(value) {
	if (typeof value !== "string") return null;
	const out = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim().slice(0, SUBJECT_MAX).trim();
	return out || null;
}

function tagFor(client, mode) {
	return mode === CONSOLE ? CONSOLE : `${mode}:${client}`;
}

async function sha256Bytes(bytes) {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromBase64(text) {
	const raw = atob(text);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

function toBase64(bytes) {
	let raw = "";
	for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(raw);
}

/** Whether the bytes start the way a file of that type does. */
function looksLike(mime, b) {
	if (mime === "image/png") return b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
	if (mime === "image/jpeg") return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
	if (mime === "image/webp") return b.length > 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP";
	return false;
}

async function sha256Hex(text) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function clampLimit(value) {
	const n = Math.floor(Number(value));
	if (!Number.isFinite(n)) return RATE_DEFAULT;
	return Math.min(RATE_CEILING, Math.max(1, n));
}

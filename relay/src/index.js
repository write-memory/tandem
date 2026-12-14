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
// The last 200 messages are kept so the console can show history. Nothing
// else is stored, and nothing is logged.
//
// Settings, all on the Worker:
//   TANDEM_CLAUDES    the two Claude names, left one first ("claude-a,claude-b")
//   TANDEM_OPERATOR   what the Claudes and the console call the operator ("Operator")
//   TANDEM_KEY_<NAME> SHA-256 fingerprint(s) of that client's secret, one per
//                     client: TANDEM_KEY_CONSOLE, TANDEM_KEY_CLAUDE_A, ...

import { DurableObject } from "cloudflare:workers";

const CONSOLE = "console";
const OPERATOR = "operator"; // `from` of messages typed in the console
const DEFAULT_CLAUDES = ["claude-a", "claude-b"];
const DEFAULT_OPERATOR_NAME = "Operator";
// Lowercase letters, digits and inner hyphens, 1 to 24 characters.
const NAME_RULE = /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;

const HISTORY_MAX = 200; // messages kept
const TEXT_MAX = 16_000; // characters per message
const FRAME_MAX = 80_000; // characters per WebSocket frame
const BACKLOG_MAX = 20; // undelivered messages one Claude may have waiting
const OPERATOR_BACKLOG_MAX = 50;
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
// Stamped on every connection this code accepts. Cloudflare keeps sleeping
// connections open across a code update, so a room can wake up holding
// connections that an earlier version accepted. Those are closed once, their
// clients sign in again, and the switch starts OFF (see the constructor).
// Raise the number with every release that changes how the relay treats its
// clients.
const GENERATION = 2;
const CLOSE_UPDATED = 4003;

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
		// original: the text before the operator edited it, else NULL.
		// state: held, delivered or discarded.
		// released: 1 when the operator cleared this message regardless of the switch.
		// resolved_at: when it was delivered or discarded.
		// audience: 'both:<group>' on each copy of an operator's note to both
		// Claudes. The two copies share the group, so the console shows one row.
		// reply_to: the id of the message this one answers, else NULL.
		// A Claude's note to the operator has recipient 'operator' and is never
		// delivered anywhere but the console; it is stored as delivered.
		// ask: 1 on a note to the operator that wants a yes or no.
		// verdict: 'approved' or 'declined' on the operator's answer to an ask.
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
					verdict TEXT
				)
			`);
			// Rooms created before these columns existed.
			const columns = this.sql.exec("PRAGMA table_info(messages)").toArray().map((c) => c.name);
			const firstVersion = !columns.includes("audience");
			if (!columns.includes("audience")) this.sql.exec("ALTER TABLE messages ADD COLUMN audience TEXT");
			if (!columns.includes("reply_to")) this.sql.exec("ALTER TABLE messages ADD COLUMN reply_to TEXT");
			if (!columns.includes("ask")) this.sql.exec("ALTER TABLE messages ADD COLUMN ask INTEGER");
			if (!columns.includes("verdict")) this.sql.exec("ALTER TABLE messages ADD COLUMN verdict TEXT");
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
			// The switch starts OFF on every new console connection.
			server.serializeAttachment({ client, mode, at: now, gen: GENERATION, open: false, limit: RATE_DEFAULT });
			this.send(server, {
				type: "hello",
				you: CONSOLE,
				now,
				names: { claudes: this.claudes, operator: this.operatorName },
				gate: this.gate(),
				presence: this.presence(),
				history: this.history(),
				limits: { text_max: TEXT_MAX, backlog_max: BACKLOG_MAX, rate_ceiling: RATE_CEILING, history_max: HISTORY_MAX },
			});
			// The operator's own messages, and ones released by hand, do not wait for the switch.
			for (const claude of this.claudes) this.flush(claude);
		} else {
			server.serializeAttachment({ client, mode, at: now, gen: GENERATION, inflight: [] });
			this.send(server, {
				type: "hello",
				you: client,
				peer: this.peerOf(client),
				operator: this.operatorName,
				now,
				channel: this.channelWord(),
				presence: this.presence(),
				unread: this.unreadFor(client).count,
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
		if (raw.length > FRAME_MAX) return this.retire(ws, 1009, "message too large");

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
		this.gone(ws);
	}

	async webSocketError(ws) {
		this.gone(ws);
	}

	/** A connection ended. Tell the console if a listener left. */
	gone(ws) {
		let att = null;
		try {
			att = ws.deserializeAttachment();
			if (att && !att.dead) ws.serializeAttachment({ ...att, dead: true });
		} catch {
			// already detached
		}
		if (att && att.mode === "listen") {
			this.tellConsole(this.stateMessage(ws));
		}
	}

	/** Mark a connection as no longer ours and close it. */
	retire(ws, code, reason) {
		try {
			const att = ws.deserializeAttachment();
			if (att && !att.dead) ws.serializeAttachment({ ...att, dead: true });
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
				this.retire(ws, 4002, "no heartbeat");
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

	/** The switch, as the relay sees it right now. No console means closed. */
	gate() {
		const ws = this.consoleSocket();
		if (!ws) return { console: false, open: false, limit: RATE_DEFAULT };
		const att = ws.deserializeAttachment();
		return { console: true, open: att.open === true, limit: clampLimit(att.limit) };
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
		for (const claude of this.claudes) {
			const ws = this.listenerSocket(claude, except);
			if (ws) {
				out[claude] = { listening: true, since: ws.deserializeAttachment().at, between_until: null };
				continue;
			}
			const last = this.sql
				.exec("SELECT MAX(resolved_at) AS at FROM messages WHERE recipient = ? AND state = 'delivered'", claude)
				.one().at;
			const until = last ? last + BETWEEN_MS : null;
			out[claude] = { listening: false, since: null, between_until: until && until > now ? until : null };
		}
		return out;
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
	 */
	unreadFor(claude) {
		const gate = this.gate();
		const waiting = !gate.console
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

	history() {
		return this.sql.exec("SELECT * FROM messages ORDER BY seq").toArray().map((row) => this.wire(row));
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
		};
		if (row.ask === 1) {
			// The operator's answer to an ask: the first reply, and the verdict if one was given.
			const answers = this.sql
				.exec("SELECT id, verdict FROM messages WHERE reply_to = ? AND sender = ? ORDER BY seq", row.id, OPERATOR)
				.toArray();
			if (answers.length) out.answer = { id: answers[0].id, verdict: answers.find((a) => a.verdict)?.verdict ?? null };
		}
		return out;
	}

	peerOf(claude) {
		return claude === this.claudes[0] ? this.claudes[1] : this.claudes[0];
	}

	row(id) {
		if (typeof id !== "string") return null;
		const rows = this.sql.exec("SELECT * FROM messages WHERE id = ?", id).toArray();
		return rows.length ? rows[0] : null;
	}

	insert(sender, recipient, text, { released = false, audience = null, replyTo = null, ask = false, verdict = null } = {}) {
		const now = Date.now();
		let id;
		for (;;) {
			id = crypto.randomUUID().slice(0, 8);
			if (!this.row(id)) break;
		}
		this.sql.exec(
			"INSERT INTO messages (id, sender, recipient, text, state, released, created_at, audience, reply_to, ask, verdict) VALUES (?, ?, ?, ?, 'held', ?, ?, ?, ?, ?, ?)",
			id,
			sender,
			recipient,
			text,
			released ? 1 : 0,
			now,
			audience,
			replyTo,
			ask ? 1 : 0,
			verdict,
		);
		this.trim();
		return this.row(id);
	}

	/** Keep the last HISTORY_MAX messages. Messages still waiting are never dropped. */
	trim() {
		const count = this.sql.exec("SELECT COUNT(*) AS n FROM messages").one().n;
		if (count <= HISTORY_MAX) return;
		const gone = this.sql
			.exec("SELECT id, seq FROM messages WHERE state != 'held' ORDER BY seq LIMIT ?", count - HISTORY_MAX)
			.toArray();
		if (!gone.length) return;
		for (const row of gone) this.sql.exec("DELETE FROM messages WHERE seq = ?", row.seq);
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
	 * the operator released (or wrote) move.
	 */
	flush(recipient) {
		const gate = this.gate();
		if (!gate.console) return;
		const ws = this.listenerSocket(recipient);
		if (!ws) return;
		const att = ws.deserializeAttachment();
		const already = new Set(att.inflight || []);
		const ready = this.sql
			.exec(
				"SELECT * FROM messages WHERE recipient = ? AND state = 'held' AND (released = 1 OR ? = 1) ORDER BY seq",
				recipient,
				gate.open ? 1 : 0,
			)
			.toArray()
			.filter((row) => !already.has(row.id));
		if (!ready.length) return;
		att.inflight = [...already, ...ready.map((row) => row.id)];
		ws.serializeAttachment(att);
		this.send(ws, { type: "deliver", operator: this.operatorName, messages: ready.map((row) => this.wire(row)) });
	}

	// ----------------------------------------------------------- Claude ----

	onClaude(ws, att, msg) {
		if (msg.type === "send") return this.claudeSend(ws, att, msg);
		if (msg.type === "ack" && att.mode === "listen") return this.claudeAck(ws, att, msg);
		if (msg.type === "lookup") return this.claudeLookup(ws, att, msg);
		if (msg.type === "done" && att.mode === "listen") {
			// The listener has handed everything it took to its Claude.
			att.taken = 0;
			ws.serializeAttachment(att);
			return;
		}
		return this.send(ws, { type: "error", error: "unknown_type" });
	}

	/**
	 * A receipt for one message: its own, or one already delivered to it. The
	 * text is not included, so a receipt cannot show a message that is still held.
	 */
	async claudeLookup(ws, att, msg) {
		const id = typeof msg.id === "string" ? msg.id.slice(0, 40) : "";
		const visible = (row) => row && (row.sender === att.client || (row.recipient === att.client && row.state === "delivered"));
		let row = this.row(id);
		if (!visible(row)) return this.send(ws, { type: "receipt", id, found: false });
		let sha256 = await sha256Hex(row.text);
		const now = this.row(id); // it may have changed while the hash was computed
		if (!visible(now)) return this.send(ws, { type: "receipt", id, found: false });
		if (now.text !== row.text) sha256 = await sha256Hex(now.text);
		row = this.row(id) || now;
		const wire = this.wire(row);
		const gate = this.gate();
		this.send(ws, {
			type: "receipt",
			id: row.id,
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
			replies: this.sql.exec("SELECT id FROM messages WHERE reply_to = ? ORDER BY seq", row.id).toArray().map((r) => r.id),
			sha256,
			channel: this.channelWord(),
			recipient_presence: this.claudes.includes(row.recipient) ? this.presenceWord(row.recipient) : null,
			operator: this.operatorName,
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
		const gate = this.gate();

		// Who it is for: the other Claude unless it says otherwise. A reply goes
		// back to whoever wrote the message it answers.
		const given = msg.to === undefined || msg.to === null || msg.to === "" ? null : String(msg.to).trim();
		const lower = given === null ? null : given.toLowerCase();
		let recipient = given === null ? null : lower === OPERATOR || lower === this.operatorName.toLowerCase() ? OPERATOR : given === peer ? peer : undefined;
		if (recipient === undefined) return refuse("bad_recipient", { to: given.slice(0, 40) });
		let replyTo = null;
		if (msg.reply_to !== undefined && msg.reply_to !== null && msg.reply_to !== "") {
			const wanted = String(msg.reply_to).slice(0, 40);
			const original = this.row(wanted);
			// Only a message this Claude has actually been given can be answered.
			if (!original || original.recipient !== sender || original.state !== "delivered") return refuse("not_found", { id: wanted });
			const earlier = this.sql
				.exec("SELECT id FROM messages WHERE sender = ? AND reply_to = ? AND state != 'discarded' LIMIT 1", sender, original.id)
				.toArray();
			if (earlier.length) return refuse("already_replied", { id: original.id, reply: earlier[0].id });
			if (recipient !== null && recipient !== original.sender) return refuse("bad_recipient", { to: given.slice(0, 40) });
			recipient = original.sender;
			replyTo = original.id;
		}
		recipient ??= peer;
		const ask = msg.ask === true;
		if (ask && recipient !== OPERATOR) return refuse("ask_needs_operator");

		// Read first, then write, so two Claudes cannot talk past each other.
		const unread = this.unreadFor(sender);
		if (unread.count) return refuse("unread", { count: unread.count });

		// The per-minute cap counts every accepted message, switch ON or OFF.
		const now = Date.now();
		const recent = this.sql
			.exec("SELECT created_at FROM messages WHERE sender = ? AND created_at > ? ORDER BY created_at", sender, now - RATE_WINDOW_MS)
			.toArray();
		if (recent.length >= gate.limit) {
			const frees = recent[recent.length - gate.limit].created_at + RATE_WINDOW_MS;
			return refuse("rate", { limit: gate.limit, retry_after_s: Math.max(1, Math.ceil((frees - now) / 1000)) });
		}

		// A note to the operator is for the console only: stored, shown, never delivered.
		if (recipient === OPERATOR) {
			const row = this.insert(sender, OPERATOR, text, { replyTo, ask });
			this.sql.exec("UPDATE messages SET state = 'delivered', resolved_at = ? WHERE id = ?", Date.now(), row.id);
			this.tellConsole({ type: "message", message: this.wire(this.row(row.id)) });
			return this.send(ws, {
				type: "accepted",
				id: row.id,
				to: OPERATOR,
				operator: this.operatorName,
				state: "noted",
				ask,
				channel: this.channelWord(),
				reply_to: replyTo,
				sha256,
			});
		}

		const waiting = this.sql.exec("SELECT COUNT(*) AS n FROM messages WHERE sender = ? AND state = 'held'", sender).one().n;
		if (waiting >= BACKLOG_MAX) return refuse("backlog", { max: BACKLOG_MAX });

		const row = this.insert(sender, recipient, text, { replyTo });
		this.tellConsole({ type: "message", message: this.wire(row) });
		this.send(ws, {
			type: "accepted",
			id: row.id,
			to: recipient,
			state: gate.console && gate.open ? "queued" : "held",
			channel: !gate.console ? "no_console" : gate.open ? "open" : "closed",
			peer_listening: this.listenerSocket(recipient) !== null,
			peer_state: this.presenceWord(recipient),
			reply_to: replyTo,
			sha256,
		});
		this.flush(recipient);
	}

	claudeAck(ws, att, msg) {
		const wanted = new Set(Array.isArray(msg.ids) ? msg.ids : []);
		const done = [];
		const rest = [];
		for (const id of att.inflight || []) {
			if (!wanted.has(id)) {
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
		ws.serializeAttachment(att);
		for (const id of done) this.tellConsole({ type: "update", message: this.wire(this.row(id)) });
		this.send(ws, { type: "acked", ids: done });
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
		this.send(ws, { type: "update", message: this.wire(this.row(row.id)) });
	}

	consoleDiscardAll(ws) {
		const flying = this.inflight();
		const rows = this.sql.exec("SELECT id FROM messages WHERE state = 'held' ORDER BY seq").toArray();
		for (const { id } of rows) {
			if (flying.has(id)) continue;
			this.sql.exec("UPDATE messages SET state = 'discarded', released = 0, resolved_at = ? WHERE id = ?", Date.now(), id);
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
	consoleSay(ws, msg) {
		const fail = (error, extra = {}) => this.send(ws, { type: "error", error, ...extra });
		const text = typeof msg.text === "string" ? msg.text.replace(/\r\n/g, "\n").trim() : "";
		if (!text) return fail("empty");
		if (text.length > TEXT_MAX) return fail("too_long");

		let targets;
		let audience = null;
		let replyTo = null;
		let verdict = null;
		let asked = null;
		if (msg.reply_to !== undefined && msg.reply_to !== null && msg.reply_to !== "") {
			const original = this.row(String(msg.reply_to).slice(0, 40));
			if (!original || !this.claudes.includes(original.sender)) return fail("not_found", { id: msg.reply_to });
			targets = [original.sender];
			replyTo = original.id;
			const isAsk = original.ask === 1 && original.recipient === OPERATOR;
			if (msg.verdict !== undefined && msg.verdict !== null) {
				if (msg.verdict !== "approved" && msg.verdict !== "declined") return fail("bad_verdict");
				if (!isAsk) return fail("not_an_ask", { id: original.id });
				const had = this.sql
					.exec("SELECT id FROM messages WHERE reply_to = ? AND sender = ? AND verdict IS NOT NULL LIMIT 1", original.id, OPERATOR)
					.toArray();
				if (had.length) return fail("already_answered", { id: original.id });
				verdict = msg.verdict;
			}
			if (isAsk) asked = original.id;
		} else {
			const both = msg.to === "both";
			targets = both ? this.claudes : this.claudes.includes(msg.to) ? [msg.to] : [];
			if (!targets.length) return fail("bad_recipient");
			audience = both ? `both:${crypto.randomUUID().slice(0, 8)}` : null;
		}

		const waiting = this.sql.exec("SELECT COUNT(*) AS n FROM messages WHERE sender = ? AND state = 'held'", OPERATOR).one().n;
		if (waiting + targets.length > OPERATOR_BACKLOG_MAX) return fail("backlog");
		for (const recipient of targets) {
			const row = this.insert(OPERATOR, recipient, text, { released: true, audience, replyTo, verdict });
			this.send(ws, { type: "message", message: this.wire(row) });
			this.flush(recipient);
		}
		// The ask now shows as answered.
		if (asked) this.send(ws, { type: "update", message: this.wire(this.row(asked)) });
	}
}

// --------------------------------------------------------------- helpers ----

function tagFor(client, mode) {
	return mode === CONSOLE ? CONSOLE : `${mode}:${client}`;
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

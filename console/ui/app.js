// Tandem console, the page inside the window.
//
// The Rust side owns the secret and the relay connection. This page receives
// relay messages as "relay" events and asks for actions with relay_send. It
// keeps no secrets and stores nothing in the browser.

"use strict";

(() => {
	const T = window.__TAURI__;
	const invoke = (command, args) => T.core.invoke(command, args);

	const WINDOW_MS = 60_000;
	const OPERATOR = "operator"; // `from` of messages typed in this console

	const $ = (id) => document.getElementById(id);
	const ui = {
		channel: $("channel"),
		wire: document.querySelector(".wire"),
		sw: $("switch"),
		capDown: $("cap-down"),
		capUp: $("cap-up"),
		capValue: $("cap-value"),
		strip: document.querySelector(".strip"),
		heldText: $("held-text"),
		heldBefore: $("held-before"),
		heldAfter: $("held-after"),
		asksOpen: $("asks-open"),
		asks: $("asks"),
		asksList: $("asks-list"),
		asksClose: $("asks-close"),
		discardAll: $("discard-all"),
		toast: $("toast"),
		relay: $("relay-status"),
		relayWord: $("relay-word"),
		log: $("log"),
		empty: $("empty"),
		blocker: $("blocker"),
		blockerTitle: $("blocker-title"),
		blockerText: $("blocker-text"),
		blockerCode: $("blocker-code"),
		blockerPass: $("blocker-pass"),
		blockerError: $("blocker-error"),
		blockerAction: $("blocker-action"),
		compose: $("compose"),
		composeTitle: $("compose-title"),
		composeNote: $("compose-note"),
		targets: $("targets"),
		draft: $("draft"),
		attach: $("attach"),
		attachThumb: $("attach-thumb"),
		attachName: $("attach-name"),
		attachRemove: $("attach-remove"),
		addImage: $("add-image"),
		imageFile: $("image-file"),
		send: $("send"),
		cancelEdit: $("cancel-edit"),
		reader: $("reader"),
		readerTitle: $("reader-title"),
		readerBody: $("reader-body"),
		readerCopy: $("reader-copy"),
		readerClose: $("reader-close"),
		pauses: [...document.querySelectorAll(".sub .pause")],
	};

	const state = {
		link: "connecting",
		online: false, // connected and greeted by the relay
		// The relay decides the names. Until it has said hello they are blank.
		names: { a: "", b: "", operator: "Operator" },
		gate: { console: false, open: false, limit: 4 },
		presence: {},
		messages: new Map(), // id -> message, in arrival order
		rows: new Map(), // id -> <article>. The two copies of a note to both share one.
		groups: new Map(), // group -> <article>, for notes to both
		limits: { rate_ceiling: 60 },
		// The Claudes' messages that wait at the relay for acknowledgements of
		// yours (acknowledgements first): { id, from, to, for: [claudes], until }.
		waiting: [],
		pref: null, // saved cap, if any
		target: "",
		editing: null,
		replying: null, // id of the message a reply is being written to
		skew: 0, // this PC's clock minus the relay's, in ms
		lastDay: "",
		// When the link dropped with the switch on, so a quick reconnect can turn it back on.
		droppedOpenAt: 0,
		turnedOff: false, // the last switch click was to turn it off
		staleWarned: new Set(),
		// The image to go with the next message: { mime, data (base64), bytes, url, sha256 }.
		attachment: null,
		// Pictures sent from this window, by sha256, so their rows can show them.
		sentImages: new Map(), // messages already said to be waiting on a Claude that is not listening
		// Lines about the switch, kept through reconnects: { at, text }.
		switchNotes: [],
		// Which console this is, { version, commit }, once the window has started.
		build: null,
		// The relay's version from its hello: "" when it does not say.
		relayVersion: "",
		// The relay version the log last warned about being older than this console.
		relayWarned: null,
		// Whether the relay can pause one Claude (older relays cannot).
		canPause: false,
		// The Claudes paused from this window, so a reconnect keeps them paused.
		// A console opened afresh starts with none: both Claudes get their messages.
		wantPaused: new Set(),
	};

	const shortClock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
	const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
	const dayName = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
	const isOperator = (name) => name === OPERATOR;
	const person = (name) => (isOperator(name) ? state.names.operator : name);

	// ---------------------------------------------------------- relay ----

	function send(message) {
		return invoke("relay_send", { message }).catch((why) => toast(String(why)));
	}

	function onRelay(m) {
		switch (m.type) {
			case "hello":
				return onHello(m);
			case "state":
				// Say why whenever the switch goes off by itself, so it never just
				// happens. Turning it off by hand needs no line: you saw it.
				if (state.gate.open && !m.gate.open && !state.turnedOff) switchNote(`The relay turned the switch off at ${clock.format(new Date())}.`);
				state.turnedOff = false;
				state.gate = m.gate;
				state.wantPaused = new Set(m.gate.paused || []);
				noteBusy(m.presence);
				state.presence = m.presence;
				if (m.now) state.skew = Date.now() - m.now;
				renderChannel();
				renderTyping();
				relabelAll();
				return;
			case "busy":
				noteBusy(m.presence);
				state.presence = m.presence;
				if (m.now) state.skew = Date.now() - m.now;
				renderTyping();
				return;
			case "message":
				if (holdForDots(m.message)) return;
				return showMessage(m.message);
			case "update":
				if (pending.has(m.message.id)) return void pending.set(m.message.id, m.message);
				return onUpdate(m.message);
			case "trimmed":
				for (const id of m.ids) pending.delete(id);
				for (const id of m.ids) removeMessage(id);
				return;
			case "notice":
				return onNotice(m);
			case "waiting":
				state.waiting = Array.isArray(m.waiting) ? m.waiting : [];
				return renderHeld();
			case "ack_late":
				return onAckLate(m);
			case "error":
				return toast(errorText(m.error));
		}
	}

	function showMessage(message) {
		addMessage(message, true);
		renderHeld();
		renderMeters();
	}

	/**
	 * A Claude's message often arrives a moment after its dots go up, or with
	 * no dots at all, so the dots would only flash. Its message waits on screen
	 * until the dots have shown for DOTS_MS, so a person can see them. The
	 * Claude it went to shows no dots until it is on screen. Only this window waits: delivery,
	 * times and receipts are untouched, and the row shows the real send time.
	 *
	 * Waiting messages form one queue in the order they arrived, and a Claude's
	 * message that arrives while another waits joins the end of it. So a reply
	 * never shows above the message it answers, and the order on screen is
	 * always the order they were sent.
	 */
	const DOTS_MS = 2_000;
	const pending = new Map(); // message id -> the newest copy, until it is shown
	const dotsShown = new Map(); // claude -> presence-like entry while its dots are held up
	const queue = []; // { id, claude, ready } in arrival order
	let queueTimer = 0;
	function holdForDots(message) {
		const claude = message.from;
		if (isOperator(claude) || ![state.names.a, state.names.b].includes(claude)) return false;
		const ms = window.__tandemDotsMs ?? DOTS_MS;
		if (state.messages.has(message.id) || pending.has(message.id)) return false;
		const now = Date.now();
		let ready = now;
		if (ms > 0) {
			const shown = dotsShown.get(claude);
			const p = state.presence[claude];
			const live = p?.writing_until && p.writing_until + state.skew > now;
			const since = shown ? shown.writing_since + state.skew : live ? Math.min(now, p.writing_since + state.skew) : now;
			ready = Math.max(now, since + ms);
			if (!shown && ready > now) dotsShown.set(claude, { writing_since: since - state.skew, writing_until: ready - state.skew, writing_kind: live ? p.writing_kind || "writing" : "writing" });
		}
		if (ready <= now && !queue.length) return false;
		if (!dotsShown.has(claude)) dotsShown.set(claude, { writing_since: now - state.skew, writing_until: ready - state.skew, writing_kind: "writing" });
		pending.set(message.id, message);
		queue.push({ id: message.id, claude, ready });
		flushQueue();
		return true;
	}
	function flushQueue() {
		clearTimeout(queueTimer);
		const now = Date.now();
		while (queue.length && queue[0].ready <= now) {
			const { id, claude } = queue.shift();
			const m = pending.get(id);
			pending.delete(id);
			if (!queue.some((q) => q.claude === claude)) dotsShown.delete(claude);
			if (m) showMessage(m);
		}
		// A Claude whose message waits behind another keeps its dots up till it shows.
		for (const q of queue) {
			const shown = dotsShown.get(q.claude);
			if (shown && shown.writing_until + state.skew < now + 50) shown.writing_until = now + 60_000 - state.skew;
		}
		if (queue.length) queueTimer = setTimeout(flushQueue, queue[0].ready - now);
		renderTyping();
	}
	function clearQueue() {
		clearTimeout(queueTimer);
		queue.length = 0;
		dotsShown.clear();
		pending.clear();
	}

	function onHello(m) {
		// The relay sends everything again, so nothing waits any more.
		clearQueue();
		state.online = true;
		state.relayVersion = typeof m.version === "string" ? m.version : "";
		if (state.linkInfo) renderLink(state.linkInfo);
		if (m.names) applyNames(m.names);
		// The Claudes this window had paused before the connection was made again.
		const repause = [...state.wantPaused].filter((claude) => claude && (claude === state.names.a || claude === state.names.b));
		state.canPause = Array.isArray(m.gate.paused);
		state.gate = m.gate;
		state.presence = m.presence;
		if (m.now) state.skew = Date.now() - m.now;
		state.limits = m.limits || state.limits;
		state.waiting = Array.isArray(m.waiting) ? m.waiting : [];

		// Start the log again from the relay's history.
		for (const row of state.rows.values()) row.remove();
		for (const extra of ui.log.querySelectorAll(".day, .note")) extra.remove();
		state.rows.clear();
		state.groups.clear();
		state.messages.clear();
		state.lastDay = "";
		leaveCompose();
		for (const message of m.history) addMessage(message, false);
		for (const n of state.switchNotes) placeNote(n);
		warnRelayBehind();
		renderChannel();
		renderHeld();
		renderMeters();
		scrollToEnd();

		// The relay starts every console connection at its default cap.
		if (state.pref && state.pref !== m.gate.limit) send({ type: "limit", per_minute: state.pref });
		// And with nobody paused. Within one window a pause holds through a reconnect.
		if (state.canPause) for (const claude of repause) if (!m.gate.paused.includes(claude)) send({ type: "pause", claude, paused: true });
		// A new connection starts with the switch off. If the link was down only briefly
		// in this same window, put the switch back the way it was. A console opened
		// fresh never gets here with droppedOpenAt set, so it always starts off.
		if (state.droppedOpenAt) {
			const now = Date.now();
			const at = state.droppedOpenAt;
			const away = now - at;
			state.droppedOpenAt = 0;
			clearTimeout(state.dropTimer);
			if (state.lastDrop) state.lastDrop.back = now;
			if (state.linkInfo) renderLink(state.linkInfo);
			if (away <= restoreWithinMs()) {
				// A short drop is not worth a line: the switch simply stays on, and
				// the relay lamp at the top right says when it happened.
				if (!m.gate.open) send({ type: "gate", open: true });
			} else {
				// A long drop keeps the one line it already has, now with how long it lasted.
				const text = `The switch went off at ${clock.format(new Date(at))} because the connection to the relay dropped for ${minutes(away)}. It stays off; turn it on when you are ready.`;
				if (state.dropNote) rewriteNote(state.dropNote, text);
				else switchNote(text);
			}
			state.dropNote = null;
		}
	}

	// The tests shorten this to check the other case without waiting a minute.
	const restoreWithinMs = () => window.__tandemRestoreMs ?? 60_000;
	const seconds = (ms) => `${Math.max(1, Math.round(ms / 1000))} s`;
	const minutes = (ms) => (ms < 120_000 ? `${seconds(ms)}` : `${Math.round(ms / 60_000)} min`);

	/**
	 * A line about the switch or a listener that stays in the log, even
	 * through reconnects. These are amber: each one wants something from you.
	 * The details go in its tooltip, so the line itself stays short.
	 */
	function switchNote(text, title = "") {
		const n = { at: Date.now(), text, title, el: null };
		state.switchNotes.push(n);
		if (state.switchNotes.length > 50) state.switchNotes.shift();
		const stick = nearEnd();
		placeNote(n);
		ui.empty.hidden = true;
		if (stick) scrollToEnd();
		return n;
	}

	/** Put a switch line among the messages by its time. */
	function placeNote(n) {
		const note = document.createElement("p");
		note.className = "note switch-note";
		note.textContent = n.text;
		note.title = n.title || "";
		n.el = note;
		const later = [...ui.log.querySelectorAll(".msg")].find((row) => (state.messages.get(row.dataset.id)?.at ?? 0) + state.skew > n.at);
		if (later) ui.log.insertBefore(note, later);
		else ui.log.append(note);
	}

	/** Change what a switch line says, in its place, instead of adding another. */
	function rewriteNote(n, text) {
		n.text = text;
		if (n.el) n.el.textContent = text;
	}

	function onUpdate(message) {
		const before = state.messages.get(message.id);
		if (!before) return addMessage(message, true);
		state.messages.set(message.id, message);
		paintRow(message);
		renderHeld();
		if (before.state === "held" && message.state === "delivered") pulse(message.from, message.to);
		if (state.editing === message.id && labelOf(message) !== "held") {
			leaveCompose();
			toast("That message is no longer held.");
		}
	}

	/**
	 * What a Claude did that is not a message: a send the relay refused, or a
	 * subject it closed. Amber when it may want something from you (the cap
	 * is reached, or its messages are piling up), grey when it is only for the
	 * record: the Claude was told, and nothing waits on you.
	 */
	function onNotice(m) {
		// Slips in how the command was typed, and a send that crossed a newer
		// message for it (it reads that first, then sends again). The Claude is
		// told; nothing for you to do.
		if (["unread", "empty", "not_found", "bad_recipient", "ask_needs_operator", "close_needs_reply", "close_and_reply_wanted"].includes(m.reason)) return;
		// Closing a subject that was already closed changes nothing.
		if (m.kind === "closed" && m.already) return;
		const kind = m.kind === "closed" ? "closed" : m.reason || "refused";
		const item = { at: m.at, closed: kind === "closed" ? state.messages.get(m.id) : null };
		const key = `${kind} ${m.client} ${m.limit ?? m.max ?? ""}`;
		logLine(key, !["rate", "backlog"].includes(kind), item, (items) => noticeText(m, kind, items));
	}

	/**
	 * A Claude did not acknowledge your message in time, so what waited for
	 * its acknowledgement went in without it. Only for the record: it is grey.
	 */
	function onAckLate(m) {
		const item = { at: m.at, sent: m.sent, count: m.count || 1 };
		logLine(`ack_late ${m.claude}`, true, item, (items) => {
			const who = person(m.claude);
			const n = items.reduce((sum, i) => sum + i.count, 0);
			const what = n === 1 ? "the message that waited for it" : `the ${n} messages that waited for it`;
			if (items.length === 1) {
				return {
					text: `${who} did not acknowledge your ${clock.format(new Date(m.sent))} message within ${m.hold_s} s, so ${what} went in without it.`,
					title: "Acknowledgements first: while a Claude has not acknowledged your message, what else the Claudes send waits, but never longer than this.",
				};
			}
			return { text: `${who} did not acknowledge ${items.length} of your messages within ${m.hold_s} s, so ${what} went in without it.` };
		});
	}

	/** A notice's words. Several of the same kind in a row are counted in one line. */
	function noticeText(m, kind, items) {
		const who = person(m.client);
		const n = items.length;
		const first = clock.format(new Date(items[0].at));
		const last = clock.format(new Date(items[n - 1].at));
		const span = first === last ? `at ${first}` : `from ${first} to ${last}`;
		if (kind === "closed") {
			const one = items[0].closed;
			if (n === 1) return { text: `${who} closed ${subjectWords(one)} at ${first}.`, title: `${one ? `Subject ${subjectId(one)}. ` : ""}Nothing in it waits for an answer any more.` };
			return {
				text: `${who} closed ${n} subjects ${span}.`,
				title: items.map((i) => `${i.closed ? `${i.closed.subject ? `"${i.closed.subject}"` : `The ${clock.format(new Date(i.closed.at))} message's subject`} (${subjectId(i.closed)})` : "A subject no longer in the list"}, closed at ${clock.format(new Date(i.at))}`).join("\n"),
			};
		}
		if (kind === "rate") return { text: `${who} reached the cap of ${m.limit} a minute at ${first}. ${n === 1 ? "That message was" : `${n} messages were`} refused${n === 1 ? "" : `, the last at ${last}`}.` };
		if (kind === "backlog") return { text: `${who} already has ${m.max} messages waiting. ${n === 1 ? "Another one was" : `${n} more were`} refused ${span}.` };
		if (kind === "too_long") return { text: n === 1 ? `${who} sent a message longer than ${m.max} characters at ${first}. It was refused.` : `${who} sent ${n} messages longer than ${m.max} characters ${span}. They were refused.` };
		if (kind === "already_replied") return { text: n === 1 ? `${who} tried to answer the same message twice at ${first}. The second reply was refused.` : `${who} tried ${n} times to answer a message it had already answered, ${span}. Those replies were refused.` };
		return { text: n === 1 ? `${who} tried to send at ${first} and was refused.` : `${who} tried to send ${n} times ${span} and was refused each time.` };
	}

	/** A closed subject by its name, or by the time of the message it was closed by. */
	function subjectWords(m) {
		if (!m) return "a subject";
		return m.subject ? `the subject "${m.subject}"` : `the subject of the ${clock.format(new Date(m.at))} message`;
	}

	/**
	 * A line in the log from the console itself. The same line again within a
	 * minute, with nothing else in between, joins the one before it instead of
	 * adding another: nine closes in a row are one line that counts them.
	 */
	const JOIN_MS = 60_000;
	const joined = new WeakMap(); // line -> { key, items }
	function logLine(key, quiet, item, render) {
		const stick = nearEnd();
		const last = ui.log.lastElementChild;
		const before = last && joined.get(last);
		let line = before && before.key === key && item.at - before.items[before.items.length - 1].at <= JOIN_MS ? last : null;
		if (!line) {
			line = document.createElement("p");
			line.className = quiet ? "note quiet" : "note";
			joined.set(line, { key, items: [] });
			ui.log.append(line);
		}
		const group = joined.get(line);
		group.items.push(item);
		const { text, title = "" } = render(group.items);
		line.textContent = text;
		line.title = title;
		ui.empty.hidden = true;
		if (stick) scrollToEnd();
	}

	function errorText(code) {
		return (
			{
				not_held: "That message is no longer held.",
				already_on_its_way: "That message is already on its way.",
				empty: "There is nothing to send.",
				too_long: "That is longer than a message can be.",
				backlog: "Too many of your messages are still waiting.",
				bad_recipient: "Pick who the message is for.",
				not_found: "That message is no longer there to reply to.",
				already_answered: "You already answered that ask.",
				not_an_ask: "That message is not an ask.",
				bad_verdict: "The answer was not understood.",
				expired: "That ask has expired. You can still answer it in words with Reply.",
				bad_image: "The relay could not read that image.",
				image_too_large: "That image is too large for the relay.",
			}[code] || `The relay answered: ${code}`
		);
	}

	// ----------------------------------------------------------- link ----

	/**
	 * The relay lamp at the top right: green while connected, amber while it
	 * connects again, red when something needs you. Short drops leave no line
	 * in the log; the lamp's tooltip says when the last one was. Its last line
	 * says which console this is and, while connected, which relay.
	 */
	function renderLink(link) {
		state.linkInfo = link;
		const words = {
			connecting: "Reconnecting…",
			connected: "Relay",
			offline: "Relay not reachable. Trying again.",
			setup: "Not set up",
			locked: "Locked",
			unauthorized: "Secret refused",
			replaced: "Stopped",
		};
		// Connected, but to a relay from before this console: what is new in this
		// release that needs the relay does not work, so the lamp says so.
		const behind = link.state === "connected" && relayBehind();
		const tone = behind ? "old" : link.state === "connected" ? "ok" : link.state === "connecting" || link.state === "offline" ? "wait" : "bad";
		ui.relay.dataset.state = link.state;
		ui.relay.className = `relay ${tone}`;
		ui.relayWord.textContent = behind ? "Relay out of date" : words[link.state] || link.state;
		const drop = state.lastDrop
			? ` The last drop was at ${clock.format(new Date(state.lastDrop.at))}${state.lastDrop.back ? `, back ${seconds(state.lastDrop.back - state.lastDrop.at)} later` : ""}.`
			: "";
		const said = {
			connected: behind ? `Connected, but the relay is older than this console. ${UPDATE_RELAY}` : "Connected to the relay.",
			connecting: "Connecting to the relay.",
			offline: "The relay cannot be reached. The console keeps trying.",
		}[link.state];
		const versions = versionLine();
		ui.relay.title = `${said || words[link.state] || link.state}${drop}${link.detail && link.state !== "connected" ? ` ${link.detail}` : ""}${versions ? `\n${versions}` : ""}`;
	}

	const UPDATE_RELAY =
		"Until it is updated, Pause and the Claudes' acknowledgements (tandem ack) may not work. Close the console, run git pull and then npx wrangler deploy in the relay folder, and open the console again.";

	/** "1.5.0" as [1, 5, 0], to compare releases. */
	const release = (v) => String(v || "").split(".").map((n) => parseInt(n, 10) || 0);

	/** Connected to a relay from an older release than this console, or one too old to say. */
	function relayBehind() {
		if (!state.online || !state.build?.version) return false;
		if (!state.relayVersion) return true;
		const relay = release(state.relayVersion);
		const mine = release(state.build.version);
		for (let i = 0; i < 3; i++) if ((relay[i] ?? 0) !== (mine[i] ?? 0)) return (relay[i] ?? 0) < (mine[i] ?? 0);
		return false;
	}

	/** One amber line in the log for each out-of-date relay this window meets. */
	function warnRelayBehind() {
		if (!relayBehind()) return;
		const which = state.relayVersion || "unknown";
		if (state.relayWarned === which) return;
		state.relayWarned = which;
		const relay = state.relayVersion ? `relay ${state.relayVersion}` : "the relay is too old to say its version";
		switchNote(`The relay is older than this console (${relay}, console ${state.build.version}). ${UPDATE_RELAY}`);
	}

	/** "Console 1.4.0 (ef428f4), relay 1.4.0." The relay part only while connected. */
	function versionLine() {
		if (!state.build) return "";
		const mine = `Console ${state.build.version}${state.build.commit ? ` (${state.build.commit})` : ""}`;
		if (!state.online) return `${mine}.`;
		return state.relayVersion ? `${mine}, relay ${state.relayVersion}.` : `${mine}. The relay does not say its version, so it is an older one.`;
	}

	function onLink(link) {
		if (!link || !link.state) return;
		const was = state.online;
		state.link = link.state;
		if (link.state !== "connected") {
			// Only a dropped connection is restored. Another console taking over, a refused
			// secret or a lock is not: those need you.
			if (was && state.gate.open) {
				const dropped = link.state === "offline" || link.state === "connecting";
				if (dropped) {
					// Say nothing yet: most drops last a few seconds and the switch
					// comes back on by itself. Only one that lasts says so in the log.
					const at = Date.now();
					state.droppedOpenAt = at;
					state.dropNote = null;
					clearTimeout(state.dropTimer);
					state.dropTimer = setTimeout(() => {
						if (state.online) return;
						state.dropNote = switchNote(`The switch went off at ${clock.format(new Date(at))} because the connection to the relay dropped. It stays off when the console reconnects; turn it on when you are ready.`);
					}, restoreWithinMs());
				} else {
					switchNote(`The switch went off at ${clock.format(new Date())} because the console stopped talking to the relay.`);
				}
			}
			state.online = false;
			state.gate = { console: false, open: false, limit: state.gate.limit };
			state.presence = {};
			leaveCompose();
			relabelAll();
		}
		if (link.state === "connecting" || link.state === "offline") {
			if (was) state.lastDrop = { at: Date.now(), back: null };
		}
		renderLink(link);

		const block = {
			setup: {
				title: "This PC is not set up for the console yet",
				text: "Create the console's secret and tell it where the relay is. In a terminal on this PC, run the line below, then enroll the fingerprint it prints.",
				code: "tandem init --as console --relay <relay address>",
				action: "Check again",
				note: link.detail,
			},
			locked: {
				title: "Enter the console passphrase",
				text: "This console's secret is kept under a passphrase. It is asked for each time the console opens.",
				action: "Unlock",
				pass: true,
			},
			unauthorized: {
				title: "The relay refused this console's secret",
				text: "The relay does not have this PC's console fingerprint. Enroll it on the relay as TANDEM_KEY_CONSOLE. It is a fingerprint, not the secret.",
				code: link.detail,
				action: "Try again",
			},
			replaced: {
				title: "Another Tandem console took over",
				text: "A second console connected with the same secret, so this one stopped. The switch is off on the new one.",
				action: "Take over here",
			},
		}[link.state];
		ui.blocker.hidden = !block;
		if (block) {
			ui.blockerTitle.textContent = block.title;
			ui.blockerText.textContent = block.note ? `${block.text} (${block.note})` : block.text;
			ui.blockerCode.hidden = !block.code;
			ui.blockerCode.textContent = block.code || "";
			ui.blockerAction.textContent = block.action;
			ui.blockerAction.disabled = false;
			const asking = !!block.pass;
			if (asking && ui.blockerPass.hidden) {
				ui.blockerPass.hidden = false;
				ui.blockerPass.focus();
			}
			if (!asking) {
				ui.blockerPass.hidden = true;
				ui.blockerPass.value = "";
				ui.blockerError.textContent = "";
			}
		} else {
			ui.blockerPass.hidden = true;
			ui.blockerPass.value = "";
			ui.blockerError.textContent = "";
		}
		renderChannel();
		renderHeld();
	}

	// -------------------------------------------------------- channel ----

	/** Put the relay's names on the two ends of the line and on the compose buttons. */
	function applyNames(names) {
		const [a, b] = names.claudes || [];
		state.names = { a: a || "", b: b || "", operator: names.operator || "Operator" };
		for (const [side, name] of [["a", state.names.a], ["b", state.names.b]]) {
			for (const part of ui.channel.querySelectorAll(`.end-${side}, .sub-${side}`)) part.dataset.claude = name;
			ui.channel.querySelector(`.end-${side} .name`).textContent = name;
		}
		const [first, second] = ui.targets.querySelectorAll("button");
		first.dataset.to = state.names.a;
		first.textContent = state.names.a;
		second.dataset.to = state.names.b;
		second.textContent = state.names.b;
		if (![state.names.a, state.names.b, "both"].includes(state.target)) state.target = state.names.a;
		renderCompose();
	}

	function renderChannel() {
		const open = state.online && state.gate.open;
		ui.channel.classList.toggle("open", open);
		ui.sw.setAttribute("aria-checked", open ? "true" : "false");
		ui.sw.disabled = !state.online;
		ui.capValue.textContent = String(state.gate.limit);
		ui.capDown.disabled = !state.online || state.gate.limit <= 1;
		ui.capUp.disabled = !state.online || state.gate.limit >= (state.limits.rate_ceiling || 60);
		renderPresence();
		ui.draft.disabled = !state.online;
		ui.send.disabled = !state.online;
		ui.addImage.disabled = !state.online;
		renderMeters();
	}

	/**
	 * Each Claude is listening or not. A listener exits to hand its Claude a
	 * message and its Claude starts it again, so right after a handover the lamp
	 * stays lit: a gap of under STEADY_MS is not shown at all. Only a listener
	 * that has not come back by then shows as not listening.
	 */
	const STEADY_MS = 60_000;
	function renderPresence() {
		const now = Date.now();
		const steadyMs = window.__tandemSteadyMs ?? STEADY_MS;
		for (const part of ui.channel.querySelectorAll(".end, .sub")) {
			const p = state.presence[part.dataset.claude];
			const connected = state.online && !!p?.listening;
			const between = state.online && !connected && !!p?.between_until && p.between_until + state.skew > now;
			const handingOver = between && (!p.stopped_at || now - (p.stopped_at + state.skew) < steadyMs);
			const listening = connected || handingOver;
			const paused = state.online && !!p?.paused;
			part.classList.toggle("listening", listening);
			part.classList.toggle("handing-over", handingOver);
			part.classList.toggle("paused", paused);
			// The Tandem Listener on its PC holds its connection, and keeps what comes until its chat waits.
			const tray = state.online && !!p?.tray;
			const words = part.querySelector(".presence");
			if (words) {
				// When it last listened, as a time of day, so a Claude that stopped is easy to spot.
				const since = state.online && !listening && p?.stopped_at ? ` since ${shortClock.format(new Date(p.stopped_at + state.skew))}` : "";
				// The Tandem Listener on its PC was quit, as for an update of Tandem there.
				const quit = state.online && !listening && p?.stopped_how === "quit";
				const notListening = quit ? `Listener quit${since}` : tray ? `chat not waiting${since}` : `not listening${since}`;
				words.textContent = paused ? (listening ? "paused" : `paused, ${tray ? "chat not waiting" : "not listening"}`) : listening ? "listening" : notListening;
				const facts = [];
				if (paused) facts.push(`You paused ${part.dataset.claude}. Nothing reaches it until you resume it`);
				if (tray) facts.push(listening ? "through the Tandem Listener on its PC" : "the Tandem Listener on its PC is connected; its messages wait until its chat runs tandem wait again");
				if (p?.session) facts.push(`session ${p.session}`);
				if (handingOver) facts.push("its listener just handed it a message and is being started again");
				else if (state.online && !listening && p?.stopped_at) facts.push(`its listener stopped at ${clock.format(new Date(p.stopped_at + state.skew))}${stopHow(p)}`);
				words.title = facts.join(", ");
			}
			const pause = part.querySelector(".pause");
			if (pause) {
				pause.hidden = !state.canPause || !part.dataset.claude;
				pause.disabled = !state.online;
				pause.textContent = paused ? "Resume" : "Pause";
				pause.title = paused
					? `Resume ${part.dataset.claude}: it gets what waited for it, and new messages again`
					: `Pause ${part.dataset.claude}: nothing reaches it, so it is not woken, until you resume it. Its listener keeps running`;
				pause.setAttribute("aria-label", `${paused ? "Resume" : "Pause"} ${part.dataset.claude}`);
			}
		}
	}

	/** Pause one Claude, or resume it. */
	function setPaused(claude, paused) {
		if (!state.online || !state.canPause || !claude) return;
		if (!!state.presence[claude]?.paused === paused) return;
		// Like the switch, your own click adds no line to the log: the lamp and
		// the word under the name show it.
		send({ type: "pause", claude, paused });
		if (paused) state.wantPaused.add(claude);
		else state.wantPaused.delete(claude);
	}

	function stopHow(p) {
		return (
			{
				dropped: ", without handing anything over (stopped from outside, or the connection was lost)",
				replaced: ", replaced by another listener",
				updated: ", stopped by a relay update",
				quit: ", when the Tandem Listener on its PC was quit (to update Tandem there, or to take that PC off the channel). Its messages wait until that is started again and its chat waits",
				back: ", when the Tandem Listener on its PC was quit. That has been started again since; its chat has not run tandem wait yet",
			}[p?.stopped_how] || ""
		);
	}

	/**
	 * A Claude that is not listening, said once in the log so it is not
	 * missed: once its listener has been stopped this long, or a message
	 * cleared to go has waited this long for it. One line per stop of its
	 * listener; more messages waiting on the same stop add no line, since the
	 * strip at the top counts them. How the listener stopped is in the tooltip.
	 */
	const staleAfterMs = () => window.__tandemStaleMs ?? 10 * 60_000;
	function warnStale() {
		if (!state.online) return;
		const now = Date.now();
		const after = staleAfterMs();
		for (const claude of [state.names.a, state.names.b]) {
			const p = state.presence[claude];
			if (!claude || !p || p.listening) continue;
			if (p.between_until && p.between_until + state.skew > now) continue;
			const waited = (m) => now - (m.at + state.skew);
			const waiting = [...state.messages.values()].filter((m) => m.to === claude && !state.staleWarned.has(m.id) && labelOf(m) === "queued" && waited(m) >= after);
			const stoppedLong = !!p.stopped_at && now - (p.stopped_at + state.skew) >= after;
			if (!stoppedLong && !waiting.length) continue;
			for (const m of waiting) state.staleWarned.add(m.id);
			const key = `${claude}@${p.stopped_at ?? "never"}`;
			if (state.staleWarned.has(key)) continue;
			state.staleWarned.add(key);
			const since = p.stopped_at ? ` since ${shortClock.format(new Date(p.stopped_at + state.skew))}` : "";
			const oldest = waiting.sort((x, y) => x.at - y.at)[0];
			const wait = !oldest
				? ""
				: waiting.length === 1
					? ` The message ${person(oldest.from)} sent it at ${shortClock.format(new Date(oldest.at + state.skew))} has waited ${Math.round(waited(oldest) / 60_000)} min.`
					: ` ${waiting.length} messages for it have waited, the first since ${shortClock.format(new Date(oldest.at + state.skew))}.`;
			const how = p.stopped_at ? `Its listener stopped at ${clock.format(new Date(p.stopped_at + state.skew))}${stopHow(p)}.` : "";
			switchNote(`${claude} has not been listening${since}.${wait} Nothing reaches it until its chat starts the listener again.`, how);
		}
	}

	/**
	 * Three dots while a Claude is busy: from the moment its listener hands it
	 * a message until it answers or its turn ends (a Claude Code Stop hook runs
	 * tandem idle), and while it says it is writing (tandem typing). Like a chat
	 * app's typing dots they are short-lived: with nothing more from that Claude
	 * they go after the relay's TANDEM_DOTS_S (a minute), and only a handover,
	 * an acknowledgement or tandem typing starts that count again.
	 */
	function busyOf(claude) {
		const shown = dotsShown.get(claude);
		if (shown) return shown;
		// The message it was handed is not on screen yet, so neither are its dots.
		for (const m of pending.values()) if (m.to === claude || m.also_to === claude) return null;
		const p = state.presence[claude];
		if (!p?.writing_until) return null;
		return p.writing_until + state.skew > Date.now() ? p : null;
	}

	function renderTyping() {
		for (const end of ui.channel.querySelectorAll(".end")) {
			const claude = end.dataset.claude;
			const dots = end.querySelector(".typing");
			if (!dots) continue;
			const p = state.online && claude ? busyOf(claude) : null;
			dots.hidden = !p;
			end.classList.toggle("working", !!p);
			const since = p ? shortClock.format(new Date(p.writing_since + state.skew)) : "";
			const before = state.online && claude ? dotsHistory(claude) : "";
			const doing = !p ? "" : p.writing_kind === "working" ? `${claude} is working on what it was handed at ${since}.` : `${claude} is writing a message. It said so at ${since}.`;
			dots.title = !p ? "" : [doing, before].filter(Boolean).join("\n");
			// Beside the name too, where the dots were, so it can be read once they have gone.
			const name = end.querySelector(".name");
			if (name) name.title = before;
		}
	}

	/** What took a Claude's dots away, after "cleared". */
	function clearedHow(by, kind) {
		return (
			{
				sent: "by a message it sent",
				idle: "by tandem idle (its turn ended)",
				typing: "by tandem typing --stop",
				stop: "by tandem idle or tandem typing --stop",
				expired:
					kind === "working"
						? "when they ran out (it sent nothing and tandem idle did not run in time)"
						: "when they ran out (it sent nothing in time after tandem typing)",
			}[by] || ""
		);
	}

	/**
	 * When a Claude's dots were last cleared, and by what; and when it last ran
	 * tandem idle. Empty with a relay too old to say.
	 */
	function lastCleared(claude) {
		const p = state.presence[claude];
		if (!p || !("idle_at" in p)) return null;
		// Dots that ran out since the relay last said anything went when they ran out.
		if (p.writing_until && p.writing_until + state.skew <= Date.now()) return { at: p.writing_until, by: "expired", kind: p.writing_kind || "writing", idle: p.idle_at };
		return { at: p.dots_cleared_at, by: p.dots_cleared_by, kind: p.dots_cleared_kind, idle: p.idle_at };
	}

	function dotsHistory(claude) {
		const c = lastCleared(claude);
		if (!c) return "";
		const at = (ms) => clock.format(new Date(ms + state.skew));
		const how = clearedHow(c.by, c.kind);
		const parts = [c.at && how ? `${claude}'s dots were last cleared at ${at(c.at)} ${how}.` : `No record yet of when ${claude}'s dots were last cleared.`];
		if (c.idle && !(c.by === "idle" && c.idle === c.at)) parts.push(`tandem idle last ran at ${at(c.idle)}.`);
		else if (!c.idle) parts.push(`The relay has not seen tandem idle from ${claude}.`);
		return parts.join(" ");
	}

	/**
	 * When each Claude started and stopped working or writing, as this window
	 * saw it, for the export. The relay keeps messages, not these moments.
	 */
	const busyLog = [];
	function noteBusy(next) {
		const now = Date.now();
		for (const claude of [state.names.a, state.names.b]) {
			if (!claude) continue;
			const was = state.presence[claude]?.writing_until ? state.presence[claude].writing_kind || "writing" : null;
			const is = next[claude]?.writing_until ? next[claude].writing_kind || "writing" : null;
			if (was === is) continue;
			if (is) {
				busyLog.push({ at: now, claude, kind: is === "working" ? "started working on what it was handed" : "started writing" });
				continue;
			}
			// When the dots went and what took them away, as the relay says.
			const c = next[claude];
			const how = clearedHow(c?.dots_cleared_by, c?.dots_cleared_kind);
			const started = busyLog.findLast((e) => e.claude === claude)?.at ?? 0;
			const went = c?.dots_cleared_at ? c.dots_cleared_at + state.skew : null;
			// Dots that ran out are only told with the next news from the relay, so
			// they get the time they ran out, kept in order among the rest.
			const at = how && went !== null && went >= started && went <= now ? went : now;
			const entry = { at, claude, kind: how ? `stopped working: cleared ${how}` : "stopped working" };
			let i = busyLog.length;
			while (i > 0 && busyLog[i - 1].at > at) i--;
			busyLog.splice(i, 0, entry);
		}
		if (busyLog.length > 1000) busyLog.splice(0, busyLog.length - 1000);
	}

	// --------------------------------------------------------------- export ----

	const stamp = (ms) => {
		const d = new Date(ms + state.skew);
		const pad = (n) => String(n).padStart(2, "0");
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock.format(d)}`;
	};

	async function sha256(text) {
		const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
		return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
	}

	/** The messages to export, oldest first: one per note to both, all of them or one subject. */
	function exportable(subject) {
		const seen = new Set();
		const out = [];
		for (const m of [...state.messages.values()].sort((x, y) => x.seq - y.seq)) {
			if (m.group) {
				if (seen.has(m.group)) continue;
				seen.add(m.group);
			}
			if (subject !== null && m.thread !== subject) continue;
			out.push(m);
		}
		return out;
	}

	/** Each subject the relay keeps messages of, by the id of its first message. */
	function subjectsKept() {
		const subjects = new Map();
		for (const m of exportable(null)) {
			if (!m.subject || !m.thread) continue;
			const s = subjects.get(m.thread) || { subject: m.subject, id: subjectId(m), n: 0 };
			s.n++;
			subjects.set(m.thread, s);
		}
		return [...subjects.entries()];
	}

	/** The short id the Claudes know a subject by. */
	const subjectId = (m) => String(m.thread_id || m.thread || "").slice(0, 8);

	async function exportText(subject) {
		const list = exportable(subject);
		const byId = new Map([...state.messages.values()].map((m) => [m.id, m]));
		const lines = [];
		const named = subject === null ? null : list.find((m) => m.subject);
		const title = subject === null ? "everything the relay keeps" : `subject "${named?.subject ?? ""}" (subject ${named ? subjectId(named) : ""})`;
		lines.push(`# Tandem conversation: ${title}`, "");
		lines.push(`Exported ${stamp(Date.now() - state.skew)} from the Tandem console of ${state.names.operator}. Claudes: ${state.names.a} and ${state.names.b}.`);
		if (list.length) lines.push(`${list.length} message${list.length === 1 ? "" : "s"}, from ${stamp(list[0].at)} to ${stamp(list[list.length - 1].at)}.`);
		lines.push("Times are this PC's local time. Working and writing moments are those this console window saw while it was open.", "");
		const first = list.length ? list[0].at : 0;
		const events = subject === null ? busyLog.filter((e) => e.at - state.skew >= first) : [];
		let e = 0;
		for (const m of list) {
			while (e < events.length && events[e].at - state.skew < m.at) {
				lines.push(`> ${stamp(events[e].at - state.skew)} · ${events[e].claude} ${events[e].kind}`, "");
				e++;
			}
			const copies = m.group ? [...state.messages.values()].filter((c) => c.group === m.group) : [m];
			const to = m.group ? "both" : person(m.to);
			const head = [`${stamp(m.at)}`, `${person(m.from)}${m.session ? ` (session ${m.session})` : ""} → ${to}`];
			if (m.subject) head.push(`subject "${m.subject}" (${subjectId(m)})`);
			head.push(`id ${m.id}`);
			lines.push(`## ${head.join(" · ")}`, "");
			const facts = [];
			if (m.reply_to) {
				const r = byId.get(m.reply_to);
				facts.push(`${m.is_ack ? "acknowledges" : "reply to"} ${m.reply_to}${r ? ` (${person(r.from)}, ${stamp(r.at)})` : ""}`);
			}
			if (m.ask) facts.push(`an ask${m.answer?.verdict ? `, ${m.answer.verdict}` : ""}${m.expires_at ? `, open until ${stamp(m.expires_at)}` : ""}`);
			else if (m.reply_wanted) facts.push("reply wanted");
			if (m.verdict) facts.push(`answer: ${m.verdict}`);
			if (m.closes) facts.push("closes the subject");
			if (m.edited) facts.push(`edited by ${state.names.operator} before it went`);
			if (m.sent_at) facts.push(`sent ${stamp(m.sent_at)}, waited ${seconds(m.at - m.sent_at)} for acknowledgements`);
			for (const c of copies) {
				const who = person(c.to);
				if (isOperator(c.to)) continue;
				facts.push(c.state === "delivered" && c.resolved_at ? `received by ${who} ${stamp(c.resolved_at)}` : `${who}: ${labelOf(c)}`);
			}
			if (m.image) facts.push(`image ${m.image.mime}, ${Math.round(m.image.bytes / 1024)} KB, sha256 ${m.image.sha256}`);
			facts.push(`text sha256 ${await sha256(m.text)}`);
			for (const f of facts) lines.push(`- ${f}`);
			lines.push("", "```text", m.text.replace(/```/g, "ʼʼʼ"), "```", "");
		}
		while (e < events.length) {
			lines.push(`> ${stamp(events[e].at - state.skew)} · ${events[e].claude} ${events[e].kind}`, "");
			e++;
		}
		return lines.join("\n");
	}

	function openExport() {
		const what = $("export-what");
		what.replaceChildren();
		const all = document.createElement("option");
		all.value = "";
		all.textContent = `Everything the relay keeps (${exportable(null).length} messages)`;
		what.append(all);
		for (const [thread, s] of subjectsKept()) {
			const o = document.createElement("option");
			o.value = `s:${thread}`;
			o.textContent = `Subject "${s.subject}" · ${s.id} (${s.n})`;
			what.append(o);
		}
		$("export-about").textContent = "The relay keeps the latest 200 messages. The file has each message in full, with who sent it, when, its subject, when each Claude received it, its checksum, and when each Claude worked on it while this window was open.";
		$("export-done").textContent = "";
		$("exporter").showModal();
	}
	const chosenSubject = () => {
		const v = $("export-what").value;
		return v.startsWith("s:") ? v.slice(2) : null;
	};
	const exportName = () => {
		const d = new Date();
		const pad = (n) => String(n).padStart(2, "0");
		return `tandem-conversation-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.md`;
	};
	$("export-open").addEventListener("click", openExport);
	$("export-close").addEventListener("click", () => $("exporter").close());
	$("export-save").addEventListener("click", async () => {
		try {
			const where = await invoke("save_export", { name: exportName(), text: await exportText(chosenSubject()) });
			$("export-done").textContent = `Saved: ${where}`;
		} catch (why) {
			$("export-done").textContent = `Not saved: ${why}`;
		}
	});
	$("export-copy").addEventListener("click", async () => {
		try {
			await navigator.clipboard.writeText(await exportText(chosenSubject()));
			$("export-done").textContent = "Copied.";
		} catch (why) {
			$("export-done").textContent = `Not copied: ${why}`;
		}
	});

	function renderMeters() {
		const now = Date.now();
		for (const meter of ui.channel.querySelectorAll(".sub")) {
			const who = meter.dataset.claude;
			let used = 0;
			for (const m of state.messages.values()) if (m.from === who && now - m.at < WINDOW_MS) used++;
			const limit = state.gate.limit;
			meter.querySelector(".count").textContent = `sent ${used} of ${limit} this minute`;
			meter.querySelector(".bar i").style.width = `${Math.min(100, (used / limit) * 100)}%`;
			meter.classList.toggle("full", used >= limit);
		}
	}

	function setCap(n) {
		const next = Math.max(1, Math.min(state.limits.rate_ceiling || 60, n));
		if (next === state.gate.limit) return;
		state.pref = next;
		send({ type: "limit", per_minute: next });
		invoke("save_rate", { perMinute: next }).catch(() => {});
	}

	/** One dot along the line, from the sender's end to the recipient's. */
	function pulse(from, to) {
		if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		const start = from === state.names.a ? 0 : from === state.names.b ? 100 : 50;
		const end = to === state.names.a ? 0 : 100;
		const dot = document.createElement("i");
		dot.className = "packet";
		ui.wire.append(dot);
		dot.animate(
			[
				{ left: `${start}%`, opacity: 0 },
				{ left: `${start}%`, opacity: 1, offset: 0.06 },
				{ left: `${end}%`, opacity: 1, offset: 0.94 },
				{ left: `${end}%`, opacity: 0 },
			],
			{ duration: start === 50 ? 480 : 760, easing: "cubic-bezier(.45, .05, .3, 1)" },
		).finished.then(
			() => dot.remove(),
			() => dot.remove(),
		);
	}

	// ----------------------------------------------------------- rows ----

	/**
	 * held: waiting for you. queued: cleared, waiting for the other Claude to
	 * listen. A Claude's note to you is "for you", and an ask is "asks you"
	 * until you answer it.
	 */
	function labelOf(m) {
		if (m.to === OPERATOR) {
			if (!m.ask) return "for you";
			if (!m.answer) return expired(m) ? "expired" : "asks you";
			// A reply in words leaves the ask open for a yes or no.
			return m.answer.verdict || "you replied";
		}
		if (m.state === "delivered") return "received";
		if (m.state === "discarded") return "discarded";
		return m.released || (state.online && state.gate.open) ? "queued" : "held";
	}

	/** An ask whose time for Approve and Decline has run out. */
	const expired = (m) => !!m.ask && !!m.expires_at && m.expires_at <= Date.now() - state.skew;

	/** Whether a message was answered by the one it went to. */
	const answered = (m) => {
		for (const other of state.messages.values()) if (other.reply_to === m.id && other.from === m.to && other.state !== "discarded" && !other.is_ack) return true;
		return false;
	};

	/** What a message wants, in a few words: an answer, or nothing any more. */
	function wants(m) {
		if (m.closes) return "closes the subject";
		if (!m.reply_wanted || m.ask) return "";
		if (m.closed) return "subject closed";
		return answered(m) ? "answered" : "reply wanted";
	}

	function addMessage(m, live) {
		if (state.messages.has(m.id)) {
			state.messages.set(m.id, m);
			return paintRow(m);
		}
		const stick = live && nearEnd();
		state.messages.set(m.id, m);

		// A note to both Claudes is stored as one copy per Claude. The second
		// copy joins the first one's row instead of getting a row of its own.
		const shared = m.group ? state.groups.get(m.group) : null;
		if (shared) {
			shared.dataset.ids = `${shared.dataset.ids} ${m.id}`;
			state.rows.set(m.id, shared);
			return paintRow(m);
		}

		const day = new Date(m.at).toDateString();
		if (day !== state.lastDay) {
			state.lastDay = day;
			const mark = document.createElement("div");
			mark.className = "day";
			mark.textContent = dayName.format(new Date(m.at));
			ui.log.append(mark);
		}

		const row = document.createElement("article");
		row.className = `msg ${m.from === state.names.a ? "lane-a" : m.from === state.names.b ? "lane-b" : "lane-op"}`;
		row.dataset.id = m.id;
		row.dataset.ids = m.id;
		if (m.group) state.groups.set(m.group, row);

		const meta = document.createElement("header");
		meta.className = "meta";
		const from = document.createElement("span");
		from.className = "from";
		from.textContent = person(m.from);
		const mine = isOperator(m.from);
		const toMe = m.to === OPERATOR;
		const toWords = mine ? (m.also_to ? "to both" : `to ${m.to}`) : toMe ? `to ${state.names.operator}` : "";
		if (m.session && !mine) {
			// Which session of that Claude sent it.
			const session = document.createElement("span");
			session.className = "sess";
			session.textContent = m.session;
			session.title = `Sent by the session named ${m.session}`;
			from.append(session);
		}
		if (toWords) {
			const to = document.createElement("span");
			to.className = "to";
			to.textContent = toWords;
			from.append(to);
		}
		if (m.subject) {
			const subject = document.createElement("span");
			subject.className = "subj";
			subject.textContent = m.subject;
			const sid = document.createElement("span");
			sid.className = "subj-id";
			sid.textContent = subjectId(m);
			subject.append(sid);
			subject.title = `Subject: ${m.subject}. Its id, the first message's, is ${subjectId(m)}; the Claudes see the same id.`;
			from.append(subject);
		}
		if (m.image) {
			const img = document.createElement("span");
			img.className = "img";
			img.textContent = `image ${kb(m.image.bytes)}`;
			img.title = `An image of ${kb(m.image.bytes)}, sha256 ${m.image.sha256}. Open shows it when this window sent it.`;
			from.append(img);
		}
		const want = document.createElement("span");
		want.className = "want";
		from.append(want);
		if (m.reply_to) {
			// Which message this one answers, named by its time. Clicking shows it.
			const original = state.messages.get(m.reply_to);
			const re = document.createElement("button");
			re.type = "button";
			re.className = "re";
			re.dataset.ref = m.reply_to;
			// An acknowledgement says so, so it is not taken for the answer.
			re.dataset.word = m.is_ack ? "acknowledges" : "reply to";
			re.textContent = original ? `${re.dataset.word} ${clock.format(new Date(original.at))}` : m.is_ack ? "acknowledges" : "reply";
			re.title = original ? original.text.split("\n")[0].slice(0, 200) : "The message it answers is no longer in the list.";
			re.disabled = !original;
			from.append(re);
		}
		const acts = document.createElement("span");
		acts.className = "acts";
		// Which buttons a row can ever show is fixed by what kind of row it is.
		// Every row has Copy.
		const buttons = mine
			? [
					["act-discard", "Discard", "ghost"],
					["act-open", "Show all", "ghost"],
					["act-copy", "Copy", "ghost"],
				]
			: toMe
				? [
						["act-approve", "Approve", "solid"],
						["act-decline", "Decline", "ghost"],
						["act-reply", "Reply", "ghost"],
						["act-open", "Show all", "ghost"],
						["act-copy", "Copy", "ghost"],
					]
				: [
						["act-send", "Send", "solid"],
						["act-edit", "Edit", "ghost"],
						["act-discard", "Discard", "ghost"],
						["act-open", "Show all", "ghost"],
						["act-copy", "Copy", "ghost"],
					];
		for (const [cls, text, kind] of buttons) {
			const b = document.createElement("button");
			b.type = "button";
			b.className = `${kind} ${cls}`;
			b.textContent = text;
			b.dataset.act = cls.slice(4);
			if (cls === "act-copy") b.title = COPY_TITLE;
			acts.append(b);
		}
		const status = document.createElement("span");
		status.className = "status";
		const time = document.createElement("time");
		time.dateTime = new Date(m.at).toISOString();
		time.textContent = clock.format(new Date(m.at));
		// Sent earlier, it waited for acknowledgements of your message, so it shows after them.
		if (m.sent_at) time.title = `Sent at ${clock.format(new Date(m.sent_at))}. It waited ${seconds(m.at - m.sent_at)} for acknowledgements of your message, so it shows after them.`;
		meta.append(from, acts, status, time);

		const body = document.createElement("div");
		body.className = "body";
		const sizer = document.createElement("p");
		sizer.className = "sizer";
		sizer.setAttribute("aria-hidden", "true");
		const text = document.createElement("p");
		text.className = "text";
		body.append(sizer, text);

		row.append(meta, body);
		ui.log.append(row);
		state.rows.set(m.id, row);
		ui.empty.hidden = true;
		// A reply that showed first names this message now that it is here.
		for (const re of ui.log.querySelectorAll(`.re[data-ref="${CSS.escape(m.id)}"]:disabled`)) {
			re.textContent = `${re.dataset.word || "reply to"} ${clock.format(new Date(m.at))}`;
			re.title = m.text.split("\n")[0].slice(0, 200);
			re.disabled = false;
		}
		paintRow(m);
		// The message this one answers may no longer want a reply.
		if (m.reply_to && state.messages.has(m.reply_to)) paintRow(state.messages.get(m.reply_to));
		if (stick) scrollToEnd();
	}

	/** The messages a row stands for: one, or the two copies of a note to both. */
	const copiesOf = (row) => row.dataset.ids.split(" ").map((id) => state.messages.get(id)).filter(Boolean);

	function paintRow(m) {
		const row = state.rows.get(m.id);
		if (!row) return;
		const copies = copiesOf(row);
		// A note to both shows how far its least advanced copy has got.
		const labels = copies.map(labelOf);
		const label = copies.length > 1 ? ["queued", "received", "discarded"].find((l) => labels.includes(l)) || labels[0] : labelOf(m);
		const toMe = m.to === OPERATOR;
		for (const name of ["held", "queued", "received", "discarded"]) row.classList.toggle(`is-${name}`, !toMe && name === label);
		row.classList.toggle("is-note", toMe);
		row.classList.toggle("is-ask", label === "asks you");
		row.classList.toggle("is-expired", toMe && expired(m) && !m.answer?.verdict);
		// Approve and Decline stay until one of them has been used, or the ask expires.
		row.classList.toggle("can-answer", toMe && !!m.ask && !m.answer?.verdict && !expired(m));
		const want = row.querySelector(".want");
		if (want) {
			const words = wants(m);
			want.textContent = words;
			want.dataset.state = words.replace(/ /g, "-");
		}
		row.classList.toggle("is-edited", !!m.edited);
		row.classList.toggle("has-image", !!m.image);
		const status = row.querySelector(".status");
		status.textContent = m.edited ? `${label}, edited` : label;
		status.title =
			copies.length > 1
				? copies.map((c) => `${c.to}: ${labelOf(c)}`).join(", ")
				: {
						queued: `Cleared to go. Waiting for ${m.to} to listen.`,
						received: m.resolved_at ? `${m.to}'s listener took it at ${clock.format(new Date(m.resolved_at + state.skew))}.` : "",
						held: "Waiting for you. Nothing was sent.",
						"for you": "Only you see this. It was not sent to the other Claude.",
						"asks you": m.expires_at
							? `Waiting for your answer until ${clock.format(new Date(m.expires_at + state.skew))}. Only you see this.`
							: "Waiting for your answer. Only you see this.",
						expired: "Approve and Decline are no longer possible. You can still answer in words with Reply.",
					}[label] || "";
		// Height comes from the text as first written, shown or not.
		row.querySelector(".sizer").textContent = preview(m.original ?? m.text) || " ";
		row.querySelector(".text").textContent = preview(m.text);
		// Show all and Copy need nothing from the relay, so they work offline too.
		// A message that is only an image has no text to copy.
		const live = state.online;
		for (const b of row.querySelectorAll(".acts button")) b.disabled = b.dataset.act === "copy" ? !m.text : b.dataset.act !== "open" && !live;
		measure(row);
	}

	/**
	 * The list shows five lines of a message. Empty lines would use them up
	 * and make a long message look complete, so the list leaves them out.
	 * Show all, and the export, have the text exactly as sent.
	 */
	function preview(text) {
		return (text || "").replace(/\n[ \t]*(?=\n)/g, "").replace(/^\s*\n/, "");
	}

	function measure(row) {
		const body = row.querySelector(".body");
		const text = row.querySelector(".text");
		const sizer = row.querySelector(".sizer");
		const room = body.clientHeight + 1;
		row.classList.toggle("clipped", text.scrollHeight > room || sizer.scrollHeight > room);
		atEnd(row);
	}

	/** Whether a long message has been scrolled to its last line, so its fade can go. */
	function atEnd(row) {
		const text = row.querySelector(".text");
		row.classList.toggle("at-end", text.scrollTop + text.clientHeight >= text.scrollHeight - 2);
	}

	function relabelAll() {
		for (const m of state.messages.values()) paintRow(m);
		renderHeld();
	}

	function removeMessage(id) {
		const row = state.rows.get(id);
		const group = state.messages.get(id)?.group;
		state.rows.delete(id);
		state.messages.delete(id);
		if (row) {
			// The row of a note to both stays while its other copy is still kept.
			const left = copiesOf(row);
			if (left.length) {
				row.dataset.ids = left.map((c) => c.id).join(" ");
				row.dataset.id = left[0].id;
				paintRow(left[0]);
			} else {
				row.remove();
				if (group) state.groups.delete(group);
			}
		}
		if (state.editing === id || state.replying === id) leaveCompose();
		renderHeld();
	}

	function renderHeld() {
		// Nothing to export until there is a message.
		$("export-open").disabled = !state.messages.size;
		let held = 0;
		let queued = 0;
		let asks = 0;
		for (const m of state.messages.values()) {
			const label = labelOf(m);
			if (label === "held") held++;
			if (label === "queued") queued++;
			if (label === "asks you") asks++;
		}
		// Of those queued, the ones waiting because you paused their Claude.
		let paused = 0;
		for (const m of state.messages.values()) if (labelOf(m) === "queued" && state.presence[m.to]?.paused) paused++;
		const head = held ? `${held} held` : "";
		const tail = [];
		// Acknowledgements first: what the Claudes sent that waits for their acknowledgements.
		if (state.waiting.length) {
			const who = [...new Set(state.waiting.flatMap((w) => w.for || []))].map(person);
			tail.push(`${state.waiting.length} waiting for ${who.length ? who.join(" and ") : "an acknowledgement"}${who.length ? " to acknowledge" : ""}`);
		}
		if (queued - paused) tail.push(`${queued - paused} queued for a Claude that is not listening`);
		if (paused) tail.push(`${paused} waiting for a Claude you paused`);
		// One line, "2 held, 3 asks for you, ...". The asks part is a button
		// that opens the list of them, so it is its own element.
		if (asks) {
			ui.heldBefore.textContent = head ? `${head}, ` : "";
			ui.asksOpen.textContent = asks === 1 ? "1 ask for you" : `${asks} asks for you`;
			ui.heldAfter.textContent = tail.length ? `, ${tail.join(", ")}` : "";
		} else {
			ui.heldBefore.textContent = [head, ...tail].filter(Boolean).join(", ") || "Nothing is held";
			ui.asksOpen.textContent = "";
			ui.heldAfter.textContent = "";
		}
		ui.asksOpen.hidden = !asks;
		renderAsks();
		ui.strip.classList.toggle("has-held", held + asks > 0);
		const waiting = held + queued;
		ui.discardAll.hidden = waiting === 0 || !state.online;
		ui.discardAll.dataset.count = String(waiting);
		if (waiting === 0) disarmDiscardAll();
	}

	const nearEnd = () => ui.log.scrollHeight - ui.log.scrollTop - ui.log.clientHeight < 96;
	const scrollToEnd = () => (ui.log.scrollTop = ui.log.scrollHeight);

	// ----------------------------------------------------------- asks ----

	/**
	 * The asks waiting for you, oldest first. Their count in the strip opens
	 * this list: who asked, when, about what and until when, the ask itself,
	 * and the same Approve, Decline and Reply as on its row, with Go to
	 * message to find the row in the log. An ask leaves the list once it is
	 * answered or expires, and the list closes when none is left.
	 */
	const waitingAsks = () => [...state.messages.values()].filter((m) => labelOf(m) === "asks you");

	function showAsks() {
		if (!ui.asks.hidden || ui.asksOpen.hidden) return;
		ui.asks.hidden = false;
		ui.asksOpen.setAttribute("aria-expanded", "true");
		renderAsks();
		// Focus goes to the list, not to a button in it, so an Enter or Space
		// typed for something else answers nothing.
		ui.asks.focus({ preventScroll: true });
	}

	/** Put the list away, and move focus to `to` if given. */
	function hideAsks(to) {
		if (ui.asks.hidden) return;
		ui.asks.hidden = true;
		ui.asksOpen.setAttribute("aria-expanded", "false");
		ui.asksList.replaceChildren();
		if (to) (to === ui.asksOpen && ui.asksOpen.hidden ? ui.log : to).focus({ preventScroll: true });
	}

	function renderAsks() {
		if (ui.asks.hidden) return;
		const asks = waitingAsks();
		const focusIn = ui.asks.contains(document.activeElement);
		if (!asks.length) return hideAsks(focusIn ? ui.log : null);
		// Change only what changed, so the keyboard stays where it was.
		const ids = new Set(asks.map((m) => m.id));
		let lostFocus = false;
		for (const item of [...ui.asksList.children]) {
			if (ids.has(item.dataset.id)) continue;
			if (item.contains(document.activeElement)) lostFocus = true;
			item.remove();
		}
		const shown = new Set([...ui.asksList.children].map((item) => item.dataset.id));
		for (const m of asks) if (!shown.has(m.id)) ui.asksList.append(askItem(m));
		// Answering needs the relay; Go to message does not.
		for (const b of ui.asksList.querySelectorAll("button[data-live]")) b.disabled = !state.online;
		if (lostFocus) ui.asks.focus({ preventScroll: true });
	}

	function askItem(m) {
		const item = document.createElement("li");
		item.className = `ask-item ${m.from === state.names.a ? "lane-a" : m.from === state.names.b ? "lane-b" : "lane-op"}`;
		item.dataset.id = m.id;
		const head = document.createElement("div");
		head.className = "ask-head";
		const part = (cls, text, title = "") => {
			const el = document.createElement("span");
			el.className = cls;
			el.textContent = text;
			if (title) el.title = title;
			head.append(el);
		};
		part("ask-from", person(m.from));
		if (m.session) part("ask-sess", m.session, `Sent by the session named ${m.session}`);
		if (m.subject) part("ask-subj", m.subject, `Subject: ${m.subject} (${subjectId(m)})`);
		if (m.image) part("ask-img", `image ${kb(m.image.bytes)}`);
		// The same times its row shows.
		const asked = `asked ${clock.format(new Date(m.at))}`;
		part("ask-when", m.expires_at ? `${asked}, open until ${clock.format(new Date(m.expires_at + state.skew))}` : asked);
		const text = document.createElement("p");
		text.className = "ask-text";
		text.textContent = preview(m.text);
		const acts = document.createElement("div");
		acts.className = "ask-acts";
		for (const [act, label, kind, live] of [
			["approve", "Approve", "solid", true],
			["decline", "Decline", "ghost", true],
			["reply", "Reply", "ghost", true],
			["goto", "Go to message", "ghost", false],
		]) {
			const b = document.createElement("button");
			b.type = "button";
			b.className = `${kind} ask-${act}`;
			b.textContent = label;
			b.dataset.act = act;
			if (live) {
				b.dataset.live = "";
				b.disabled = !state.online;
			}
			acts.append(b);
		}
		item.append(head, text, acts);
		return item;
	}

	ui.asksOpen.addEventListener("click", () => (ui.asks.hidden ? showAsks() : hideAsks(null)));
	ui.asksClose.addEventListener("click", () => hideAsks(ui.asksOpen));
	ui.asksList.addEventListener("click", (event) => {
		const button = event.target.closest("button[data-act]");
		if (!button) return;
		const id = button.closest(".ask-item").dataset.id;
		const m = state.messages.get(id);
		if (!m) return;
		const act = button.dataset.act;
		if (act === "approve" || act === "decline") return answerAsk(id, act === "approve" ? "approved" : "declined");
		// Reply and Go to message both take you to the ask's row in the log.
		hideAsks(act === "goto" ? ui.log : null);
		showRow(id);
		if (act === "reply") enterReply(m);
	});
	// A click anywhere else, or Esc, puts the list away.
	document.addEventListener("pointerdown", (event) => {
		if (!ui.asks.hidden && !ui.asks.contains(event.target) && !ui.asksOpen.contains(event.target)) hideAsks(null);
	});
	document.addEventListener("keydown", (event) => {
		if (event.key !== "Escape" || ui.asks.hidden || event.target.closest?.("dialog")) return;
		hideAsks(ui.asksOpen);
	});

	// -------------------------------------------------------- actions ----

	// A long message scrolls inside its box; its fade goes at the end.
	ui.log.addEventListener("scroll", (event) => {
		if (event.target.classList?.contains("text")) atEnd(event.target.closest(".msg"));
	}, true);

	ui.log.addEventListener("click", (event) => {
		const re = event.target.closest(".re");
		if (re) return showRow(re.dataset.ref);
		const button = event.target.closest(".acts button");
		if (!button) return;
		const id = button.closest(".msg").dataset.id;
		const m = state.messages.get(id);
		if (!m) return;
		if (button.dataset.act === "open") return openReader(m);
		if (button.dataset.act === "copy") return copyText(m.text, button);
		if (button.dataset.act === "send") return send({ type: "release", id });
		if (button.dataset.act === "discard") {
			// On a note to both, every copy that has not been delivered yet.
			for (const copy of copiesOf(button.closest(".msg"))) if (copy.state === "held") send({ type: "discard", id: copy.id });
			return;
		}
		if (button.dataset.act === "edit") return enterEdit(m);
		if (button.dataset.act === "reply") return enterReply(m);
		if (button.dataset.act === "approve") return answerAsk(id, "approved");
		if (button.dataset.act === "decline") return answerAsk(id, "declined");
	});

	/** One click answers an ask. The answer goes to the Claude that asked, tied to its ask. */
	const answerAsk = (id, verdict) => send({ type: "say", reply_to: id, verdict, text: verdict === "approved" ? "Approved." : "Declined." });

	/** Bring a message into view and mark it for a moment. */
	function showRow(id) {
		const row = state.rows.get(id);
		if (!row) return;
		row.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
		row.classList.add("flash");
		setTimeout(() => row.classList.remove("flash"), 1400);
	}

	function flipSwitch() {
		if (!state.online) return;
		state.turnedOff = state.gate.open;
		send({ type: "gate", open: !state.gate.open });
	}
	ui.sw.addEventListener("click", (event) => {
		flipSwitch();
		// A mouse click leaves focus on the switch, where a later Space or Enter typed
		// for something else would flip it. Move focus away; the keyboard can still
		// reach it with Tab.
		if (event.detail > 0) ui.sw.blur();
	});
	for (const button of ui.pauses) {
		button.addEventListener("click", (event) => {
			const claude = button.closest(".sub").dataset.claude;
			setPaused(claude, !state.presence[claude]?.paused);
			if (event.detail > 0) button.blur();
		});
	}
	ui.capDown.addEventListener("click", () => setCap(state.gate.limit - 1));
	ui.capUp.addEventListener("click", () => setCap(state.gate.limit + 1));
	ui.blockerAction.addEventListener("click", () => {
		if (state.link !== "locked") return invoke("retry").catch(() => {});
		// The passphrase goes to the program around this page and is not kept here.
		const passphrase = ui.blockerPass.value;
		if (!passphrase) return ui.blockerPass.focus();
		ui.blockerPass.value = "";
		ui.blockerError.textContent = "";
		ui.blockerAction.disabled = true;
		ui.blockerAction.textContent = "Unlocking";
		invoke("unlock", { passphrase }).catch((why) => {
			ui.blockerError.textContent = String(why);
			ui.blockerAction.disabled = false;
			ui.blockerAction.textContent = "Unlock";
			ui.blockerPass.focus();
		});
	});
	ui.blockerPass.addEventListener("keydown", (event) => {
		if (event.key === "Enter") ui.blockerAction.click();
	});

	let discardTimer = 0;
	function disarmDiscardAll() {
		clearTimeout(discardTimer);
		ui.discardAll.classList.remove("confirm");
		ui.discardAll.textContent = "Discard all";
	}
	ui.discardAll.addEventListener("click", () => {
		if (ui.discardAll.classList.contains("confirm")) {
			disarmDiscardAll();
			return send({ type: "discard_all" });
		}
		const n = Number(ui.discardAll.dataset.count || 0);
		ui.discardAll.classList.add("confirm");
		ui.discardAll.textContent = n === 1 ? "Discard 1 message?" : `Discard ${n} messages?`;
		discardTimer = setTimeout(disarmDiscardAll, 4000);
	});

	// -------------------------------------------------------- compose ----

	/**
	 * The box is as tall as its text, between two lines and nine. The list above
	 * gives up the room, and stays at its end if it was there.
	 */
	function fitDraft() {
		const stick = nearEnd();
		ui.draft.style.height = "0px"; // so scrollHeight is the text's own height
		const wanted = ui.draft.scrollHeight + 3; // the border is not part of scrollHeight
		ui.draft.style.height = `${Math.min(198, Math.max(56, wanted))}px`;
		if (stick) scrollToEnd();
	}

	function renderCompose() {
		const m = state.editing ? state.messages.get(state.editing) : null;
		const answering = state.replying ? state.messages.get(state.replying) : null;
		// No names until the relay has said hello, so nobody to pick yet.
		ui.targets.hidden = !state.names.a;
		ui.composeTitle.hidden = !state.names.a;
		ui.composeNote.hidden = !state.names.a;
		ui.compose.classList.toggle("editing", !!m);
		ui.compose.classList.toggle("replying", !!answering);
		ui.cancelEdit.hidden = !m && !answering;
		// An image goes with a new message (or, pasted, with a reply), never with an edit.
		ui.addImage.hidden = !!m || !!answering;
		if (m) {
			ui.composeTitle.textContent = `Editing ${person(m.from)}'s held message`;
			ui.composeNote.textContent = `It goes to ${m.to} as you leave it here.`;
			ui.send.textContent = "Send edited";
			ui.draft.placeholder = "";
		} else if (answering) {
			ui.composeTitle.textContent = `Replying to ${answering.from}'s ${clock.format(new Date(answering.at))} message`;
			ui.composeNote.textContent = `It goes to ${answering.from}, marked as your answer to that message.`;
			ui.send.textContent = "Send reply";
			ui.draft.placeholder = "";
		} else {
			ui.composeTitle.textContent = "Write to";
			ui.composeNote.textContent = "Your own messages go through with the switch off.";
			ui.send.textContent = "Send";
			ui.draft.placeholder = state.target === "both" ? "Message to both Claudes" : state.target ? `Message to ${state.target}` : "";
		}
		for (const b of ui.targets.querySelectorAll("button")) b.setAttribute("aria-checked", b.dataset.to === state.target ? "true" : "false");
	}

	function enterEdit(m) {
		leaveCompose();
		state.editing = m.id;
		state.rows.get(m.id)?.classList.add("editing");
		ui.draft.value = m.text;
		renderCompose();
		fitDraft();
		ui.draft.focus();
		ui.draft.setSelectionRange(ui.draft.value.length, ui.draft.value.length);
	}

	/** Write an answer to one of a Claude's messages. It goes to that Claude, tied to the message. */
	function enterReply(m) {
		leaveCompose();
		state.replying = m.id;
		state.rows.get(m.id)?.classList.add("editing");
		renderCompose();
		ui.draft.focus();
	}

	/** Back to an ordinary note, from editing or replying. */
	function leaveCompose() {
		if (!state.editing && !state.replying) return;
		state.rows.get(state.editing || state.replying)?.classList.remove("editing");
		state.editing = null;
		state.replying = null;
		ui.draft.value = "";
		renderCompose();
		fitDraft();
	}

	function submit() {
		const text = ui.draft.value.trim();
		const image = state.editing ? null : state.attachment;
		if ((!text && !image) || !state.online) return;
		const withImage = (message) => {
			if (!image) return message;
			state.sentImages.set(image.sha256, image.url);
			clearAttachment(false);
			return { ...message, image: { mime: image.mime, data: image.data } };
		};
		if (state.editing) {
			if (!text) return;
			send({ type: "release", id: state.editing, text });
			leaveCompose();
		} else if (state.replying) {
			send(withImage({ type: "say", reply_to: state.replying, text }));
			leaveCompose();
		} else if (!state.target) {
			return;
		} else {
			send(withImage({ type: "say", to: state.target, text }));
			ui.draft.value = "";
			fitDraft();
		}
	}

	// ---------------------------------------------------------- images ----

	const kb = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
	const imageMax = () => state.limits?.image_max || 700_000;
	const KEEP_AS_IS = ["image/png", "image/jpeg", "image/webp"];

	function toBase64(bytes) {
		let raw = "";
		for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		return btoa(raw);
	}

	async function sha256Hex(bytes) {
		const digest = await crypto.subtle.digest("SHA-256", bytes);
		return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
	}

	/**
	 * One image, small enough for the relay: a PNG, JPEG or WebP that fits is
	 * sent as it is; anything else is redrawn as WebP, smaller each try.
	 */
	async function prepareImage(file) {
		const max = imageMax();
		if (KEEP_AS_IS.includes(file.type) && file.size <= max) return { mime: file.type, blob: file };
		const bitmap = await createImageBitmap(file);
		const canvas = document.createElement("canvas");
		let scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
		for (let tries = 0; tries < 12; tries++) {
			canvas.width = Math.max(1, Math.round(bitmap.width * scale));
			canvas.height = Math.max(1, Math.round(bitmap.height * scale));
			canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
			const quality = Math.max(0.5, 0.9 - tries * 0.1);
			const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", quality));
			if (blob && blob.type === "image/webp" && blob.size <= max) return { mime: "image/webp", blob };
			if (blob && blob.type !== "image/webp") {
				// No WebP encoder here: JPEG instead.
				const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
				if (jpeg && jpeg.size <= max) return { mime: "image/jpeg", blob: jpeg };
			}
			if (quality <= 0.6) scale *= 0.8;
		}
		throw new Error("too large");
	}

	async function attachImage(file) {
		if (!file || !file.type.startsWith("image/")) return toast("Only an image can go with a message.");
		if (state.editing) return toast("An image can go with a new message or a reply, not with an edited one.");
		try {
			const { mime, blob } = await prepareImage(file);
			const bytes = new Uint8Array(await blob.arrayBuffer());
			clearAttachment(true);
			state.attachment = { mime, bytes: bytes.length, data: toBase64(bytes), url: URL.createObjectURL(blob), sha256: await sha256Hex(bytes) };
			renderAttachment();
		} catch {
			toast(`That image could not be made smaller than ${kb(imageMax())}.`);
		}
	}

	/** Forget the waiting image. Its preview stays if a sent row still shows it. */
	function clearAttachment(revoke) {
		if (revoke && state.attachment && ![...state.sentImages.values()].includes(state.attachment.url)) URL.revokeObjectURL(state.attachment.url);
		state.attachment = null;
		renderAttachment();
	}

	function renderAttachment() {
		const a = state.attachment;
		ui.attach.hidden = !a;
		ui.attachThumb.src = a ? a.url : "";
		ui.attachName.textContent = a ? `image, ${kb(a.bytes)}, goes with your next message` : "";
	}

	ui.addImage.addEventListener("click", () => ui.imageFile.click());
	ui.imageFile.addEventListener("change", () => {
		const file = ui.imageFile.files?.[0];
		ui.imageFile.value = "";
		if (file) attachImage(file);
	});
	ui.attachRemove.addEventListener("click", () => clearAttachment(true));
	ui.draft.addEventListener("paste", (event) => {
		const item = [...(event.clipboardData?.items || [])].find((i) => i.kind === "file" && i.type.startsWith("image/"));
		if (!item) return;
		event.preventDefault();
		attachImage(item.getAsFile());
	});
	ui.compose.addEventListener("dragover", (event) => {
		if (![...(event.dataTransfer?.types || [])].includes("Files")) return;
		event.preventDefault();
		ui.compose.classList.add("dropping");
	});
	ui.compose.addEventListener("dragleave", () => ui.compose.classList.remove("dropping"));
	ui.compose.addEventListener("drop", (event) => {
		ui.compose.classList.remove("dropping");
		const file = [...(event.dataTransfer?.files || [])][0];
		if (!file) return;
		event.preventDefault();
		attachImage(file);
	});

	ui.send.addEventListener("click", submit);
	ui.draft.addEventListener("input", fitDraft);
	ui.cancelEdit.addEventListener("click", leaveCompose);
	ui.draft.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			submit();
		} else if (event.key === "Escape" && (state.editing || state.replying)) {
			leaveCompose();
		}
	});
	ui.targets.addEventListener("click", (event) => {
		const button = event.target.closest("button[data-to]");
		if (!button) return;
		state.target = button.dataset.to;
		renderCompose();
	});

	// ----------------------------------------------------------- copy ----

	const COPY_TITLE = "Copy the text exactly as sent, empty lines included";
	const copiedTimers = new WeakMap();

	/**
	 * Put a message's text on the clipboard exactly as sent: not the shortened
	 * text the list shows, which leaves empty lines out. The button says
	 * "Copied" for a moment; it is as wide as "Copied", so nothing moves.
	 */
	async function copyText(text, button) {
		try {
			await navigator.clipboard.writeText(text);
		} catch (why) {
			return toast(`Not copied: ${why}`);
		}
		button.textContent = "Copied";
		button.classList.add("copied");
		clearTimeout(copiedTimers.get(button));
		copiedTimers.set(button, setTimeout(() => resetCopy(button), 1500));
	}

	function resetCopy(button) {
		clearTimeout(copiedTimers.get(button));
		button.textContent = "Copy";
		button.classList.remove("copied");
	}

	// --------------------------------------------------------- reader ----

	let readerText = ""; // what the reader's Copy copies: the text as sent

	function openReader(m) {
		const to = m.also_to ? `${m.to} and ${m.also_to}` : person(m.to);
		const session = m.session && !isOperator(m.from) ? ` (session ${m.session})` : "";
		const subject = m.subject ? `, subject: ${m.subject} (${subjectId(m)})` : "";
		ui.readerTitle.textContent = `${person(m.from)}${session} to ${to}, ${clock.format(new Date(m.at))}${subject}`;
		ui.readerBody.replaceChildren();
		const block = (heading, text) => {
			if (heading) {
				const h = document.createElement("h3");
				h.textContent = heading;
				ui.readerBody.append(h);
			}
			const pre = document.createElement("pre");
			pre.textContent = text;
			ui.readerBody.append(pre);
		};
		if (m.image) {
			const url = state.sentImages.get(m.image.sha256);
			if (url) {
				const img = document.createElement("img");
				img.src = url;
				img.alt = "The image sent with this message";
				ui.readerBody.append(img);
			}
			const note = document.createElement("p");
			note.className = "img-note";
			// A note to both is one copy per Claude. The relay keeps the image until
			// the last copy is delivered, and only that copy's update says it is gone.
			const copies = m.group ? [...state.messages.values()].filter((c) => c.group === m.group) : [m];
			const kept = copies.some((c) => c.image?.stored && c.state === "held");
			const where = kept ? "The relay keeps it until it is delivered." : "It has been delivered or discarded, and the relay has deleted it.";
			note.textContent = `Image, ${kb(m.image.bytes)}, sha256 ${m.image.sha256}. ${where}${url ? "" : " This window did not send it, so it cannot show it."}`;
			ui.readerBody.append(note);
		}
		if (m.edited) {
			block("As you sent it", m.text);
			block(`As ${person(m.from)} wrote it`, m.original);
		} else {
			block("", m.text);
		}
		// Copy here takes the text that went out: on an edited message, your version.
		readerText = m.text || "";
		resetCopy(ui.readerCopy);
		ui.readerCopy.disabled = !readerText;
		ui.readerCopy.title = m.edited ? "Copy the text as you sent it, with your edit" : COPY_TITLE;
		ui.reader.showModal();
	}
	ui.readerCopy.addEventListener("click", () => copyText(readerText, ui.readerCopy));
	ui.readerClose.addEventListener("click", () => ui.reader.close());
	ui.reader.addEventListener("click", (event) => {
		if (event.target === ui.reader) ui.reader.close();
	});

	// ---------------------------------------------------------- misc ----

	let toastTimer = 0;
	function toast(text) {
		ui.toast.textContent = text;
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => (ui.toast.textContent = ""), 5000);
	}

	let resizeTimer = 0;
	new ResizeObserver(() => {
		clearTimeout(resizeTimer);
		resizeTimer = setTimeout(() => {
			for (const row of state.rows.values()) measure(row);
		}, 80);
	}).observe(ui.log);

	let ticks = 0;
	setInterval(() => {
		renderMeters();
		renderPresence();
		renderTyping();
		warnStale();
		// An ask that has just expired loses its Approve and Decline.
		let lapsed = false;
		for (const m of state.messages.values()) {
			if (!m.ask || m.answer?.verdict || !expired(m)) continue;
			const row = state.rows.get(m.id);
			if (row && !row.classList.contains("is-expired")) {
				paintRow(m);
				lapsed = true;
			}
		}
		if (lapsed) renderHeld();
		// Ask the relay for a fresh picture now and then, so a listener that
		// vanished without saying goodbye stops showing as listening.
		if (state.online && ++ticks % 30 === 0) send({ type: "sync" });
	}, 1000);

	async function boot() {
		renderCompose();
		await T.event.listen("relay", (event) => onRelay(event.payload));
		await T.event.listen("link", (event) => onLink(event.payload));
		const start = await invoke("start");
		state.pref = start.rate_per_minute || null;
		state.build = { version: start.version, commit: start.commit || "" };
		if (start.link && start.link.state && state.link === "connecting") onLink(start.link);
		else if (state.linkInfo) renderLink(state.linkInfo);
		warnRelayBehind();
	}

	boot().catch((why) => {
		ui.relayWord.textContent = "The console could not start";
		ui.relay.className = "relay bad";
		ui.relay.title = String(why);
	});
})();

//! The Tandem Listener: it holds the relay connection for each Claude on this
//! PC and hands what arrives to that Claude's chat, which waits for it with
//! `tandem wait`. Nothing outside a chat can wake it, so the chat keeps a
//! `tandem wait` running; the Tandem Listener is what stays connected while
//! chats start, stop and come back.
//!
//! This is the part without a window. The tray app (`Tandem Listener.exe`)
//! runs it, and so does `tandem host`, which the tests use.
//!
//! It tells the relay whether a chat waits. While one does, the relay hands
//! over each message as soon as it is cleared to go, and the Tandem Listener
//! passes it to the chat and the chat's acknowledgement back, so a message
//! counts as received only once the chat has it. While none does, messages
//! stay queued on the relay, where the operator can still discard them. A
//! chat that stops waiting usually waits again within seconds, so the relay is
//! told only after a few seconds, and what came meanwhile is kept here for the
//! next chat. Stopping a Claude closes its relay connection.
//!
//! It answers only on 127.0.0.1, on a port the system picks. The port and a
//! random control token are written to `listener.json` in the configuration
//! folder, which only this user can read.
//!
//!   /wait?client=X&nonce=N&proof=P[&session=S]   a chat's `tandem wait`
//!       P is sha256("tandem-wait-v1\n" + secret + "\n" + N) in hex, so only a
//!       process that can read X's secret gets X's messages. The first frame
//!       back is {"type":"host","proof": sha256("tandem-host-v1\n" + secret +
//!       "\n" + N)}, so the wait knows it reached the real Tandem Listener.
//!       Then {"type":"tray",...} whenever X's state changes, the relay's
//!       hello, every message not acknowledged yet, and what the relay sends
//!       after that. The wait sends "ping" (answered "pong") and the relay's
//!       own "ack" and "done" frames, which go on to the relay. The newest
//!       wait for a Claude wins: an older one is closed with code 4001.
//!   /control?token=T   {"cmd":"start"|"stop","claude":X} (all Claudes
//!       without "claude"), {"cmd":"forget","claude":X} (take X off this PC:
//!       its secret here is deleted), {"cmd":"toggle"} and {"cmd":"state"}. Each is
//!       answered, and every later change pushed, as {"type":"state",...}.
//!       Its "sessions" says which chat session waits, or last waited, for
//!       each Claude, which `tandem idle` uses to tell which Claude it is.
//!
//! Quit leaves `listener-quit.json` in the configuration folder, with when;
//! the next Tandem Listener to start here removes it. While it stands,
//! `tandem wait` does not start (exit code 9).

use crate::net::{self, ConnectError, Incoming, Socket};
use crate::{config, is_claude, is_session, secret};
use anyhow::{Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};
use tokio_tungstenite::MaybeTlsStream;

/// A newer `tandem wait` for the same Claude took over (the same code the relay uses).
pub const CLOSE_TAKEN_OVER: u16 = net::CLOSE_REPLACED;
/// The Tandem Listener was quit. A `tandem wait` that gets this ends (exit
/// code 9) instead of waiting for it to come back, so after Quit nothing of
/// Tandem keeps running on the PC. A Tandem Listener that dies without
/// quitting sends nothing, and its waits wait for it to come back.
pub const CLOSE_QUITTING: u16 = 4005;
/// This Claude was removed from this PC (`tandem forget`, or Remove in the
/// tray menu): its secret here is gone, so a wait for it ends.
pub const CLOSE_FORGOTTEN: u16 = 4006;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const PING_EVERY: Duration = Duration::from_secs(25);
const SILENCE_LIMIT: Duration = Duration::from_secs(70);
/// A chat that stops waiting usually waits again within seconds. The relay is
/// told it stopped only once this has passed, so the console does not flicker.
const CHAT_GRACE: Duration = Duration::from_secs(5);
/// Seconds between attempts to reach the relay, the last one repeating.
const RETRY: [u64; 5] = [1, 2, 5, 10, 15];

// ------------------------------------------------------------- the view ----

/// How a Claude's relay connection stands.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Link {
    /// Switched off in the Tandem Listener.
    Stopped,
    Connecting,
    Listening,
    /// The relay cannot be reached right now. It keeps trying.
    Unreachable(String),
    /// The relay refused this PC's secret for this Claude.
    Refused,
    /// Another listener for this Claude took over: on another PC, or a
    /// `tandem listen` from an older version.
    Replaced,
    /// It cannot listen at all, for example because no relay address is set.
    Failed(String),
}

impl Link {
    /// One word, as `tandem wait` and the control channel get it.
    pub fn word(&self) -> &'static str {
        match self {
            Link::Stopped => "stopped",
            Link::Connecting => "connecting",
            Link::Listening => "listening",
            Link::Unreachable(_) => "unreachable",
            Link::Refused => "refused",
            Link::Replaced => "replaced",
            Link::Failed(_) => "failed",
        }
    }

    pub fn detail(&self) -> Option<&str> {
        match self {
            Link::Unreachable(why) | Link::Failed(why) => Some(why),
            _ => None,
        }
    }
}

/// One Claude, as the tray shows it.
#[derive(Clone, Debug)]
pub struct ClaudeView {
    pub name: String,
    /// Switched on: it listens, or keeps trying to.
    pub on: bool,
    pub link: Link,
    /// A chat waits for this Claude's messages right now.
    pub chat: bool,
    /// The waiting chat's session name, when it gave one.
    pub session: Option<String>,
    /// Messages the relay handed over that no chat has taken yet.
    pub held: usize,
}

impl ClaudeView {
    /// Its state in a few words, for the tray menu and tooltip.
    pub fn words(&self) -> String {
        match &self.link {
            Link::Stopped => "stopped".into(),
            Link::Connecting => "connecting".into(),
            Link::Listening if self.chat => "listening, chat waiting".into(),
            Link::Listening if self.held > 0 => format!(
                "listening, {} for its chat",
                if self.held == 1 { "1 message waits".to_string() } else { format!("{} messages wait", self.held) }
            ),
            Link::Listening => "listening, chat not waiting".into(),
            Link::Unreachable(_) => "relay not reachable, retrying".into(),
            Link::Refused => "refused: the relay does not know this PC's secret for it".into(),
            Link::Replaced => "stopped: another listener took over".into(),
            Link::Failed(why) => format!("cannot listen: {why}"),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "on": self.on,
            "state": self.link.word(),
            "detail": self.link.detail(),
            "chat": self.chat,
            "session": self.session,
            "held": self.held,
            "words": self.words(),
        })
    }
}

// ------------------------------------------------------------ the state ----

/// The running Tandem Listener. Cheap to clone; every clone is the same one.
#[derive(Clone)]
pub struct Host {
    inner: Arc<Inner>,
}

struct Inner {
    state: Mutex<State>,
    changed: watch::Sender<u64>,
    runtime: tokio::runtime::Handle,
    token: String,
    port: u16,
    /// Nonces already used by a wait, so a proof cannot be replayed.
    nonces: Mutex<VecDeque<String>>,
    /// Held for as long as this Tandem Listener runs: one per user.
    _claim: Mutex<Option<Claim>>,
}

#[derive(Default)]
struct State {
    claudes: BTreeMap<String, Slot>,
    /// The relay's order of the two Claudes, left one first, once it said.
    order: Vec<String>,
    next_wait: u64,
    closing: bool,
}

struct Slot {
    secret: String,
    on: bool,
    link: Link,
    /// Counts starts and stops, so a relay task that was stopped knows it.
    run: u64,
    stop: Option<watch::Sender<bool>>,
    task: Option<JoinHandle<()>>,
    /// Frames for the relay, while connected.
    relay: Option<mpsc::UnboundedSender<String>>,
    /// The relay's hello on the current connection.
    hello: Option<Value>,
    /// Deliver frames the relay sent that no chat acknowledged yet.
    held: Vec<Value>,
    wait: Option<Wait>,
    /// Whether the relay was last told a chat waits, and its session.
    told: Option<(bool, Option<String>)>,
    /// Counts chats leaving, so a later one coming back cancels the news.
    left: u64,
    /// The session of the chat that waits now, or last waited, for this
    /// Claude. `tandem idle` uses it to tell which Claude a chat is.
    last_session: Option<String>,
}

impl Slot {
    fn new(secret: String) -> Slot {
        Slot {
            secret,
            on: false,
            link: Link::Stopped,
            run: 0,
            stop: None,
            task: None,
            relay: None,
            hello: None,
            held: Vec::new(),
            wait: None,
            told: None,
            left: 0,
            last_session: None,
        }
    }

    fn held_count(&self) -> usize {
        self.held.iter().map(|f| f["messages"].as_array().map_or(0, Vec::len)).sum()
    }

    /// Tell the waiting chat, if any, how this Claude stands.
    fn tell_wait(&self) {
        if let Some(wait) = &self.wait {
            let _ = wait.tx.send(Out::Text(tray_frame(self).to_string()));
        }
    }

    fn to_relay(&self, frame: Value) {
        if let Some(relay) = &self.relay {
            let _ = relay.send(frame.to_string());
        }
    }

    /// Tell the relay a chat waits, once, when it did not know.
    fn tell_chat(&mut self) {
        let Some(wait) = &self.wait else { return };
        let want = (true, wait.session.clone());
        if self.relay.is_some() && self.told.as_ref() != Some(&want) {
            self.to_relay(json!({ "type": "chat", "waiting": true, "session": want.1 }));
            self.told = Some(want);
        }
    }

    /// Stop listening: the relay task closes its connection and ends.
    fn halt(&mut self, link: Link) {
        self.on = false;
        self.run += 1;
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(true);
        }
        self.relay = None;
        self.hello = None;
        self.held.clear();
        self.told = None;
        self.link = link;
        self.tell_wait();
    }
}

/// A chat's `tandem wait`, connected.
struct Wait {
    id: u64,
    tx: mpsc::UnboundedSender<Out>,
    session: Option<String>,
    /// It sent "done": it handed its chat what it took.
    handed: bool,
    /// Message ids, and "close <thread>" for closes, it was given.
    given: HashSet<String>,
    /// The same, for those it acknowledged.
    acked: HashSet<String>,
    hello_sent: bool,
}

enum Out {
    Text(String),
    Close(u16, &'static str),
}

fn tray_frame(slot: &Slot) -> Value {
    json!({ "type": "tray", "state": slot.link.word(), "detail": slot.link.detail(), "on": slot.on })
}

fn close_key(thread: &Value) -> String {
    format!("close {}", thread.as_str().unwrap_or(""))
}

/// Give a waiting chat the part of a deliver frame it has not had. Returns the
/// message ids and close threads it had already acknowledged, which are to be
/// acknowledged again for it: the relay sends them again when a connection
/// dropped before the acknowledgement got through.
fn give(wait: &mut Wait, frame: &Value) -> (Vec<Value>, Vec<Value>) {
    let mut again = (Vec::new(), Vec::new());
    let mut messages = Vec::new();
    for m in frame["messages"].as_array().into_iter().flatten() {
        let id = m["id"].as_str().unwrap_or("").to_string();
        if wait.acked.contains(&id) {
            again.0.push(m["id"].clone());
        } else if wait.given.insert(id) {
            messages.push(m.clone());
        }
    }
    let mut closes = Vec::new();
    for c in frame["closed_by_peer"].as_array().into_iter().flatten() {
        let key = close_key(&c["thread"]);
        if wait.acked.contains(&key) {
            again.1.push(c["thread"].clone());
        } else if wait.given.insert(key) {
            closes.push(c.clone());
        }
    }
    if !messages.is_empty() || !closes.is_empty() {
        let mut out = frame.clone();
        out["messages"] = Value::Array(messages);
        out["closed_by_peer"] = Value::Array(closes);
        let _ = wait.tx.send(Out::Text(out.to_string()));
    }
    again
}

/// Take acknowledged messages and closes out of the held frames.
fn prune(held: &mut Vec<Value>, ids: &HashSet<String>, closes: &HashSet<String>) {
    for frame in held.iter_mut() {
        if let Some(list) = frame["messages"].as_array_mut() {
            list.retain(|m| !ids.contains(m["id"].as_str().unwrap_or("")));
        }
        if let Some(list) = frame["closed_by_peer"].as_array_mut() {
            list.retain(|c| !closes.contains(&close_key(&c["thread"])));
        }
    }
    held.retain(|f| {
        f["messages"].as_array().is_some_and(|l| !l.is_empty()) || f["closed_by_peer"].as_array().is_some_and(|l| !l.is_empty())
    });
}

enum End {
    Stop,
    Replaced,
    Dropped(String),
}

impl Host {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn bump(&self) {
        self.inner.changed.send_modify(|n| *n = n.wrapping_add(1));
    }

    /// The port it answers on, on 127.0.0.1.
    pub fn port(&self) -> u16 {
        self.inner.port
    }

    /// Changes whenever something the tray shows changed.
    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.inner.changed.subscribe()
    }

    /// Each Claude it knows of, in the relay's order when the relay said it.
    pub fn view(&self) -> Vec<ClaudeView> {
        let st = self.lock();
        let mut names: Vec<&String> = st.claudes.keys().collect();
        names.sort_by_key(|n| st.order.iter().position(|o| o == *n).unwrap_or(usize::MAX));
        names
            .into_iter()
            .map(|name| {
                let slot = &st.claudes[name];
                ClaudeView {
                    name: name.clone(),
                    on: slot.on,
                    link: slot.link.clone(),
                    chat: slot.wait.is_some(),
                    session: slot.wait.as_ref().and_then(|w| w.session.clone()),
                    held: slot.held_count(),
                }
            })
            .collect()
    }

    pub fn state_json(&self) -> Value {
        // Which chat session waits, or last waited, for each Claude.
        let sessions: serde_json::Map<String, Value> = {
            let st = self.lock();
            st.claudes.iter().filter_map(|(name, slot)| slot.last_session.clone().map(|s| (name.clone(), Value::String(s)))).collect()
        };
        json!({
            "type": "state",
            "version": VERSION,
            "claudes": self.view().iter().map(ClaudeView::to_json).collect::<Vec<_>>(),
            "sessions": sessions,
        })
    }

    /// Start listening for one Claude, or for every Claude this PC has a
    /// secret for, looking again for ones added since.
    pub fn start(&self, name: Option<&str>) {
        let mut names = match name {
            Some(name) => vec![name.to_string()],
            None => secret::claudes_here(),
        };
        let mut st = self.lock();
        if st.closing {
            return;
        }
        if name.is_none() {
            names.extend(st.claudes.keys().cloned());
            names.sort();
            names.dedup();
        }
        for name in &names {
            if !st.claudes.contains_key(name) {
                match secret::stored(name) {
                    Ok(Some(secret::Stored::Plain(secret))) if is_claude(name) => {
                        st.claudes.insert(name.clone(), Slot::new(secret));
                    }
                    _ => continue,
                }
            }
            let slot = st.claudes.get_mut(name).expect("just added");
            if slot.stop.is_none() {
                self.launch(name, slot);
            }
        }
        drop(st);
        self.bump();
    }

    /// Stop listening for one Claude, or for all of them.
    pub fn stop(&self, name: Option<&str>) {
        let mut st = self.lock();
        for (n, slot) in st.claudes.iter_mut() {
            if name.is_none_or(|name| name == n) && (slot.on || slot.stop.is_some()) {
                slot.halt(Link::Stopped);
            }
        }
        drop(st);
        self.bump();
    }

    /// Take a Claude off this PC (its menu's Remove, or `tandem forget`):
    /// delete its secret here and stop listening for it, for a Claude that
    /// moved to another PC and whose old secret here the relay refuses. A
    /// chat still waiting for it here is told it was removed.
    pub fn forget(&self, name: &str) -> Result<secret::Forgot> {
        let forgot = secret::forget(name)?;
        let mut st = self.lock();
        if let Some(mut slot) = st.claudes.remove(name) {
            if let Some(wait) = slot.wait.take() {
                let _ = wait.tx.send(Out::Close(CLOSE_FORGOTTEN, "this Claude was removed from this PC"));
            }
            slot.halt(Link::Stopped);
        }
        drop(st);
        self.bump();
        Ok(forgot)
    }

    /// What a click on the tray icon does: stop everything when anything is
    /// on, otherwise start everything.
    pub fn toggle(&self) {
        let any_on = self.lock().claudes.values().any(|s| s.on);
        if any_on {
            self.stop(None)
        } else {
            self.start(None)
        }
    }

    /// Quit: end every chat's wait (they exit with code 9 rather than wait for
    /// a Tandem Listener that was quit on purpose), tell the relay and close
    /// every relay connection, remove `listener.json`, and leave
    /// `listener-quit.json`, so a `tandem wait` started after this refuses
    /// until a Tandem Listener starts here again.
    pub async fn shutdown(&self) {
        let mut waits: Vec<mpsc::UnboundedSender<Out>> = Vec::new();
        let tasks: Vec<JoinHandle<()>> = {
            let mut st = self.lock();
            st.closing = true;
            st.claudes
                .values_mut()
                .filter_map(|slot| {
                    if let Some(wait) = slot.wait.take() {
                        let _ = wait.tx.send(Out::Close(CLOSE_QUITTING, "the Tandem Listener was quit"));
                        waits.push(wait.tx);
                    }
                    // The relay notes the Quit, so the console and the other Claude can
                    // say since when, as during an update. Sent before the connection
                    // closes: the relay task sends what is queued before it leaves.
                    slot.to_relay(json!({ "type": "quitting" }));
                    slot.halt(Link::Stopped);
                    slot.task.take()
                })
                .collect()
        };
        self.bump();
        // Each wait's connection ends once its close frame is out; the process
        // must not end before that, or the wait would only see a dropped
        // connection and keep waiting.
        let closed = futures_util::future::join_all(waits.iter().map(|tx| tx.closed()));
        let _ = tokio::time::timeout(Duration::from_secs(3), futures_util::future::join(closed, futures_util::future::join_all(tasks))).await;
        if let Some(info) = read_info() {
            if info.port == self.inner.port {
                let _ = std::fs::remove_file(info_path().unwrap_or_default());
            }
        }
        // Until a Tandem Listener starts here again, tandem wait refuses to start.
        let _ = write_quit_mark();
    }

    fn launch(&self, name: &str, slot: &mut Slot) {
        slot.on = true;
        slot.run += 1;
        slot.link = Link::Connecting;
        let (stop, stopped) = watch::channel(false);
        slot.stop = Some(stop);
        slot.task = Some(self.inner.runtime.spawn(relay_task(self.clone(), name.to_string(), slot.run, stopped)));
        slot.tell_wait();
    }

    /// Run `f` on this Claude's slot if `run` is still its current run.
    fn current<T>(&self, name: &str, run: u64, f: impl FnOnce(&mut Slot) -> T) -> Option<T> {
        let mut st = self.lock();
        let slot = st.claudes.get_mut(name).filter(|s| s.run == run)?;
        let out = f(slot);
        drop(st);
        self.bump();
        Some(out)
    }

    fn set_link(&self, name: &str, run: u64, link: Link) {
        self.current(name, run, |slot| {
            if slot.link != link {
                slot.link = link;
                slot.tell_wait();
            }
        });
    }

    /// Stop trying: the relay said no, or another listener took over.
    fn give_up(&self, name: &str, run: u64, link: Link) {
        self.current(name, run, |slot| {
            slot.stop = None;
            slot.halt(link);
        });
    }

    fn connected(&self, name: &str, run: u64, relay: mpsc::UnboundedSender<String>, told: (bool, Option<String>)) -> bool {
        self.current(name, run, |slot| {
            slot.relay = Some(relay);
            slot.hello = None;
            // The relay sends everything not acknowledged again on a new connection.
            slot.held.clear();
            slot.told = Some(told);
            slot.link = Link::Listening;
            slot.tell_wait();
            // A chat that came or went while this connected.
            if slot.wait.is_some() {
                slot.tell_chat();
            } else if slot.told.as_ref().is_some_and(|t| t.0) {
                slot.to_relay(json!({ "type": "chat", "waiting": false }));
                slot.told = Some((false, None));
                slot.held.clear();
            }
        })
        .is_some()
    }

    fn disconnected(&self, name: &str, run: u64) {
        self.current(name, run, |slot| slot.relay = None);
    }

    /// A frame from the relay.
    fn on_relay_frame(&self, name: &str, run: u64, mut frame: Value) {
        let mut st = self.lock();
        if frame["type"] == "hello" {
            if let Some(presence) = frame["presence"].as_object() {
                st.order = presence.keys().cloned().collect();
            }
        }
        let Some(slot) = st.claudes.get_mut(name).filter(|s| s.run == run) else { return };
        match frame["type"].as_str() {
            Some("hello") => {
                // How the Tandem Listener's own previous connection ended means
                // nothing to the chat.
                if let Some(o) = frame.as_object_mut() {
                    o.remove("last_stop");
                }
                if let Some(wait) = slot.wait.as_mut() {
                    let _ = wait.tx.send(Out::Text(frame.to_string()));
                    wait.hello_sent = true;
                }
                slot.hello = Some(frame);
            }
            Some("deliver") => {
                slot.held.push(frame.clone());
                if let Some(wait) = slot.wait.as_mut() {
                    let (ids, closes) = give(wait, &frame);
                    if !ids.is_empty() || !closes.is_empty() {
                        let id_set = ids.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
                        let close_set = closes.iter().map(close_key).collect();
                        prune(&mut slot.held, &id_set, &close_set);
                        slot.to_relay(json!({ "type": "ack", "ids": ids, "closes": closes }));
                    }
                }
            }
            _ => {
                if let Some(wait) = &slot.wait {
                    let _ = wait.tx.send(Out::Text(frame.to_string()));
                }
            }
        }
        drop(st);
        self.bump();
    }

    /// A chat's wait is connected and proved itself. Returns its id.
    fn attach(&self, name: &str, session: Option<String>, tx: mpsc::UnboundedSender<Out>) -> u64 {
        let mut st = self.lock();
        st.next_wait += 1;
        let id = st.next_wait;
        if let Some(slot) = st.claudes.get_mut(name) {
            if let Some(old) = slot.wait.take() {
                let _ = old.tx.send(Out::Close(CLOSE_TAKEN_OVER, "another tandem wait for this Claude took over"));
            }
            if session.is_some() {
                slot.last_session = session.clone();
            }
            let mut wait = Wait { id, tx, session, handed: false, given: HashSet::new(), acked: HashSet::new(), hello_sent: false };
            let _ = wait.tx.send(Out::Text(tray_frame(slot).to_string()));
            if let Some(hello) = &slot.hello {
                let _ = wait.tx.send(Out::Text(hello.to_string()));
                wait.hello_sent = true;
            }
            for frame in &slot.held {
                give(&mut wait, frame);
            }
            slot.wait = Some(wait);
            slot.tell_chat();
        }
        drop(st);
        self.bump();
        id
    }

    /// A chat's wait left. `how`: handed, closed or dropped, as the relay records a listener's end.
    fn detach(&self, name: &str, id: u64, how: &'static str) {
        let left = {
            let mut st = self.lock();
            let Some(slot) = st.claudes.get_mut(name) else { return };
            if slot.wait.as_ref().map(|w| w.id) != Some(id) {
                return;
            }
            let wait = slot.wait.take().expect("checked");
            slot.left += 1;
            (slot.left, if wait.handed { "handed" } else { how })
        };
        self.bump();
        let host = self.clone();
        let name = name.to_string();
        self.inner.runtime.spawn(async move {
            tokio::time::sleep(CHAT_GRACE).await;
            let mut st = host.lock();
            let Some(slot) = st.claudes.get_mut(&name) else { return };
            if slot.left == left.0 && slot.wait.is_none() && slot.told.as_ref().is_some_and(|t| t.0) && slot.relay.is_some() {
                slot.to_relay(json!({ "type": "chat", "waiting": false, "how": left.1 }));
                slot.told = Some((false, None));
                // The relay queues again what it handed over and no chat took.
                slot.held.clear();
                drop(st);
                host.bump();
            }
        });
    }

    /// A frame from a chat's wait.
    fn on_wait_frame(&self, name: &str, id: u64, text: &str) {
        let Ok(frame) = serde_json::from_str::<Value>(text) else { return };
        let mut st = self.lock();
        let Some(slot) = st.claudes.get_mut(name) else { return };
        let Some(wait) = slot.wait.as_mut().filter(|w| w.id == id) else { return };
        match frame["type"].as_str() {
            Some("ack") => {
                let ids: Vec<Value> = frame["ids"].as_array().cloned().unwrap_or_default();
                let closes: Vec<Value> = frame["closes"].as_array().cloned().unwrap_or_default();
                let id_set: HashSet<String> = ids.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
                let close_set: HashSet<String> = closes.iter().map(close_key).collect();
                wait.acked.extend(id_set.iter().cloned());
                wait.acked.extend(close_set.iter().cloned());
                prune(&mut slot.held, &id_set, &close_set);
                slot.to_relay(json!({ "type": "ack", "ids": ids, "closes": closes }));
            }
            Some("done") => {
                wait.handed = true;
                slot.to_relay(json!({ "type": "done" }));
            }
            _ => return,
        }
        drop(st);
        self.bump();
    }

    /// Check a wait's proof. Learns of a Claude it did not know when this PC
    /// has its secret, and starts listening for it.
    fn check_wait(&self, name: &str, nonce: &str, proof: &str) -> Result<(), StatusCode> {
        if self.inner.nonces.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|n| n == nonce) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        let used = |host: &Host| {
            let mut used = host.inner.nonces.lock().unwrap_or_else(|e| e.into_inner());
            used.push_back(nonce.to_string());
            if used.len() > 512 {
                used.pop_front();
            }
        };
        let mut st = self.lock();
        if st.closing {
            return Err(StatusCode::SERVICE_UNAVAILABLE);
        }
        let known = st.claudes.get(name).map(|s| s.secret.clone());
        if let Some(secret) = &known {
            if same(&prove("tandem-wait-v1", secret, nonce), proof) {
                used(self);
                return Ok(());
            }
        }
        // Not known, or the secret was rotated since: read it from the store again.
        let fresh = match secret::stored(name) {
            Ok(Some(secret::Stored::Plain(secret))) => secret,
            _ => return Err(if known.is_some() { StatusCode::UNAUTHORIZED } else { StatusCode::NOT_FOUND }),
        };
        if !same(&prove("tandem-wait-v1", &fresh, nonce), proof) {
            return Err(StatusCode::UNAUTHORIZED);
        }
        used(self);
        match st.claudes.get_mut(name) {
            Some(slot) => {
                slot.secret = fresh;
                if slot.on {
                    slot.halt(Link::Stopped);
                    self.launch(name, slot);
                }
            }
            None => {
                let mut slot = Slot::new(fresh);
                self.launch(name, &mut slot);
                st.claudes.insert(name.to_string(), slot);
            }
        }
        drop(st);
        self.bump();
        Ok(())
    }

    fn secret_of(&self, name: &str) -> Option<String> {
        self.lock().claudes.get(name).map(|s| s.secret.clone())
    }
}

// ------------------------------------------------------------ the relay ----

async fn relay_task(host: Host, name: String, run: u64, mut stop: watch::Receiver<bool>) {
    let mut attempt = 0usize;
    loop {
        let Some((secret, told)) = ({
            let st = host.lock();
            st.claudes.get(&name).filter(|s| s.run == run).map(|s| {
                (s.secret.clone(), (s.wait.is_some(), s.wait.as_ref().and_then(|w| w.session.clone())))
            })
        }) else {
            return;
        };
        let relay = match config::load().and_then(|c| config::relay(&c)) {
            Ok(relay) => relay,
            Err(e) => return host.give_up(&name, run, Link::Failed(format!("{e:#}"))),
        };
        let chat = if told.0 { "1" } else { "0" };
        let extra = [("via", "tray"), ("chat", chat)];
        let connecting = net::connect_with(&relay, &name, Some("listen"), told.1.as_deref(), &extra, &secret);
        let result = tokio::select! {
            _ = stop.changed() => return,
            result = connecting => result,
        };
        match result {
            Err(ConnectError::Unauthorized) => return host.give_up(&name, run, Link::Refused),
            Err(ConnectError::Refused(code)) => host.set_link(&name, run, Link::Unreachable(format!("the relay answered HTTP {code}"))),
            Err(ConnectError::Unreachable(why)) => host.set_link(&name, run, Link::Unreachable(why)),
            Ok(mut socket) => {
                attempt = 0;
                let (tx, mut out) = mpsc::unbounded_channel();
                if !host.connected(&name, run, tx, told) {
                    net::close(&mut socket).await;
                    return;
                }
                let end = pump(&host, &name, run, &mut socket, &mut out, &mut stop).await;
                host.disconnected(&name, run);
                match end {
                    End::Stop => {
                        net::close(&mut socket).await;
                        return;
                    }
                    End::Replaced => return host.give_up(&name, run, Link::Replaced),
                    End::Dropped(why) => host.set_link(&name, run, Link::Unreachable(format!("connection lost ({why})"))),
                }
            }
        }
        let wait = Duration::from_secs(RETRY[attempt.min(RETRY.len() - 1)]);
        attempt += 1;
        tokio::select! {
            _ = stop.changed() => return,
            _ = tokio::time::sleep(wait) => {}
        }
    }
}

async fn pump(
    host: &Host,
    name: &str,
    run: u64,
    socket: &mut Socket,
    out: &mut mpsc::UnboundedReceiver<String>,
    stop: &mut watch::Receiver<bool>,
) -> End {
    let mut ping = tokio::time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            _ = stop.changed() => {
                // What was queued before the stop goes out first (a Quit's notice).
                while let Ok(text) = out.try_recv() {
                    if net::send_text(socket, text).await.is_err() {
                        break;
                    }
                }
                return End::Stop;
            }
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE_LIMIT {
                    return End::Dropped("the relay stopped answering".into());
                }
                if let Err(why) = net::send_ping(socket).await {
                    return End::Dropped(why);
                }
            }
            text = out.recv() => match text {
                Some(text) => {
                    if let Err(why) = net::send_text(socket, text).await {
                        return End::Dropped(why);
                    }
                }
                None => return End::Stop,
            },
            incoming = net::next(socket) => match incoming {
                Incoming::Pong | Incoming::Other => heard = Instant::now(),
                Incoming::Closed { code, reason } => {
                    if code == net::CLOSE_REPLACED {
                        return End::Replaced;
                    }
                    return End::Dropped(if reason.is_empty() { format!("code {code}") } else { reason });
                }
                Incoming::Json(frame) => {
                    heard = Instant::now();
                    host.on_relay_frame(name, run, frame);
                }
            },
        }
    }
}

// ------------------------------------------------------- the local side ----

enum Route {
    Wait { name: String, session: Option<String>, nonce: String },
    Control,
}

/// The query of a request, decoded. Only what Tandem itself sends is understood.
fn query(request: &Request) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for pair in request.uri().query().unwrap_or("").split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            out.insert(k.to_string(), decode(v));
        }
    }
    out
}

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let digit = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (digit(bytes[i + 1]), digit(bytes[i + 2])) {
                out.push(hi * 16 + lo);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn refuse(status: StatusCode) -> ErrorResponse {
    let mut response = ErrorResponse::new(Some(status.canonical_reason().unwrap_or("refused").to_string()));
    *response.status_mut() = status;
    response
}

impl Host {
    fn route(&self, request: &Request) -> Result<Route, StatusCode> {
        let q = query(request);
        let hex = |s: &str, min: usize, max: usize| (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit());
        match request.uri().path() {
            "/wait" => {
                let name = q.get("client").cloned().unwrap_or_default();
                let nonce = q.get("nonce").cloned().unwrap_or_default();
                let proof = q.get("proof").cloned().unwrap_or_default();
                if !is_claude(&name) || !hex(&nonce, 16, 128) || !hex(&proof, 64, 64) {
                    return Err(StatusCode::BAD_REQUEST);
                }
                let session = q.get("session").filter(|s| is_session(s)).cloned();
                self.check_wait(&name, &nonce, &proof)?;
                Ok(Route::Wait { name, session, nonce })
            }
            "/control" => {
                if same(q.get("token").map(String::as_str).unwrap_or(""), &self.inner.token) {
                    Ok(Route::Control)
                } else {
                    Err(StatusCode::UNAUTHORIZED)
                }
            }
            _ => Err(StatusCode::NOT_FOUND),
        }
    }

    async fn connection(self, tcp: TcpStream) {
        let mut route = None;
        let callback = |request: &Request, response: Response| match self.route(request) {
            Ok(r) => {
                route = Some(r);
                Ok(response)
            }
            Err(status) => Err(refuse(status)),
        };
        let accepted = tokio::time::timeout(Duration::from_secs(10), tokio_tungstenite::accept_hdr_async(MaybeTlsStream::Plain(tcp), callback)).await;
        let Ok(Ok(socket)) = accepted else { return };
        match route {
            Some(Route::Wait { name, session, nonce }) => self.serve_wait(socket, name, session, nonce).await,
            Some(Route::Control) => self.serve_control(socket).await,
            None => {}
        }
    }

    async fn serve_wait(&self, mut socket: Socket, name: String, session: Option<String>, nonce: String) {
        let Some(secret) = self.secret_of(&name) else { return };
        let hello = json!({ "type": "host", "proof": prove("tandem-host-v1", &secret, &nonce), "version": VERSION });
        if net::send_json(&mut socket, &hello).await.is_err() {
            return;
        }
        let (tx, mut rx) = mpsc::unbounded_channel();
        let id = self.attach(&name, session, tx);
        let how = loop {
            tokio::select! {
                incoming = socket.next() => match incoming {
                    None | Some(Err(_)) => break "dropped",
                    Some(Ok(Message::Text(text))) => {
                        if text.as_str() == "ping" {
                            if socket.send(Message::text("pong")).await.is_err() {
                                break "dropped";
                            }
                        } else {
                            self.on_wait_frame(&name, id, text.as_str());
                        }
                    }
                    Some(Ok(Message::Close(_))) => break "closed",
                    Some(Ok(_)) => {}
                },
                out = rx.recv() => match out {
                    Some(Out::Text(text)) => {
                        if socket.send(Message::text(text)).await.is_err() {
                            break "dropped";
                        }
                    }
                    Some(Out::Close(code, why)) => {
                        let frame = CloseFrame { code: CloseCode::from(code), reason: why.into() };
                        let _ = tokio::time::timeout(Duration::from_secs(2), socket.close(Some(frame))).await;
                        break "closed";
                    }
                    None => break "closed",
                },
            }
        };
        self.detach(&name, id, how);
    }

    async fn serve_control(&self, mut socket: Socket) {
        let mut changed = self.subscribe();
        if net::send_json(&mut socket, &self.state_json()).await.is_err() {
            return;
        }
        loop {
            tokio::select! {
                incoming = socket.next() => match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let Ok(cmd) = serde_json::from_str::<Value>(text.as_str()) else { continue };
                        let claude = cmd["claude"].as_str().filter(|c| is_claude(c));
                        match cmd["cmd"].as_str() {
                            Some("start") => self.start(claude),
                            Some("stop") => self.stop(claude),
                            Some("toggle") => self.toggle(),
                            Some("forget") => {
                                if let Some(name) = claude {
                                    let _ = self.forget(name);
                                }
                            }
                            _ => {}
                        }
                        if net::send_json(&mut socket, &self.state_json()).await.is_err() {
                            return;
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return,
                    Some(Ok(_)) => {}
                },
                result = changed.changed() => {
                    if result.is_err() || net::send_json(&mut socket, &self.state_json()).await.is_err() {
                        return;
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------ the start ----

/// Proof that this process holds a client's secret, without sending it.
fn prove(purpose: &str, secret: &str, nonce: &str) -> String {
    secret::hex(&Sha256::digest(format!("{purpose}\n{secret}\n{nonce}").as_bytes()))
}

/// Compare without stopping at the first difference.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    // A failing system random source leaves zeros; the token is then still
    // only readable by this user, like the secret itself.
    let _ = getrandom::fill(&mut buf);
    secret::hex(&buf)
}

/// Where a running Tandem Listener says where it answers.
#[derive(Clone, Debug)]
pub struct Info {
    pub port: u16,
    pub pid: u32,
    pub token: String,
}

fn info_path() -> Result<PathBuf> {
    Ok(config::dir()?.join("listener.json"))
}

/// What `listener.json` says, if there is one.
pub fn read_info() -> Option<Info> {
    let text = std::fs::read_to_string(info_path().ok()?).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    Some(Info {
        port: u16::try_from(v["port"].as_u64()?).ok()?,
        pid: v["pid"].as_u64().unwrap_or(0) as u32,
        token: v["token"].as_str()?.to_string(),
    })
}

fn write_info(port: u16, token: &str) -> Result<()> {
    let dir = config::dir()?;
    std::fs::create_dir_all(&dir).with_context(|| format!("cannot create {}", dir.display()))?;
    let path = dir.join("listener.json");
    let tmp = dir.join("listener.json.tmp");
    let text = json!({ "port": port, "pid": std::process::id(), "token": token, "version": VERSION }).to_string() + "\n";
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    {
        use std::io::Write;
        let mut file = options.open(&tmp).with_context(|| format!("cannot write {}", tmp.display()))?;
        file.write_all(text.as_bytes())?;
    }
    std::fs::rename(&tmp, &path).with_context(|| format!("cannot write {}", path.display()))?;
    Ok(())
}

fn quit_path() -> Result<PathBuf> {
    Ok(config::dir()?.join("listener-quit.json"))
}

/// When the Tandem Listener on this PC was last quit (milliseconds since
/// 1970), if no Tandem Listener has started here since. `tandem wait` does not
/// start while this stands, so a chat that missed its exit code 9 cannot start
/// listening again by mistake.
pub fn quit_mark() -> Option<i64> {
    let text = std::fs::read_to_string(quit_path().ok()?).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    v["at"].as_i64()
}

fn write_quit_mark() -> Result<()> {
    let text = json!({ "at": crate::now_ms(), "version": VERSION }).to_string() + "\n";
    std::fs::write(quit_path()?, text)?;
    Ok(())
}

fn clear_quit_mark() {
    if let Ok(path) = quit_path() {
        let _ = std::fs::remove_file(path);
    }
}

/// Being the one Tandem Listener of this user. Released when dropped, or when
/// the process ends however it ends.
pub struct Claim {
    _file: std::fs::File,
}

/// Become this user's Tandem Listener. None when one already runs.
pub fn claim() -> Result<Option<Claim>> {
    let dir = config::dir()?;
    std::fs::create_dir_all(&dir).with_context(|| format!("cannot create {}", dir.display()))?;
    let path = dir.join("listener.lock");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .with_context(|| format!("cannot open {}", path.display()))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(Claim { _file: file })),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(e)) => Err(e).with_context(|| format!("cannot lock {}", path.display())),
    }
}

/// Start the Tandem Listener: answer on 127.0.0.1, say where in
/// `listener.json`, and start listening for every Claude this PC has a secret
/// for. Must be called inside a tokio runtime, which then runs it.
pub async fn serve(claim: Claim) -> Result<Host> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.context("cannot open a port on 127.0.0.1")?;
    let port = listener.local_addr()?.port();
    let token = random_hex(32);
    write_info(port, &token)?;
    // Started again after a Quit: waits may start again.
    clear_quit_mark();
    let (changed, _) = watch::channel(0u64);
    let host = Host {
        inner: Arc::new(Inner {
            state: Mutex::new(State::default()),
            changed,
            runtime: tokio::runtime::Handle::current(),
            token,
            port,
            nonces: Mutex::new(VecDeque::new()),
            _claim: Mutex::new(Some(claim)),
        }),
    };
    host.start(None);
    let server = host.clone();
    tokio::spawn(async move {
        loop {
            match listener.accept().await {
                Ok((tcp, _)) => {
                    tokio::spawn(server.clone().connection(tcp));
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(200)).await,
            }
        }
    });
    Ok(host)
}

/// Send a command to the Tandem Listener that already runs, and return its state.
pub async fn ask_running(cmd: Value) -> Result<Value> {
    let info = read_info().context("the Tandem Listener that runs did not say where it answers")?;
    let url = format!("ws://127.0.0.1:{}/control?token={}", info.port, info.token);
    let (mut socket, _) = tokio::time::timeout(Duration::from_secs(5), tokio_tungstenite::connect_async(url))
        .await
        .context("the running Tandem Listener did not answer")?
        .context("cannot reach the running Tandem Listener")?;
    // The first frame is its state before the command; the answer follows it.
    let mut seen = 0;
    net::send_json(&mut socket, &cmd).await.map_err(anyhow::Error::msg)?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match tokio::time::timeout_at(deadline, net::next(&mut socket)).await {
            Ok(Incoming::Json(v)) if v["type"] == "state" => {
                seen += 1;
                if seen == 2 {
                    net::close(&mut socket).await;
                    return Ok(v);
                }
            }
            Ok(Incoming::Closed { .. }) | Err(_) => anyhow::bail!("the running Tandem Listener did not answer"),
            Ok(_) => {}
        }
    }
}

/// Whether a Tandem Listener answers on this PC right now.
pub async fn is_running() -> bool {
    let Some(info) = read_info() else { return false };
    matches!(
        tokio::time::timeout(Duration::from_secs(1), TcpStream::connect(("127.0.0.1", info.port))).await,
        Ok(Ok(_))
    )
}

// ------------------------------------------------------------- the wait ----

#[derive(Debug)]
pub enum WaitError {
    /// No Tandem Listener answers on this PC.
    NotRunning,
    /// It answers, and refused this wait; the words say why.
    Refused(String),
}

/// Connect a chat's wait to the Tandem Listener, and check it is the real one.
pub async fn connect_wait(client: &str, session: Option<&str>, secret: &str) -> Result<Socket, WaitError> {
    let info = read_info().ok_or(WaitError::NotRunning)?;
    let nonce = random_hex(16);
    let mut url = format!(
        "ws://127.0.0.1:{}/wait?client={client}&nonce={nonce}&proof={}",
        info.port,
        prove("tandem-wait-v1", secret, &nonce)
    );
    if let Some(session) = session.filter(|s| is_session(s)) {
        url.push_str("&session=");
        url.push_str(&session.replace(' ', "%20"));
    }
    let mut socket = match tokio::time::timeout(Duration::from_secs(5), tokio_tungstenite::connect_async(url)).await {
        Ok(Ok((socket, _))) => socket,
        Ok(Err(WsError::Http(response))) => {
            return Err(match response.status().as_u16() {
                401 => WaitError::Refused(format!(
                    "the Tandem Listener holds a different secret for {client} than this tandem does. Quit the Tandem Listener (its tray icon) and start it again"
                )),
                404 => WaitError::Refused(format!("the Tandem Listener finds no secret for {client} on this PC")),
                _ => WaitError::NotRunning,
            })
        }
        _ => return Err(WaitError::NotRunning),
    };
    // The real Tandem Listener proves it holds the same secret.
    let expected = prove("tandem-host-v1", secret, &nonce);
    match tokio::time::timeout(Duration::from_secs(5), net::next(&mut socket)).await {
        Ok(Incoming::Json(v)) if v["type"] == "host" && same(v["proof"].as_str().unwrap_or(""), &expected) => Ok(socket),
        _ => {
            net::close(&mut socket).await;
            Err(WaitError::NotRunning)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wait() -> (Wait, mpsc::UnboundedReceiver<Out>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (Wait { id: 1, tx, session: None, handed: false, given: HashSet::new(), acked: HashSet::new(), hello_sent: false }, rx)
    }

    fn frame(ids: &[&str], closes: &[&str]) -> Value {
        json!({
            "type": "deliver",
            "operator": "Sam",
            "messages": ids.iter().map(|id| json!({ "id": id, "text": "x" })).collect::<Vec<_>>(),
            "closed_by_peer": closes.iter().map(|t| json!({ "thread": t })).collect::<Vec<_>>(),
        })
    }

    fn sent(rx: &mut mpsc::UnboundedReceiver<Out>) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(Out::Text(t)) = rx.try_recv() {
            out.push(serde_json::from_str(&t).unwrap());
        }
        out
    }

    #[test]
    fn a_wait_gets_each_message_once_and_acked_ones_are_acked_again() {
        let (mut w, mut rx) = wait();
        assert_eq!(give(&mut w, &frame(&["a", "b"], &["t1"])), (vec![], vec![]));
        let got = sent(&mut rx);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0]["messages"].as_array().unwrap().len(), 2);
        // The same frame again (a reconnect): nothing new to hand over.
        give(&mut w, &frame(&["a", "b"], &["t1"]));
        assert!(sent(&mut rx).is_empty());
        // It acknowledged a and the close; the relay sends them again with c.
        w.acked.insert("a".into());
        w.acked.insert(close_key(&json!("t1")));
        let (ids, closes) = give(&mut w, &frame(&["a", "c"], &["t1"]));
        assert_eq!(ids, vec![json!("a")]);
        assert_eq!(closes, vec![json!("t1")]);
        let got = sent(&mut rx);
        assert_eq!(got[0]["messages"], json!([{ "id": "c", "text": "x" }]));
        assert_eq!(got[0]["closed_by_peer"], json!([]));
    }

    #[test]
    fn acknowledged_messages_leave_the_held_frames() {
        let mut held = vec![frame(&["a", "b"], &[]), frame(&["c"], &["t1"])];
        prune(&mut held, &["a".to_string(), "c".to_string()].into(), &HashSet::new());
        assert_eq!(held.len(), 2);
        assert_eq!(held[0]["messages"], json!([{ "id": "b", "text": "x" }]));
        prune(&mut held, &["b".to_string()].into(), &[close_key(&json!("t1"))].into());
        assert!(held.is_empty());
    }

    #[test]
    fn proofs_differ_by_purpose_and_nonce() {
        let a = prove("tandem-wait-v1", "s", "n1");
        assert_eq!(a.len(), 64);
        assert_ne!(a, prove("tandem-host-v1", "s", "n1"));
        assert_ne!(a, prove("tandem-wait-v1", "s", "n2"));
        assert!(same(&a, &prove("tandem-wait-v1", "s", "n1")));
        assert!(!same(&a, &a[..63]));
    }

    #[test]
    fn words_for_the_tray() {
        let v = |link: Link, chat: bool, held: usize| ClaudeView { name: "claude-a".into(), on: true, link, chat, session: None, held }.words();
        assert_eq!(v(Link::Listening, true, 0), "listening, chat waiting");
        assert_eq!(v(Link::Listening, false, 0), "listening, chat not waiting");
        assert_eq!(v(Link::Listening, false, 1), "listening, 1 message waits for its chat");
        assert_eq!(v(Link::Listening, false, 3), "listening, 3 messages wait for its chat");
        assert_eq!(v(Link::Stopped, false, 0), "stopped");
        assert_eq!(decode("a%20b+c"), "a b c");
    }
}

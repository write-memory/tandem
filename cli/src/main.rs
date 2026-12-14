//! tandem: the listener and sender each Claude session runs.
//!
//!   tandem listen --as claude-a                  wait for messages, print them, exit 0
//!   tandem send   --as claude-a --file note.txt  post one message to the relay
//!   tandem status --as claude-a [id]             who is listening, or one message's receipt
//!
//! Exit codes: 0 done, 1 error, 2 bad usage, 3 nothing arrived before --timeout,
//! 4 another listener took over, 5 the relay refused the message, 6 the relay
//! refused this PC's secret.

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use std::io::{IsTerminal, Read, Write};
use std::path::PathBuf;
use std::time::Duration;
use tandem_core::net::{self, ConnectError, Incoming, Socket};
use tandem_core::secret::Stored;
use tandem_core::{config, is_claude, is_client, secret, stamps, text_hash, CONSOLE, OPERATOR};
use tokio::time::Instant;

const EXIT_ERROR: i32 = 1;
const EXIT_TIMEOUT: i32 = 3;
const EXIT_REPLACED: i32 = 4;
const EXIT_REFUSED: i32 = 5;
const EXIT_UNAUTHORIZED: i32 = 6;

const PING_EVERY: Duration = Duration::from_secs(25);
const SILENCE_LIMIT: Duration = Duration::from_secs(70);
/// After a delivery the listener waits this long for more before it exits, so
/// messages sent close together arrive in one run.
const SETTLE: Duration = Duration::from_millis(1500);
/// It never waits longer than this in total once something has arrived.
const SETTLE_MAX: Duration = Duration::from_secs(8);

#[derive(Parser)]
#[command(name = "tandem", version, about = "Listener and sender for the Tandem relay", disable_help_subcommand = true)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Create this PC's secret for a client and print its fingerprint (the secret itself is never shown)
    Init {
        /// console, or the name of one of the two Claudes (for example claude-a)
        #[arg(long = "as", value_name = "CLIENT")]
        client: String,
        /// Relay address, for example wss://tandem-relay.example.workers.dev
        #[arg(long, value_name = "ADDRESS")]
        relay: Option<String>,
        /// Replace an existing secret with a new one
        #[arg(long)]
        rotate: bool,
        /// Console only: keep the secret under a passphrase, which the console then asks for each time it opens
        #[arg(long)]
        passphrase: bool,
        /// Like --passphrase, but take it from the first line of standard input instead of asking. For scripts
        #[arg(long = "passphrase-stdin", conflicts_with = "passphrase")]
        passphrase_stdin: bool,
    },
    /// Print a client's fingerprint again
    Fingerprint {
        #[arg(long = "as", value_name = "CLIENT")]
        client: Option<String>,
    },
    /// Wait for messages for this Claude, print them and exit
    Listen {
        #[arg(long = "as", value_name = "CLIENT")]
        client: Option<String>,
        /// Give up after this many seconds (exit code 3). Without it, wait until a message arrives
        #[arg(long, value_name = "SECONDS")]
        timeout: Option<u64>,
    },
    /// Send one message. Text comes from --file, standard input, or the arguments
    Send {
        #[arg(long = "as", value_name = "CLIENT")]
        client: Option<String>,
        /// The id of the message this one answers. Each message can be answered once
        #[arg(long = "reply-to", value_name = "ID")]
        reply_to: Option<String>,
        /// Who it is for. Leave out for the other Claude. The operator's name makes it a note only the console shows
        #[arg(long, value_name = "NAME")]
        to: Option<String>,
        /// With --to <operator>: a question that needs the operator's yes or no
        #[arg(long)]
        ask: bool,
        /// Read the message from this UTF-8 file
        #[arg(long, value_name = "PATH")]
        file: Option<PathBuf>,
        /// The message
        text: Vec<String>,
    },
    /// Check the relay and see who is listening. With a message id: what became of that message
    Status {
        #[arg(long = "as", value_name = "CLIENT")]
        client: Option<String>,
        /// A message id
        id: Option<String>,
    },
}

fn main() {
    let cli = Cli::parse();
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("[tandem] error: {e}");
            std::process::exit(EXIT_ERROR);
        }
    };
    let code = match runtime.block_on(run(cli.command)) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("[tandem] error: {e:#}");
            EXIT_ERROR
        }
    };
    let _ = std::io::stdout().flush();
    std::process::exit(code);
}

async fn run(command: Command) -> Result<i32> {
    match command {
        Command::Init { client, relay, rotate, passphrase, passphrase_stdin } => {
            let lock = match (passphrase, passphrase_stdin) {
                (false, false) => Lock::None,
                (_, true) => Lock::FromStdin,
                _ => Lock::Ask,
            };
            init(&client, relay, rotate, lock)
        }
        Command::Fingerprint { client } => {
            let client = any_client(client)?;
            println!("{}", secret::require(&client)?.fingerprint());
            Ok(0)
        }
        Command::Listen { client, timeout } => listen(&claude(client)?, timeout).await,
        Command::Send { client, reply_to, to, ask, file, text } => {
            send(&claude(client)?, Outgoing { reply_to, to, ask }, file, text).await
        }
        Command::Status { client, id: None } => status(&any_client(client)?).await,
        Command::Status { client, id: Some(id) } => receipt(&claude(client)?, &id).await,
    }
}

/// The client named with --as, else TANDEM_CLIENT, else the one saved by `tandem init`.
fn any_client(flag: Option<String>) -> Result<String> {
    let name = match flag {
        Some(name) => name,
        None => match std::env::var("TANDEM_CLIENT") {
            Ok(name) if !name.trim().is_empty() => name.trim().to_string(),
            _ => match config::load()?.client {
                Some(name) => name,
                None => bail!("say which client with --as: console, or the name of one of the two Claudes"),
            },
        },
    };
    if !is_client(&name) {
        bail!("\"{name}\" is not a client name. Use console, or a Claude name made of lowercase letters, digits and hyphens");
    }
    Ok(name)
}

fn claude(flag: Option<String>) -> Result<String> {
    let name = any_client(flag)?;
    if !is_claude(&name) {
        bail!("only the two Claudes listen and send. The console is the Tandem window");
    }
    Ok(name)
}

fn key_name(client: &str) -> String {
    format!("TANDEM_KEY_{}", client.to_ascii_uppercase().replace('-', "_"))
}

/// Keep newlines and tabs, replace other control characters.
fn clean(text: &str) -> String {
    text.replace("\r\n", "\n")
        .chars()
        .map(|c| if c == '\n' || c == '\t' || !c.is_control() { c } else { '\u{FFFD}' })
        .collect()
}

/// For names and other values that must stay on one line.
fn one_line(text: &str) -> String {
    clean(text).replace(['\n', '\t'], " ")
}

/// The operator's name as the relay gives it, or a plain word when it does not.
fn operator_in(value: &Value) -> String {
    one_line(value["operator"].as_str().unwrap_or("the operator"))
}

fn plural(n: u64, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

// ------------------------------------------------------------------ init ----

/// Whether `init` is to keep the secret under a passphrase, and where the passphrase comes from.
enum Lock {
    None,
    Ask,
    FromStdin,
}

fn init(client: &str, relay: Option<String>, rotate: bool, lock: Lock) -> Result<i32> {
    if !is_client(client) {
        bail!("\"{client}\" is not a client name. Use console, or a Claude name made of lowercase letters, digits and hyphens");
    }
    // Everything that can go wrong with the passphrase is settled before anything is saved.
    let passphrase = match lock {
        Lock::None => None,
        _ if client != CONSOLE => {
            bail!("a passphrase is for the console. A Claude's listener runs unattended and could not type one")
        }
        lock => {
            secret::check_can_lock(client, rotate)?;
            Some(ask_passphrase(matches!(lock, Lock::FromStdin))?)
        }
    };
    let mut cfg = config::load()?;
    if let Some(address) = relay {
        cfg.relay = Some(config::normalize_relay(&address)?);
    }
    if is_claude(client) && cfg.client.is_none() {
        cfg.client = Some(client.to_string());
    }
    config::save(&cfg)?;

    let created = secret::create(client, rotate, passphrase.as_deref())?;
    println!("client       {client}");
    println!(
        "secret       {} in {}{}",
        if created.fresh { "created" } else { "already there, kept" },
        secret::store_name(),
        if created.locked { ", under a passphrase" } else { "" }
    );
    println!("relay        {}", cfg.relay.as_deref().unwrap_or("not set yet (add --relay <address>)"));
    println!("fingerprint  {}", created.fingerprint);
    println!();
    println!("Next: enroll the fingerprint on the relay as {}.", key_name(client));
    println!("The fingerprint is not the secret. It cannot be used to connect, so it is safe to paste.");
    if created.locked && created.fresh {
        println!("The console asks for the passphrase each time it opens. If it is ever forgotten, run this again with --rotate and enroll the new fingerprint.");
    }
    Ok(0)
}

/// The new passphrase: typed twice without being shown, or one line of standard input.
fn ask_passphrase(from_stdin: bool) -> Result<String> {
    if from_stdin {
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        let passphrase = line.trim_end_matches(['\r', '\n']).to_string();
        check_passphrase(&passphrase)?;
        return Ok(passphrase);
    }
    let no_terminal = "the passphrase could not be read from this terminal. Run this in a terminal window of your own";
    let first = rpassword::prompt_password("Passphrase for the Tandem console (not shown as you type): ").context(no_terminal)?;
    check_passphrase(&first)?;
    let again = rpassword::prompt_password("Again: ").context(no_terminal)?;
    if first != again {
        bail!("the two entries differ. Nothing was changed");
    }
    Ok(first)
}

fn check_passphrase(passphrase: &str) -> Result<()> {
    if !passphrase.chars().all(|c| (' '..='~').contains(&c)) {
        bail!("use plain letters, digits, spaces and punctuation, so the passphrase can be typed the same way in the console window. Nothing was changed");
    }
    if passphrase.trim() != passphrase {
        bail!("the passphrase must not start or end with a space. Nothing was changed");
    }
    if passphrase.chars().count() < secret::PASSPHRASE_MIN {
        bail!(
            "the passphrase needs at least {} characters. Four or more unrelated words work well. Nothing was changed",
            secret::PASSPHRASE_MIN
        );
    }
    Ok(())
}

// ---------------------------------------------------------------- listen ----

enum Outcome {
    Delivered,
    TimedOut,
    Replaced,
    Dropped(String),
}

async fn listen(client: &str, timeout: Option<u64>) -> Result<i32> {
    let relay = config::relay(&config::load()?)?;
    let secret = secret::load(client)?;
    let deadline = timeout.map(|s| Instant::now() + Duration::from_secs(s));
    let waits = [1u64, 2, 5, 10, 15];
    let mut attempt = 0usize;
    let mut announced = false;

    loop {
        if past(deadline) {
            return Ok(timed_out(client, timeout));
        }
        let connecting = net::connect(&relay, client, Some("listen"), &secret);
        let connected = match deadline {
            Some(d) => match tokio::time::timeout_at(d, connecting).await {
                Ok(result) => result,
                Err(_) => return Ok(timed_out(client, timeout)),
            },
            None => connecting.await,
        };
        match connected {
            Err(ConnectError::Unauthorized) => {
                eprintln!("[tandem] the relay refused this PC's secret for {client}.");
                eprintln!("[tandem] Its fingerprint is not enrolled on the relay, the secret was rotated,");
                eprintln!("[tandem] or {client} is not one of the two Claude names the relay is set up with.");
                eprintln!("[tandem] Show the fingerprint with: tandem fingerprint --as {client}");
                return Ok(EXIT_UNAUTHORIZED);
            }
            Err(ConnectError::Refused(code)) => bail!("the relay answered HTTP {code}. Check the relay address"),
            Err(ConnectError::Unreachable(why)) => {
                if attempt == 0 {
                    eprintln!("[tandem] relay not reachable ({why}). Retrying.");
                }
            }
            Ok(mut socket) => {
                attempt = 0;
                if !announced {
                    eprintln!("[tandem] listening as {client}");
                    announced = true;
                }
                match session(&mut socket, client, deadline).await {
                    Outcome::Delivered => return Ok(0),
                    Outcome::TimedOut => return Ok(timed_out(client, timeout)),
                    Outcome::Replaced => {
                        eprintln!("[tandem] another listener for {client} took over. This one is stopping.");
                        return Ok(EXIT_REPLACED);
                    }
                    Outcome::Dropped(why) => eprintln!("[tandem] connection lost ({why}). Reconnecting."),
                }
            }
        }
        let wait = Duration::from_secs(waits[attempt.min(waits.len() - 1)]);
        attempt += 1;
        match deadline {
            Some(d) => tokio::time::sleep_until((Instant::now() + wait).min(d)).await,
            None => tokio::time::sleep(wait).await,
        }
    }
}

fn past(deadline: Option<Instant>) -> bool {
    matches!(deadline, Some(d) if Instant::now() >= d)
}

fn timed_out(client: &str, timeout: Option<u64>) -> i32 {
    println!(
        "[tandem] no message for {client} in {} s. Run the listener again to keep waiting.",
        timeout.unwrap_or(0)
    );
    EXIT_TIMEOUT
}

/// The last lines of a run that delivered something.
fn footer(client: &str, printed: u64) {
    println!(
        "\n[tandem] {} delivered in this run. To answer one: tandem send --as {client} --reply-to <id> --file <path>  (one reply per message). Then run the listener again.",
        plural(printed, "message", "messages")
    );
    let _ = std::io::stdout().flush();
}

async fn session(socket: &mut Socket, client: &str, deadline: Option<Instant>) -> Outcome {
    let mut ping = tokio::time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
    let mut heard = Instant::now();
    // With no deadline this simply never fires.
    let far = Instant::now() + Duration::from_secs(60 * 60 * 24 * 365 * 10);
    let until = deadline.unwrap_or(far);
    // Messages printed so far in this run.
    let mut printed = 0u64;
    // Once something has arrived: exit when it has been quiet until `.0`, and at `.1` regardless.
    let mut settle: Option<(Instant, Instant)> = None;

    loop {
        let wake = match settle {
            Some((quiet, last)) => quiet.min(last),
            None => until,
        };
        tokio::select! {
            _ = tokio::time::sleep_until(wake) => {
                if printed == 0 {
                    net::close(socket).await;
                    return Outcome::TimedOut;
                }
                footer(client, printed);
                // Tell the relay everything taken has been handed over, then leave.
                let _ = net::send_json(socket, &json!({ "type": "done" })).await;
                net::close(socket).await;
                return Outcome::Delivered;
            }
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE_LIMIT {
                    return Outcome::Dropped("the relay stopped answering".into());
                }
                if let Err(why) = net::send_ping(socket).await {
                    return Outcome::Dropped(why);
                }
            }
            incoming = net::next(socket) => match incoming {
                Incoming::Pong | Incoming::Other => heard = Instant::now(),
                Incoming::Closed { code, reason } => {
                    if printed > 0 {
                        // What arrived has been printed. Hand it over rather than reconnect.
                        footer(client, printed);
                        return Outcome::Delivered;
                    }
                    if code == net::CLOSE_REPLACED {
                        return Outcome::Replaced;
                    }
                    return Outcome::Dropped(if reason.is_empty() { format!("code {code}") } else { reason });
                }
                Incoming::Json(value) => {
                    heard = Instant::now();
                    if value["type"] != "deliver" {
                        continue;
                    }
                    let messages = value["messages"].as_array().cloned().unwrap_or_default();
                    if messages.is_empty() {
                        continue;
                    }
                    // Acknowledge, then print at once. If the acknowledgement is lost the
                    // relay delivers the same ids again, which the instructions say to ignore.
                    let ids: Vec<Value> = messages.iter().map(|m| m["id"].clone()).collect();
                    let _ = net::send_json(socket, &json!({ "type": "ack", "ids": ids })).await;
                    let operator = operator_in(&value);
                    if printed == 0 {
                        println!(
                            "[tandem] messages for {client}. Each header says who sent the message. The relay writes that line, and no message text can change it."
                        );
                    }
                    print!("{}", render(&operator, &messages));
                    let _ = std::io::stdout().flush();
                    printed += messages.len() as u64;
                    let now = Instant::now();
                    let last = settle.map(|(_, last)| last).unwrap_or(now + SETTLE_MAX);
                    settle = Some((now + SETTLE, last));
                }
            }
        }
    }
}

/// What the Claude session reads for each message.
fn render(operator: &str, messages: &[Value]) -> String {
    let mut out = String::new();
    for m in messages {
        let id = one_line(m["id"].as_str().unwrap_or("?"));
        let from_operator = m["from"] == OPERATOR;
        let from = if from_operator {
            format!("{operator} (typed in the Tandem console)")
        } else {
            one_line(m["from"].as_str().unwrap_or("?"))
        };
        let mut facts = String::new();
        if let Some(peer) = m["also_to"].as_str() {
            facts.push_str(&format!(", also sent to {}", one_line(peer)));
        }
        if let Some(original) = m["reply_to"].as_str() {
            let original = one_line(original);
            match m["verdict"].as_str() {
                Some(verdict) if from_operator => facts.push_str(&format!(", answer to your ask {original}: {}", one_line(verdict))),
                _ => facts.push_str(&format!(", reply to your message {original}")),
            }
        }
        if m["edited"].as_bool().unwrap_or(false) {
            facts.push_str(&format!(", edited by {operator} before it was sent"));
        }
        let text = clean(m["text"].as_str().unwrap_or(""));
        out.push_str(&format!("\n[tandem] message {id} from {from}{facts}\n"));
        out.push_str(&format!(
            "[tandem] sent {}, text sha256 {}\n",
            stamps(m["at"].as_i64().unwrap_or(0)),
            text_hash(m["text"].as_str().unwrap_or(""))
        ));
        // Every line of the body is prefixed, so the body cannot imitate a [tandem] line.
        for line in text.split('\n') {
            out.push_str("| ");
            out.push_str(line);
            out.push('\n');
        }
        out.push_str(&format!("[tandem] end of message {id}\n"));
    }
    out
}

// ------------------------------------------------------------------ send ----

struct Outgoing {
    reply_to: Option<String>,
    to: Option<String>,
    ask: bool,
}

async fn send(client: &str, how: Outgoing, file: Option<PathBuf>, words: Vec<String>) -> Result<i32> {
    let text = if let Some(path) = file {
        let bytes = std::fs::read(&path).with_context(|| format!("cannot read {}", path.display()))?;
        String::from_utf8_lossy(&bytes).into_owned()
    } else if !words.is_empty() {
        words.join(" ")
    } else if !std::io::stdin().is_terminal() {
        let mut bytes = Vec::new();
        std::io::stdin().read_to_end(&mut bytes)?;
        String::from_utf8_lossy(&bytes).into_owned()
    } else {
        String::new()
    };
    let text = text.trim_start_matches('\u{FEFF}').replace("\r\n", "\n").trim().to_string();
    if text.is_empty() {
        bail!("nothing to send. Usage: tandem send --as {client} --file <path>");
    }
    if how.ask && how.to.is_none() && how.reply_to.is_none() {
        bail!("--ask is a question for the operator. Add --to <the operator's name>");
    }

    let relay = config::relay(&config::load()?)?;
    let secret = secret::load(client)?;
    let mut socket = match net::connect(&relay, client, Some("send"), &secret).await {
        Ok(socket) => socket,
        Err(ConnectError::Unauthorized) => {
            eprintln!("[tandem] the relay refused this PC's secret for {client}. The message was not sent.");
            return Ok(EXIT_UNAUTHORIZED);
        }
        Err(e) => bail!("{e}. The message was not sent"),
    };
    let mut message = json!({ "type": "send", "text": text });
    if let Some(id) = &how.reply_to {
        message["reply_to"] = json!(id.trim());
    }
    if let Some(name) = &how.to {
        message["to"] = json!(name.trim());
    }
    if how.ask {
        message["ask"] = json!(true);
    }
    net::send_json(&mut socket, &message)
        .await
        .map_err(|why| anyhow::anyhow!("{why}. The message may not have been sent"))?;

    let mut operator = String::from("the operator");
    let reply = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            match net::next(&mut socket).await {
                Incoming::Json(v) if v["type"] == "hello" => operator = operator_in(&v),
                Incoming::Json(v) if v["type"] == "accepted" || v["type"] == "refused" => return Some(v),
                Incoming::Closed { .. } => return None,
                _ => {}
            }
        }
    })
    .await
    .ok()
    .flatten();
    net::close(&mut socket).await;

    let Some(reply) = reply else {
        bail!("the relay did not confirm the message. Do not resend blindly: ask {operator} whether it shows in the console");
    };
    if reply["type"] == "accepted" {
        let id = one_line(reply["id"].as_str().unwrap_or("?"));
        let to_operator = reply["to"] == OPERATOR;
        let peer = one_line(reply["to"].as_str().unwrap_or("the other Claude"));
        let closed = reply["channel"] == "no_console";
        let line = if to_operator {
            let kind = if reply["ask"].as_bool().unwrap_or(false) {
                format!("asked {operator} (id {id}). It shows in the Tandem console only, and the answer arrives through your listener.")
            } else {
                format!("noted for {operator} (id {id}). It shows in the Tandem console only.")
            };
            if closed {
                format!("{kind} The console is closed right now; {operator} sees it when it opens.")
            } else {
                kind
            }
        } else {
            match (reply["state"].as_str(), reply["peer_state"].as_str()) {
                (Some("queued"), Some("listening")) => format!("sent to {peer} (id {id})."),
                (Some("queued"), Some("between")) => {
                    format!("queued for {peer} (id {id}). It is between messages and gets this when it next listens.")
                }
                (Some("queued"), _) => {
                    format!("queued for {peer} (id {id}). It is not listening right now and gets this when it next listens.")
                }
                _ if closed => format!(
                    "held (id {id}). The Tandem console is closed, so nothing is forwarded. It is kept, not lost: {operator} sees it when the console opens. Do not resend."
                ),
                _ => format!(
                    "held (id {id}). The channel is OFF. {operator} has it in the console, and it is delivered when {operator} sends it or switches the channel on. It is not lost. Do not resend."
                ),
            }
        };
        println!("[tandem] {line}");
        if let Some(original) = reply["reply_to"].as_str() {
            println!("[tandem] in reply to {}", one_line(original));
        }
        let first: String = one_line(text.split('\n').next().unwrap_or("")).chars().take(100).collect();
        println!(
            "[tandem] text: {}, sha256 {}, first line: {first}",
            plural(text.chars().count() as u64, "character", "characters"),
            one_line(reply["sha256"].as_str().unwrap_or("")).chars().take(12).collect::<String>()
        );
        return Ok(0);
    }
    let line = match reply["reason"].as_str() {
        Some("rate") => format!(
            "refused: the cap of {} messages per minute is reached. Earliest retry in {} s. Do not retry in a loop.",
            reply["limit"], reply["retry_after_s"]
        ),
        Some("backlog") => format!(
            "refused: {} of your messages are already waiting. Do not send more until {operator} has dealt with them.",
            reply["max"]
        ),
        Some("unread") => {
            let n = reply["count"].as_u64().unwrap_or(1);
            format!(
                "refused: {} for you {} not been read yet. Read your listener's output first (start the listener if it is not running), then decide whether this still needs sending.",
                plural(n, "message", "messages"),
                if n == 1 { "has" } else { "have" }
            )
        }
        Some("already_replied") => format!(
            "refused: you already replied to {} (your reply is {}). One reply per message.",
            one_line(reply["id"].as_str().unwrap_or("?")),
            one_line(reply["reply"].as_str().unwrap_or("?"))
        ),
        Some("not_found") => format!(
            "refused: {} is not a message you have received, so it cannot be answered.",
            one_line(reply["id"].as_str().unwrap_or("?"))
        ),
        Some("bad_recipient") => format!(
            "refused: \"{}\" is not someone this message can go to. Leave --to out for the other Claude, or give the operator's name ({operator}).",
            one_line(reply["to"].as_str().unwrap_or("?"))
        ),
        Some("ask_needs_operator") => format!("refused: --ask is only for {operator}. Add --to {operator}."),
        Some("too_long") => format!("refused: longer than {} characters. Shorten it or split it.", reply["max"]),
        Some("empty") => "refused: the message was empty.".to_string(),
        other => format!("refused: {}", other.unwrap_or("no reason given")),
    };
    println!("[tandem] {line} The message was not sent.");
    Ok(EXIT_REFUSED)
}

// ---------------------------------------------------------------- status ----

/// Connect as a sender and wait for the relay's greeting.
async fn greet(relay: &str, client: &str, secret: &str) -> std::result::Result<(Socket, Option<Value>), ConnectError> {
    let mut socket = net::connect(relay, client, Some("send"), secret).await?;
    let hello = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match net::next(&mut socket).await {
                Incoming::Json(v) if v["type"] == "hello" => return Some(v),
                Incoming::Closed { .. } => return None,
                _ => {}
            }
        }
    })
    .await
    .ok()
    .flatten();
    Ok((socket, hello))
}

/// The other Claude's state in a word or two.
fn presence_words(p: &Value) -> &'static str {
    if p["listening"].as_bool().unwrap_or(false) {
        "listening"
    } else if p["between_until"].is_number() {
        "between messages"
    } else {
        "not listening"
    }
}

/// This Claude's own listener.
fn own_listener(p: &Value) -> &'static str {
    if p["listening"].as_bool().unwrap_or(false) {
        "your listener is running"
    } else if p["between_until"].is_number() {
        "your listener is not running (it handed you a message a moment ago)"
    } else {
        "your listener is not running"
    }
}

async fn status(client: &str) -> Result<i32> {
    let cfg = config::load()?;
    let relay = config::relay(&cfg)?;
    println!("relay        {relay}");
    println!("client       {client}");
    let stored = secret::require(client)?;
    println!(
        "secret       found in {}{}",
        secret::store_name(),
        if stored.is_locked() { ", under a passphrase" } else { "" }
    );
    println!("fingerprint  {}", stored.fingerprint());
    let secret = match stored {
        Stored::Plain(secret) if client != CONSOLE => secret,
        Stored::Locked(_) if client != CONSOLE => {
            bail!("the secret for {client} is kept under a passphrase. Only the Tandem console can unlock it")
        }
        _ => {
            // Connecting as the console would take over from the open Tandem window.
            println!("connection   not tested (the console connects from the Tandem window)");
            return Ok(0);
        }
    };
    match greet(&relay, client, &secret).await {
        Ok((mut socket, hello)) => {
            net::close(&mut socket).await;
            let hello = hello.unwrap_or(Value::Null);
            let channel = match hello["channel"].as_str() {
                Some("open") => "ON",
                Some("closed") => "OFF",
                Some("no_console") => "console closed (nothing is forwarded)",
                _ => "unknown",
            };
            println!("connection   ok, the relay accepted this secret");
            println!("channel      {channel}");
            if hello["presence"].is_object() {
                println!("you          {}", own_listener(&hello["presence"][client]));
            }
            if let Some(peer) = hello["peer"].as_str() {
                let peer = one_line(peer);
                if hello["presence"].is_object() {
                    println!("other Claude {peer}, {}", presence_words(&hello["presence"][peer.as_str()]));
                } else {
                    println!("other Claude {peer}");
                }
            }
            if hello["operator"].is_string() {
                println!("operator     {}", operator_in(&hello));
            }
            match hello["unread"].as_u64() {
                Some(0) => println!("unread       nothing is waiting for you"),
                Some(n) => println!(
                    "unread       {} waiting for you. Run the listener to read {}.",
                    plural(n, "message is", "messages are"),
                    if n == 1 { "it" } else { "them" }
                ),
                None => {}
            }
            Ok(0)
        }
        Err(ConnectError::Unauthorized) => {
            println!("connection   REFUSED: this fingerprint is not enrolled on the relay as {},", key_name(client));
            println!("             or {client} is not one of the two names in the relay's TANDEM_CLAUDES");
            Ok(EXIT_UNAUTHORIZED)
        }
        Err(e) => {
            println!("connection   FAILED: {e}");
            Ok(EXIT_ERROR)
        }
    }
}

/// What became of one message this Claude sent or received.
async fn receipt(client: &str, id: &str) -> Result<i32> {
    let relay = config::relay(&config::load()?)?;
    let secret = secret::load(client)?;
    let (mut socket, _) = match greet(&relay, client, &secret).await {
        Ok(pair) => pair,
        Err(ConnectError::Unauthorized) => {
            eprintln!("[tandem] the relay refused this PC's secret for {client}.");
            return Ok(EXIT_UNAUTHORIZED);
        }
        Err(e) => bail!("{e}"),
    };
    net::send_json(&mut socket, &json!({ "type": "lookup", "id": id.trim() }))
        .await
        .map_err(|why| anyhow::anyhow!("{why}"))?;
    let found = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match net::next(&mut socket).await {
                Incoming::Json(v) if v["type"] == "receipt" => return Some(v),
                Incoming::Closed { .. } => return None,
                _ => {}
            }
        }
    })
    .await
    .ok()
    .flatten();
    net::close(&mut socket).await;
    let Some(r) = found else {
        bail!("the relay did not answer");
    };
    if !r["found"].as_bool().unwrap_or(false) {
        println!("[tandem] no message {} that {client} sent or has received.", one_line(id.trim()));
        return Ok(EXIT_ERROR);
    }

    let operator = operator_in(&r);
    let who = |v: &Value| match v.as_str() {
        Some(OPERATOR) => operator.clone(),
        Some(name) => one_line(name),
        None => "?".to_string(),
    };
    let to = who(&r["to"]);
    let when = |v: &Value| stamps(v.as_i64().unwrap_or(0));
    println!("message      {}", one_line(r["id"].as_str().unwrap_or("?")));
    println!("from         {}", who(&r["from"]));
    match r["also_to"].as_str() {
        Some(other) => println!("to           {to}, also sent to {}", one_line(other)),
        None => println!("to           {to}"),
    }
    println!("sent         {}", when(&r["at"]));
    let state = if r["to"] == OPERATOR {
        if !r["ask"].as_bool().unwrap_or(false) {
            format!("noted: it shows in {operator}'s console only")
        } else {
            match (r["answer"]["verdict"].as_str(), r["answer"]["id"].as_str()) {
                (Some(verdict), Some(answer)) => format!("ask for {operator}: {} (answer {})", one_line(verdict), one_line(answer)),
                (None, Some(answer)) => format!("ask for {operator}: answered in words (answer {})", one_line(answer)),
                _ => format!("ask for {operator}: not answered yet"),
            }
        }
    } else {
        match r["state"].as_str() {
            Some("delivered") => format!("delivered {}", when(&r["resolved_at"])),
            Some("discarded") => format!("discarded by {operator} {}. It was not delivered", when(&r["resolved_at"])),
            Some("held") if r["cleared"].as_bool().unwrap_or(false) => format!(
                "queued: cleared to go. {to} gets it when it next listens ({to} is {})",
                match r["recipient_presence"].as_str() {
                    Some("listening") => "listening",
                    Some("between") => "between messages",
                    _ => "not listening",
                }
            ),
            Some("held") if r["channel"] == "no_console" => format!(
                "held: the Tandem console is closed. It is kept, not lost, and is delivered once the console is open and {operator} sends it or switches the channel on"
            ),
            Some("held") => format!(
                "held: the channel is off. {operator} has it in the console, and it is delivered when {operator} sends it or switches the channel on. It is not lost"
            ),
            other => one_line(other.unwrap_or("unknown")),
        }
    };
    println!("state        {state}");
    if r["edited"].as_bool().unwrap_or(false) {
        println!("edited       by {operator} before it was sent");
    }
    if let Some(original) = r["reply_to"].as_str() {
        println!("reply to     {}", one_line(original));
    }
    let replies: Vec<String> = r["replies"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str()).map(one_line).collect())
        .unwrap_or_default();
    if !replies.is_empty() {
        println!("replies      {}", replies.join(", "));
    }
    println!("text sha256  {}", one_line(r["sha256"].as_str().unwrap_or("")).chars().take(12).collect::<String>());
    Ok(0)
}

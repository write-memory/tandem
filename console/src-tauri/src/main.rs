//! Tandem console.
//!
//! The window is a web page bundled inside the exe. This side holds the one
//! thing the page must never see, the console's secret, and the connection to
//! the relay. Relay messages are passed to the page as events and the page's
//! actions come back through `relay_send`.
//!
//! Closing the window ends the process, which drops the connection. The relay
//! forwards nothing without a console connection, so closing the window stops
//! all forwarding.
//!
//! When the console's secret is kept under a passphrase, the window asks for
//! it once each time it opens. The unlocked secret lives only in this process.
//!
//! Opening the console also starts the Tandem Listener, the icon by the clock
//! that listens for the Claudes on this PC (listener/), when it is not running
//! yet. It keeps running after the console closes.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tandem_core::net::{self, ConnectError, Incoming, Socket};
use tandem_core::secret::Stored;
use tandem_core::{config, secret, CONSOLE};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, Notify};
use tokio::time::Instant;

/// The relay treats a console as gone after 45 s without a heartbeat.
const PING_EVERY: Duration = Duration::from_secs(10);
const SILENCE_LIMIT: Duration = Duration::from_secs(32);

/// What the page may ask the relay to do.
const ALLOWED: [&str; 8] = ["gate", "limit", "sync", "release", "discard", "discard_all", "say", "pause"];

#[derive(Default)]
struct Link {
    /// Way into the live relay connection, when there is one.
    tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
    /// Last connection state, so the page can ask for it at any time.
    state: Mutex<Value>,
    started: AtomicBool,
    /// Wakes the connection loop early (retry now).
    wake: Notify,
    /// Asks the live connection to end so a fresh one is made.
    restart: Notify,
    /// A secret unlocked with the passphrase in this run: (its fingerprint, the secret).
    unlocked: Mutex<Option<(String, String)>>,
}

#[derive(Serialize)]
struct Boot {
    version: &'static str,
    /// The commit this console was built from, when the build could tell (see build.rs).
    commit: Option<&'static str>,
    rate_per_minute: Option<u32>,
    link: Value,
}

fn set_state(app: &AppHandle, state: &str, detail: &str) {
    let value = json!({ "state": state, "detail": detail });
    if let Some(link) = app.try_state::<Link>() {
        *link.state.lock().unwrap() = value.clone();
    }
    let _ = app.emit("link", value);
}

/// Called by the page once its listeners are in place. A second call (the page
/// was reloaded) starts a fresh relay connection so the page gets a full hello.
#[tauri::command]
fn start(app: AppHandle, link: State<'_, Link>) -> Boot {
    if link.started.swap(true, Ordering::SeqCst) {
        link.restart.notify_one();
        link.wake.notify_one();
    } else {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move { run_link(handle).await });
    }
    Boot {
        version: env!("CARGO_PKG_VERSION"),
        commit: option_env!("TANDEM_COMMIT"),
        rate_per_minute: config::load().ok().and_then(|c| c.rate_per_minute),
        link: link.state.lock().unwrap().clone(),
    }
}

/// Retry now (after "another console took over", a refused secret, or missing setup).
#[tauri::command]
fn retry(link: State<'_, Link>) {
    link.wake.notify_one();
}

#[tauri::command]
fn relay_send(link: State<'_, Link>, message: Value) -> Result<(), String> {
    let kind = message.get("type").and_then(Value::as_str).unwrap_or("");
    if !ALLOWED.contains(&kind) {
        return Err(format!("\"{kind}\" is not something the console sends"));
    }
    match link.tx.lock().unwrap().as_ref() {
        Some(tx) => tx.send(message.to_string()).map_err(|_| "not connected to the relay".to_string()),
        None => Err("not connected to the relay".to_string()),
    }
}

/// Unlock the console's secret with the passphrase typed in the window.
#[tauri::command]
async fn unlock(link: State<'_, Link>, passphrase: String) -> Result<(), String> {
    let locked = match secret::stored(CONSOLE) {
        Ok(Some(Stored::Locked(locked))) => locked,
        // Nothing to unlock (any more). Let the connection loop look again.
        Ok(_) => {
            link.wake.notify_one();
            return Ok(());
        }
        Err(e) => return Err(format!("{e:#}")),
    };
    let fingerprint = locked.fingerprint.clone();
    // Deriving the key takes a noticeable moment by design, so it runs off the event loop.
    let opened = tauri::async_runtime::spawn_blocking(move || locked.unlock(CONSOLE, &passphrase))
        .await
        .map_err(|e| e.to_string())?;
    match opened {
        Ok(secret) => {
            *link.unlocked.lock().unwrap() = Some((fingerprint, secret));
            link.wake.notify_one();
            Ok(())
        }
        Err(_) => Err("That passphrase is not right.".to_string()),
    }
}

/// Save an exported conversation in the user's Downloads folder (or Tandem's
/// own folder if there is none) and return where it went. The page picks the
/// text; only the file name's last part comes from it, so nothing can be
/// written outside that folder.
#[tauri::command]
fn save_export(name: String, text: String) -> Result<String, String> {
    let safe: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')).take(80).collect();
    let safe = if safe.ends_with(".md") && !safe.starts_with('.') { safe } else { "tandem-conversation.md".to_string() };
    let downloads = std::env::var_os("USERPROFILE").map(|home| std::path::PathBuf::from(home).join("Downloads")).filter(|d| d.is_dir());
    let dir = match downloads {
        Some(dir) => dir,
        None => {
            let dir = config::dir().map_err(|e| format!("{e:#}"))?.join("exports");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            dir
        }
    };
    let path = dir.join(safe);
    std::fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(path.display().to_string())
}

/// Remember the per-minute cap between runs.
#[tauri::command]
fn save_rate(per_minute: u32) -> Result<(), String> {
    let mut cfg = config::load().map_err(|e| format!("{e:#}"))?;
    cfg.rate_per_minute = Some(per_minute.clamp(1, 60));
    config::save(&cfg).map_err(|e| format!("{e:#}"))
}

enum End {
    /// Another console connected with the same secret.
    Replaced,
    /// The page asked for a fresh connection.
    Restart,
    Dropped(String),
}

async fn pause(link: &Link, seconds: u64) {
    tokio::select! {
        _ = tokio::time::sleep(Duration::from_secs(seconds)) => {}
        _ = link.wake.notified() => {}
    }
}

async fn run_link(app: AppHandle) {
    let link = app.state::<Link>();
    let mut failures: u32 = 0;
    loop {
        set_state(&app, "connecting", "");
        let prepared = config::load()
            .and_then(|cfg| config::relay(&cfg))
            .and_then(|relay| Ok((relay, secret::require(CONSOLE)?)));
        let (relay, stored) = match prepared {
            Ok(pair) => pair,
            Err(e) => {
                set_state(&app, "setup", &format!("{e:#}"));
                pause(&link, 5).await;
                continue;
            }
        };
        let secret = match stored {
            Stored::Plain(secret) => secret,
            Stored::Locked(locked) => {
                let opened = link.unlocked.lock().unwrap().clone();
                match opened {
                    Some((fingerprint, secret)) if fingerprint == locked.fingerprint => secret,
                    _ => {
                        // Wait for the passphrase. `unlock` wakes this loop.
                        set_state(&app, "locked", "");
                        link.wake.notified().await;
                        continue;
                    }
                }
            }
        };
        match net::connect(&relay, CONSOLE, None, &secret).await {
            Err(ConnectError::Unauthorized) => {
                set_state(&app, "unauthorized", &secret::fingerprint(&secret));
                pause(&link, 15).await;
            }
            Err(e) => {
                failures += 1;
                set_state(&app, "offline", &e.to_string());
                pause(&link, [2, 4, 8, 15][failures.min(4) as usize - 1]).await;
            }
            Ok(mut socket) => {
                failures = 0;
                let (tx, mut rx) = mpsc::unbounded_channel::<String>();
                *link.tx.lock().unwrap() = Some(tx);
                set_state(&app, "connected", relay.split("://").nth(1).unwrap_or(&relay));
                let end = pump(&app, &link, &mut socket, &mut rx).await;
                *link.tx.lock().unwrap() = None;
                match end {
                    End::Restart => {}
                    End::Replaced => {
                        set_state(&app, "replaced", "");
                        link.wake.notified().await;
                    }
                    End::Dropped(why) => {
                        set_state(&app, "offline", &why);
                        pause(&link, 2).await;
                    }
                }
            }
        }
    }
}

async fn pump(app: &AppHandle, link: &Link, socket: &mut Socket, rx: &mut mpsc::UnboundedReceiver<String>) -> End {
    let mut ping = tokio::time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            _ = link.restart.notified() => {
                net::close(socket).await;
                return End::Restart;
            }
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE_LIMIT {
                    return End::Dropped("the relay stopped answering".into());
                }
                if let Err(why) = net::send_ping(socket).await {
                    return End::Dropped(why);
                }
            }
            outgoing = rx.recv() => match outgoing {
                Some(text) => {
                    if let Err(why) = net::send_text(socket, text).await {
                        return End::Dropped(why);
                    }
                }
                None => return End::Dropped("the console is shutting down".into()),
            },
            incoming = net::next(socket) => match incoming {
                Incoming::Pong | Incoming::Other => heard = Instant::now(),
                Incoming::Json(value) => {
                    heard = Instant::now();
                    let _ = app.emit("relay", value);
                }
                Incoming::Closed { code, .. } if code == net::CLOSE_REPLACED => return End::Replaced,
                Incoming::Closed { code, reason } => {
                    return End::Dropped(if reason.is_empty() { format!("connection closed ({code})") } else { reason });
                }
            },
        }
    }
}

/// Start the Tandem Listener from next to this exe. When one already runs,
/// the new one has it listen for every Claude and leaves, so opening the
/// console always ends with this PC's Claudes listening. It keeps running after
/// the console closes. TANDEM_NO_LISTENER=1 leaves it alone (for the tests).
fn start_listener() {
    if std::env::var("TANDEM_NO_LISTENER").is_ok_and(|v| v == "1") {
        return;
    }
    let Ok(me) = std::env::current_exe() else { return };
    let names: &[&str] = if cfg!(windows) { &["Tandem Listener.exe", "tandem-listener.exe"] } else { &["tandem-listener"] };
    let Some(path) = names.iter().map(|n| me.with_file_name(n)).find(|p| p.exists()) else {
        eprintln!("Tandem: no Tandem Listener next to the console, so it was not started");
        return;
    };
    let mut command = std::process::Command::new(path);
    command.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // On its own, not tied to the console's process group.
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    if let Ok(mut child) = command.spawn() {
        // Collect it when it ends, so it leaves nothing behind.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
}

fn main() {
    start_listener();
    tauri::Builder::default()
        .manage(Link::default())
        .invoke_handler(tauri::generate_handler![start, retry, unlock, relay_send, save_rate, save_export])
        .on_window_event(|window, event| {
            // One window. Closing it ends the process, and with it the relay
            // connection, so the relay stops forwarding at once.
            //
            // This does not go through app.exit(): that only asks the event
            // loop to wind down, and a process that is left running after its
            // window is gone keeps the channel open with nothing on screen.
            // Ending the process outright cannot leave anything behind: the
            // system closes the connection, and the relay counts the console
            // as gone.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                std::process::exit(0);
            }
        })
        .run(tauri::generate_context!())
        .expect("Tandem could not start");
}

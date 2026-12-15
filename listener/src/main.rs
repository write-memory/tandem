//! Tandem Listener: the icon by the clock that listens for the Claudes on
//! this PC. It holds each Claude's relay connection (see
//! `tandem_core::host`), and each Claude's chat waits for its messages
//! through it with `tandem wait`.
//!
//! Click the icon to stop listening, and again to start. Right-click it to
//! start or stop each Claude on its own, to remove one the relay refuses
//! (left over from a Claude that moved to another PC), and to quit. Quit also ends every
//! chat's `tandem wait` on this PC (exit code 9). Tandem Console starts it
//! when the console opens, and it keeps running after the console closes.
//! Starting it while it already runs makes the running one listen for every
//! Claude, and leaves it in charge.

#![cfg_attr(windows, windows_subsystem = "windows")]

mod paint;

use paint::Dot;
use std::sync::Mutex;
use tandem_core::host::{self, ClaudeView, Host, Link};
use tao::event::{Event, StartCause};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Windows shows at most 127 characters of a tray icon's tooltip.
const TOOLTIP_MAX: usize = 127;

enum UserEvent {
    Ready(Host),
    Failed(String),
    Changed,
    Menu(MenuEvent),
    Tray(TrayIconEvent),
    Closed,
}

/// One line of the menu: its id (empty for a line that only informs), its words, and whether it can be clicked.
type Line = (String, String, bool);

/// What the icon shows, so it is only redrawn when that changes.
#[derive(PartialEq)]
struct Shown {
    dots: [Dot; 2],
    lit: bool,
    tooltip: String,
    menu: Vec<Line>,
}

fn shown(views: &[ClaudeView], note: Option<&str>) -> Shown {
    let mut dots = [Dot::Missing, Dot::Missing];
    for (i, v) in views.iter().take(2).enumerate() {
        dots[i] = Dot::of(v);
    }
    let lit = dots.iter().any(|d| matches!(d, Dot::Waiting | Dot::Holding));

    let mut tooltip = "Tandem Listener".to_string();
    match note {
        Some(note) => tooltip.push_str(&format!("\n{note}")),
        None if views.is_empty() => tooltip.push_str("\nno Claude on this PC yet"),
        None => {
            for v in views {
                tooltip.push_str(&format!("\n{}: {}", v.name, v.words()));
            }
        }
    }
    if tooltip.chars().count() > TOOLTIP_MAX {
        tooltip = tooltip.chars().take(TOOLTIP_MAX - 1).collect::<String>() + "…";
    }

    let info = |text: String| (String::new(), text, false);
    let mut menu: Vec<Line> = vec![info(format!("Tandem Listener {VERSION}"))];
    if let Some(note) = note {
        menu.push(info(note.to_string()));
    } else if views.is_empty() {
        menu.push(info("No Claude on this PC yet. Run tandem init --as <name>".into()));
        menu.push(("all".into(), "Look again".into(), true));
    } else {
        for v in views {
            menu.push(info(format!("{}: {}", v.name, v.words())));
            let verb = if v.on { "Stop" } else { "Start" };
            menu.push((format!("one:{}", v.name), format!("{verb} {}", v.name), true));
            if v.link == Link::Refused {
                // Left over from a Claude that moved to another PC: offer to take it off this one.
                menu.push((format!("forget:{}", v.name), format!("Remove {} from this PC (deletes its secret here)", v.name), true));
            }
        }
        let any_on = views.iter().any(|v| v.on);
        menu.push(("all".into(), if any_on { "Stop all" } else { "Start all" }.into(), true));
    }
    menu.push(("quit".into(), "Quit (stops listening, ends tandem wait)".into(), true));
    Shown { dots, lit, tooltip, menu }
}

fn menu_of(lines: &[Line]) -> Menu {
    let menu = Menu::new();
    for (i, (id, text, enabled)) in lines.iter().enumerate() {
        // A separator before the first Claude, before Start or Stop all, and before Quit.
        if i == 1 || id == "all" || id == "quit" {
            let _ = menu.append(&PredefinedMenuItem::separator());
        }
        let id = if id.is_empty() { format!("info:{i}") } else { id.clone() };
        let _ = menu.append(&MenuItem::with_id(id, text, *enabled, None));
    }
    menu
}

fn draw(tray: &TrayIcon, now: Shown, last: &mut Option<Shown>) {
    if last.as_ref() == Some(&now) {
        return;
    }
    let before = last.take();
    if before.as_ref().is_none_or(|b| b.dots != now.dots || b.lit != now.lit) {
        if let Ok(icon) = Icon::from_rgba(paint::icon(now.dots, now.lit), paint::SIZE, paint::SIZE) {
            let _ = tray.set_icon(Some(icon));
        }
    }
    if before.as_ref().is_none_or(|b| b.tooltip != now.tooltip) {
        let _ = tray.set_tooltip(Some(&now.tooltip));
    }
    if before.as_ref().is_none_or(|b| b.menu != now.menu) {
        tray.set_menu(Some(Box::new(menu_of(&now.menu))));
    }
    *last = Some(now);
}

fn main() {
    let claim = match host::claim() {
        Ok(Some(claim)) => Ok(claim),
        Ok(None) => {
            // One runs already: have it listen for every Claude, and leave it in charge.
            if let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() {
                let _ = rt.block_on(host::ask_running(serde_json::json!({ "cmd": "start" })));
            }
            return;
        }
        Err(e) => Err(format!("{e:#}")),
    };

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let to_ui = Mutex::new(event_loop.create_proxy());
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |e| {
        let _ = to_ui.lock().map(|p| p.send_event(UserEvent::Menu(e)));
    })));
    let to_ui = Mutex::new(event_loop.create_proxy());
    TrayIconEvent::set_event_handler(Some(move |e| {
        let _ = to_ui.lock().map(|p| p.send_event(UserEvent::Tray(e)));
    }));

    // The Tandem Listener itself runs on a thread of its own.
    let (quit, mut quitting) = tokio::sync::mpsc::unbounded_channel::<()>();
    let to_ui = event_loop.create_proxy();
    std::thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(rt) => rt,
            Err(e) => {
                let _ = to_ui.send_event(UserEvent::Failed(e.to_string()));
                return;
            }
        };
        runtime.block_on(async move {
            let started = match claim {
                Ok(claim) => host::serve(claim).await.map_err(|e| format!("{e:#}")),
                Err(why) => Err(why),
            };
            let running = match started {
                Ok(running) => running,
                Err(why) => {
                    let _ = to_ui.send_event(UserEvent::Failed(why));
                    let _ = quitting.recv().await;
                    let _ = to_ui.send_event(UserEvent::Closed);
                    return;
                }
            };
            let _ = to_ui.send_event(UserEvent::Ready(running.clone()));
            let mut changed = running.subscribe();
            loop {
                tokio::select! {
                    result = changed.changed() => {
                        if result.is_err() {
                            break;
                        }
                        let _ = to_ui.send_event(UserEvent::Changed);
                    }
                    _ = quitting.recv() => break,
                }
            }
            running.shutdown().await;
            let _ = to_ui.send_event(UserEvent::Closed);
        });
    });

    let mut tray: Option<TrayIcon> = None;
    let mut running: Option<Host> = None;
    let mut note: Option<String> = Some("starting".into());
    let mut last: Option<Shown> = None;

    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        let ours = matches!(event, Event::UserEvent(_));
        match event {
            Event::NewEvents(StartCause::Init) => {
                let now = shown(&[], note.as_deref());
                let built = Icon::from_rgba(paint::icon(now.dots, now.lit), paint::SIZE, paint::SIZE).ok().and_then(|icon| {
                    TrayIconBuilder::new()
                        .with_icon(icon)
                        .with_tooltip(&now.tooltip)
                        .with_menu(Box::new(menu_of(&now.menu)))
                        // Left click starts or stops listening; the menu is on the right button.
                        .with_menu_on_left_click(false)
                        .build()
                        .ok()
                });
                match built {
                    Some(icon) => {
                        last = Some(now);
                        tray = Some(icon);
                    }
                    // No notification area to sit in: nothing to show, so stop.
                    None => {
                        let _ = quit.send(());
                    }
                }
            }
            Event::UserEvent(UserEvent::Ready(host)) => {
                note = None;
                running = Some(host);
            }
            Event::UserEvent(UserEvent::Failed(why)) => note = Some(format!("cannot start: {why}")),
            Event::UserEvent(UserEvent::Changed) => {}
            Event::UserEvent(UserEvent::Menu(e)) => match (e.id.0.as_str(), running.as_ref()) {
                ("quit", _) => {
                    let _ = quit.send(());
                    if running.is_none() {
                        // Nothing listens yet: nothing to close first.
                        tray = None;
                        *flow = ControlFlow::Exit;
                        return;
                    }
                    note = Some("closing".into());
                }
                ("all", Some(host)) => host.toggle(),
                (id, Some(host)) => {
                    if let Some(name) = id.strip_prefix("forget:") {
                        // Should the store refuse, the Claude and its Remove line stay,
                        // and `tandem forget --as <name>` says why.
                        let _ = host.forget(name);
                    } else if let Some(name) = id.strip_prefix("one:") {
                        if host.view().iter().any(|v| v.name == name && v.on) {
                            host.stop(Some(name));
                        } else {
                            host.start(Some(name));
                        }
                    }
                }
                _ => {}
            },
            Event::UserEvent(UserEvent::Tray(TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. })) => {
                if let Some(host) = &running {
                    host.toggle();
                }
            }
            Event::UserEvent(UserEvent::Tray(_)) => {}
            Event::UserEvent(UserEvent::Closed) => {
                tray = None;
                *flow = ControlFlow::Exit;
            }
            _ => {}
        }
        if let (Some(icon), true) = (&tray, ours) {
            let views = running.as_ref().map(Host::view).unwrap_or_default();
            draw(icon, shown(&views, note.as_deref()), &mut last);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(name: &str, on: bool, link: Link, chat: bool) -> ClaudeView {
        ClaudeView { name: name.into(), on, link, chat, session: None, held: 0 }
    }

    #[test]
    fn the_menu_and_tooltip_say_how_each_claude_stands() {
        let s = shown(&[view("claude-a", true, Link::Listening, true), view("claude-b", false, Link::Stopped, false)], None);
        assert_eq!(s.dots, [Dot::Waiting, Dot::Off]);
        assert!(s.lit);
        assert_eq!(s.tooltip, "Tandem Listener\nclaude-a: listening, chat waiting\nclaude-b: stopped");
        let words: Vec<&str> = s.menu.iter().map(|l| l.1.as_str()).collect();
        assert_eq!(
            words[1..],
            ["claude-a: listening, chat waiting", "Stop claude-a", "claude-b: stopped", "Start claude-b", "Stop all", "Quit (stops listening, ends tandem wait)"]
        );
        assert_eq!(s.menu[2].0, "one:claude-a");
        assert!(!s.menu[1].2, "a state line cannot be clicked");
    }

    #[test]
    fn a_refused_claude_can_be_removed_from_this_pc() {
        let s = shown(&[view("claude-a", true, Link::Listening, true), view("claude-b", false, Link::Refused, false)], None);
        assert_eq!(s.dots, [Dot::Waiting, Dot::Trouble]);
        assert!(s.tooltip.chars().count() < TOOLTIP_MAX, "the whole tooltip shows: {:?}", s.tooltip);
        assert!(s.tooltip.ends_with("\nclaude-b: refused: the relay does not know this PC's secret for it"));
        let i = s.menu.iter().position(|l| l.0 == "forget:claude-b").expect("a Remove line");
        assert_eq!(s.menu[i].1, "Remove claude-b from this PC (deletes its secret here)");
        assert_eq!(s.menu[i - 1].0, "one:claude-b", "it follows that Claude's Start");
        assert!(!s.menu.iter().any(|l| l.0 == "forget:claude-a"), "only a refused Claude can be removed from the menu");
    }

    #[test]
    fn with_everything_stopped_the_menu_offers_to_start_all() {
        let s = shown(&[view("claude-a", false, Link::Stopped, false)], None);
        assert!(!s.lit);
        assert!(s.menu.iter().any(|l| l.0 == "all" && l.1 == "Start all"));
    }

    #[test]
    fn no_claude_yet_and_a_long_tooltip() {
        let s = shown(&[], None);
        assert!(s.tooltip.ends_with("no Claude on this PC yet"));
        assert!(s.menu.iter().any(|l| l.1 == "Look again"));
        let long = shown(&[], Some(&"x".repeat(300)));
        assert_eq!(long.tooltip.chars().count(), TOOLTIP_MAX);
    }
}

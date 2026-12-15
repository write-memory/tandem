//! The console's icon in the Windows notification area, at the bottom right.
//!
//! The icon draws the channel the way the window does. Its two dots are the two
//! Claudes: each in its own color while it listens, amber while you have paused
//! it, and dark when it is not listening. The line between them is lit while
//! the switch is on. The tooltip says the same in words.
//!
//! The menu works the window's own controls: the switch, Pause and Resume for
//! each Claude or both, and Quit. The page says what the icon shows
//! (`tray_state`) and carries out what the menu asks (the "tray" event), so
//! the tray never does anything the window's own buttons would not.
//!
//! A left click shows the window. Minimizing the window hides it here.
//! Closing the window, or Quit, still ends the console and with it the channel.

use serde::Deserialize;
use serde_json::json;
use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};

/// One Claude as the window shows it.
#[derive(Deserialize, Clone, Default, PartialEq, Debug)]
pub struct Claude {
    pub name: String,
    pub listening: bool,
    pub paused: bool,
}

/// What the icon shows, as the page sends it.
#[derive(Deserialize, Clone, Default, PartialEq, Debug)]
pub struct View {
    /// Connected to the relay and greeted by it.
    pub online: bool,
    /// The connection's state: connected, connecting, offline, locked, setup, unauthorized or replaced.
    #[serde(default)]
    pub link: String,
    /// The switch is on.
    pub open: bool,
    /// The relay can pause a Claude.
    pub can_pause: bool,
    /// The two Claudes, left one first. Empty until the relay has said their names.
    pub claudes: Vec<Claude>,
    /// Messages held for you, and asks waiting for your answer.
    #[serde(default)]
    pub held: u32,
    #[serde(default)]
    pub asks: u32,
}

pub struct Tray {
    icon: TrayIcon<Wry>,
    switch: MenuItem<Wry>,
    pause: [MenuItem<Wry>; 2],
    both: MenuItem<Wry>,
    view: Mutex<View>,
}

/// Windows cuts a tray tooltip at 127 characters.
const TOOLTIP_MAX: usize = 127;

pub fn build(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Tandem", true, None::<&str>)?;
    let switch = MenuItem::with_id(app, "switch", "Turn the switch on", false, None::<&str>)?;
    let first = MenuItem::with_id(app, "pause-0", "Pause", false, None::<&str>)?;
    let second = MenuItem::with_id(app, "pause-1", "Pause", false, None::<&str>)?;
    let both = MenuItem::with_id(app, "pause-both", "Pause both", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Tandem (closes the channel)", true, None::<&str>)?;
    let (s1, s2, s3) = (PredefinedMenuItem::separator(app)?, PredefinedMenuItem::separator(app)?, PredefinedMenuItem::separator(app)?);
    let menu = Menu::with_items(app, &[&show, &s1, &switch, &s2, &first, &second, &both, &s3, &quit])?;

    let view = View::default();
    let icon = TrayIconBuilder::with_id("tandem")
        .icon(paint(&view))
        .tooltip(tooltip(&view))
        .menu(&menu)
        // Left click shows the window; the menu is on the right button.
        .show_menu_on_left_click(false)
        .on_menu_event(on_menu)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_window(tray.app_handle());
            }
        })
        .build(app)?;
    app.manage(Tray { icon, switch, pause: [first, second], both, view: Mutex::new(view) });
    Ok(())
}

/// The page tells the icon what to show whenever that changes. Without a
/// tray (one could not be made on this system) there is nothing to tell.
#[tauri::command]
pub fn tray_state(app: AppHandle, view: View) {
    let Some(tray) = app.try_state::<Tray>() else { return };
    {
        let mut last = tray.view.lock().unwrap();
        if *last == view {
            return;
        }
        *last = view.clone();
    }
    let _ = tray.icon.set_icon(Some(paint(&view)));
    let _ = tray.icon.set_tooltip(Some(tooltip(&view)));
    let _ = tray.switch.set_text(if view.open { "Turn the switch off" } else { "Turn the switch on" });
    let _ = tray.switch.set_enabled(view.online);
    for (i, item) in tray.pause.iter().enumerate() {
        match view.claudes.get(i) {
            Some(c) => {
                let _ = item.set_text(format!("{} {}", if c.paused { "Resume" } else { "Pause" }, c.name));
                let _ = item.set_enabled(view.can_pause);
            }
            None => {
                let _ = item.set_text("Pause");
                let _ = item.set_enabled(false);
            }
        }
    }
    let _ = tray.both.set_text(if all_paused(&view) { "Resume both" } else { "Pause both" });
    let _ = tray.both.set_enabled(view.can_pause && view.claudes.len() == 2);
}

fn all_paused(view: &View) -> bool {
    !view.claudes.is_empty() && view.claudes.iter().all(|c| c.paused)
}

/// A choice in the menu. Each one does what its words said when it was clicked.
fn on_menu(app: &AppHandle, event: MenuEvent) {
    let Some(tray) = app.try_state::<Tray>() else { return };
    let view = tray.view.lock().unwrap().clone();
    let ask = |payload: serde_json::Value| {
        let _ = app.emit("tray", payload);
    };
    match event.id().as_ref() {
        "show" => show_window(app),
        "quit" => quit(app),
        "switch" => ask(json!({ "action": "switch", "open": !view.open })),
        "pause-0" | "pause-1" => {
            let i = usize::from(event.id().as_ref() == "pause-1");
            if let Some(c) = view.claudes.get(i) {
                ask(json!({ "action": "pause", "claude": c.name, "paused": !c.paused }));
            }
        }
        "pause-both" => ask(json!({ "action": "pause_all", "paused": !all_paused(&view) })),
        _ => {}
    }
}

/// Bring the window back from the tray, or from behind other windows.
pub fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// The same as closing the window: the process ends, and with it the channel.
pub fn quit(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    std::process::exit(0);
}

/// The tooltip: the switch, each Claude, and what waits for you.
fn tooltip(view: &View) -> String {
    let mut lines = Vec::new();
    if view.online {
        lines.push(format!("Tandem: the switch is {}", if view.open { "on" } else { "off" }));
        for c in &view.claudes {
            let word = match (c.paused, c.listening) {
                (true, true) => "paused",
                (true, false) => "paused, not listening",
                (false, true) => "listening",
                (false, false) => "not listening",
            };
            lines.push(format!("{} {word}", c.name));
        }
        let mut waiting = Vec::new();
        if view.held > 0 {
            waiting.push(format!("{} held", view.held));
        }
        match view.asks {
            0 => {}
            1 => waiting.push("1 ask for you".to_string()),
            n => waiting.push(format!("{n} asks for you")),
        }
        if !waiting.is_empty() {
            lines.push(waiting.join(", "));
        }
    } else {
        lines.push(
            match view.link.as_str() {
                "locked" => "Tandem: enter the passphrase in the window",
                "replaced" => "Tandem: another console took over",
                "setup" => "Tandem: this PC is not set up yet",
                "unauthorized" => "Tandem: the relay refused this console's secret",
                "offline" => "Tandem: the relay cannot be reached. Trying again",
                _ => "Tandem: connecting to the relay",
            }
            .to_string(),
        );
    }
    let mut text = lines.join("\n");
    if text.chars().count() > TOOLTIP_MAX {
        text = text.chars().take(TOOLTIP_MAX).collect();
    }
    text
}

type Rgb = [u8; 3];
const FIRST: Rgb = [0x4d, 0xa3, 0xff]; // the first Claude, as in the window
const SECOND: Rgb = [0x2f, 0xd8, 0x96]; // the second Claude
const PAUSED: Rgb = [0xff, 0xb2, 0x24]; // held for you, paused
const DARK: Rgb = [0x5a, 0x66, 0x75]; // not listening, or not connected
const LIT: Rgb = [0xff, 0xff, 0xff]; // the line while the switch is on
const UNLIT: Rgb = [0x3a, 0x44, 0x51]; // the line while it is off

/// The icon for a view: the app icon with its two dots and the line between
/// them recolored. The source has white dots and a blue line on black, with
/// soft edges, so each pixel keeps its brightness and takes the new color.
fn paint(view: &View) -> Image<'static> {
    let base = tauri::include_image!("./icons/32x32.png");
    let (w, h) = (base.width(), base.height());
    let dot = |i: usize, own: Rgb| -> Rgb {
        match view.claudes.get(i) {
            Some(c) if view.online && c.paused => PAUSED,
            Some(c) if view.online && c.listening => own,
            _ => DARK,
        }
    };
    let left = dot(0, FIRST);
    let right = dot(1, SECOND);
    let line = if view.online && view.open { LIT } else { UNLIT };
    let mut rgba = base.rgba().to_vec();
    for (i, px) in rgba.chunks_exact_mut(4).enumerate() {
        let (r, g, b) = (px[0] as i32, px[1] as i32, px[2] as i32);
        let neutral = (r - g).abs() < 16 && (g - b).abs() < 16;
        let (target, amount) = if neutral {
            // A dot, or the black around it (amount 0 keeps it black).
            let x = (i as u32) % w;
            (if x < w / 2 { left } else { right }, r.max(g).max(b))
        } else if b > r + 20 {
            // The line, or its soft edge where it meets a dot.
            (line, b)
        } else {
            continue;
        };
        for c in 0..3 {
            px[c] = ((target[c] as i32 * amount) / 255) as u8;
        }
    }
    Image::new_owned(rgba, w, h)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(open: bool, a: (bool, bool), b: (bool, bool)) -> View {
        View {
            online: true,
            link: "connected".into(),
            open,
            can_pause: true,
            claudes: vec![
                Claude { name: "claude-dk".into(), listening: a.0, paused: a.1 },
                Claude { name: "claude-pf".into(), listening: b.0, paused: b.1 },
            ],
            held: 2,
            asks: 1,
        }
    }

    /// The color at the middle of the left dot, the right dot and the line.
    fn probe(image: &Image<'_>) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
        let w = image.width() as usize;
        let at = |x: usize, y: usize| image.rgba()[(y * w + x) * 4..(y * w + x) * 4 + 3].to_vec();
        (at(7, 15), at(24, 15), at(15, 15))
    }

    #[test]
    fn the_icon_draws_the_switch_and_both_lamps() {
        let (l, r, line) = probe(&paint(&view(true, (true, false), (true, true))));
        assert_eq!(l, FIRST.to_vec());
        assert_eq!(r, PAUSED.to_vec());
        assert_eq!(line, LIT.to_vec());
        let (l, r, line) = probe(&paint(&view(false, (false, false), (true, false))));
        assert_eq!(l, DARK.to_vec());
        assert_eq!(r, SECOND.to_vec());
        assert_eq!(line, UNLIT.to_vec());
        let offline = View { link: "offline".into(), ..View::default() };
        let (l, r, line) = probe(&paint(&offline));
        assert_eq!((l, r, line), (DARK.to_vec(), DARK.to_vec(), UNLIT.to_vec()));
    }

    #[test]
    fn the_tooltip_says_it_in_words_and_fits() {
        let text = tooltip(&view(true, (true, false), (false, true)));
        assert_eq!(text, "Tandem: the switch is on\nclaude-dk listening\nclaude-pf paused, not listening\n2 held, 1 ask for you");
        assert_eq!(tooltip(&View { link: "locked".into(), ..View::default() }), "Tandem: enter the passphrase in the window");
        let long = View {
            claudes: vec![
                Claude { name: "a".repeat(24), listening: false, paused: true },
                Claude { name: "b".repeat(24), listening: false, paused: true },
            ],
            held: 120,
            asks: 30,
            ..view(false, (false, false), (false, false))
        };
        assert!(tooltip(&long).chars().count() <= TOOLTIP_MAX);
    }
}

//! The tray icon, drawn in code: a dark tile with one dot per Claude, the
//! first Claude on the left, joined by a line that is lit while anything
//! listens.

use tandem_core::host::{ClaudeView, Link};

pub const SIZE: u32 = 32;

/// One Claude's dot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dot {
    /// Listening, and its chat waits: green.
    Waiting,
    /// Listening; its chat is not waiting right now, so what comes is kept: blue.
    Holding,
    /// Connecting, or the relay cannot be reached: amber.
    Trying,
    /// Refused, taken over, or it cannot listen: red.
    Trouble,
    /// Stopped: a grey ring.
    Off,
    /// No Claude for this place: a faint ring.
    Missing,
}

impl Dot {
    pub fn of(view: &ClaudeView) -> Dot {
        match view.link {
            Link::Listening if view.chat => Dot::Waiting,
            Link::Listening => Dot::Holding,
            Link::Connecting | Link::Unreachable(_) => Dot::Trying,
            Link::Refused | Link::Replaced | Link::Failed(_) => Dot::Trouble,
            Link::Stopped => Dot::Off,
        }
    }

    fn color(self) -> [u8; 3] {
        match self {
            Dot::Waiting => [0x2f, 0xd8, 0x96],
            Dot::Holding => [0x4d, 0xa3, 0xff],
            Dot::Trying => [0xff, 0xb2, 0x24],
            Dot::Trouble => [0xff, 0x5d, 0x5d],
            Dot::Off => [0x8b, 0x96, 0xa5],
            Dot::Missing => [0x3a, 0x44, 0x51],
        }
    }

    fn ring(self) -> bool {
        matches!(self, Dot::Off | Dot::Missing)
    }
}

const TILE: [u8; 3] = [0x1b, 0x24, 0x30];
const LINE_LIT: [u8; 3] = [0xe6, 0xed, 0xf3];
const LINE_DARK: [u8; 3] = [0x3a, 0x44, 0x51];
const CENTERS: [(f32, f32); 2] = [(8.0, 16.0), (24.0, 16.0)];
const RADIUS: f32 = 5.5;
const RING_INNER: f32 = 3.2;

/// The color at one point, or None outside the tile.
fn at(x: f32, y: f32, dots: [Dot; 2], lit: bool) -> Option<[u8; 3]> {
    // The tile: a square with rounded corners.
    let r = 7.0;
    let cx = x.clamp(r, SIZE as f32 - r);
    let cy = y.clamp(r, SIZE as f32 - r);
    if (x - cx).powi(2) + (y - cy).powi(2) > r * r {
        return None;
    }
    for (i, dot) in dots.iter().enumerate() {
        let (dx, dy) = (x - CENTERS[i].0, y - CENTERS[i].1);
        let d = (dx * dx + dy * dy).sqrt();
        if d <= RADIUS && !(dot.ring() && d < RING_INNER) {
            return Some(dot.color());
        }
    }
    // The line runs between the dots, not through a ring's middle.
    if (CENTERS[0].0 + RADIUS - 0.5..=CENTERS[1].0 - RADIUS + 0.5).contains(&x) && (y - 16.0).abs() <= 1.5 {
        return Some(if lit { LINE_LIT } else { LINE_DARK });
    }
    Some(TILE)
}

/// The icon as 32 by 32 RGBA pixels, smoothed by sampling each pixel 4 by 4 times.
pub fn icon(dots: [Dot; 2], lit: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    for py in 0..SIZE {
        for px in 0..SIZE {
            let (mut r, mut g, mut b, mut n) = (0u32, 0u32, 0u32, 0u32);
            for sy in 0..4 {
                for sx in 0..4 {
                    let x = px as f32 + (sx as f32 + 0.5) / 4.0;
                    let y = py as f32 + (sy as f32 + 0.5) / 4.0;
                    if let Some(c) = at(x, y, dots, lit) {
                        r += c[0] as u32;
                        g += c[1] as u32;
                        b += c[2] as u32;
                        n += 1;
                    }
                }
            }
            let average = |sum: u32| sum.checked_div(n).unwrap_or(0) as u8;
            out.extend_from_slice(&[average(r), average(g), average(b), (n * 255 / 16) as u8]);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pixel(rgba: &[u8], x: u32, y: u32) -> [u8; 4] {
        let i = ((y * SIZE + x) * 4) as usize;
        [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
    }

    #[test]
    fn each_dot_shows_its_claude() {
        let rgba = icon([Dot::Waiting, Dot::Trouble], true);
        assert_eq!(rgba.len(), (SIZE * SIZE * 4) as usize);
        assert_eq!(pixel(&rgba, 7, 15), [0x2f, 0xd8, 0x96, 255]);
        assert_eq!(pixel(&rgba, 23, 15), [0xff, 0x5d, 0x5d, 255]);
        // The line between them, lit.
        assert_eq!(pixel(&rgba, 16, 15), [0xe6, 0xed, 0xf3, 255]);
        // The corners are see-through, the tile is dark.
        assert_eq!(pixel(&rgba, 0, 0)[3], 0);
        assert_eq!(pixel(&rgba, 16, 4), [0x1b, 0x24, 0x30, 255]);
    }

    #[test]
    fn a_stopped_claude_is_a_ring_and_the_line_goes_dark() {
        let rgba = icon([Dot::Off, Dot::Off], false);
        assert_eq!(pixel(&rgba, 7, 15), [0x1b, 0x24, 0x30, 255], "the middle of a ring is the tile");
        assert_eq!(pixel(&rgba, 3, 15), [0x8b, 0x96, 0xa5, 255], "the ring itself");
        assert_eq!(pixel(&rgba, 16, 15), [0x3a, 0x44, 0x51, 255], "the line is dark");
    }

    #[test]
    fn dots_follow_the_link() {
        let v = |link: Link, chat: bool| Dot::of(&ClaudeView { name: "claude-a".into(), on: true, link, chat, session: None, held: 0 });
        assert_eq!(v(Link::Listening, true), Dot::Waiting);
        assert_eq!(v(Link::Listening, false), Dot::Holding);
        assert_eq!(v(Link::Unreachable("x".into()), false), Dot::Trying);
        assert_eq!(v(Link::Replaced, false), Dot::Trouble);
        assert_eq!(v(Link::Stopped, true), Dot::Off);
    }
}

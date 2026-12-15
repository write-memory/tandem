//! Shared pieces of Tandem: who the clients are, where the configuration lives,
//! how each PC keeps its secret, and how to connect to the relay.

pub mod config;
pub mod host;
pub mod net;
pub mod secret;

/// The console's client name.
pub const CONSOLE: &str = "console";

/// What the relay puts in `from` for messages the operator typed in the console.
pub const OPERATOR: &str = "operator";

/// A name one of the two Claudes can have: 1 to 24 lowercase letters, digits
/// and hyphens, not starting or ending with a hyphen. The relay decides which
/// two names are in use (its TANDEM_CLAUDES setting).
pub fn is_claude(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 24
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
        && bytes[0] != b'-'
        && bytes[bytes.len() - 1] != b'-'
        && name != CONSOLE
        && name != OPERATOR
}

pub fn is_client(name: &str) -> bool {
    name == CONSOLE || is_claude(name)
}

/// A session name: what tells two sessions of the same Claude apart. 1 to 32
/// letters, digits, spaces, dots, underscores and hyphens, not starting or
/// ending with a space.
pub fn is_session(name: &str) -> bool {
    let n = name.chars().count();
    (1..=32).contains(&n)
        && name.trim() == name
        && !name.contains("  ")
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-'))
}

/// Now, in milliseconds since 1970, as the relay counts time.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// How long ago something happened, in words: `3 seconds ago`, `4 minutes ago`.
pub fn ago(ms: i64) -> String {
    let secs = (ms.max(0) + 500) / 1000;
    let (n, unit) = if secs < 90 {
        (secs, "second")
    } else if secs < 90 * 60 {
        ((secs + 30) / 60, "minute")
    } else if secs < 36 * 3600 {
        ((secs + 1800) / 3600, "hour")
    } else {
        ((secs + 43_200) / 86_400, "day")
    };
    if n == 0 {
        return "just now".to_string();
    }
    format!("{n} {unit}{} ago", if n == 1 { "" } else { "s" })
}

/// Local clock time, with the date when it is not today: `17:04:51` or `2026-12-12 17:04`.
pub fn local_time(ms: i64) -> String {
    use chrono::TimeZone;
    match chrono::Local.timestamp_millis_opt(ms).single() {
        Some(t) if t.date_naive() == chrono::Local::now().date_naive() => t.format("%H:%M:%S").to_string(),
        Some(t) => t.format("%Y-%m-%d %H:%M").to_string(),
        None => utc_stamp(ms),
    }
}

/// `YYYY-MM-DD HH:MM:SS UTC` for a Unix time in milliseconds.
pub fn utc_stamp(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02} UTC",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Local time with its UTC offset, then UTC:
/// `2026-12-13 17:22:05 -08:00 (2026-12-14 01:22:05 UTC)`.
pub fn stamps(ms: i64) -> String {
    use chrono::TimeZone;
    match chrono::Local.timestamp_millis_opt(ms).single() {
        Some(local) => format!("{} ({})", local.format("%Y-%m-%d %H:%M:%S %:z"), utc_stamp(ms)),
        None => utc_stamp(ms),
    }
}

/// The first 12 hex characters of the SHA-256 of a message's text. The sender
/// is shown it when it sends and the receiver when it reads, so the two can
/// check that the text arrived word for word.
pub fn text_hash(text: &str) -> String {
    secret::fingerprint(text)[..12].to_string()
}

/// The whole SHA-256 of some bytes, in hex.
pub fn bytes_hash(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    secret::hex(&Sha256::digest(bytes))
}

/// Standard base64 (with or without padding) to bytes. None if it is not base64.
pub fn from_base64(text: &str) -> Option<Vec<u8>> {
    let value = |c: u8| -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32)
    };
    let data = text.trim_end_matches('=').as_bytes();
    if data.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(data.len() * 3 / 4);
    for chunk in data.chunks(4) {
        let mut n = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            n |= value(c)? << (18 - 6 * i);
        }
        let bytes = n.to_be_bytes();
        out.extend_from_slice(&bytes[1..chunk.len()]);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_stamps() {
        assert_eq!(utc_stamp(0), "1970-01-01 00:00:00 UTC");
        assert_eq!(utc_stamp(1_797_200_525_000), "2026-12-13 22:22:05 UTC");
        assert_eq!(utc_stamp(951_782_400_000), "2000-02-29 00:00:00 UTC");
    }

    #[test]
    fn stamps_and_hashes() {
        let both = stamps(1_797_200_525_000);
        assert!(both.ends_with("(2026-12-13 22:22:05 UTC)"), "{both}");
        assert_eq!(both.len(), "2026-12-13 14:22:05 -08:00 (2026-12-13 22:22:05 UTC)".len());
        assert_eq!(text_hash("abc"), "ba7816bf8f01");
    }

    #[test]
    fn sessions_and_ages() {
        for good in ["api", "api refactor", "1a2b3c4d", "web.v2_test-1", "abcdefghijklmnopqrstuvwxyz012345"] {
            assert!(is_session(good), "{good:?}");
        }
        for bad in ["", " a", "a ", "a  b", "a,b", "Sam (typed in the Tandem console)", "x\ny", "é", "abcdefghijklmnopqrstuvwxyz0123456"] {
            assert!(!is_session(bad), "{bad:?}");
        }
        assert_eq!(ago(3_000), "3 seconds ago");
        assert_eq!(ago(1_000), "1 second ago");
        assert_eq!(ago(200), "just now");
        assert_eq!(ago(4 * 60_000), "4 minutes ago");
        assert_eq!(ago(3 * 3_600_000), "3 hours ago");
        assert_eq!(ago(3 * 86_400_000), "3 days ago");
    }

    #[test]
    fn names() {
        assert!(is_claude("claude-a") && is_claude("lab-2") && is_claude("x"));
        assert!(is_client("console") && !is_claude("console") && !is_claude("operator"));
        for bad in ["", "-a", "a-", "Claude", "claude_a", "a b", "abcdefghijklmnopqrstuvwxy"] {
            assert!(!is_client(bad), "{bad:?} should be refused");
        }
    }

    #[test]
    fn base64_and_bytes_hash() {
        assert_eq!(from_base64("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(from_base64("aGVsbG8").unwrap(), b"hello");
        assert_eq!(from_base64("aGk=").unwrap(), b"hi");
        assert_eq!(from_base64("").unwrap(), b"");
        assert!(from_base64("a").is_none());
        assert!(from_base64("a*bc").is_none());
        assert_eq!(bytes_hash(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
}

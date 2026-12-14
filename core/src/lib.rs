//! Shared pieces of Tandem: who the clients are, where the configuration lives,
//! how each PC keeps its secret, and how to connect to the relay.

pub mod config;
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
    fn names() {
        assert!(is_claude("claude-a") && is_claude("lab-2") && is_claude("x"));
        assert!(is_client("console") && !is_claude("console") && !is_claude("operator"));
        for bad in ["", "-a", "a-", "Claude", "claude_a", "a b", "abcdefghijklmnopqrstuvwxy"] {
            assert!(!is_client(bad), "{bad:?} should be refused");
        }
    }
}

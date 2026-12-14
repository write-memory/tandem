//! Per-user configuration: the relay address and a few preferences. No secrets.

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Config {
    /// Base address of the relay, for example `wss://tandem-relay.example.workers.dev`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    /// The Claude that `tandem listen` and `tandem send` speak for on this PC when `--as` is left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    /// Console preference: how many messages per minute each Claude may send.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_per_minute: Option<u32>,
}

/// Folder that holds `config.json`. `TANDEM_CONFIG_DIR` overrides it (used by the tests).
pub fn dir() -> Result<PathBuf> {
    if let Some(custom) = std::env::var_os("TANDEM_CONFIG_DIR") {
        if !custom.is_empty() {
            return Ok(PathBuf::from(custom));
        }
    }
    let base = dirs::config_dir().context("this system has no per-user configuration folder")?;
    Ok(base.join("Tandem"))
}

pub fn path() -> Result<PathBuf> {
    Ok(dir()?.join("config.json"))
}

/// The saved configuration, or an empty one when nothing has been saved yet.
pub fn load() -> Result<Config> {
    let path = path()?;
    match std::fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).with_context(|| format!("{} is not valid JSON", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(e) => Err(e).with_context(|| format!("cannot read {}", path.display())),
    }
}

pub fn save(config: &Config) -> Result<()> {
    let dir = dir()?;
    std::fs::create_dir_all(&dir).with_context(|| format!("cannot create {}", dir.display()))?;
    let path = dir.join("config.json");
    let tmp = dir.join("config.json.tmp");
    let text = serde_json::to_string_pretty(config)? + "\n";
    std::fs::write(&tmp, text).with_context(|| format!("cannot write {}", tmp.display()))?;
    std::fs::rename(&tmp, &path).with_context(|| format!("cannot write {}", path.display()))?;
    Ok(())
}

/// The relay address to use: `TANDEM_RELAY` if set, otherwise the saved one.
pub fn relay(config: &Config) -> Result<String> {
    if let Ok(env) = std::env::var("TANDEM_RELAY") {
        if !env.trim().is_empty() {
            return normalize_relay(&env);
        }
    }
    match &config.relay {
        Some(saved) => normalize_relay(saved),
        None => bail!("no relay address is set on this PC yet. Run: tandem init --as <client> --relay <address>"),
    }
}

/// Accepts `wss://host`, `https://host`, a bare host, with or without a trailing `/ws`.
/// Plain `ws://` is allowed only for this computer itself, so a secret never crosses a network unencrypted.
pub fn normalize_relay(input: &str) -> Result<String> {
    let mut s = input.trim().trim_end_matches('/').to_string();
    if let Some(rest) = s.strip_prefix("https://") {
        s = format!("wss://{rest}");
    } else if let Some(rest) = s.strip_prefix("http://") {
        s = format!("ws://{rest}");
    } else if !s.starts_with("wss://") && !s.starts_with("ws://") {
        if s.contains("://") {
            bail!("the relay address must start with wss:// or https://");
        }
        s = format!("wss://{s}");
    }
    if let Some(stripped) = s.strip_suffix("/ws") {
        s = stripped.to_string();
    }
    let (scheme, rest) = s.split_once("://").unwrap_or(("", ""));
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains(char::is_whitespace) || authority.contains('@') {
        bail!("the relay address has no usable host name: {input}");
    }
    if rest.contains('?') || rest.contains('#') {
        bail!("the relay address must not carry a query: {input}");
    }
    if scheme == "ws" {
        let host = if let Some(v6) = authority.strip_prefix('[') {
            v6.split(']').next().unwrap_or("")
        } else {
            authority.split(':').next().unwrap_or("")
        };
        if !matches!(host, "localhost" | "127.0.0.1" | "::1") {
            bail!("refusing an unencrypted relay address ({input}). Use wss://");
        }
    }
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::normalize_relay;

    #[test]
    fn relay_addresses() {
        let n = |s: &str| normalize_relay(s).unwrap();
        assert_eq!(n("wss://tandem-relay.x.workers.dev"), "wss://tandem-relay.x.workers.dev");
        assert_eq!(n("https://tandem-relay.x.workers.dev/"), "wss://tandem-relay.x.workers.dev");
        assert_eq!(n(" tandem-relay.x.workers.dev/ws "), "wss://tandem-relay.x.workers.dev");
        assert_eq!(n("ws://127.0.0.1:8799"), "ws://127.0.0.1:8799");
        assert_eq!(n("http://localhost:8787/ws/"), "ws://localhost:8787");
        assert_eq!(n("ws://[::1]:8787"), "ws://[::1]:8787");
        assert!(normalize_relay("ws://tandem-relay.x.workers.dev").is_err());
        assert!(normalize_relay("ws://127.0.0.1.evil.example").is_err());
        assert!(normalize_relay("ftp://x").is_err());
        assert!(normalize_relay("wss://user@host").is_err());
        assert!(normalize_relay("wss://host/ws?client=console").is_err());
        assert!(normalize_relay("").is_err());
    }
}

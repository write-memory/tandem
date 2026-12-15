//! One shared secret per client, created on the PC that uses it and never shown.
//!
//! Where it is kept:
//!   * Windows: Windows Credential Manager, generic credential `Tandem/<client>`.
//!   * macOS:   the login Keychain (service `Tandem`, account `<client>`), through `security`.
//!   * Linux:   a file only the user can read, next to the configuration.
//!   * Anywhere: the environment variable `TANDEM_SECRET_<CLIENT>` wins when it is set.
//!
//! The relay never receives a stored copy. It holds the SHA-256 fingerprint and
//! compares. The fingerprint is safe to show and to paste: it cannot be turned
//! back into the secret and cannot be used to connect.
//!
//! The console's secret can be kept under a passphrase (`tandem init --as
//! console --passphrase`). The store then holds only a sealed copy, which is of
//! no use without the passphrase, and the console asks for the passphrase each
//! time it opens. See [`Locked`].

use anyhow::{anyhow, bail, Context, Result};
use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use sha2::{Digest, Sha256};

/// Lowercase hex SHA-256 of the secret. This is what the relay is given.
pub fn fingerprint(secret: &str) -> String {
    hex(&Sha256::digest(secret.as_bytes()))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 15) as usize] as char);
    }
    out
}

fn from_hex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok()).collect()
}

/// 256 random bits from the operating system, as 64 hex characters.
fn generate() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("the system random source failed: {e}"))?;
    Ok(hex(&bytes))
}

/// `TANDEM_SECRET_CLAUDE_A` for `claude-a`, and so on.
pub fn env_name(client: &str) -> String {
    format!("TANDEM_SECRET_{}", client.to_ascii_uppercase().replace('-', "_"))
}

/// Plain words for where this PC keeps secrets.
pub fn store_name() -> &'static str {
    store::NAME
}

// ------------------------------------------------------------ passphrase ----

/// Shortest passphrase `tandem init --passphrase` accepts.
pub const PASSPHRASE_MIN: usize = 12;

const LOCKED_TAG: &str = "tandem-locked";
const LOCKED_VERSION: &str = "1";
// Argon2id cost for new locks: 64 MiB of memory, 3 passes, 1 lane. A guess at
// the passphrase costs this much, on any machine, every time.
const KDF_M_KIB: u32 = 64 * 1024;
const KDF_T: u32 = 3;
const KDF_P: u32 = 1;

/// A secret kept under a passphrase. This is what the store holds instead of
/// the secret itself, and nothing in it is of use without the passphrase.
///
/// The key comes from the passphrase through Argon2id, and the secret is
/// sealed with ChaCha20-Poly1305, bound to the client's name. The secret's
/// fingerprint is kept beside it so it can be shown without unlocking.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Locked {
    m_kib: u32,
    t: u32,
    p: u32,
    salt: Vec<u8>,
    nonce: Vec<u8>,
    sealed: Vec<u8>,
    /// Fingerprint of the secret inside. Not secret.
    pub fingerprint: String,
}

fn derive_key(passphrase: &str, salt: &[u8], m_kib: u32, t: u32, p: u32) -> Result<[u8; 32]> {
    let params = Params::new(m_kib, t, p, Some(32)).map_err(|e| anyhow!("the stored secret has unusable key settings: {e}"))?;
    let mut key = [0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|e| anyhow!("the key could not be derived: {e}"))?;
    Ok(key)
}

/// Sealed secrets are bound to the client they belong to.
fn bound_to(client: &str) -> String {
    format!("{LOCKED_TAG}:{LOCKED_VERSION}:{client}")
}

impl Locked {
    /// Seal `secret` under `passphrase`.
    pub fn seal(client: &str, secret: &str, passphrase: &str) -> Result<Locked> {
        let mut salt = [0u8; 16];
        let mut nonce = [0u8; 12];
        getrandom::fill(&mut salt).map_err(|e| anyhow!("the system random source failed: {e}"))?;
        getrandom::fill(&mut nonce).map_err(|e| anyhow!("the system random source failed: {e}"))?;
        Self::seal_with(client, secret, passphrase, &salt, &nonce, (KDF_M_KIB, KDF_T, KDF_P))
    }

    fn seal_with(client: &str, secret: &str, passphrase: &str, salt: &[u8], nonce: &[u8; 12], cost: (u32, u32, u32)) -> Result<Locked> {
        let (m_kib, t, p) = cost;
        let key = derive_key(passphrase, salt, m_kib, t, p)?;
        let sealed = ChaCha20Poly1305::new(Key::from_slice(&key))
            .encrypt(Nonce::from_slice(nonce), Payload { msg: secret.as_bytes(), aad: bound_to(client).as_bytes() })
            .map_err(|_| anyhow!("the secret could not be sealed"))?;
        Ok(Locked { m_kib, t, p, salt: salt.to_vec(), nonce: nonce.to_vec(), sealed, fingerprint: fingerprint(secret) })
    }

    /// The secret, when `passphrase` is the right one. Slow on purpose.
    pub fn unlock(&self, client: &str, passphrase: &str) -> Result<String> {
        let key = derive_key(passphrase, &self.salt, self.m_kib, self.t, self.p)?;
        let plain = ChaCha20Poly1305::new(Key::from_slice(&key))
            .decrypt(Nonce::from_slice(&self.nonce), Payload { msg: &self.sealed, aad: bound_to(client).as_bytes() })
            .map_err(|_| anyhow!("that passphrase is not right"))?;
        let secret = String::from_utf8(plain).map_err(|_| anyhow!("the stored secret is damaged"))?;
        if fingerprint(&secret) != self.fingerprint {
            bail!("the stored secret is damaged");
        }
        Ok(secret)
    }

    /// The text kept in the store.
    fn encode(&self) -> String {
        format!(
            "{LOCKED_TAG}:{LOCKED_VERSION}:{}:{}:{}:{}:{}:{}:{}",
            self.m_kib,
            self.t,
            self.p,
            hex(&self.salt),
            hex(&self.nonce),
            hex(&self.sealed),
            self.fingerprint
        )
    }

    /// `None` when the text is an ordinary secret, not a sealed one.
    fn decode(text: &str) -> Result<Option<Locked>> {
        let parts: Vec<&str> = text.split(':').collect();
        if parts[0] != LOCKED_TAG {
            return Ok(None);
        }
        let damaged = || anyhow!("the stored secret is not in a form this version of Tandem understands. Run tandem init with --rotate");
        if parts.len() != 9 || parts[1] != LOCKED_VERSION {
            return Err(damaged());
        }
        let number = |text: &str, low: u32, high: u32| text.parse::<u32>().ok().filter(|n| (low..=high).contains(n)).ok_or_else(damaged);
        let bytes = |text: &str, low: usize, high: usize| from_hex(text).filter(|b| (low..=high).contains(&b.len())).ok_or_else(damaged);
        let locked = Locked {
            // Bounded, so a damaged entry cannot ask for absurd amounts of memory or time.
            m_kib: number(parts[2], 8 * 1024, 1024 * 1024)?,
            t: number(parts[3], 1, 16)?,
            p: number(parts[4], 1, 8)?,
            salt: bytes(parts[5], 16, 64)?,
            nonce: bytes(parts[6], 12, 12)?,
            sealed: bytes(parts[7], 17, 1024)?,
            fingerprint: parts[8].to_string(),
        };
        if from_hex(&locked.fingerprint).map(|b| b.len()) != Some(32) {
            return Err(damaged());
        }
        Ok(Some(locked))
    }
}

/// What this PC holds for a client.
pub enum Stored {
    /// The secret itself.
    Plain(String),
    /// The secret under a passphrase.
    Locked(Locked),
}

impl Stored {
    fn parse(text: String) -> Result<Stored> {
        Ok(match Locked::decode(&text)? {
            Some(locked) => Stored::Locked(locked),
            None => Stored::Plain(text),
        })
    }

    pub fn fingerprint(&self) -> String {
        match self {
            Stored::Plain(secret) => fingerprint(secret),
            Stored::Locked(locked) => locked.fingerprint.clone(),
        }
    }

    pub fn is_locked(&self) -> bool {
        matches!(self, Stored::Locked(_))
    }
}

// ------------------------------------------------------------------ store ----

/// What this PC holds for this client: from the environment variable, else the store.
pub fn stored(client: &str) -> Result<Option<Stored>> {
    if let Ok(value) = std::env::var(env_name(client)) {
        let value = value.trim().to_string();
        if !value.is_empty() {
            return Ok(Some(Stored::Plain(value)));
        }
    }
    store::read(client)?.map(Stored::parse).transpose()
}

/// Like [`stored`], with the usual message when there is nothing yet.
pub fn require(client: &str) -> Result<Stored> {
    match stored(client)? {
        Some(found) => Ok(found),
        None => bail!("no secret for {client} on this PC yet. Run: tandem init --as {client} --relay <address>"),
    }
}

/// The secret for this client. Fails for one kept under a passphrase.
pub fn load(client: &str) -> Result<String> {
    match require(client)? {
        Stored::Plain(secret) => Ok(secret),
        Stored::Locked(_) => bail!("the secret for {client} is kept under a passphrase. Only the Tandem console can unlock it"),
    }
}

/// The Claudes this PC holds a secret for, from the environment and the store,
/// plus the one `tandem init` saved as this PC's default. Sorted, no repeats.
/// The Tandem Listener listens for each of them.
pub fn claudes_here() -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for (key, value) in std::env::vars() {
        if let Some(rest) = key.strip_prefix("TANDEM_SECRET_") {
            if !value.trim().is_empty() {
                names.push(rest.to_ascii_lowercase().replace('_', "-"));
            }
        }
    }
    names.extend(store::list());
    if let Ok(cfg) = crate::config::load() {
        names.extend(cfg.client);
    }
    names.retain(|n| crate::is_claude(n));
    names.sort();
    names.dedup();
    names.retain(|n| matches!(stored(n), Ok(Some(Stored::Plain(_)))));
    names
}

/// What [`forget`] did.
pub struct Forgot {
    /// A secret was in the store and is gone now.
    pub removed: bool,
    /// It was this PC's default Claude (`tandem init` saved it), which is cleared.
    pub was_default: bool,
    /// The new default, when it was the default and exactly one other Claude
    /// is left on this PC.
    pub new_default: Option<String>,
    /// A secret for it is still given in the environment (TANDEM_SECRET_...), which this cannot remove.
    pub in_environment: bool,
}

/// Take a Claude off this PC: delete its secret from the store, and clear it
/// as this PC's default Claude. For a Claude that moved to another PC, whose
/// old secret here the relay now refuses. `tandem init` makes a new one.
pub fn forget(client: &str) -> Result<Forgot> {
    let removed = store::remove(client).with_context(|| format!("cannot remove the secret from {}", store::NAME))?;
    let mut was_default = false;
    let mut new_default = None;
    if let Ok(mut cfg) = crate::config::load() {
        if cfg.client.as_deref() == Some(client) {
            cfg.client = None;
            crate::config::save(&cfg)?;
            was_default = true;
            let left: Vec<String> = claudes_here().into_iter().filter(|n| n != client).collect();
            if let [only] = left.as_slice() {
                cfg.client = Some(only.clone());
                crate::config::save(&cfg)?;
                new_default = Some(only.clone());
            }
        }
    }
    let in_environment = std::env::var(env_name(client)).is_ok_and(|v| !v.trim().is_empty());
    Ok(Forgot { removed, was_default, new_default, in_environment })
}

/// Fails when `create` with a passphrase could not go ahead: a secret is
/// already there and `rotate` is not set.
pub fn check_can_lock(client: &str, rotate: bool) -> Result<()> {
    if rotate {
        return Ok(());
    }
    match store::read(client)?.map(Stored::parse).transpose()? {
        None => Ok(()),
        Some(existing) if existing.is_locked() => {
            bail!("{client} already has a secret under a passphrase on this PC. Add --rotate to replace it")
        }
        Some(_) => bail!(
            "{client} already has a secret on this PC, stored without a passphrase. Locking that same secret would not protect it from anything that has already read it. Add --rotate to make a new one under the passphrase, then enroll its fingerprint"
        ),
    }
}

pub struct Created {
    /// Fingerprint to enroll on the relay.
    pub fingerprint: String,
    /// False when a secret already existed and was kept.
    pub fresh: bool,
    /// True when it is kept under a passphrase.
    pub locked: bool,
}

/// Make sure this client has a secret in the store. An existing one is kept
/// unless `rotate` is set. With `passphrase`, the new secret is stored sealed.
pub fn create(client: &str, rotate: bool, passphrase: Option<&str>) -> Result<Created> {
    if passphrase.is_some() {
        check_can_lock(client, rotate)?;
    }
    if !rotate {
        if let Some(text) = store::read(client)? {
            let existing = Stored::parse(text)?;
            return Ok(Created { fingerprint: existing.fingerprint(), fresh: false, locked: existing.is_locked() });
        }
    }
    let secret = generate()?;
    let text = match passphrase {
        Some(passphrase) => Locked::seal(client, &secret, passphrase)?.encode(),
        None => secret.clone(),
    };
    store::write(client, &text).with_context(|| format!("cannot save the secret in {}", store::NAME))?;
    // Read it back so a store that silently failed is caught now, not at connect time.
    match store::read(client)? {
        Some(saved) if saved == text => Ok(Created { fingerprint: fingerprint(&secret), fresh: true, locked: passphrase.is_some() }),
        _ => bail!("{} did not keep the secret", store::NAME),
    }
}

// --------------------------------------------------------------- Windows ----

#[cfg(windows)]
mod store {
    use anyhow::{bail, Result};
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND, FILETIME};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredEnumerateW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    pub const NAME: &str = "Windows Credential Manager";

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn target(client: &str) -> Vec<u16> {
        wide(&format!("Tandem/{client}"))
    }

    pub fn read(client: &str) -> Result<Option<String>> {
        let name = target(client);
        let mut found: *mut CREDENTIALW = null_mut();
        // SAFETY: `name` is a NUL-terminated UTF-16 string that outlives the call, and `found`
        // receives a buffer owned by the system that is released with CredFree below.
        let ok = unsafe { CredReadW(name.as_ptr(), CRED_TYPE_GENERIC, 0, &mut found) };
        if ok == 0 {
            // SAFETY: plain thread-local error code read.
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(None);
            }
            bail!("Windows Credential Manager could not be read (error {code})");
        }
        // SAFETY: on success `found` points at a valid CREDENTIALW whose blob is
        // `CredentialBlobSize` bytes long.
        let bytes = unsafe {
            let cred = &*found;
            let bytes = if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                Vec::new()
            } else {
                std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize).to_vec()
            };
            CredFree(found as *const core::ffi::c_void);
            bytes
        };
        match String::from_utf8(bytes) {
            Ok(secret) if !secret.is_empty() => Ok(Some(secret)),
            _ => bail!("the Tandem entry in Windows Credential Manager is not a Tandem secret. Run tandem init with --rotate"),
        }
    }

    /// The clients with a Tandem entry. Empty when the store cannot be read.
    pub fn list() -> Vec<String> {
        let filter = wide("Tandem/*");
        let mut count: u32 = 0;
        let mut found: *mut *mut CREDENTIALW = null_mut();
        // SAFETY: `filter` is a NUL-terminated UTF-16 string that outlives the call; on success
        // `found` is an array of `count` credential pointers owned by the system, released with
        // CredFree below.
        let ok = unsafe { CredEnumerateW(filter.as_ptr(), 0, &mut count, &mut found) };
        if ok == 0 || found.is_null() {
            return Vec::new();
        }
        let mut names = Vec::new();
        // SAFETY: `found` holds `count` valid pointers, each to a CREDENTIALW whose TargetName
        // is a NUL-terminated UTF-16 string.
        unsafe {
            for i in 0..count as usize {
                let cred = &**found.add(i);
                if cred.Type != CRED_TYPE_GENERIC || cred.TargetName.is_null() {
                    continue;
                }
                let mut len = 0usize;
                while *cred.TargetName.add(len) != 0 {
                    len += 1;
                }
                let target = String::from_utf16_lossy(std::slice::from_raw_parts(cred.TargetName, len));
                if let Some(client) = target.strip_prefix("Tandem/") {
                    names.push(client.to_string());
                }
            }
            CredFree(found as *const core::ffi::c_void);
        }
        names
    }

    pub fn write(client: &str, secret: &str) -> Result<()> {
        let mut name = target(client);
        let mut user = wide(client);
        let mut comment = wide("Tandem relay secret. Created by tandem init.");
        let blob = secret.as_bytes();
        let cred = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: name.as_mut_ptr(),
            Comment: comment.as_mut_ptr(),
            LastWritten: FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 },
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: blob.as_ptr() as *mut u8,
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: null_mut(),
            TargetAlias: null_mut(),
            UserName: user.as_mut_ptr(),
        };
        // SAFETY: every pointer in `cred` refers to a buffer that outlives the call, and
        // CredWriteW copies what it needs before returning.
        let ok = unsafe { CredWriteW(&cred, 0) };
        if ok == 0 {
            // SAFETY: plain thread-local error code read.
            let code = unsafe { GetLastError() };
            bail!("Windows Credential Manager refused the entry (error {code})");
        }
        Ok(())
    }

    /// Delete the entry. False when there was none.
    pub fn remove(client: &str) -> Result<bool> {
        let name = target(client);
        // SAFETY: `name` is a NUL-terminated UTF-16 string that outlives the call.
        let ok = unsafe { CredDeleteW(name.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 {
            // SAFETY: plain thread-local error code read.
            let code = unsafe { GetLastError() };
            if code == ERROR_NOT_FOUND {
                return Ok(false);
            }
            bail!("Windows Credential Manager could not delete the entry (error {code})");
        }
        Ok(true)
    }
}

// ----------------------------------------------------------------- macOS ----

#[cfg(target_os = "macos")]
mod store {
    use anyhow::{bail, Context, Result};
    use std::process::Command;

    pub const NAME: &str = "the macOS Keychain";
    const SERVICE: &str = "Tandem";

    pub fn read(client: &str) -> Result<Option<String>> {
        let out = Command::new("/usr/bin/security")
            .args(["find-generic-password", "-a", client, "-s", SERVICE, "-w"])
            .output()
            .context("cannot run /usr/bin/security")?;
        if !out.status.success() {
            return Ok(None);
        }
        let secret = String::from_utf8_lossy(&out.stdout).trim().to_string();
        Ok(if secret.is_empty() { None } else { Some(secret) })
    }

    /// The Keychain cannot be listed without asking: the Tandem Listener goes by
    /// the environment and the saved default, and learns of others when their
    /// chat waits.
    pub fn list() -> Vec<String> {
        Vec::new()
    }

    pub fn write(client: &str, secret: &str) -> Result<()> {
        let status = Command::new("/usr/bin/security")
            .args(["add-generic-password", "-U", "-a", client, "-s", SERVICE, "-w", secret])
            .status()
            .context("cannot run /usr/bin/security")?;
        if !status.success() {
            bail!("the Keychain refused the entry");
        }
        Ok(())
    }

    /// Delete the entry. False when there was none.
    pub fn remove(client: &str) -> Result<bool> {
        if read(client)?.is_none() {
            return Ok(false);
        }
        let status = Command::new("/usr/bin/security")
            .args(["delete-generic-password", "-a", client, "-s", SERVICE])
            .status()
            .context("cannot run /usr/bin/security")?;
        if !status.success() {
            bail!("the Keychain did not delete the entry");
        }
        Ok(true)
    }
}

// ----------------------------------------------------- Linux and others ----

#[cfg(not(any(windows, target_os = "macos")))]
mod store {
    use anyhow::{Context, Result};
    use std::io::Write;

    pub const NAME: &str = "a private file in the Tandem configuration folder";

    fn path(client: &str) -> Result<std::path::PathBuf> {
        Ok(crate::config::dir()?.join(format!("secret-{client}")))
    }

    pub fn read(client: &str) -> Result<Option<String>> {
        let path = path(client)?;
        match std::fs::read_to_string(&path) {
            Ok(text) => {
                let secret = text.trim().to_string();
                Ok(if secret.is_empty() { None } else { Some(secret) })
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e).with_context(|| format!("cannot read {}", path.display())),
        }
    }

    /// The clients with a secret file.
    pub fn list() -> Vec<String> {
        let Ok(dir) = crate::config::dir() else { return Vec::new() };
        let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
        entries
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter_map(|name| name.strip_prefix("secret-").map(str::to_string))
            .collect()
    }

    pub fn write(client: &str, secret: &str) -> Result<()> {
        let dir = crate::config::dir()?;
        std::fs::create_dir_all(&dir)?;
        let path = path(client)?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path).with_context(|| format!("cannot write {}", path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(secret.as_bytes())?;
        Ok(())
    }

    /// Delete the file. False when there was none.
    pub fn remove(client: &str) -> Result<bool> {
        let path = path(client)?;
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e).with_context(|| format!("cannot delete {}", path.display())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprints_and_names() {
        assert_eq!(
            fingerprint("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(env_name("claude-a"), "TANDEM_SECRET_CLAUDE_A");
        assert_eq!(env_name("console"), "TANDEM_SECRET_CONSOLE");
        let a = generate().unwrap();
        let b = generate().unwrap();
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(from_hex("00ff10"), Some(vec![0, 255, 16]));
        assert_eq!(from_hex("0"), None);
        assert_eq!(from_hex("zz"), None);
    }

    // Small cost so the tests stay quick. Real locks use KDF_M_KIB and KDF_T.
    const QUICK: (u32, u32, u32) = (8 * 1024, 1, 1);

    #[test]
    fn a_locked_secret_opens_only_with_its_passphrase() {
        let secret = generate().unwrap();
        let locked = Locked::seal_with("console", &secret, "correct horse battery", &[7u8; 16], &[9u8; 12], QUICK).unwrap();
        assert_eq!(locked.fingerprint, fingerprint(&secret));
        assert_eq!(locked.unlock("console", "correct horse battery").unwrap(), secret);
        assert!(locked.unlock("console", "correct horse batterY").is_err());
        assert!(locked.unlock("console", "").is_err());
        // Bound to its client: the same blob does not open as another client's.
        assert!(locked.unlock("claude-a", "correct horse battery").is_err());
    }

    #[test]
    fn the_stored_form_round_trips_and_holds_no_secret() {
        let secret = generate().unwrap();
        let locked = Locked::seal_with("console", &secret, "correct horse battery", &[7u8; 16], &[9u8; 12], QUICK).unwrap();
        let text = locked.encode();
        assert!(text.starts_with("tandem-locked:1:8192:1:1:"));
        assert!(!text.contains(&secret));
        let back = Locked::decode(&text).unwrap().unwrap();
        assert_eq!(back, locked);
        assert_eq!(back.unlock("console", "correct horse battery").unwrap(), secret);
        // An ordinary secret is not mistaken for a locked one.
        assert!(Locked::decode(&secret).unwrap().is_none());
    }

    #[test]
    fn a_changed_or_cut_blob_is_refused() {
        let secret = generate().unwrap();
        let locked = Locked::seal_with("console", &secret, "correct horse battery", &[7u8; 16], &[9u8; 12], QUICK).unwrap();
        let text = locked.encode();
        // Flip one hex digit of the sealed part.
        let mut parts: Vec<String> = text.split(':').map(String::from).collect();
        let flipped = if parts[7].starts_with('0') { "1" } else { "0" };
        parts[7].replace_range(0..1, flipped);
        let changed = Locked::decode(&parts.join(":")).unwrap().unwrap();
        assert!(changed.unlock("console", "correct horse battery").is_err());
        // Cut short, or with settings out of range.
        assert!(Locked::decode(&text[..text.len() - 70]).is_err());
        assert!(Locked::decode(&text.replacen(":8192:", ":4000000000:", 1)).is_err());
        assert!(Locked::decode("tandem-locked:2:whatever").is_err());
    }

    #[test]
    fn a_blob_made_by_another_implementation_opens() {
        // Made with argon2-cffi (Argon2id, version 0x13) and the `cryptography`
        // package's ChaCha20-Poly1305: passphrase "correct horse battery staple",
        // salt 00..0f, nonce 64..6f, 8 MiB, 1 pass, 1 lane. It pins the stored
        // format to those two standards rather than to this code.
        let text = "tandem-locked:1:8192:1:1:000102030405060708090a0b0c0d0e0f:6465666768696a6b6c6d6e6f:\
            a459206bc6884718fbdb5a66e824c1f67146660b8b81ef7a84368e2df008fa28cbb89b37c616b4703f1194aca0ebf89b\
            db0405a9aefd40bc796275cb2642475024876e9b51eb42283a517923bc31c888:\
            0e53aae2eabd575555371f862cb885ff20472caced1f5e8fc80291b2f03dcab6";
        let locked = Locked::decode(text).unwrap().unwrap();
        assert_eq!(locked.unlock("console", "correct horse battery staple").unwrap(), "5a".repeat(32));
        assert_eq!(
            hex(&derive_key("correct horse battery staple", &locked.salt, 8192, 1, 1).unwrap()),
            "9aeef75313e585f492c33c5e12d82e9ad253b7dd78632d537e899cd4eddd789c"
        );
        // And the other way round: sealing the same inputs gives the same blob.
        let salt: Vec<u8> = (0u8..16).collect();
        let nonce: [u8; 12] = core::array::from_fn(|i| 100 + i as u8);
        let made = Locked::seal_with("console", &"5a".repeat(32), "correct horse battery staple", &salt, &nonce, (8192, 1, 1)).unwrap();
        assert_eq!(made, locked);
    }

    #[test]
    fn real_locks_use_the_full_cost() {
        let secret = generate().unwrap();
        let locked = Locked::seal("console", &secret, "correct horse battery").unwrap();
        assert!(locked.encode().starts_with("tandem-locked:1:65536:3:1:"));
        assert_eq!(locked.unlock("console", "correct horse battery").unwrap(), secret);
        // A second lock of the same secret shares nothing but the fingerprint.
        let again = Locked::seal("console", &secret, "correct horse battery").unwrap();
        assert_ne!(again.salt, locked.salt);
        assert_ne!(again.sealed, locked.sealed);
    }
}

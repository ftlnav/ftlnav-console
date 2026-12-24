//! Local operator authentication store (PBKDF2-HMAC-SHA256), rate-limiting,
//! and reserved OIDC (Casdoor-compatible) provider metadata.
use crate::{audit::utc_now, session::Role};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime},
};
use subtle::ConstantTimeEq;

const AUTH_FILE: &str = "auth.json";
const MAX_AUTH_FAILURES: u32 = 5;
const AUTH_LOCKOUT: Duration = Duration::from_secs(60);
/// OWASP Password Storage Cheat Sheet recommended PBKDF2-HMAC-SHA256 cost.
pub const PBKDF2_ITERATIONS: u32 = 600_000;
const MIN_PBKDF2_ITERATIONS: u32 = 10_000;
const MAX_PBKDF2_ITERATIONS: u32 = 2_000_000;
const SALT_BYTES: usize = 16;
const DK_BYTES: usize = 32;

// --- Pure-Rust NIST FIPS 180-4 SHA-256 + RFC 2104 HMAC + RFC 2898 PBKDF2 ---

const K256: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_bits: u64,
}

impl Sha256 {
    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_bits: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for (i, chunk) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*chunk);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K256[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_bits = self.total_bits.wrapping_add((data.len() as u64) * 8);
        if self.buf_len > 0 {
            let take = (64 - self.buf_len).min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            data = &data[take..];
            if self.buf_len == 64 {
                let block = self.buf;
                Self::compress(&mut self.state, &block);
                self.buf_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            Self::compress(&mut self.state, &block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.buf[..data.len()].copy_from_slice(data);
            self.buf_len = data.len();
        }
    }

    fn finalize(mut self) -> [u8; 32] {
        let bits = self.total_bits;
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let block = self.buf;
            Self::compress(&mut self.state, &block);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bits.to_be_bytes());
        let block = self.buf;
        Self::compress(&mut self.state, &block);

        let mut out = [0u8; 32];
        for (i, word) in self.state.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }
}

pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize()
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(sha256_bytes(data))
}

fn hmac_sha256_blocks(key: &[u8]) -> ([u8; 64], [u8; 64]) {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256_bytes(key);
        k_block[..32].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for i in 0..64 {
        ipad[i] = k_block[i] ^ 0x36;
        opad[i] = k_block[i] ^ 0x5c;
    }
    (ipad, opad)
}

fn hmac_sha256_precomputed(ipad: &[u8; 64], opad: &[u8; 64], msg: &[u8]) -> [u8; 32] {
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(&inner_hash);
    outer.finalize()
}

pub fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; DK_BYTES] {
    let (ipad, opad) = hmac_sha256_blocks(password);
    let mut first_input = Vec::with_capacity(salt.len() + 4);
    first_input.extend_from_slice(salt);
    first_input.extend_from_slice(&1u32.to_be_bytes());

    let mut u = hmac_sha256_precomputed(&ipad, &opad, &first_input);
    let mut out = u;
    for _ in 1..iterations {
        u = hmac_sha256_precomputed(&ipad, &opad, &u);
        for (dst, src) in out.iter_mut().zip(u.iter()) {
            *dst ^= *src;
        }
    }
    out
}

pub fn hash_password(password: &str) -> Result<String> {
    validate_password_policy(password)?;
    hash_password_with_iterations(password, PBKDF2_ITERATIONS)
}

pub fn hash_password_with_iterations(password: &str, iterations: u32) -> Result<String> {
    let mut salt = [0u8; SALT_BYTES];
    getrandom::fill(&mut salt).map_err(|_| anyhow::anyhow!("entropy_unavailable"))?;
    let dk = pbkdf2_hmac_sha256(password.as_bytes(), &salt, iterations);
    Ok(format!(
        "$pbkdf2-sha256$i={iterations}${}${}",
        hex::encode(salt),
        hex::encode(dk)
    ))
}

pub fn verify_password_hash(password: &str, encoded: &str) -> bool {
    let parts: Vec<&str> = encoded.split('$').collect();
    if parts.len() != 5 || !parts[0].is_empty() || parts[1] != "pbkdf2-sha256" {
        return false;
    }
    let Some(iter_str) = parts[2].strip_prefix("i=") else {
        return false;
    };
    let Ok(iterations) = iter_str.parse::<u32>() else {
        return false;
    };
    if !(MIN_PBKDF2_ITERATIONS..=MAX_PBKDF2_ITERATIONS).contains(&iterations) {
        return false;
    }
    let Ok(salt) = hex::decode(parts[3]) else {
        return false;
    };
    let Ok(expected) = hex::decode(parts[4]) else {
        return false;
    };
    if salt.len() < 8 || expected.len() != DK_BYTES {
        return false;
    }
    let actual = pbkdf2_hmac_sha256(password.as_bytes(), &salt, iterations);
    bool::from(actual.as_slice().ct_eq(expected.as_slice()))
}

pub fn validate_username(username: &str) -> Result<String> {
    let trimmed = username.trim();
    ensure!(
        (2..=48).contains(&trimmed.len()),
        "username must be 2 to 48 characters"
    );
    ensure!(
        trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')),
        "username may only contain ASCII letters, digits, '.', '_', or '-'"
    );
    Ok(trimmed.to_ascii_lowercase())
}

pub fn validate_password_policy(password: &str) -> Result<()> {
    ensure!(
        (8..=256).contains(&password.len()),
        "password must be 8 to 256 characters"
    );
    ensure!(
        !password.chars().any(char::is_control),
        "password must not contain control characters"
    );
    Ok(())
}

// --- Auth Store & Reserved OIDC (Casdoor) Contract ---

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LocalUserRecord {
    pub username: String,
    pub password_hash: String,
    pub role: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LocalUserSummary {
    pub username: String,
    pub role: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OidcConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_oidc_provider_name")]
    pub provider_name: String,
    #[serde(default)]
    pub issuer: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret_file: Option<String>,
    #[serde(default)]
    pub redirect_uri: Option<String>,
    #[serde(default = "default_oidc_scopes")]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub allowed_subjects: Vec<String>,
    #[serde(default)]
    pub allowed_users: Vec<String>,
    #[serde(default)]
    pub allowed_roles: Vec<String>,
    #[serde(default)]
    pub readonly_roles: Vec<String>,
}

impl OidcConfig {
    pub fn has_any_allowlist(&self) -> bool {
        self.allowed_subjects.iter().any(|s| !s.trim().is_empty())
            || self.allowed_users.iter().any(|s| !s.trim().is_empty())
            || self.allowed_roles.iter().any(|s| !s.trim().is_empty())
            || self.readonly_roles.iter().any(|s| !s.trim().is_empty())
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OidcConfigUpdate {
    pub enabled: bool,
    #[serde(default = "default_oidc_provider_name")]
    pub provider_name: String,
    #[serde(default)]
    pub issuer: Option<String>,
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default)]
    pub client_secret: Option<String>,
    #[serde(default)]
    pub client_secret_file: Option<String>,
    #[serde(default)]
    pub clear_client_secret: bool,
    #[serde(default)]
    pub redirect_uri: Option<String>,
    #[serde(default = "default_oidc_scopes")]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub allowed_subjects: Vec<String>,
    #[serde(default)]
    pub allowed_users: Vec<String>,
    #[serde(default)]
    pub allowed_roles: Vec<String>,
    #[serde(default)]
    pub readonly_roles: Vec<String>,
}

fn default_oidc_provider_name() -> String {
    "Casdoor".into()
}

fn default_oidc_scopes() -> Vec<String> {
    vec!["openid".into(), "profile".into(), "email".into()]
}

impl Default for OidcConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider_name: default_oidc_provider_name(),
            issuer: None,
            client_id: None,
            client_secret: None,
            client_secret_file: None,
            redirect_uri: None,
            scopes: default_oidc_scopes(),
            allowed_subjects: Vec::new(),
            allowed_users: Vec::new(),
            allowed_roles: Vec::new(),
            readonly_roles: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct AuthFileData {
    #[serde(default = "default_auth_version")]
    version: u32,
    #[serde(default)]
    users: Vec<LocalUserRecord>,
    #[serde(default)]
    oidc: OidcConfig,
}

fn default_auth_version() -> u32 {
    1
}

impl Default for AuthFileData {
    fn default() -> Self {
        Self {
            version: 1,
            users: Vec::new(),
            oidc: OidcConfig::default(),
        }
    }
}

pub struct AuthStore {
    path: PathBuf,
    data: AuthFileData,
    last_mtime: Option<SystemTime>,
    failures: u32,
    locked_until: Option<Instant>,
}

impl AuthStore {
    pub fn open(state_dir: &Path) -> Self {
        let path = state_dir.join(AUTH_FILE);
        let (data, last_mtime) = Self::load_from_disk(&path);
        Self {
            path,
            data,
            last_mtime,
            failures: 0,
            locked_until: None,
        }
    }

    fn load_from_disk(path: &Path) -> (AuthFileData, Option<SystemTime>) {
        let mtime = fs::metadata(path).ok().and_then(|m| m.modified().ok());
        let data = fs::read(path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<AuthFileData>(&raw).ok())
            .unwrap_or_default();
        (data, mtime)
    }

    pub fn reload_if_changed(&mut self) {
        let current_mtime = fs::metadata(&self.path)
            .ok()
            .and_then(|m| m.modified().ok());
        if current_mtime != self.last_mtime {
            let (data, mtime) = Self::load_from_disk(&self.path);
            self.data = data;
            self.last_mtime = mtime;
        }
    }

    fn persist(&mut self) -> Result<()> {
        let encoded = serde_json::to_vec_pretty(&self.data)?;
        let temp = self.path.with_extension("json.tmp");
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&temp)
            .context("write auth temp file")?;
        file.write_all(&encoded)?;
        file.sync_all()?;
        fs::rename(&temp, &self.path).context("replace auth file")?;
        self.last_mtime = fs::metadata(&self.path)
            .ok()
            .and_then(|m| m.modified().ok());
        Ok(())
    }

    pub fn has_users(&mut self) -> bool {
        self.reload_if_changed();
        !self.data.users.is_empty()
    }

    pub fn list_users(&mut self) -> Vec<LocalUserSummary> {
        self.reload_if_changed();
        self.data
            .users
            .iter()
            .map(|u| LocalUserSummary {
                username: u.username.clone(),
                role: u.role.clone(),
                updated_at: u.updated_at.clone(),
            })
            .collect()
    }

    pub fn set_user_password(
        &mut self,
        username: &str,
        password: &str,
        role: Role,
    ) -> Result<LocalUserSummary> {
        self.reload_if_changed();
        let normalized = validate_username(username)?;
        let hash = hash_password(password)?;
        let now = utc_now();
        let role_str = role.as_str().to_owned();
        if let Some(existing) = self
            .data
            .users
            .iter_mut()
            .find(|u| u.username == normalized)
        {
            existing.password_hash = hash;
            existing.role = role_str.clone();
            existing.updated_at = now.clone();
        } else {
            self.data.users.push(LocalUserRecord {
                username: normalized.clone(),
                password_hash: hash,
                role: role_str.clone(),
                updated_at: now.clone(),
            });
        }
        self.persist()?;
        Ok(LocalUserSummary {
            username: normalized,
            role: role_str,
            updated_at: now,
        })
    }

    pub fn remove_user(&mut self, username: &str) -> Result<bool> {
        self.reload_if_changed();
        let normalized = validate_username(username)?;
        let before = self.data.users.len();
        self.data.users.retain(|u| u.username != normalized);
        let removed = self.data.users.len() != before;
        if removed {
            self.persist()?;
        }
        Ok(removed)
    }

    pub fn verify_user_password_direct(&mut self, username: &str, password: &str) -> bool {
        self.reload_if_changed();
        let Ok(normalized) = validate_username(username) else {
            return false;
        };
        self.data
            .users
            .iter()
            .find(|u| u.username == normalized)
            .is_some_and(|u| verify_password_hash(password, &u.password_hash))
    }

    pub fn verify_login(
        &mut self,
        username: &str,
        password: &str,
        now: Instant,
    ) -> std::result::Result<(String, Role), &'static str> {
        self.reload_if_changed();
        if let Some(until) = self.locked_until {
            if until > now {
                return Err("rate_limited");
            }
            self.locked_until = None;
            self.failures = 0;
        }
        let normalized = username.trim().to_ascii_lowercase();
        let matched = self
            .data
            .users
            .iter()
            .find(|u| u.username == normalized)
            .and_then(|u| {
                if verify_password_hash(password, &u.password_hash) {
                    let role = if u.role == "read_only" {
                        Role::ReadOnly
                    } else {
                        Role::Admin
                    };
                    Some((u.username.clone(), role))
                } else {
                    None
                }
            });
        if let Some(ok) = matched {
            self.failures = 0;
            return Ok(ok);
        }
        self.failures = self.failures.saturating_add(1);
        if self.failures >= MAX_AUTH_FAILURES {
            self.locked_until = Some(now + AUTH_LOCKOUT);
            return Err("rate_limited");
        }
        Err("invalid_credentials")
    }

    pub fn oidc_config(&mut self) -> OidcConfig {
        self.reload_if_changed();
        self.data.oidc.clone()
    }

    pub fn resolve_oidc_client_secret(&mut self) -> Result<Option<String>> {
        self.reload_if_changed();
        if let Some(secret_path) = self
            .data
            .oidc
            .client_secret_file
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
        {
            use std::os::unix::fs::MetadataExt;
            let meta = fs::symlink_metadata(secret_path).context("read oidc client_secret_file")?;
            ensure!(
                meta.is_file() && meta.mode() & 0o077 == 0,
                "oidc client_secret_file must be a regular file with 0600 permissions"
            );
            let raw = fs::read_to_string(secret_path).context("read oidc client_secret_file")?;
            let trimmed = raw.trim_end_matches(['\r', '\n']).to_owned();
            ensure!(!trimmed.is_empty(), "oidc client_secret_file is empty");
            return Ok(Some(trimmed));
        }
        Ok(self
            .data
            .oidc
            .client_secret
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned))
    }

    pub fn set_oidc_config(
        &mut self,
        update: OidcConfigUpdate,
        trusted_public_origin: Option<&str>,
    ) -> Result<Value> {
        self.reload_if_changed();
        let clean_opt = |v: Option<String>| -> Option<String> {
            v.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
        };
        let clean_vec = |items: Vec<String>| -> Vec<String> {
            items
                .into_iter()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .collect()
        };

        let issuer = match clean_opt(update.issuer) {
            Some(raw) => Some(crate::oidc::validate_oidc_issuer(&raw)?),
            None => None,
        };
        let client_id = clean_opt(update.client_id);
        if let Some(cid) = client_id.as_deref() {
            ensure!(
                cid.len() <= 128 && !cid.chars().any(char::is_control),
                "invalid OIDC client_id"
            );
        }
        let redirect_uri = match clean_opt(update.redirect_uri) {
            Some(raw) => Some(crate::oidc::validate_redirect_uri(&raw)?),
            None => None,
        };
        let provider_name = {
            let trimmed = update.provider_name.trim();
            if trimmed.is_empty() {
                "Casdoor".to_owned()
            } else {
                ensure!(
                    trimmed.len() <= 48 && !trimmed.chars().any(char::is_control),
                    "provider_name must be <= 48 printable characters"
                );
                trimmed.to_owned()
            }
        };
        let mut scopes = clean_vec(update.scopes);
        if scopes.is_empty() {
            scopes = default_oidc_scopes();
        }
        if !scopes.iter().any(|s| s == "openid") {
            scopes.insert(0, "openid".into());
        }

        let next_secret = if update.clear_client_secret {
            None
        } else if let Some(sec) = update.client_secret.filter(|s| !s.is_empty()) {
            ensure!(
                sec.len() <= 512 && !sec.chars().any(char::is_control),
                "invalid client_secret"
            );
            Some(sec)
        } else {
            self.data.oidc.client_secret.clone()
        };

        let next_secret_file = if update.clear_client_secret {
            None
        } else if update.client_secret_file.is_some() {
            clean_opt(update.client_secret_file)
        } else {
            self.data.oidc.client_secret_file.clone()
        };

        let candidate = OidcConfig {
            enabled: update.enabled,
            provider_name,
            issuer,
            client_id,
            client_secret: next_secret,
            client_secret_file: next_secret_file,
            redirect_uri,
            scopes,
            allowed_subjects: clean_vec(update.allowed_subjects),
            allowed_users: clean_vec(update.allowed_users),
            allowed_roles: clean_vec(update.allowed_roles),
            readonly_roles: clean_vec(update.readonly_roles),
        };

        if candidate.enabled {
            ensure!(
                candidate.issuer.is_some() && candidate.client_id.is_some(),
                "issuer and client_id are required when enabling OIDC"
            );
            ensure!(
                candidate.has_any_allowlist(),
                "at least one allowed user, subject, or role is required when enabling OIDC (deny-by-default)"
            );
        }

        self.data.oidc = candidate;
        self.persist()?;
        Ok(self.oidc_public_status(trusted_public_origin))
    }

    pub fn disable_oidc(&mut self, trusted_public_origin: Option<&str>) -> Result<Value> {
        self.reload_if_changed();
        self.data.oidc.enabled = false;
        self.persist()?;
        Ok(self.oidc_public_status(trusted_public_origin))
    }

    pub fn oidc_public_status(&mut self, trusted_public_origin: Option<&str>) -> Value {
        self.reload_if_changed();
        let oidc = &self.data.oidc;
        let configured = oidc.issuer.as_deref().is_some_and(|v| !v.trim().is_empty())
            && oidc
                .client_id
                .as_deref()
                .is_some_and(|v| !v.trim().is_empty());
        let has_secret = oidc.client_secret.as_deref().is_some_and(|s| !s.is_empty())
            || oidc
                .client_secret_file
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty());
        let enabled = oidc.enabled && configured && oidc.has_any_allowlist();
        let status = if enabled {
            "enabled"
        } else if configured {
            "disabled_configured"
        } else {
            "reserved_not_configured"
        };
        json!({
            "enabled": enabled,
            "configured": configured,
            "provider_name": oidc.provider_name,
            "issuer": oidc.issuer,
            "client_id": oidc.client_id,
            "has_client_secret": has_secret,
            "redirect_uri": oidc.redirect_uri,
            "scopes": oidc.scopes,
            "allowed_subjects": oidc.allowed_subjects,
            "allowed_users": oidc.allowed_users,
            "allowed_roles": oidc.allowed_roles,
            "readonly_roles": oidc.readonly_roles,
            "status": status,
            "protocol": "oidc_authorization_code_pkce",
            "login_url": "/api/v1/auth/oidc/login",
            "callback_url": "/api/v1/auth/oidc/callback",
            "trusted_public_origin": trusted_public_origin,
            "break_glass_guaranteed": true,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

pub fn parse_role(raw: &str) -> Result<Role> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "admin" => Ok(Role::Admin),
        "read_only" | "readonly" | "viewer" => Ok(Role::ReadOnly),
        other => bail!("unsupported role '{other}' (expected admin or read_only)"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::random_hex;

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn pbkdf2_hmac_sha256_matches_rfc_vectors() {
        // RFC 7914 / standard PBKDF2-HMAC-SHA256 test vectors
        let dk1 = pbkdf2_hmac_sha256(b"password", b"salt", 1);
        assert_eq!(
            hex::encode(dk1),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        let dk2 = pbkdf2_hmac_sha256(b"password", b"salt", 2);
        assert_eq!(
            hex::encode(dk2),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
        let dk4096 = pbkdf2_hmac_sha256(b"password", b"salt", 4096);
        assert_eq!(
            hex::encode(dk4096),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );
    }

    #[test]
    fn password_store_roundtrip_lockout_and_oidc_reservation() {
        let dir = std::env::temp_dir().join(format!(
            "ftlnav-console-auth-test-{}",
            random_hex(8).unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();

        // Use fast iterations for unit test speed while exercising full PHC format
        let fast_hash = hash_password_with_iterations("CorrectHorse1!", 10_000).unwrap();
        assert!(verify_password_hash("CorrectHorse1!", &fast_hash));
        assert!(!verify_password_hash("WrongPassword!", &fast_hash));

        let mut store = AuthStore::open(&dir);
        assert!(!store.has_users());
        store.data.users.push(LocalUserRecord {
            username: "jerry".into(),
            password_hash: fast_hash,
            role: "admin".into(),
            updated_at: utc_now(),
        });
        store.persist().unwrap();

        let mut reloaded = AuthStore::open(&dir);
        assert!(reloaded.has_users());
        let now = Instant::now();
        for _ in 0..4 {
            assert_eq!(
                reloaded.verify_login("jerry", "wrong", now).unwrap_err(),
                "invalid_credentials"
            );
        }
        assert_eq!(
            reloaded.verify_login("jerry", "wrong", now).unwrap_err(),
            "rate_limited"
        );
        assert_eq!(
            reloaded
                .verify_login("jerry", "CorrectHorse1!", now)
                .unwrap_err(),
            "rate_limited"
        );
        let after = now + Duration::from_secs(61);
        let (user, role) = reloaded
            .verify_login("Jerry", "CorrectHorse1!", after)
            .unwrap();
        assert_eq!(user, "jerry");
        assert_eq!(role, Role::Admin);

        let oidc = reloaded.oidc_public_status(None);
        assert_eq!(oidc["enabled"], false);
        assert_eq!(oidc["status"], "reserved_not_configured");
        assert_eq!(oidc["callback_url"], "/api/v1/auth/oidc/callback");

        let _ = fs::remove_dir_all(&dir);
    }
}

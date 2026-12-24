use crate::auth::sha256_hex;
use anyhow::{Context, Result, ensure};
use axum::http::{HeaderMap, Method, header};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::Write,
    net::SocketAddr,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;

pub const SESSION_LIFE: Duration = Duration::from_secs(30 * 60);
pub const SHORT_PASSWORD_SESSION_LIFE: Duration = Duration::from_secs(8 * 60 * 60);
pub const PERSISTENT_SESSION_LIFE: Duration = Duration::from_secs(14 * 24 * 60 * 60);
pub const PERSISTENT_SESSION_DAYS: u64 = 14;
const SLIDING_RENEW_INTERVAL_SECS: u64 = 60 * 60;
pub const LOGIN_LIFE: Duration = Duration::from_secs(10 * 60);
const MAX_LOGIN_FAILURES: u32 = 5;
const LOCKOUT_DURATION: Duration = Duration::from_secs(60);
const SESSIONS_FILE: &str = "sessions.json";
const MAX_PERSISTED_SESSIONS: usize = 64;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Admin,
    ReadOnly,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::ReadOnly => "read_only",
        }
    }

    pub fn can_write(self) -> bool {
        self == Self::Admin
    }
}

pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SessionRecord {
    pub session_id: String,
    pub actor_id: String,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default = "default_auth_method")]
    pub auth_method: String,
    pub role: Role,
    pub csrf_token: String,
    #[serde(default)]
    pub persistent: bool,
    pub created_at_unix: u64,
    pub last_seen_unix: u64,
    pub expires_at_unix: u64,
}

fn default_auth_method() -> String {
    "login_code".into()
}

impl SessionRecord {
    pub fn remaining_secs(&self, now_unix: u64) -> u64 {
        self.expires_at_unix.saturating_sub(now_unix)
    }

    pub fn is_expired(&self, now_unix: u64) -> bool {
        self.expires_at_unix <= now_unix
    }
}

#[derive(Serialize, Deserialize, Default)]
struct SessionFileData {
    #[serde(default = "default_session_file_version")]
    version: u32,
    #[serde(default)]
    sessions: BTreeMap<String, SessionRecord>,
}

fn default_session_file_version() -> u32 {
    1
}

/// Session store keyed by `sha256_hex(raw_cookie_token)` so plaintext session
/// tokens are never written to disk.
pub struct SessionStore {
    path: Option<PathBuf>,
    last_mtime: Option<SystemTime>,
    sessions: BTreeMap<String, SessionRecord>,
}

impl SessionStore {
    pub fn open(state_dir: &Path) -> Self {
        let path = state_dir.join(SESSIONS_FILE);
        let (mut sessions, last_mtime) = Self::load_from_disk(&path);
        let now = now_unix_secs();
        sessions.retain(|_, rec| !rec.is_expired(now));
        Self {
            path: Some(path),
            last_mtime,
            sessions,
        }
    }

    #[cfg(test)]
    pub fn in_memory() -> Self {
        Self {
            path: None,
            last_mtime: None,
            sessions: BTreeMap::new(),
        }
    }

    fn load_from_disk(path: &Path) -> (BTreeMap<String, SessionRecord>, Option<SystemTime>) {
        let mtime = fs::metadata(path).ok().and_then(|m| m.modified().ok());
        let sessions = fs::read(path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<SessionFileData>(&raw).ok())
            .map(|d| d.sessions)
            .unwrap_or_default();
        (sessions, mtime)
    }

    fn reload_if_changed(&mut self) {
        let Some(path) = &self.path else { return };
        let current_mtime = fs::metadata(path).ok().and_then(|m| m.modified().ok());
        if current_mtime != self.last_mtime {
            let (mut sessions, mtime) = Self::load_from_disk(path);
            let now = now_unix_secs();
            sessions.retain(|_, rec| !rec.is_expired(now));
            self.sessions = sessions;
            self.last_mtime = mtime;
        }
    }

    fn persist(&mut self) -> Result<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let now = now_unix_secs();
        let persisted: BTreeMap<String, SessionRecord> = self
            .sessions
            .iter()
            .filter(|(_, rec)| !rec.is_expired(now))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let payload = SessionFileData {
            version: 1,
            sessions: persisted,
        };
        let encoded = serde_json::to_vec_pretty(&payload)?;
        let temp = path.with_extension("json.tmp");
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&temp)
            .context("write sessions temp file")?;
        file.write_all(&encoded)?;
        file.sync_all()?;
        fs::rename(&temp, path).context("replace sessions file")?;
        self.last_mtime = fs::metadata(path).ok().and_then(|m| m.modified().ok());
        Ok(())
    }

    pub fn insert(&mut self, raw_token: &str, rec: SessionRecord) {
        self.reload_if_changed();
        let now = now_unix_secs();
        self.sessions.retain(|_, r| !r.is_expired(now));
        if self.sessions.len() >= MAX_PERSISTED_SESSIONS
            && let Some(oldest_key) = self
                .sessions
                .iter()
                .min_by_key(|(_, r)| r.last_seen_unix)
                .map(|(k, _)| k.clone())
        {
            self.sessions.remove(&oldest_key);
        }
        let key = sha256_hex(raw_token.as_bytes());
        self.sessions.insert(key, rec);
        let _ = self.persist();
    }

    pub fn lookup(&mut self, headers: &HeaderMap) -> Option<(SessionRecord, bool)> {
        self.reload_if_changed();
        let now = now_unix_secs();
        let before = self.sessions.len();
        self.sessions.retain(|_, rec| !rec.is_expired(now));
        let mut dirty = self.sessions.len() != before;
        let raw_token = session_cookie(headers)?;
        let key = sha256_hex(raw_token.as_bytes());
        let mut cookie_refreshed = false;
        let rec = if let Some(entry) = self.sessions.get_mut(&key) {
            if entry.persistent
                && now.saturating_sub(entry.last_seen_unix) >= SLIDING_RENEW_INTERVAL_SECS
            {
                entry.last_seen_unix = now;
                entry.expires_at_unix = now.saturating_add(PERSISTENT_SESSION_LIFE.as_secs());
                dirty = true;
                cookie_refreshed = true;
            }
            Some(entry.clone())
        } else {
            None
        };
        if dirty {
            let _ = self.persist();
        }
        rec.map(|r| (r, cookie_refreshed))
    }

    pub fn get_by_raw_token(&mut self, raw_token: &str) -> Option<SessionRecord> {
        self.reload_if_changed();
        let now = now_unix_secs();
        let key = sha256_hex(raw_token.as_bytes());
        self.sessions
            .get(&key)
            .filter(|r| !r.is_expired(now))
            .cloned()
    }

    pub fn remove_by_raw_token(&mut self, raw_token: &str) -> Option<SessionRecord> {
        self.reload_if_changed();
        let key = sha256_hex(raw_token.as_bytes());
        let removed = self.sessions.remove(&key);
        if removed.is_some() {
            let _ = self.persist();
        }
        removed
    }

    pub fn revoke_all_except(&mut self, keep_session_id: Option<&str>) -> Vec<String> {
        self.reload_if_changed();
        let mut revoked_ids = Vec::new();
        self.sessions.retain(|_, rec| {
            if keep_session_id.is_some_and(|id| rec.session_id == id) {
                true
            } else {
                revoked_ids.push(rec.session_id.clone());
                false
            }
        });
        if !revoked_ids.is_empty() {
            let _ = self.persist();
        }
        revoked_ids
    }

    pub fn active_count(&mut self) -> usize {
        self.reload_if_changed();
        let now = now_unix_secs();
        self.sessions.retain(|_, rec| !rec.is_expired(now));
        self.sessions.len()
    }
}

pub struct LoginState {
    pub admin_code: Option<(String, Instant)>,
    pub readonly_code: Option<(String, Instant)>,
    pub failures: u32,
    pub locked_until: Option<Instant>,
}

impl LoginState {
    pub fn new(admin_code: String, readonly_code: Option<String>) -> Self {
        let now = Instant::now();
        Self {
            admin_code: Some((admin_code, now + LOGIN_LIFE)),
            readonly_code: readonly_code.map(|c| (c, now + LOGIN_LIFE)),
            failures: 0,
            locked_until: None,
        }
    }

    pub fn verify(&mut self, supplied: &str, now: Instant) -> Result<Role, &'static str> {
        if let Some(until) = self.locked_until {
            if until > now {
                return Err("rate_limited");
            }
            self.locked_until = None;
            self.failures = 0;
        }
        if let Some((expected, expiry)) = &self.admin_code
            && *expiry > now
            && bool::from(expected.as_bytes().ct_eq(supplied.as_bytes()))
        {
            self.admin_code = None;
            self.failures = 0;
            return Ok(Role::Admin);
        }
        if let Some((expected, expiry)) = &self.readonly_code
            && *expiry > now
            && bool::from(expected.as_bytes().ct_eq(supplied.as_bytes()))
        {
            self.readonly_code = None;
            self.failures = 0;
            return Ok(Role::ReadOnly);
        }
        self.failures = self.failures.saturating_add(1);
        if self.failures >= MAX_LOGIN_FAILURES {
            self.locked_until = Some(now + LOCKOUT_DURATION);
            return Err("rate_limited");
        }
        Err("invalid_code")
    }
}

pub fn random_hex(bytes: usize) -> Result<String> {
    let mut raw = vec![0u8; bytes];
    getrandom::fill(&mut raw).map_err(|_| anyhow::anyhow!("entropy_unavailable"))?;
    Ok(hex::encode(raw))
}

pub fn local_host(address: SocketAddr) -> Result<String> {
    ensure!(
        address.ip().is_loopback(),
        "Console must bind a loopback address"
    );
    ensure!(address.port() != 0, "choose a fixed loopback port");
    Ok(address.to_string())
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TrustedPublicOrigin {
    /// Canonical HTTPS origin without trailing slash, e.g. `https://console-lax.example.test`
    pub origin: String,
    /// Host authority (`host` or `host:port`), e.g. `console-lax.example.test`
    pub host_authority: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum VerifiedOrigin {
    LoopbackHttp,
    TrustedHttps,
}

impl VerifiedOrigin {
    pub fn is_https(self) -> bool {
        self == Self::TrustedHttps
    }
}

pub fn parse_trusted_public_origin(raw: &str) -> Result<TrustedPublicOrigin> {
    let trimmed = raw.trim().trim_end_matches('/');
    let Some(authority_raw) = trimmed.strip_prefix("https://") else {
        anyhow::bail!("--trusted-public-origin must start with https://");
    };
    ensure!(
        !authority_raw.is_empty()
            && !authority_raw
                .chars()
                .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@')),
        "--trusted-public-origin must be an exact https://host[:port] origin without path or query"
    );
    let host_authority = if let Some(h) = authority_raw.strip_suffix(":443") {
        h.to_ascii_lowercase()
    } else {
        authority_raw.to_ascii_lowercase()
    };
    ensure!(
        !host_authority.is_empty()
            && !host_authority.starts_with('.')
            && !host_authority.ends_with('.')
            && host_authority.bytes().any(|b| b.is_ascii_alphanumeric()),
        "invalid host in --trusted-public-origin"
    );
    Ok(TrustedPublicOrigin {
        origin: format!("https://{host_authority}"),
        host_authority,
    })
}

fn forwarded_is_https(headers: &HeaderMap) -> bool {
    if let Some(xfp) = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        && let Some(first) = xfp.split(',').next()
        && first.trim().eq_ignore_ascii_case("https")
    {
        return true;
    }
    if let Some(fwd) = headers.get("forwarded").and_then(|v| v.to_str().ok()) {
        for part in fwd.split([',', ';']) {
            let trimmed = part.trim().trim_matches('"');
            if let Some(proto) = trimmed
                .strip_prefix("proto=")
                .or_else(|| trimmed.strip_prefix("PROTO="))
                && proto.trim_matches('"').eq_ignore_ascii_case("https")
            {
                return true;
            }
        }
    }
    false
}

pub fn check_request_headers(
    headers: &HeaderMap,
    authority: &str,
    trusted_public: Option<&TrustedPublicOrigin>,
    method: &Method,
) -> Option<VerifiedOrigin> {
    let has_forwarded = headers.contains_key("forwarded")
        || headers.contains_key("x-forwarded-host")
        || headers.contains_key("x-forwarded-proto")
        || headers.contains_key("x-forwarded-for");

    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim);

    // 1. Direct local loopback (always permitted as SSH-tunnel / local break-glass)
    if !has_forwarded && host == Some(authority) {
        if let Some(origin) = headers.get(header::ORIGIN) {
            if origin.to_str().ok() != Some(format!("http://{authority}").as_str()) {
                return None;
            }
        } else if *method != Method::GET && *method != Method::HEAD {
            return None;
        }
        return Some(VerifiedOrigin::LoopbackHttp);
    }

    // 2. Opt-in local HTTPS reverse-proxy forwarding
    let tp = trusted_public?;
    if !forwarded_is_https(headers) {
        return None;
    }
    let host_matches = if let Some(xfh) = headers
        .get("x-forwarded-host")
        .and_then(|v| v.to_str().ok())
    {
        let first_xfh = xfh.split(',').next().unwrap_or("").trim();
        first_xfh.eq_ignore_ascii_case(&tp.host_authority)
            && host.is_some_and(|h| h.eq_ignore_ascii_case(&tp.host_authority) || h == authority)
    } else {
        host.is_some_and(|h| h.eq_ignore_ascii_case(&tp.host_authority))
    };
    if !host_matches {
        return None;
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        let ok = origin
            .to_str()
            .ok()
            .is_some_and(|o| o.trim_end_matches('/').eq_ignore_ascii_case(&tp.origin));
        if !ok {
            return None;
        }
    } else if *method != Method::GET && *method != Method::HEAD {
        return None;
    }
    Some(VerifiedOrigin::TrustedHttps)
}

#[cfg(test)]
pub fn headers_ok(headers: &HeaderMap, authority: &str, method: &Method) -> bool {
    check_request_headers(headers, authority, None, method).is_some()
}

pub fn format_session_cookie(token: &str, max_age_secs: u64, is_https: bool) -> String {
    if is_https {
        format!(
            "ftlnav_session={token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age={max_age_secs}"
        )
    } else {
        format!("ftlnav_session={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={max_age_secs}")
    }
}

pub fn oidc_flow_cookie(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .map(str::trim)
        .find_map(|part| part.strip_prefix("ftlnav_oidc_flow="))
        .filter(|part| part.len() == 64 && part.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn session_cookie(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .map(str::trim)
        .find_map(|part| part.strip_prefix("ftlnav_session="))
        .filter(|part| part.len() == 64 && part.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn csrf_ok(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get("x-ftlnav-csrf")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|supplied| bool::from(supplied.as_bytes().ct_eq(expected.as_bytes())))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_store_persists_hashed_tokens_and_survives_reopen() {
        let dir = std::env::temp_dir().join(format!(
            "ftlnav-console-session-test-{}",
            random_hex(8).unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();

        let raw_token = random_hex(32).unwrap();
        let now = now_unix_secs();
        let rec = SessionRecord {
            session_id: format!("sess_{}", &raw_token[..16]),
            actor_id: "local-user:jerry".into(),
            username: Some("jerry".into()),
            auth_method: "password".into(),
            role: Role::Admin,
            csrf_token: random_hex(24).unwrap(),
            persistent: true,
            created_at_unix: now,
            last_seen_unix: now,
            expires_at_unix: now + PERSISTENT_SESSION_LIFE.as_secs(),
        };

        let mut store = SessionStore::open(&dir);
        store.insert(&raw_token, rec.clone());

        // Plaintext raw_token must NEVER appear in sessions.json on disk!
        let disk_text = fs::read_to_string(dir.join(SESSIONS_FILE)).unwrap();
        assert!(!disk_text.contains(&raw_token));
        assert!(disk_text.contains(&sha256_hex(raw_token.as_bytes())));

        // Reopen simulates Console restart
        let mut reopened = SessionStore::open(&dir);
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            axum::http::HeaderValue::from_str(&format!("ftlnav_session={raw_token}")).unwrap(),
        );
        let (loaded, _) = reopened
            .lookup(&headers)
            .expect("persistent session survives restart");
        assert_eq!(loaded.session_id, rec.session_id);
        assert_eq!(loaded.username.as_deref(), Some("jerry"));
        assert!(loaded.persistent);

        // Revoke all clears disk & memory
        let revoked = reopened.revoke_all_except(None);
        assert_eq!(revoked.len(), 1);
        assert!(reopened.lookup(&headers).is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn trusted_public_origin_requires_https_and_preserves_loopback_break_glass() {
        assert!(parse_trusted_public_origin("http://console.example.test").is_err());
        assert!(parse_trusted_public_origin("https://console.example.test/sub").is_err());
        let tp = parse_trusted_public_origin("https://console-lax.example.test:443/").unwrap();
        assert_eq!(tp.origin, "https://console-lax.example.test");
        assert_eq!(tp.host_authority, "console-lax.example.test");

        // 1. Direct loopback still works when trusted_public is set
        let mut loop_h = HeaderMap::new();
        loop_h.insert(
            header::HOST,
            axum::http::HeaderValue::from_static("127.0.0.1:38089"),
        );
        assert_eq!(
            check_request_headers(&loop_h, "127.0.0.1:38089", Some(&tp), &Method::GET),
            Some(VerifiedOrigin::LoopbackHttp)
        );

        // 2. Reverse-proxy with X-Forwarded-Proto: http is strictly rejected
        let mut plain_h = HeaderMap::new();
        plain_h.insert(
            header::HOST,
            axum::http::HeaderValue::from_static("console-lax.example.test"),
        );
        plain_h.insert(
            "x-forwarded-proto",
            axum::http::HeaderValue::from_static("http"),
        );
        assert_eq!(
            check_request_headers(&plain_h, "127.0.0.1:38089", Some(&tp), &Method::GET),
            None
        );

        // 3. Valid HTTPS reverse-proxy GET & POST
        let mut https_h = HeaderMap::new();
        https_h.insert(
            header::HOST,
            axum::http::HeaderValue::from_static("127.0.0.1:38089"),
        );
        https_h.insert(
            "x-forwarded-host",
            axum::http::HeaderValue::from_static("console-lax.example.test"),
        );
        https_h.insert(
            "x-forwarded-proto",
            axum::http::HeaderValue::from_static("https"),
        );
        assert_eq!(
            check_request_headers(&https_h, "127.0.0.1:38089", Some(&tp), &Method::GET),
            Some(VerifiedOrigin::TrustedHttps)
        );
        // POST without Origin rejected
        assert_eq!(
            check_request_headers(&https_h, "127.0.0.1:38089", Some(&tp), &Method::POST),
            None
        );
        https_h.insert(
            header::ORIGIN,
            axum::http::HeaderValue::from_static("https://console-lax.example.test"),
        );
        assert_eq!(
            check_request_headers(&https_h, "127.0.0.1:38089", Some(&tp), &Method::POST),
            Some(VerifiedOrigin::TrustedHttps)
        );
    }
}

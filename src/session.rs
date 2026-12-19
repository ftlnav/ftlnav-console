use anyhow::{Result, ensure};
use axum::http::{HeaderMap, Method, header};
use std::{
    collections::BTreeMap,
    net::SocketAddr,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

pub const SESSION_LIFE: Duration = Duration::from_secs(30 * 60);
pub const LOGIN_LIFE: Duration = Duration::from_secs(10 * 60);
const MAX_LOGIN_FAILURES: u32 = 5;
const LOCKOUT_DURATION: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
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

#[derive(Clone, Debug)]
pub struct SessionRecord {
    pub session_id: String,
    pub actor_id: String,
    pub role: Role,
    pub csrf_token: String,
    pub expires_at: Instant,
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

pub fn headers_ok(headers: &HeaderMap, authority: &str, method: &Method) -> bool {
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok());
    if host != Some(authority) {
        return false;
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        if origin.to_str().ok() != Some(format!("http://{authority}").as_str()) {
            return false;
        }
    } else if *method != Method::GET && *method != Method::HEAD {
        return false;
    }
    !(headers.contains_key("forwarded")
        || headers.contains_key("x-forwarded-host")
        || headers.contains_key("x-forwarded-proto")
        || headers.contains_key("x-forwarded-for"))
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

pub fn lookup_session(
    sessions: &mut BTreeMap<String, SessionRecord>,
    headers: &HeaderMap,
) -> Option<SessionRecord> {
    let now = Instant::now();
    sessions.retain(|_, rec| rec.expires_at > now);
    let token = session_cookie(headers)?;
    sessions.get(token).cloned()
}

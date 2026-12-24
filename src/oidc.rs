//! Standards-compliant OpenID Connect (OIDC) relying party for Console SSO
//! (Casdoor, Authentik, Authelia, Pocket ID, Keycloak) using Authorization Code
//! with PKCE (`S256`), Login-CSRF flow cookie binding, `ring` JWKS signature
//! verification (`RS256`/`RS384`/`RS512`/`ES256`/`EdDSA`), and deny-by-default
//! subject/user/role allowlists.
use crate::{
    auth::{OidcConfig, sha256_bytes},
    session::{Role, now_unix_secs, random_hex},
};
use anyhow::{Result, bail, ensure};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::signature::{
    ECDSA_P256_SHA256_FIXED, ED25519, RSA_PKCS1_2048_8192_SHA256, RSA_PKCS1_2048_8192_SHA384,
    RSA_PKCS1_2048_8192_SHA512, RsaPublicKeyComponents, UnparsedPublicKey,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;

pub const OIDC_FLOW_COOKIE: &str = "ftlnav_oidc_flow";
pub const OIDC_FLOW_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_PENDING_FLOWS: usize = 64;
const DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const JWKS_CACHE_TTL: Duration = Duration::from_secs(15 * 60);
const JWKS_MIN_REFRESH_GAP: Duration = Duration::from_secs(10);
const CLOCK_SKEW_PAST_SECS: u64 = 30;
const CLOCK_SKEW_FUTURE_SECS: u64 = 60;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OidcError {
    NotEnabled,
    Misconfigured(String),
    AllowlistEmpty,
    DiscoveryFailed(String),
    InvalidState,
    FlowCookieMismatch,
    TokenExchangeFailed(String),
    JwksFailed(String),
    InvalidToken(String),
    AccessDenied,
}

impl OidcError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotEnabled => "oidc_not_enabled",
            Self::Misconfigured(_) => "oidc_misconfigured",
            Self::AllowlistEmpty => "oidc_allowlist_empty",
            Self::DiscoveryFailed(_) => "oidc_discovery_failed",
            Self::InvalidState => "oidc_invalid_state",
            Self::FlowCookieMismatch => "oidc_csrf_mismatch",
            Self::TokenExchangeFailed(_) => "oidc_token_failed",
            Self::JwksFailed(_) => "oidc_jwks_failed",
            Self::InvalidToken(_) => "oidc_invalid_id_token",
            Self::AccessDenied => "oidc_access_denied",
        }
    }

    pub fn safe_message(&self) -> String {
        match self {
            Self::NotEnabled => "OIDC / Casdoor SSO is not enabled".into(),
            Self::Misconfigured(m) => format!("OIDC configuration invalid: {m}"),
            Self::AllowlistEmpty => {
                "OIDC allowlist is empty; configure at least one allowed user, subject, or role"
                    .into()
            }
            Self::DiscoveryFailed(m) => format!("OIDC discovery failed: {m}"),
            Self::InvalidState => "OIDC login state is invalid, expired, or already used".into(),
            Self::FlowCookieMismatch => {
                "OIDC pre-auth flow cookie missing or mismatched (Login-CSRF guard)".into()
            }
            Self::TokenExchangeFailed(m) => format!("OIDC token exchange failed: {m}"),
            Self::JwksFailed(m) => format!("OIDC JWKS fetch failed: {m}"),
            Self::InvalidToken(m) => format!("OIDC ID Token verification failed: {m}"),
            Self::AccessDenied => {
                "OIDC identity is valid, but account is not permitted by Console allowlist".into()
            }
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OidcDiscoveryDoc {
    pub issuer: String,
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    pub jwks_uri: String,
    #[serde(default)]
    pub userinfo_endpoint: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct JwkSet {
    pub keys: Vec<JwkKey>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct JwkKey {
    pub kty: String,
    #[serde(default)]
    pub kid: Option<String>,
    #[serde(default)]
    pub alg: Option<String>,
    #[serde(default, rename = "use")]
    pub key_use: Option<String>,
    #[serde(default)]
    pub crv: Option<String>,
    #[serde(default)]
    pub n: Option<String>,
    #[serde(default)]
    pub e: Option<String>,
    #[serde(default)]
    pub x: Option<String>,
    #[serde(default)]
    pub y: Option<String>,
}

#[derive(Clone, Debug)]
struct PendingOidcFlow {
    flow_id: String,
    nonce: String,
    code_verifier: String,
    redirect_uri: String,
    created_at: Instant,
    expires_at: Instant,
}

#[derive(Clone, Debug)]
pub struct StartedOidcFlow {
    pub flow_id: String,
    pub authorization_url: String,
}

#[derive(Clone, Debug)]
pub struct VerifiedOidcIdentity {
    pub sub: String,
    pub display_username: String,
    pub role: Role,
}

#[derive(Deserialize)]
struct JwtHeader {
    alg: String,
    #[serde(default)]
    kid: Option<String>,
}

#[derive(Deserialize)]
struct TokenEndpointResponse {
    id_token: Option<String>,
    access_token: Option<String>,
}

pub fn validate_oidc_issuer(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    ensure!(!trimmed.is_empty(), "OIDC issuer URL cannot be empty");
    ensure!(
        !trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '?' | '#' | '@')),
        "OIDC issuer URL must not contain query, fragment, userinfo, or whitespace"
    );
    let rest = if let Some(r) = trimmed.strip_prefix("https://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        let host_port = r.split('/').next().unwrap_or("");
        let is_loopback = host_port.starts_with("127.0.0.1:")
            || host_port == "127.0.0.1"
            || host_port.starts_with("localhost:")
            || host_port == "localhost"
            || host_port.starts_with("[::1]:")
            || host_port == "[::1]";
        ensure!(
            is_loopback,
            "OIDC issuer URL must use https:// (plain http:// is allowed only for local loopback testing)"
        );
        r
    } else {
        bail!("OIDC issuer URL must start with https://");
    };
    let host_part = rest.split('/').next().unwrap_or("");
    ensure!(!host_part.is_empty(), "OIDC issuer URL is missing a host");
    Ok(trimmed.to_owned())
}

pub fn validate_redirect_uri(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "redirect_uri cannot be empty");
    ensure!(
        !trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '#'),
        "redirect_uri must not contain fragments or whitespace"
    );
    ensure!(
        trimmed.starts_with("https://")
            || trimmed.starts_with("http://127.0.0.1:")
            || trimmed.starts_with("http://localhost:")
            || trimmed.starts_with("http://[::1]:"),
        "redirect_uri must use https:// or a local loopback http:// origin"
    );
    Ok(trimmed.to_owned())
}

pub fn pkce_s256_challenge(code_verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(sha256_bytes(code_verifier.as_bytes()))
}

fn generate_pkce_verifier() -> Result<String> {
    let mut raw = [0u8; 48];
    getrandom::fill(&mut raw).map_err(|_| anyhow::anyhow!("entropy_unavailable"))?;
    Ok(URL_SAFE_NO_PAD.encode(raw))
}

fn url_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn strip_leading_zeroes(bytes: &[u8]) -> &[u8] {
    let mut s = bytes;
    while s.len() > 1 && s[0] == 0 {
        s = &s[1..];
    }
    s
}

pub fn verify_jwt_signature_with_jwk(
    alg: &str,
    signing_input: &[u8],
    sig: &[u8],
    jwk: &JwkKey,
) -> bool {
    if jwk.key_use.as_deref() == Some("enc") {
        return false;
    }
    if let Some(key_alg) = jwk.alg.as_deref()
        && !key_alg.is_empty()
        && key_alg != alg
    {
        return false;
    }
    match alg {
        "RS256" | "RS384" | "RS512" => {
            if jwk.kty != "RSA" {
                return false;
            }
            let (Some(n_b64), Some(e_b64)) = (jwk.n.as_deref(), jwk.e.as_deref()) else {
                return false;
            };
            let (Ok(n_raw), Ok(e_raw)) =
                (URL_SAFE_NO_PAD.decode(n_b64), URL_SAFE_NO_PAD.decode(e_b64))
            else {
                return false;
            };
            let n = strip_leading_zeroes(&n_raw);
            let e = strip_leading_zeroes(&e_raw);
            let pub_key = RsaPublicKeyComponents { n, e };
            let params = match alg {
                "RS256" => &RSA_PKCS1_2048_8192_SHA256,
                "RS384" => &RSA_PKCS1_2048_8192_SHA384,
                _ => &RSA_PKCS1_2048_8192_SHA512,
            };
            pub_key.verify(params, signing_input, sig).is_ok()
        }
        "ES256" => {
            if jwk.kty != "EC" || jwk.crv.as_deref() != Some("P-256") {
                return false;
            }
            let (Some(x_b64), Some(y_b64)) = (jwk.x.as_deref(), jwk.y.as_deref()) else {
                return false;
            };
            let (Ok(x), Ok(y)) = (URL_SAFE_NO_PAD.decode(x_b64), URL_SAFE_NO_PAD.decode(y_b64))
            else {
                return false;
            };
            if x.len() != 32 || y.len() != 32 {
                return false;
            }
            let mut uncompressed = Vec::with_capacity(65);
            uncompressed.push(0x04);
            uncompressed.extend_from_slice(&x);
            uncompressed.extend_from_slice(&y);
            UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &uncompressed)
                .verify(signing_input, sig)
                .is_ok()
        }
        "EdDSA" => {
            if jwk.kty != "OKP" || jwk.crv.as_deref() != Some("Ed25519") {
                return false;
            }
            let Some(x_b64) = jwk.x.as_deref() else {
                return false;
            };
            let Ok(x) = URL_SAFE_NO_PAD.decode(x_b64) else {
                return false;
            };
            if x.len() != 32 {
                return false;
            }
            UnparsedPublicKey::new(&ED25519, &x)
                .verify(signing_input, sig)
                .is_ok()
        }
        _ => false,
    }
}

pub fn verify_id_token(
    raw_jwt: &str,
    keys: &[JwkKey],
    expected_issuer: &str,
    expected_client_id: &str,
    expected_nonce: &str,
    now_unix: u64,
) -> std::result::Result<Value, OidcError> {
    let parts: Vec<&str> = raw_jwt.split('.').collect();
    if parts.len() != 3 {
        return Err(OidcError::InvalidToken("malformed JWT structure".into()));
    }
    let header_bytes = URL_SAFE_NO_PAD
        .decode(parts[0])
        .map_err(|_| OidcError::InvalidToken("invalid JWT header base64url".into()))?;
    let header: JwtHeader = serde_json::from_slice(&header_bytes)
        .map_err(|_| OidcError::InvalidToken("invalid JWT header JSON".into()))?;
    if !matches!(
        header.alg.as_str(),
        "RS256" | "RS384" | "RS512" | "ES256" | "EdDSA"
    ) {
        return Err(OidcError::InvalidToken(format!(
            "unsupported or insecure JWT alg '{}'",
            header.alg
        )));
    }
    let payload_bytes = URL_SAFE_NO_PAD
        .decode(parts[1])
        .map_err(|_| OidcError::InvalidToken("invalid JWT payload base64url".into()))?;
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(parts[2])
        .map_err(|_| OidcError::InvalidToken("invalid JWT signature base64url".into()))?;
    let signing_input = format!("{}.{}", parts[0], parts[1]);

    let candidates: Vec<&JwkKey> = if let Some(kid) = header.kid.as_deref() {
        let exact: Vec<&JwkKey> = keys
            .iter()
            .filter(|k| k.kid.as_deref() == Some(kid))
            .collect();
        if exact.is_empty() {
            keys.iter().filter(|k| k.kid.is_none()).collect()
        } else {
            exact
        }
    } else {
        keys.iter().collect()
    };

    let sig_ok = candidates.iter().any(|jwk| {
        verify_jwt_signature_with_jwk(&header.alg, signing_input.as_bytes(), &sig_bytes, jwk)
    });
    if !sig_ok {
        return Err(OidcError::InvalidToken(
            "JWT signature did not match any discovered JWK".into(),
        ));
    }

    let claims: Value = serde_json::from_slice(&payload_bytes)
        .map_err(|_| OidcError::InvalidToken("invalid JWT claims JSON".into()))?;

    let iss = claims
        .get("iss")
        .and_then(Value::as_str)
        .ok_or_else(|| OidcError::InvalidToken("missing iss claim".into()))?;
    if iss.trim_end_matches('/') != expected_issuer.trim_end_matches('/') {
        return Err(OidcError::InvalidToken("iss claim mismatch".into()));
    }

    let (aud_matches, multi_aud) = match claims.get("aud") {
        Some(Value::String(s)) => (s == expected_client_id, false),
        Some(Value::Array(arr)) => {
            let found = arr.iter().any(|v| v.as_str() == Some(expected_client_id));
            (found, arr.len() > 1)
        }
        _ => (false, false),
    };
    if !aud_matches {
        return Err(OidcError::InvalidToken("aud claim mismatch".into()));
    }
    if let Some(azp) = claims.get("azp").and_then(Value::as_str) {
        if azp != expected_client_id {
            return Err(OidcError::InvalidToken("azp claim mismatch".into()));
        }
    } else if multi_aud {
        return Err(OidcError::InvalidToken(
            "missing azp claim for multi-audience ID Token".into(),
        ));
    }

    let exp = claims
        .get("exp")
        .and_then(Value::as_u64)
        .ok_or_else(|| OidcError::InvalidToken("missing or invalid exp claim".into()))?;
    if now_unix > exp.saturating_add(CLOCK_SKEW_PAST_SECS) {
        return Err(OidcError::InvalidToken("ID Token has expired".into()));
    }
    if let Some(nbf) = claims.get("nbf").and_then(Value::as_u64)
        && nbf > now_unix.saturating_add(CLOCK_SKEW_FUTURE_SECS)
    {
        return Err(OidcError::InvalidToken("ID Token is not yet valid".into()));
    }
    if let Some(iat) = claims.get("iat").and_then(Value::as_u64)
        && iat > now_unix.saturating_add(CLOCK_SKEW_FUTURE_SECS)
    {
        return Err(OidcError::InvalidToken(
            "ID Token iat is in the future".into(),
        ));
    }

    let nonce = claims
        .get("nonce")
        .and_then(Value::as_str)
        .ok_or_else(|| OidcError::InvalidToken("missing nonce claim".into()))?;
    if !bool::from(nonce.as_bytes().ct_eq(expected_nonce.as_bytes())) {
        return Err(OidcError::InvalidToken("nonce claim mismatch".into()));
    }

    let sub = claims
        .get("sub")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| OidcError::InvalidToken("missing sub claim".into()))?;
    let _ = sub;

    Ok(claims)
}

fn extract_roles_from_claims(claims: &Value) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for field in ["roles", "groups"] {
        if let Some(Value::Array(items)) = claims.get(field) {
            for item in items {
                match item {
                    Value::String(s) => {
                        let norm = s.trim().to_ascii_lowercase();
                        if !norm.is_empty() {
                            out.insert(norm);
                        }
                    }
                    // Casdoor ID Token `roles` objects: `{"name": "admin", "owner": "built-in"}`
                    Value::Object(map) => {
                        if let Some(name) = map.get("name").and_then(Value::as_str) {
                            let norm_name = name.trim().to_ascii_lowercase();
                            if !norm_name.is_empty() {
                                out.insert(norm_name.clone());
                                if let Some(owner) = map.get("owner").and_then(Value::as_str) {
                                    let norm_owner = owner.trim().to_ascii_lowercase();
                                    if !norm_owner.is_empty() {
                                        out.insert(format!("{norm_owner}/{norm_name}"));
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    if let Some(tag) = claims.get("tag").and_then(Value::as_str) {
        let norm = tag.trim().to_ascii_lowercase();
        if !norm.is_empty() {
            out.insert(norm);
        }
    }
    out
}

fn sanitize_actor_label(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@'))
        .take(48)
        .collect();
    if cleaned.is_empty() {
        "oidc-operator".into()
    } else {
        cleaned
    }
}

pub fn evaluate_oidc_allowlist(
    cfg: &OidcConfig,
    claims: &Value,
) -> std::result::Result<VerifiedOidcIdentity, OidcError> {
    if !cfg.has_any_allowlist() {
        return Err(OidcError::AllowlistEmpty);
    }
    let sub = claims
        .get("sub")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| OidcError::InvalidToken("missing sub claim".into()))?;

    let mut user_candidates = BTreeSet::new();
    for key in ["preferred_username", "name"] {
        if let Some(val) = claims.get(key).and_then(Value::as_str) {
            let norm = val.trim().to_ascii_lowercase();
            if !norm.is_empty() {
                user_candidates.insert(norm);
            }
        }
    }
    if claims.get("email_verified") != Some(&Value::Bool(false))
        && let Some(email) = claims.get("email").and_then(Value::as_str)
    {
        let norm = email.trim().to_ascii_lowercase();
        if !norm.is_empty() {
            user_candidates.insert(norm);
        }
    }

    let claim_roles = extract_roles_from_claims(claims);

    let sub_allowed = cfg.allowed_subjects.iter().any(|s| s.trim() == sub);
    let user_allowed = cfg
        .allowed_users
        .iter()
        .map(|u| u.trim().to_ascii_lowercase())
        .any(|u| !u.is_empty() && user_candidates.contains(&u));
    let admin_role_allowed = cfg
        .allowed_roles
        .iter()
        .map(|r| r.trim().to_ascii_lowercase())
        .any(|r| !r.is_empty() && claim_roles.contains(&r));
    let ro_role_allowed = cfg
        .readonly_roles
        .iter()
        .map(|r| r.trim().to_ascii_lowercase())
        .any(|r| !r.is_empty() && claim_roles.contains(&r));

    let role = if sub_allowed || user_allowed || admin_role_allowed {
        Role::Admin
    } else if ro_role_allowed {
        Role::ReadOnly
    } else {
        return Err(OidcError::AccessDenied);
    };

    let raw_display = claims
        .get("preferred_username")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            claims
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| {
            claims
                .get("email")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
        })
        .unwrap_or(sub);

    Ok(VerifiedOidcIdentity {
        sub: sub.to_owned(),
        display_username: sanitize_actor_label(raw_display),
        role,
    })
}

pub struct OidcRuntime {
    http: reqwest::Client,
    pending_flows: Mutex<BTreeMap<String, PendingOidcFlow>>,
    cached_discovery: Mutex<Option<(String, OidcDiscoveryDoc, Instant)>>,
    cached_jwks: Mutex<Option<(String, Vec<JwkKey>, Instant)>>,
}

impl OidcRuntime {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .expect("build OIDC reqwest client");
        Self {
            http,
            pending_flows: Mutex::new(BTreeMap::new()),
            cached_discovery: Mutex::new(None),
            cached_jwks: Mutex::new(None),
        }
    }

    async fn discover(
        &self,
        canonical_issuer: &str,
    ) -> std::result::Result<OidcDiscoveryDoc, OidcError> {
        {
            let guard = self.cached_discovery.lock().await;
            if let Some((iss, doc, fetched_at)) = guard.as_ref()
                && iss == canonical_issuer
                && fetched_at.elapsed() < DISCOVERY_CACHE_TTL
            {
                return Ok(doc.clone());
            }
        }
        let url = format!("{canonical_issuer}/.well-known/openid-configuration");
        let resp = self
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| OidcError::DiscoveryFailed(e.to_string()))?;
        if !resp.status().is_success() {
            return Err(OidcError::DiscoveryFailed(format!(
                "HTTP {}",
                resp.status()
            )));
        }
        let doc: OidcDiscoveryDoc = resp
            .json()
            .await
            .map_err(|e| OidcError::DiscoveryFailed(e.to_string()))?;
        if doc.issuer.trim_end_matches('/') != canonical_issuer {
            return Err(OidcError::DiscoveryFailed(
                "discovered issuer did not match configured issuer".into(),
            ));
        }
        *self.cached_discovery.lock().await =
            Some((canonical_issuer.to_owned(), doc.clone(), Instant::now()));
        Ok(doc)
    }

    async fn fetch_jwks(
        &self,
        jwks_uri: &str,
        force_refresh: bool,
    ) -> std::result::Result<Vec<JwkKey>, OidcError> {
        {
            let guard = self.cached_jwks.lock().await;
            if let Some((uri, keys, fetched_at)) = guard.as_ref()
                && uri == jwks_uri
            {
                if !force_refresh && fetched_at.elapsed() < JWKS_CACHE_TTL {
                    return Ok(keys.clone());
                }
                if force_refresh && fetched_at.elapsed() < JWKS_MIN_REFRESH_GAP {
                    return Ok(keys.clone());
                }
            }
        }
        let resp = self
            .http
            .get(jwks_uri)
            .send()
            .await
            .map_err(|e| OidcError::JwksFailed(e.to_string()))?;
        if !resp.status().is_success() {
            return Err(OidcError::JwksFailed(format!("HTTP {}", resp.status())));
        }
        let set: JwkSet = resp
            .json()
            .await
            .map_err(|e| OidcError::JwksFailed(e.to_string()))?;
        *self.cached_jwks.lock().await =
            Some((jwks_uri.to_owned(), set.keys.clone(), Instant::now()));
        Ok(set.keys)
    }

    pub async fn start_login(
        &self,
        cfg: &OidcConfig,
        default_redirect_uri: &str,
    ) -> std::result::Result<StartedOidcFlow, OidcError> {
        if !cfg.enabled {
            return Err(OidcError::NotEnabled);
        }
        let raw_issuer = cfg
            .issuer
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| OidcError::Misconfigured("missing issuer".into()))?;
        let canonical_issuer = validate_oidc_issuer(raw_issuer)
            .map_err(|e| OidcError::Misconfigured(e.to_string()))?;
        let client_id = cfg
            .client_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| OidcError::Misconfigured("missing client_id".into()))?;
        if !cfg.has_any_allowlist() {
            return Err(OidcError::AllowlistEmpty);
        }
        let redirect_raw = cfg
            .redirect_uri
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(default_redirect_uri);
        let redirect_uri = validate_redirect_uri(redirect_raw)
            .map_err(|e| OidcError::Misconfigured(e.to_string()))?;

        let doc = self.discover(&canonical_issuer).await?;
        let flow_id = random_hex(32).map_err(|e| OidcError::Misconfigured(e.to_string()))?;
        let state = random_hex(32).map_err(|e| OidcError::Misconfigured(e.to_string()))?;
        let nonce = random_hex(32).map_err(|e| OidcError::Misconfigured(e.to_string()))?;
        let code_verifier =
            generate_pkce_verifier().map_err(|e| OidcError::Misconfigured(e.to_string()))?;
        let challenge = pkce_s256_challenge(&code_verifier);

        let now = Instant::now();
        {
            let mut flows = self.pending_flows.lock().await;
            flows.retain(|_, f| f.expires_at > now);
            if flows.len() >= MAX_PENDING_FLOWS
                && let Some(oldest) = flows
                    .iter()
                    .min_by_key(|(_, f)| f.created_at)
                    .map(|(k, _)| k.clone())
            {
                flows.remove(&oldest);
            }
            flows.insert(
                state.clone(),
                PendingOidcFlow {
                    flow_id: flow_id.clone(),
                    nonce: nonce.clone(),
                    code_verifier,
                    redirect_uri: redirect_uri.clone(),
                    created_at: now,
                    expires_at: now + OIDC_FLOW_TTL,
                },
            );
        }

        let scope_str = if cfg.scopes.is_empty() {
            "openid profile email".to_owned()
        } else {
            cfg.scopes.join(" ")
        };
        let sep = if doc.authorization_endpoint.contains('?') {
            '&'
        } else {
            '?'
        };
        let authorization_url = format!(
            "{}{sep}response_type=code&client_id={}&redirect_uri={}&scope={}&state={}&nonce={}&code_challenge={}&code_challenge_method=S256",
            doc.authorization_endpoint,
            url_encode_component(client_id),
            url_encode_component(&redirect_uri),
            url_encode_component(&scope_str),
            url_encode_component(&state),
            url_encode_component(&nonce),
            url_encode_component(&challenge),
        );

        Ok(StartedOidcFlow {
            flow_id,
            authorization_url,
        })
    }

    pub async fn complete_callback(
        &self,
        cfg: &OidcConfig,
        client_secret: Option<&str>,
        flow_cookie: Option<&str>,
        state_param: &str,
        code_param: &str,
    ) -> std::result::Result<VerifiedOidcIdentity, OidcError> {
        if !cfg.enabled {
            return Err(OidcError::NotEnabled);
        }
        if !cfg.has_any_allowlist() {
            return Err(OidcError::AllowlistEmpty);
        }
        let raw_issuer = cfg
            .issuer
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| OidcError::Misconfigured("missing issuer".into()))?;
        let canonical_issuer = validate_oidc_issuer(raw_issuer)
            .map_err(|e| OidcError::Misconfigured(e.to_string()))?;
        let client_id = cfg
            .client_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| OidcError::Misconfigured("missing client_id".into()))?;

        let pending = {
            let now = Instant::now();
            let mut flows = self.pending_flows.lock().await;
            flows.retain(|_, f| f.expires_at > now);
            flows.remove(state_param)
        }
        .ok_or(OidcError::InvalidState)?;

        let Some(supplied_flow_id) = flow_cookie else {
            return Err(OidcError::FlowCookieMismatch);
        };
        if !bool::from(
            supplied_flow_id
                .as_bytes()
                .ct_eq(pending.flow_id.as_bytes()),
        ) {
            return Err(OidcError::FlowCookieMismatch);
        }

        let doc = self.discover(&canonical_issuer).await?;

        let mut form: Vec<(&str, &str)> = vec![
            ("grant_type", "authorization_code"),
            ("code", code_param),
            ("redirect_uri", &pending.redirect_uri),
            ("client_id", client_id),
            ("code_verifier", &pending.code_verifier),
        ];
        if let Some(sec) = client_secret.filter(|s| !s.is_empty()) {
            form.push(("client_secret", sec));
        }

        let token_resp = self
            .http
            .post(&doc.token_endpoint)
            .form(&form)
            .send()
            .await
            .map_err(|e| OidcError::TokenExchangeFailed(e.to_string()))?;
        if !token_resp.status().is_success() {
            return Err(OidcError::TokenExchangeFailed(format!(
                "HTTP {}",
                token_resp.status()
            )));
        }
        let tokens: TokenEndpointResponse = token_resp
            .json()
            .await
            .map_err(|e| OidcError::TokenExchangeFailed(e.to_string()))?;
        let id_token = tokens.id_token.ok_or_else(|| {
            OidcError::TokenExchangeFailed("token response missing id_token".into())
        })?;

        let now_u = now_unix_secs();
        let keys = self.fetch_jwks(&doc.jwks_uri, false).await?;
        let mut claims = match verify_id_token(
            &id_token,
            &keys,
            &canonical_issuer,
            client_id,
            &pending.nonce,
            now_u,
        ) {
            Ok(c) => c,
            Err(OidcError::InvalidToken(_)) => {
                let refreshed = self.fetch_jwks(&doc.jwks_uri, true).await?;
                verify_id_token(
                    &id_token,
                    &refreshed,
                    &canonical_issuer,
                    client_id,
                    &pending.nonce,
                    now_u,
                )?
            }
            Err(other) => return Err(other),
        };

        // Optional UserInfo enrichment when roles or username were omitted from ID Token
        let needs_enrichment = claims.get("roles").is_none()
            && claims.get("groups").is_none()
            && (claims.get("preferred_username").is_none() && claims.get("name").is_none());
        if needs_enrichment
            && let (Some(userinfo_url), Some(access_token)) = (
                doc.userinfo_endpoint.as_deref(),
                tokens.access_token.as_deref(),
            )
            && let Ok(ui_resp) = self
                .http
                .get(userinfo_url)
                .bearer_auth(access_token)
                .send()
                .await
            && ui_resp.status().is_success()
            && let Ok(Value::Object(ui_map)) = ui_resp.json::<Value>().await
        {
            let id_sub = claims.get("sub").and_then(Value::as_str);
            let ui_sub = ui_map.get("sub").and_then(Value::as_str);
            // OIDC Core 5.3.4: UserInfo `sub` MUST exactly match ID Token `sub`
            if id_sub.is_some()
                && id_sub == ui_sub
                && let Some(claims_obj) = claims.as_object_mut()
            {
                for k in [
                    "preferred_username",
                    "name",
                    "email",
                    "email_verified",
                    "roles",
                    "groups",
                    "tag",
                ] {
                    if !claims_obj.contains_key(k)
                        && let Some(v) = ui_map.get(k)
                    {
                        claims_obj.insert(k.to_owned(), v.clone());
                    }
                }
            }
        }

        evaluate_oidc_allowlist(cfg, &claims)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::{
        rand::SystemRandom,
        signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, Ed25519KeyPair, KeyPair},
    };
    use serde_json::json;

    #[test]
    fn pkce_s256_matches_rfc7636_appendix_b_vector() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            pkce_s256_challenge(verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn rs256_jwk_id_token_signs_verifies_and_rejects_tamper() {
        // Cross-implementation test: OpenSSL-signed 2048-bit RS256 ID Token verified by ring JWK (n, e)
        let jwk = JwkKey {
            kty: "RSA".into(),
            kid: Some("casdoor-rs256".into()),
            alg: Some("RS256".into()),
            key_use: Some("sig".into()),
            crv: None,
            n: Some("qrNe1ldhWMpYzcwMCEs8ZL5XiUnialgeFub9HRejDGLWz9FoxwW_CCd-GD7aNxLJPoktcPpxtiUxw6Psvur6rAIFVuTEYswZ8ZdkMqVTRGui62ZIMw053arr9zetCtDd4yj0opV6B_sgutj6DRxWIBEyVv9a8oBxXniUzI9OveoNFqJuUonogxIAMWYwRd5tgRzRv6ZHWEbRJh51XV1lDeSS5ryNXtxe_lN4-EBEaY7Gjupd5rkQ5InP1GYYPxMiAGxrnUaZIWlZA_OFex0gUQVQ2uXSsxtYqpZqsRV7TMb5LzF9ymWPD51rkIjsKTgMQdO9JvMndt3Yy5waiwGbCw".into()),
            e: Some("AQAB".into()),
            x: None,
            y: None,
        };
        let jwt = "eyJhbGciOiJSUzI1NiIsImtpZCI6ImNhc2Rvb3ItcnMyNTYifQ.eyJpc3MiOiJodHRwczovL2Rvb3IuZXhhbXBsZS50ZXN0Iiwic3ViIjoiY2FzZG9vci1yc2EtdXNlciIsImF1ZCI6ImZ0bC1jb25zb2xlIiwiZXhwIjoxODAwMDAwMzAwLCJpYXQiOjE4MDAwMDAwMDAsIm5vbmNlIjoicnNhLW5vbmNlLTEifQ.PbVStpDQYkDS8C4s0U9t1GBU4HVRokYP9pByCTgTB4MeX4rGcIPFUSDJIiFA4EaIV9zT0zSuLI46vmeBqoEB2hXW71Iv2Xxr5OmD_hEojEi-GiUz7OAOOSRwZ2NbJoHoOJzoCk-OOOKPDMfoqvhFfsxKXfVtlXclzJlDVLAM26rNq_AH1zahtvdsVazPsQXoRGLB_XgCpes5vECS2KiqbfpCWe2s7jUxNOAvqRuazC4pcjrBLzfk5uwSvN17sqrg72R1zFB3IY-C_G3hNlJ4nCxDiTugpOjCm6f0ztACTTX93jmKDs6bBvMpnAjoE9648VoK_8MkOcwXocLwuYZtwQ";
        let claims = verify_id_token(
            jwt,
            std::slice::from_ref(&jwk),
            "https://door.example.test",
            "ftl-console",
            "rsa-nonce-1",
            1_800_000_000,
        )
        .expect("OpenSSL-signed RS256 ID Token should verify via ring JWK");
        assert_eq!(claims["sub"], "casdoor-rsa-user");

        let parts: Vec<&str> = jwt.split('.').collect();
        let signing_input = format!("{}.{}", parts[0], parts[1]);
        let mut tampered = URL_SAFE_NO_PAD.decode(parts[2]).unwrap();
        tampered[0] ^= 0x01;
        assert!(!verify_jwt_signature_with_jwk(
            "RS256",
            signing_input.as_bytes(),
            &tampered,
            &jwk
        ));
    }

    #[test]
    fn es256_and_eddsa_id_token_claims_and_casdoor_allowlist_verification() {
        let rng = SystemRandom::new();

        // 1. ES256 keypair + signed ID Token
        let pkcs8_ec =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let ec_pair =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8_ec.as_ref(), &rng)
                .unwrap();
        let ec_pub = ec_pair.public_key().as_ref();
        assert_eq!(ec_pub.len(), 65);
        assert_eq!(ec_pub[0], 0x04);
        let ec_jwk = JwkKey {
            kty: "EC".into(),
            kid: Some("ec-1".into()),
            alg: Some("ES256".into()),
            key_use: Some("sig".into()),
            crv: Some("P-256".into()),
            n: None,
            e: None,
            x: Some(URL_SAFE_NO_PAD.encode(&ec_pub[1..33])),
            y: Some(URL_SAFE_NO_PAD.encode(&ec_pub[33..65])),
        };

        let now = 1_800_000_000u64;
        let header_b64 = URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&json!({"alg":"ES256","kid":"ec-1"})).unwrap());
        let claims_val = json!({
            "iss": "https://door.example.test",
            "sub": "user-uuid-42",
            "aud": "ftl-console",
            "exp": now + 300,
            "iat": now,
            "nonce": "nonce-xyz",
            "name": "Jerry",
            "roles": [{"name": "ftlnav-admin", "owner": "built-in"}]
        });
        let payload_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims_val).unwrap());
        let signing_input = format!("{header_b64}.{payload_b64}");
        let sig = ec_pair.sign(&rng, signing_input.as_bytes()).unwrap();
        let jwt = format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()));

        let verified_claims = verify_id_token(
            &jwt,
            std::slice::from_ref(&ec_jwk),
            "https://door.example.test/",
            "ftl-console",
            "nonce-xyz",
            now,
        )
        .expect("ES256 ID Token should verify");

        // Wrong nonce fails
        assert!(
            verify_id_token(
                &jwt,
                std::slice::from_ref(&ec_jwk),
                "https://door.example.test",
                "ftl-console",
                "wrong-nonce",
                now,
            )
            .is_err()
        );

        // Expired token fails
        assert!(
            verify_id_token(
                &jwt,
                std::slice::from_ref(&ec_jwk),
                "https://door.example.test",
                "ftl-console",
                "nonce-xyz",
                now + 400,
            )
            .is_err()
        );

        // Empty allowlist MUST fail closed
        let empty_cfg = OidcConfig::default();
        assert_eq!(
            evaluate_oidc_allowlist(&empty_cfg, &verified_claims).unwrap_err(),
            OidcError::AllowlistEmpty
        );

        // Casdoor object role `{"name": "ftlnav-admin", "owner": "built-in"}` matches `allowed_roles`
        let role_cfg = OidcConfig {
            allowed_roles: vec!["ftlnav-admin".into()],
            ..Default::default()
        };
        let ident = evaluate_oidc_allowlist(&role_cfg, &verified_claims).unwrap();
        assert_eq!(ident.role, Role::Admin);
        assert_eq!(ident.display_username, "Jerry");

        // Unmatched user is denied
        let other_cfg = OidcConfig {
            allowed_users: vec!["someone-else".into()],
            ..Default::default()
        };
        assert_eq!(
            evaluate_oidc_allowlist(&other_cfg, &verified_claims).unwrap_err(),
            OidcError::AccessDenied
        );

        // 2. EdDSA keypair also verifies cleanly
        let pkcs8_ed = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let ed_pair = Ed25519KeyPair::from_pkcs8(pkcs8_ed.as_ref()).unwrap();
        let ed_jwk = JwkKey {
            kty: "OKP".into(),
            kid: Some("ed-1".into()),
            alg: Some("EdDSA".into()),
            key_use: Some("sig".into()),
            crv: Some("Ed25519".into()),
            n: None,
            e: None,
            x: Some(URL_SAFE_NO_PAD.encode(ed_pair.public_key().as_ref())),
            y: None,
        };
        let ed_hdr = URL_SAFE_NO_PAD.encode(br#"{"alg":"EdDSA","kid":"ed-1"}"#);
        let ed_in = format!("{ed_hdr}.{payload_b64}");
        let ed_sig = ed_pair.sign(ed_in.as_bytes());
        let ed_jwt = format!("{ed_in}.{}", URL_SAFE_NO_PAD.encode(ed_sig.as_ref()));
        assert!(
            verify_id_token(
                &ed_jwt,
                &[ed_jwk],
                "https://door.example.test",
                "ftl-console",
                "nonce-xyz",
                now,
            )
            .is_ok()
        );
    }

    #[test]
    fn issuer_validation_enforces_https_except_local_loopback() {
        assert_eq!(
            validate_oidc_issuer("https://door.example.test/").unwrap(),
            "https://door.example.test"
        );
        assert!(validate_oidc_issuer("http://127.0.0.1:19090").is_ok());
        assert!(validate_oidc_issuer("http://door.example.test").is_err());
    }
}

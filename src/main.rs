mod adapter;
mod appearance;
mod assets;
mod audit;
mod auth;
mod lifecycle;
mod registry;
mod session;
mod sse;

use crate::{
    adapter::{V2Error, call_v2, probe_instance, read_snapshot_v1},
    appearance::{PreferenceStore, validate_skin},
    assets::{harden, serve_embedded},
    audit::{AuditEntry, AuditLog, utc_now},
    auth::{AuthStore, parse_role},
    registry::{Instance, MAX_INSTANCES, parse_declared, resolve_console_state_dir},
    session::{
        LoginState, PERSISTENT_SESSION_DAYS, PERSISTENT_SESSION_LIFE, Role, SESSION_LIFE,
        SHORT_PASSWORD_SESSION_LIFE, SessionRecord, SessionStore, csrf_ok, headers_ok, local_host,
        now_unix_secs, random_hex, session_cookie,
    },
    sse::{
        MAX_CONN_QUEUE_BYTES, SseManager, conn_queue_capacity, create_bounded_stream,
        spawn_sse_session_task, sse_response,
    },
};
use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{Path as RoutePath, Query, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use clap::{Parser, Subcommand};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    net::SocketAddr,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{net::TcpListener, sync::Mutex, time::timeout};

#[derive(Parser)]
#[command(
    name = "ftlnav-console",
    version,
    about = "Local FTL Nav Console for registered Hub and Outpost instances"
)]
struct Options {
    #[arg(long, default_value = "127.0.0.1:38080")]
    listen: SocketAddr,
    /// Declare alias,hub|outpost,expected UUID[,absolute state directory]. Repeat per instance.
    #[arg(long = "instance", value_name = "ALIAS,PRODUCT,UUID[,STATE_DIR]")]
    instances: Vec<String>,
    /// Private state directory for Console preferences, local auth, sessions, and sanitized audit logs.
    #[arg(long = "data-dir", global = true)]
    data_dir: Option<PathBuf>,
    /// Issue an additional read-only one-time login code alongside the admin code.
    #[arg(long = "enable-readonly-code")]
    enable_readonly_code: bool,
    /// Disable all write actions globally (read-only mode).
    #[arg(long = "read-only")]
    read_only: bool,
    #[command(subcommand)]
    command: Option<ConsoleCommand>,
}

#[derive(Subcommand)]
enum ConsoleCommand {
    /// Manage local operator credentials, persistent sessions, and OIDC reservation status.
    Auth {
        #[command(subcommand)]
        action: AuthCliAction,
    },
}

#[derive(Subcommand)]
enum AuthCliAction {
    /// Create or update a local username/password credential (PBKDF2-HMAC-SHA256).
    SetPassword {
        #[arg(long)]
        username: String,
        #[arg(long, default_value = "admin")]
        role: String,
        /// Read password from stdin (first line) instead of failing when non-interactive.
        #[arg(long)]
        password_stdin: bool,
    },
    /// List configured local operator accounts (usernames and roles only).
    ListUsers,
    /// Remove a local operator account.
    RemoveUser {
        #[arg(long)]
        username: String,
    },
    /// Inspect reserved OIDC (Casdoor) provider metadata and callback endpoints.
    OidcStatus,
    /// Revoke all persisted Console browser sessions immediately.
    RevokeSessions,
}

#[derive(Clone)]
struct LocalPlan {
    alias: String,
    actor_id: String,
    session_id: String,
    action: String,
    idempotency_key: String,
    expires_at: Instant,
    consumed: bool,
}

#[derive(Clone)]
struct Shared {
    instances: BTreeMap<String, Instance>,
    authority: String,
    read_only_global: bool,
    login: Arc<Mutex<LoginState>>,
    auth: Arc<Mutex<AuthStore>>,
    sessions: Arc<Mutex<SessionStore>>,
    preferences: Arc<Mutex<PreferenceStore>>,
    audit: Arc<Mutex<AuditLog>>,
    local_plans: Arc<Mutex<BTreeMap<String, LocalPlan>>>,
    sse: Arc<SseManager>,
}

fn new_request_id() -> String {
    random_hex(8).unwrap_or_else(|_| "req-fallback".into())
}

fn json_ok(request_id: &str, mut body: Value) -> Response {
    if let Some(obj) = body.as_object_mut() {
        obj.entry("request_id")
            .or_insert_with(|| Value::String(request_id.to_owned()));
    }
    harden(Json(body).into_response(), false)
}

fn json_err(status: StatusCode, request_id: &str, code: &str, message: &str) -> Response {
    harden(
        (
            status,
            Json(json!({
                "request_id": request_id,
                "error": code,
                "message": message,
            })),
        )
            .into_response(),
        false,
    )
}

fn map_v2_status(code: &str) -> StatusCode {
    match code {
        "forbidden" | "wrong_instance" | "state_not_owned" | "socket_not_owned" => {
            StatusCode::FORBIDDEN
        }
        "not_found" => StatusCode::NOT_FOUND,
        "revision_conflict" | "plan_consumed" | "plan_expired" | "plan_mismatch" => {
            StatusCode::CONFLICT
        }
        "validation_failed" | "invalid_request" => StatusCode::UNPROCESSABLE_ENTITY,
        "rate_limited" => StatusCode::TOO_MANY_REQUESTS,
        "not_supported" => StatusCode::NOT_IMPLEMENTED,
        "timeout" | "outcome_unknown" => StatusCode::GATEWAY_TIMEOUT,
        "too_large" => StatusCode::PAYLOAD_TOO_LARGE,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

fn map_v2_error(request_id: &str, err: V2Error) -> Response {
    let status = map_v2_status(&err.code);
    harden(
        (
            status,
            Json(json!({
                "request_id": request_id,
                "error": err.code,
                "message": err.message,
                "revision": err.revision,
                "observed_at": err.observed_at,
                "not_sent": err.not_sent,
            })),
        )
            .into_response(),
        false,
    )
}

async fn require_session(
    state: &Shared,
    headers: &HeaderMap,
    method: &Method,
    require_csrf: bool,
    require_write: bool,
    req_id: &str,
) -> std::result::Result<SessionRecord, Response> {
    if !headers_ok(headers, &state.authority, method) {
        return Err(json_err(
            StatusCode::FORBIDDEN,
            req_id,
            "invalid_origin",
            "request Host or Origin does not match local loopback origin",
        ));
    }
    let mut sessions = state.sessions.lock().await;
    let Some((record, _)) = sessions.lookup(headers) else {
        return Err(json_err(
            StatusCode::UNAUTHORIZED,
            req_id,
            "unauthorized",
            "active operator session required",
        ));
    };
    drop(sessions);
    if require_csrf && !csrf_ok(headers, &record.csrf_token) {
        return Err(json_err(
            StatusCode::FORBIDDEN,
            req_id,
            "csrf_required",
            "valid session CSRF token required",
        ));
    }
    if require_write && (state.read_only_global || !record.role.can_write()) {
        return Err(json_err(
            StatusCode::FORBIDDEN,
            req_id,
            "forbidden",
            "write actions require an admin operator session",
        ));
    }
    Ok(record)
}

fn get_instance<'a>(
    state: &'a Shared,
    alias: &str,
    req_id: &str,
) -> std::result::Result<&'a Instance, Response> {
    state.instances.get(alias).ok_or_else(|| {
        json_err(
            StatusCode::NOT_FOUND,
            req_id,
            "unknown_alias",
            "instance alias is not registered",
        )
    })
}

// --- Static UI asset serving ---

async fn static_handler(State(state): State<Shared>, headers: HeaderMap, uri: Uri) -> Response {
    let req_id = new_request_id();
    if !headers_ok(&headers, &state.authority, &Method::GET) {
        return json_err(
            StatusCode::FORBIDDEN,
            &req_id,
            "invalid_host",
            "invalid Host header",
        );
    }
    let path = uri.path();
    if path.starts_with("/api/") {
        return json_err(
            StatusCode::NOT_FOUND,
            &req_id,
            "not_found",
            "unknown API endpoint",
        );
    }
    if let Some(resp) = serve_embedded(path) {
        return resp;
    }
    // SPA fallback ONLY for clean client routes (never for /assets/* or traversal).
    if !path.starts_with("/assets/")
        && !path.contains('.')
        && !path.contains("..")
        && let Some(resp) = serve_embedded("/index.html")
    {
        return resp;
    }
    json_err(
        StatusCode::NOT_FOUND,
        &req_id,
        "not_found",
        "asset not found",
    )
}

// --- Auth & Session endpoints ---

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LoginBody {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    remember_me: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetPasswordBody {
    username: String,
    password: String,
    #[serde(default)]
    current_password: Option<String>,
    #[serde(default)]
    role: Option<String>,
}

async fn auth_providers(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let req_id = new_request_id();
    if !headers_ok(&headers, &state.authority, &Method::GET) {
        return json_err(
            StatusCode::FORBIDDEN,
            &req_id,
            "invalid_origin",
            "request Host or Origin does not match local loopback origin",
        );
    }
    let mut auth = state.auth.lock().await;
    let password_configured = auth.has_users();
    let oidc = auth.oidc_public_status();
    json_ok(
        &req_id,
        json!({
            "password_configured": password_configured,
            "local_code_enabled": true,
            "session_persistence": true,
            "default_persistent_days": PERSISTENT_SESSION_DAYS,
            "oidc": oidc,
            "console_version": env!("CARGO_PKG_VERSION"),
        }),
    )
}

async fn auth_users_list(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::GET, false, false, &req_id).await
    {
        return resp;
    }
    let mut auth = state.auth.lock().await;
    let users = auth.list_users();
    let oidc = auth.oidc_public_status();
    let config_path = auth.path().display().to_string();
    json_ok(
        &req_id,
        json!({
            "users": users,
            "oidc": oidc,
            "config_path": config_path,
        }),
    )
}

async fn auth_set_password(
    State(state): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<SetPasswordBody>,
) -> Response {
    let req_id = new_request_id();
    let rec = match require_session(&state, &headers, &Method::POST, true, true, &req_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let role = match body.role.as_deref() {
        Some(raw) => match parse_role(raw) {
            Ok(r) => r,
            Err(err) => {
                return json_err(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    &req_id,
                    "validation_failed",
                    &err.to_string(),
                );
            }
        },
        None => Role::Admin,
    };
    let mut auth = state.auth.lock().await;
    let existing_users = auth.list_users();
    let target_norm = body.username.trim().to_ascii_lowercase();
    let target_exists = existing_users.iter().any(|u| u.username == target_norm);
    // Require current_password when modifying an existing account from a password session;
    // one-time break-glass code sessions may bootstrap or recover local credentials directly.
    if target_exists && rec.auth_method == "password" {
        let Some(cur) = body.current_password.as_deref() else {
            return json_err(
                StatusCode::UNPROCESSABLE_ENTITY,
                &req_id,
                "current_password_required",
                "current password is required to update an existing local account",
            );
        };
        if !auth.verify_user_password_direct(&target_norm, cur) {
            return json_err(
                StatusCode::UNAUTHORIZED,
                &req_id,
                "invalid_credentials",
                "current password did not match",
            );
        }
    }
    match auth.set_user_password(&body.username, &body.password, role) {
        Ok(user) => {
            let users = auth.list_users();
            drop(auth);
            state.audit.lock().await.record(AuditEntry {
                timestamp: utc_now(),
                request_id: req_id.clone(),
                actor_id: rec.actor_id,
                alias: "_console".into(),
                instance_id: "console".into(),
                action: "auth.set_password".into(),
                plan_id: None,
                operation_id: None,
                revision_before: None,
                revision_after: None,
                outcome: format!("ok:{}", user.username),
                error_code: None,
            });
            json_ok(&req_id, json!({ "user": user, "users": users }))
        }
        Err(err) => json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            &err.to_string(),
        ),
    }
}

async fn auth_oidc_reserved(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let req_id = new_request_id();
    if !headers_ok(&headers, &state.authority, &Method::GET) {
        return json_err(
            StatusCode::FORBIDDEN,
            &req_id,
            "invalid_origin",
            "request Host or Origin does not match local loopback origin",
        );
    }
    let oidc = state.auth.lock().await.oidc_public_status();
    harden(
        (
            StatusCode::NOT_IMPLEMENTED,
            Json(json!({
                "request_id": req_id,
                "error": "oidc_not_enabled",
                "message": "OIDC / Casdoor SSO interface is reserved and not yet enabled; use local username+password or one-time break-glass code",
                "oidc": oidc,
            })),
        )
            .into_response(),
        false,
    )
}

async fn session_login(
    State(state): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<LoginBody>,
) -> Response {
    let req_id = new_request_id();
    if !headers_ok(&headers, &state.authority, &Method::POST) {
        return json_err(
            StatusCode::FORBIDDEN,
            &req_id,
            "invalid_origin",
            "exact loopback Origin header required",
        );
    }

    let (role, auth_method, username): (Role, &'static str, Option<String>) = if let (
        Some(user),
        Some(pass),
    ) =
        (body.username.as_deref(), body.password.as_deref())
    {
        let mut auth = state.auth.lock().await;
        if !auth.has_users() {
            return json_err(
                StatusCode::BAD_REQUEST,
                &req_id,
                "password_not_configured",
                "no local username/password configured yet; sign in with the one-time code or run `ftlnav-console auth set-password`",
            );
        }
        match auth.verify_login(user, pass, Instant::now()) {
            Ok((norm_user, role)) => (role, "password", Some(norm_user)),
            Err("rate_limited") => {
                return json_err(
                    StatusCode::TOO_MANY_REQUESTS,
                    &req_id,
                    "rate_limited",
                    "too many failed login attempts; wait before retrying",
                );
            }
            Err(_) => {
                return json_err(
                    StatusCode::UNAUTHORIZED,
                    &req_id,
                    "invalid_credentials",
                    "invalid username or password",
                );
            }
        }
    } else if let Some(code) = body.code.as_deref() {
        let mut login = state.login.lock().await;
        match login.verify(code, Instant::now()) {
            Ok(role) => (role, "login_code", None),
            Err("rate_limited") => {
                return json_err(
                    StatusCode::TOO_MANY_REQUESTS,
                    &req_id,
                    "rate_limited",
                    "too many failed login attempts; wait before retrying",
                );
            }
            Err(_) => {
                return json_err(
                    StatusCode::UNAUTHORIZED,
                    &req_id,
                    "invalid_code",
                    "login code is invalid, consumed, or expired",
                );
            }
        }
    } else {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "invalid_request",
            "supply either {username, password} or {code}",
        );
    };

    let effective_role = if state.read_only_global {
        Role::ReadOnly
    } else {
        role
    };
    let Ok(token) = random_hex(32) else {
        return json_err(
            StatusCode::SERVICE_UNAVAILABLE,
            &req_id,
            "entropy_unavailable",
            "randomness unavailable",
        );
    };
    let Ok(csrf_token) = random_hex(24) else {
        return json_err(
            StatusCode::SERVICE_UNAVAILABLE,
            &req_id,
            "entropy_unavailable",
            "randomness unavailable",
        );
    };
    let persistent = body.remember_me.unwrap_or(auth_method == "password");
    let life = if persistent {
        PERSISTENT_SESSION_LIFE
    } else if auth_method == "password" {
        SHORT_PASSWORD_SESSION_LIFE
    } else {
        SESSION_LIFE
    };
    let now_unix = now_unix_secs();
    let session_id = format!("sess_{}", &token[..16]);
    let actor_id = match &username {
        Some(u) => format!("local-user:{u}"),
        None if effective_role.can_write() => "local-admin".to_owned(),
        None => "local-viewer".to_owned(),
    };
    let rec = SessionRecord {
        session_id: session_id.clone(),
        actor_id: actor_id.clone(),
        username: username.clone(),
        auth_method: auth_method.to_owned(),
        role: effective_role,
        csrf_token: csrf_token.clone(),
        persistent,
        created_at_unix: now_unix,
        last_seen_unix: now_unix,
        expires_at_unix: now_unix.saturating_add(life.as_secs()),
    };
    state.sessions.lock().await.insert(&token, rec);
    let mut response = json_ok(
        &req_id,
        json!({
            "authenticated": true,
            "session_id": session_id,
            "actor_id": actor_id,
            "username": username,
            "auth_method": auth_method,
            "persistent": persistent,
            "role": effective_role.as_str(),
            "can_write": effective_role.can_write(),
            "csrf_token": csrf_token,
            "expires_in_secs": life.as_secs(),
            "console_version": env!("CARGO_PKG_VERSION"),
        }),
    );
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&format!(
            "ftlnav_session={token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={}",
            life.as_secs()
        ))
        .unwrap(),
    );
    response
}

async fn session_get(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let req_id = new_request_id();
    if !headers_ok(&headers, &state.authority, &Method::GET) {
        return json_err(
            StatusCode::FORBIDDEN,
            &req_id,
            "invalid_origin",
            "request Host or Origin does not match local loopback origin",
        );
    }
    let mut sessions = state.sessions.lock().await;
    let Some((rec, cookie_refreshed)) = sessions.lookup(&headers) else {
        return json_ok(
            &req_id,
            json!({
                "authenticated": false,
                "console_version": env!("CARGO_PKG_VERSION"),
            }),
        );
    };
    let active_sessions = sessions.active_count();
    drop(sessions);
    let remaining = rec.remaining_secs(now_unix_secs());
    let mut response = json_ok(
        &req_id,
        json!({
            "authenticated": true,
            "session_id": rec.session_id,
            "actor_id": rec.actor_id,
            "username": rec.username,
            "auth_method": rec.auth_method,
            "persistent": rec.persistent,
            "active_sessions": active_sessions,
            "role": rec.role.as_str(),
            "can_write": !state.read_only_global && rec.role.can_write(),
            "csrf_token": rec.csrf_token,
            "expires_in_secs": remaining,
            "console_version": env!("CARGO_PKG_VERSION"),
        }),
    );
    if cookie_refreshed
        && let Some(raw_token) = session_cookie(&headers)
        && let Ok(val) = HeaderValue::from_str(&format!(
            "ftlnav_session={raw_token}; HttpOnly; SameSite=Strict; Path=/; Max-Age={remaining}"
        ))
    {
        response.headers_mut().insert(header::SET_COOKIE, val);
    }
    response
}

async fn session_logout(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let req_id = new_request_id();
    if !headers_ok(&headers, &state.authority, &Method::DELETE) {
        return json_err(
            StatusCode::FORBIDDEN,
            &req_id,
            "invalid_origin",
            "exact loopback Origin header required",
        );
    }
    if let Some(token) = session_cookie(&headers) {
        let mut sessions = state.sessions.lock().await;
        if let Some(existing) = sessions.get_by_raw_token(token)
            && !csrf_ok(&headers, &existing.csrf_token)
        {
            return json_err(
                StatusCode::FORBIDDEN,
                &req_id,
                "csrf_required",
                "valid CSRF token required to terminate session",
            );
        }
        if let Some(removed) = sessions.remove_by_raw_token(token) {
            state.sse.revoke_session(&removed.session_id);
        }
    }
    let mut response = json_ok(&req_id, json!({"authenticated": false}));
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static("ftlnav_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"),
    );
    response
}

async fn session_revoke_others(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let req_id = new_request_id();
    let rec = match require_session(&state, &headers, &Method::POST, true, true, &req_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let revoked_ids = state
        .sessions
        .lock()
        .await
        .revoke_all_except(Some(&rec.session_id));
    let count = revoked_ids.len();
    for sid in revoked_ids {
        state.sse.revoke_session(&sid);
    }
    state.audit.lock().await.record(AuditEntry {
        timestamp: utc_now(),
        request_id: req_id.clone(),
        actor_id: rec.actor_id,
        alias: "_console".into(),
        instance_id: "console".into(),
        action: "session.revoke_others".into(),
        plan_id: None,
        operation_id: None,
        revision_before: None,
        revision_after: None,
        outcome: format!("revoked:{count}"),
        error_code: None,
    });
    json_ok(&req_id, json!({ "revoked_count": count }))
}

// --- Preferences & Skins ---

async fn preferences_get(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::GET, false, false, &req_id).await
    {
        return resp;
    }
    let prefs = state.preferences.lock().await.get();
    json_ok(&req_id, json!({"preferences": prefs}))
}

async fn preferences_put(
    State(state): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::PUT, true, false, &req_id).await {
        return resp;
    }
    let mut store = state.preferences.lock().await;
    match store.update(&body) {
        Ok(prefs) => json_ok(&req_id, json!({"preferences": prefs})),
        Err(err) => json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            &err.to_string(),
        ),
    }
}

async fn skins_get(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::GET, false, false, &req_id).await
    {
        return resp;
    }
    let catalog = state.preferences.lock().await.skins_catalog();
    json_ok(&req_id, catalog)
}

async fn skins_validate(
    State(state): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::POST, true, false, &req_id).await
    {
        return resp;
    }
    match validate_skin(&body) {
        Ok(skin) => json_ok(&req_id, json!({"valid": true, "skin": skin})),
        Err(err) => json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "invalid_skin_manifest",
            &err.to_string(),
        ),
    }
}

// --- Instance registry & read proxy endpoints ---

async fn instances_list(State(state): State<Shared>, headers: HeaderMap) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::GET, false, false, &req_id).await
    {
        return resp;
    }
    let mut items = Vec::with_capacity(state.instances.len());
    for instance in state.instances.values() {
        let probed = probe_instance(instance, &req_id).await;
        items.push(probed);
    }
    let has_hub = state.instances.values().any(|i| i.product == "hub");
    let has_outpost = state.instances.values().any(|i| i.product == "outpost");
    let deployment_mode = match (has_hub, has_outpost) {
        (true, true) => "combined",
        (true, false) => "hub_only",
        (false, true) => "outpost_only",
        (false, false) => "empty",
    };
    json_ok(
        &req_id,
        json!({
            "deployment_mode": deployment_mode,
            "instances": items,
            "registration_cli_hint": "ftlnav-console --instance <alias>,<hub|outpost>,<UUID>,<absolute-state-dir>",
        }),
    )
}

#[derive(Deserialize, Default)]
struct PageQuery {
    offset: Option<u32>,
    limit: Option<u16>,
    cursor: Option<String>,
    search: Option<String>,
}

impl PageQuery {
    fn to_params(&self) -> Value {
        let mut obj = serde_json::Map::new();
        if let Some(o) = self.offset {
            obj.insert("offset".into(), json!(o));
        }
        if let Some(l) = self.limit {
            obj.insert("limit".into(), json!(l));
        }
        if let Some(c) = &self.cursor {
            obj.insert("cursor".into(), json!(c));
        }
        if let Some(s) = &self.search {
            obj.insert("search".into(), json!(s));
        }
        Value::Object(obj)
    }
}

async fn proxy_v2_read(
    state: &Shared,
    headers: &HeaderMap,
    alias: &str,
    method: &str,
    params: Value,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(state, headers, &Method::GET, false, false, &req_id).await {
        return resp;
    }
    let instance = match get_instance(state, alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    match call_v2(instance, &req_id, method, params, Duration::from_secs(6)).await {
        Ok(ok) => json_ok(
            &req_id,
            json!({
                "alias": instance.alias,
                "product": instance.product,
                "instance_id": instance.instance_id,
                "revision": ok.revision,
                "observed_at": ok.observed_at,
                "schema_version": ok.schema_version,
                "data": ok.result,
            }),
        ),
        Err(err) => map_v2_error(&req_id, err),
    }
}

async fn instance_capabilities(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::GET, false, false, &req_id).await
    {
        return resp;
    }
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    let probed = probe_instance(instance, &req_id).await;
    json_ok(&req_id, probed)
}

async fn instance_status(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
) -> Response {
    proxy_v2_read(&state, &headers, &alias, "status", json!({})).await
}

async fn instance_snapshot(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::GET, false, false, &req_id).await
    {
        return resp;
    }
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    let Ok(_reading) = instance.reading.try_lock() else {
        return json_err(
            StatusCode::SERVICE_UNAVAILABLE,
            &req_id,
            "api_unavailable",
            "another snapshot read is already in progress",
        );
    };
    let Ok(outcome) = timeout(Duration::from_secs(10), read_snapshot_v1(instance)).await else {
        return json_err(
            StatusCode::GATEWAY_TIMEOUT,
            &req_id,
            "timeout",
            "snapshot read timed out",
        );
    };
    match outcome {
        Ok(result) => json_ok(&req_id, json!({"snapshot": result})),
        Err(error) => {
            let reason = error.to_string();
            if reason == "no_v1_reply" {
                return harden(
                    (
                        StatusCode::NOT_IMPLEMENTED,
                        Json(json!({
                            "request_id": req_id,
                            "error": "not_supported",
                            "reason": "no_v1_reply",
                        })),
                    )
                        .into_response(),
                    false,
                );
            }
            let status = map_v2_status(&reason);
            json_err(status, &req_id, &reason, "could not read instance snapshot")
        }
    }
}

async fn list_endpoint(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    Query(q): Query<PageQuery>,
    headers: HeaderMap,
    method_name: &'static str,
) -> Response {
    proxy_v2_read(&state, &headers, &alias, method_name, q.to_params()).await
}

async fn get_by_id_endpoint(
    State(state): State<Shared>,
    RoutePath((alias, id)): RoutePath<(String, String)>,
    headers: HeaderMap,
    method_name: &'static str,
) -> Response {
    proxy_v2_read(&state, &headers, &alias, method_name, json!({"id": id})).await
}

async fn rules_search(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::POST, true, false, &req_id).await
    {
        return resp;
    }
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    match call_v2(
        instance,
        &req_id,
        "rules.search",
        body,
        Duration::from_secs(10),
    )
    .await
    {
        Ok(ok) => json_ok(
            &req_id,
            json!({
                "revision": ok.revision,
                "observed_at": ok.observed_at,
                "data": ok.result,
            }),
        ),
        Err(err) => map_v2_error(&req_id, err),
    }
}

async fn rules_explain(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::POST, true, false, &req_id).await
    {
        return resp;
    }
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    match call_v2(
        instance,
        &req_id,
        "rules.explain",
        body,
        Duration::from_secs(10),
    )
    .await
    {
        Ok(ok) => json_ok(
            &req_id,
            json!({
                "revision": ok.revision,
                "observed_at": ok.observed_at,
                "data": ok.result,
            }),
        ),
        Err(err) => map_v2_error(&req_id, err),
    }
}

async fn instance_lifecycle(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::GET, false, false, &req_id).await
    {
        return resp;
    }
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    let daemon = call_v2(
        instance,
        &req_id,
        "lifecycle.status",
        json!({}),
        Duration::from_secs(3),
    )
    .await
    .ok();
    let local_unit = lifecycle::status(instance.clone()).await;
    json_ok(
        &req_id,
        json!({
            "alias": instance.alias,
            "product": instance.product,
            "instance_id": instance.instance_id,
            "observed_at": utc_now(),
            "daemon_online": daemon.is_some(),
            "daemon": daemon.map(|d| d.result),
            "systemd_adapter": local_unit,
        }),
    )
}

async fn instance_audit(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    Query(q): Query<PageQuery>,
    headers: HeaderMap,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::GET, false, false, &req_id).await
    {
        return resp;
    }
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    let console_entries = state
        .audit
        .lock()
        .await
        .list_for_alias(&instance.alias, usize::from(q.limit.unwrap_or(50)));
    let product_ops = call_v2(
        instance,
        &req_id,
        "operations.list",
        q.to_params(),
        Duration::from_secs(5),
    )
    .await
    .ok()
    .map(|ok| ok.result);
    json_ok(
        &req_id,
        json!({
            "alias": instance.alias,
            "observed_at": utc_now(),
            "console_audit": console_entries,
            "product_operations": product_ops,
        }),
    )
}

// --- Two-phase operations (plan -> commit -> optional one-time delivery) ---

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BffPlanBody {
    action: String,
    #[serde(default)]
    resource_id: Option<String>,
    #[serde(default)]
    if_revision: Option<String>,
    #[serde(default)]
    if_digest: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
    #[serde(default)]
    payload: Value,
}

async fn operations_plan(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
    Json(body): Json<BffPlanBody>,
) -> Response {
    let req_id = new_request_id();
    let rec = match require_session(&state, &headers, &Method::POST, true, true, &req_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    let idem = body
        .idempotency_key
        .unwrap_or_else(|| format!("idem_{}", random_hex(12).unwrap_or_else(|_| req_id.clone())));

    // Handle strictly bounded local user-systemd service lifecycle actions.
    if matches!(
        body.action.as_str(),
        "service.start" | "service.stop" | "service.restart"
    ) {
        let unit_status = lifecycle::status(instance.clone()).await;
        if unit_status["adapter_supported"] != true {
            return json_err(
                StatusCode::NOT_IMPLEMENTED,
                &req_id,
                "not_supported",
                "user systemd unit is not installed or systemd user bus is unavailable; use controlled product CLI",
            );
        }
        let plan_id = format!("lpln_{}", random_hex(12).unwrap_or_else(|_| req_id.clone()));
        let mut plans = state.local_plans.lock().await;
        plans.retain(|_, p| !p.consumed && p.expires_at > Instant::now());
        plans.insert(
            plan_id.clone(),
            LocalPlan {
                alias: instance.alias.clone(),
                actor_id: rec.actor_id,
                session_id: rec.session_id,
                action: body.action.clone(),
                idempotency_key: idem.clone(),
                expires_at: Instant::now() + Duration::from_secs(180),
                consumed: false,
            },
        );
        return json_ok(
            &req_id,
            json!({
                "idempotency_key": idem,
                "plan": {
                    "plan_id": plan_id,
                    "action": body.action,
                    "expected_revision": "local-unit",
                    "confirmation_required": true,
                    "high_risk": true,
                    "impact": {
                        "summary": format!("Execute {} on registered user unit {}", body.action, instance.unit_name),
                        "affected_objects": [instance.unit_name],
                        "affects_connections": body.action != "service.start",
                        "requires_restart": true,
                        "diff": {"unit": instance.unit_name, "action": body.action},
                        "warnings": ["Operates only on this registered instance's owned user systemd unit."],
                    }
                }
            }),
        );
    }

    let payload = if body.payload.is_null() {
        json!({})
    } else {
        body.payload
    };
    let params = json!({
        "actor_id": rec.actor_id,
        "session_id": rec.session_id,
        "action": body.action,
        "resource_id": body.resource_id,
        "if_revision": body.if_revision,
        "if_digest": body.if_digest,
        "idempotency_key": idem,
        "payload": payload,
    });
    match call_v2(
        instance,
        &req_id,
        "operations.plan",
        params,
        Duration::from_secs(10),
    )
    .await
    {
        Ok(ok) => json_ok(
            &req_id,
            json!({
                "idempotency_key": idem,
                "revision": ok.revision,
                "observed_at": ok.observed_at,
                "plan": ok.result,
            }),
        ),
        Err(err) => map_v2_error(&req_id, err),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BffCommitBody {
    idempotency_key: String,
    #[serde(default)]
    expected_revision: Option<String>,
    #[serde(default)]
    expected_digest: Option<String>,
    confirm: bool,
}

async fn operations_commit(
    State(state): State<Shared>,
    RoutePath((alias, plan_id)): RoutePath<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<BffCommitBody>,
) -> Response {
    let req_id = new_request_id();
    let rec = match require_session(&state, &headers, &Method::POST, true, true, &req_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };

    // Handle bounded local user-systemd lifecycle plan.
    if plan_id.starts_with("lpln_") {
        if !body.confirm {
            return json_err(
                StatusCode::UNPROCESSABLE_ENTITY,
                &req_id,
                "validation_failed",
                "explicit confirmation required",
            );
        }
        let action_name = {
            let mut plans = state.local_plans.lock().await;
            let Some(plan) = plans.get_mut(&plan_id) else {
                return json_err(StatusCode::NOT_FOUND, &req_id, "not_found", "unknown plan");
            };
            if plan.consumed {
                return json_err(
                    StatusCode::CONFLICT,
                    &req_id,
                    "plan_consumed",
                    "plan already consumed",
                );
            }
            if plan.expires_at <= Instant::now() {
                return json_err(
                    StatusCode::CONFLICT,
                    &req_id,
                    "plan_expired",
                    "plan expired",
                );
            }
            if plan.alias != instance.alias
                || plan.actor_id != rec.actor_id
                || plan.session_id != rec.session_id
                || plan.idempotency_key != body.idempotency_key
            {
                return json_err(
                    StatusCode::CONFLICT,
                    &req_id,
                    "plan_mismatch",
                    "plan session or alias mismatch",
                );
            }
            plan.consumed = true;
            plan.action.clone()
        };
        let sub = match action_name.as_str() {
            "service.start" => "start",
            "service.stop" => "stop",
            "service.restart" => "restart",
            _ => {
                return json_err(
                    StatusCode::NOT_IMPLEMENTED,
                    &req_id,
                    "not_supported",
                    "unsupported service action",
                );
            }
        };
        let result = lifecycle::control(instance.clone(), sub).await;
        let (outcome, err_code, resp) = match result {
            Ok(summary) => (
                "succeeded".to_owned(),
                None,
                json_ok(
                    &req_id,
                    json!({
                        "operation": {
                            "operation_id": format!("lop_{}", &req_id),
                            "plan_id": plan_id,
                            "action": action_name,
                            "state": "succeeded",
                            "has_delivery": false,
                            "summary": summary,
                        }
                    }),
                ),
            ),
            Err(e) => {
                let code = e.to_string();
                (
                    "failed".to_owned(),
                    Some(code.clone()),
                    json_err(
                        StatusCode::SERVICE_UNAVAILABLE,
                        &req_id,
                        &code,
                        "systemd user lifecycle action failed",
                    ),
                )
            }
        };
        state.audit.lock().await.record(AuditEntry {
            timestamp: utc_now(),
            request_id: req_id,
            actor_id: rec.actor_id,
            alias: instance.alias.clone(),
            instance_id: instance.instance_id.to_string(),
            action: action_name,
            plan_id: Some(plan_id),
            operation_id: None,
            revision_before: None,
            revision_after: None,
            outcome,
            error_code: err_code,
        });
        return resp;
    }

    let params = json!({
        "actor_id": rec.actor_id,
        "session_id": rec.session_id,
        "plan_id": plan_id,
        "idempotency_key": body.idempotency_key,
        "expected_revision": body.expected_revision,
        "expected_digest": body.expected_digest,
        "confirm": body.confirm,
    });
    match call_v2(
        instance,
        &req_id,
        "operations.commit",
        params,
        Duration::from_secs(60),
    )
    .await
    {
        Ok(ok) => {
            let op_state = ok.result["state"].as_str().unwrap_or("unknown").to_owned();
            let action_str = ok.result["action"].as_str().unwrap_or("unknown").to_owned();
            let op_id = ok.result["operation_id"].as_str().map(ToOwned::to_owned);
            let rev_before = ok.result["revision_before"].as_str().map(ToOwned::to_owned);
            let rev_after = ok.result["revision_after"].as_str().map(ToOwned::to_owned);
            let err_code = ok
                .result
                .get("error")
                .and_then(|e| e.get("code"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            state.audit.lock().await.record(AuditEntry {
                timestamp: utc_now(),
                request_id: req_id.clone(),
                actor_id: rec.actor_id,
                alias: instance.alias.clone(),
                instance_id: instance.instance_id.to_string(),
                action: action_str.clone(),
                plan_id: Some(plan_id),
                operation_id: op_id.clone(),
                revision_before: rev_before,
                revision_after: rev_after.clone(),
                outcome: op_state.clone(),
                error_code: err_code,
            });
            state.sse.publish_operation_status(
                &instance.alias,
                json!({
                    "alias": instance.alias,
                    "operation_id": op_id,
                    "action": action_str,
                    "state": op_state,
                    "revision_after": rev_after,
                    "observed_at": ok.observed_at,
                }),
            );
            json_ok(
                &req_id,
                json!({
                    "revision": ok.revision,
                    "observed_at": ok.observed_at,
                    "operation": ok.result,
                }),
            )
        }
        Err(err) => {
            let outcome = if err.not_sent {
                "not_sent"
            } else if err.code == "outcome_unknown" || err.code == "timeout" {
                "outcome_unknown"
            } else {
                "rejected"
            };
            state.audit.lock().await.record(AuditEntry {
                timestamp: utc_now(),
                request_id: req_id.clone(),
                actor_id: rec.actor_id,
                alias: instance.alias.clone(),
                instance_id: instance.instance_id.to_string(),
                action: "operations.commit".into(),
                plan_id: Some(plan_id),
                operation_id: None,
                revision_before: body.expected_revision,
                revision_after: err.revision.clone(),
                outcome: outcome.into(),
                error_code: Some(err.code.clone()),
            });
            map_v2_error(&req_id, err)
        }
    }
}

async fn operations_get(
    State(state): State<Shared>,
    RoutePath((alias, id)): RoutePath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    proxy_v2_read(
        &state,
        &headers,
        &alias,
        "operations.get",
        json!({"id": id}),
    )
    .await
}

async fn operations_delivery(
    State(state): State<Shared>,
    RoutePath((alias, id)): RoutePath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let req_id = new_request_id();
    let rec = match require_session(&state, &headers, &Method::POST, true, true, &req_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    let params = json!({
        "actor_id": rec.actor_id,
        "session_id": rec.session_id,
        "operation_id": id,
    });
    match call_v2(
        instance,
        &req_id,
        "operations.delivery",
        params,
        Duration::from_secs(5),
    )
    .await
    {
        Ok(ok) => {
            state.audit.lock().await.record(AuditEntry {
                timestamp: utc_now(),
                request_id: req_id.clone(),
                actor_id: rec.actor_id,
                alias: instance.alias.clone(),
                instance_id: instance.instance_id.to_string(),
                action: "operations.delivery".into(),
                plan_id: None,
                operation_id: Some(id),
                revision_before: None,
                revision_after: None,
                outcome: "consumed".into(),
                error_code: None,
            });
            json_ok(&req_id, json!({"delivery": ok.result}))
        }
        Err(err) => map_v2_error(&req_id, err),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BffDeliveryRevealBody {
    subscription_id: String,
    #[serde(default)]
    expected_url_generation: Option<u64>,
    #[serde(default)]
    include_yaml: Option<bool>,
    confirm: bool,
}

async fn delivery_reveal(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
    Json(body): Json<BffDeliveryRevealBody>,
) -> Response {
    let req_id = new_request_id();
    let rec = match require_session(&state, &headers, &Method::POST, true, true, &req_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    if instance.product != "hub" {
        return json_err(
            StatusCode::NOT_IMPLEMENTED,
            &req_id,
            "not_supported",
            "subscription delivery reveal is only supported on Hub instances",
        );
    }
    if !body.confirm {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            "explicit confirm=true is required to reveal a subscription bearer URL",
        );
    }
    let mut params = serde_json::Map::new();
    params.insert("actor_id".into(), Value::String(rec.actor_id.clone()));
    params.insert("session_id".into(), Value::String(rec.session_id.clone()));
    params.insert(
        "subscription_id".into(),
        Value::String(body.subscription_id.clone()),
    );
    params.insert("confirm".into(), Value::Bool(true));
    if let Some(gen_val) = body.expected_url_generation {
        params.insert("expected_url_generation".into(), json!(gen_val));
    }
    if let Some(inc_yaml) = body.include_yaml {
        params.insert("include_yaml".into(), Value::Bool(inc_yaml));
    }
    match call_v2(
        instance,
        &req_id,
        "subscription.delivery.reveal",
        Value::Object(params),
        Duration::from_secs(10),
    )
    .await
    {
        Ok(ok) => {
            let dlv_id = ok
                .result
                .get("delivery_id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            state.audit.lock().await.record(AuditEntry {
                timestamp: utc_now(),
                request_id: req_id.clone(),
                actor_id: rec.actor_id,
                alias: instance.alias.clone(),
                instance_id: instance.instance_id.to_string(),
                action: "subscription.delivery.reveal".into(),
                plan_id: None,
                operation_id: dlv_id,
                revision_before: None,
                revision_after: None,
                outcome: "issued".into(),
                error_code: None,
            });
            json_ok(&req_id, ok.result)
        }
        Err(err) => map_v2_error(&req_id, err),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BffDeliveryExportBody {
    subscription_id: String,
    format: String,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    expected_url_generation: Option<u64>,
    confirm: bool,
}

async fn delivery_export(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
    Json(body): Json<BffDeliveryExportBody>,
) -> Response {
    let req_id = new_request_id();
    let rec = match require_session(&state, &headers, &Method::POST, true, true, &req_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let instance = match get_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    if instance.product != "hub" {
        return json_err(
            StatusCode::NOT_IMPLEMENTED,
            &req_id,
            "not_supported",
            "subscription delivery export is only supported on Hub instances",
        );
    }
    if !body.confirm || !matches!(body.format.as_str(), "url" | "yaml") {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            "confirm=true and format in (url, yaml) are required",
        );
    }
    let mut params = serde_json::Map::new();
    params.insert("actor_id".into(), Value::String(rec.actor_id.clone()));
    params.insert("session_id".into(), Value::String(rec.session_id.clone()));
    params.insert(
        "subscription_id".into(),
        Value::String(body.subscription_id.clone()),
    );
    params.insert("format".into(), Value::String(body.format));
    params.insert("confirm".into(), Value::Bool(true));
    if let Some(u) = body.url {
        params.insert("url".into(), Value::String(u));
    }
    if let Some(gen_val) = body.expected_url_generation {
        params.insert("expected_url_generation".into(), json!(gen_val));
    }
    match call_v2(
        instance,
        &req_id,
        "subscription.delivery.export",
        Value::Object(params),
        Duration::from_secs(10),
    )
    .await
    {
        Ok(ok) => {
            let dlv_id = ok
                .result
                .get("delivery_id")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            state.audit.lock().await.record(AuditEntry {
                timestamp: utc_now(),
                request_id: req_id.clone(),
                actor_id: rec.actor_id,
                alias: instance.alias.clone(),
                instance_id: instance.instance_id.to_string(),
                action: "subscription.delivery.export".into(),
                plan_id: None,
                operation_id: dlv_id,
                revision_before: None,
                revision_after: None,
                outcome: "issued".into(),
                error_code: None,
            });
            json_ok(&req_id, ok.result)
        }
        Err(err) => map_v2_error(&req_id, err),
    }
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct TelemetrySeriesQuery {
    #[serde(default)]
    resolution: Option<String>,
    #[serde(default)]
    from_ts: Option<i64>,
    #[serde(default)]
    to_ts: Option<i64>,
    #[serde(default)]
    outpost_instance_id: Option<String>,
    #[serde(default)]
    endpoint_id: Option<String>,
    #[serde(default)]
    protocol: Option<String>,
    #[serde(default)]
    authorization_id: Option<String>,
    #[serde(default)]
    user_id: Option<String>,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    subscription_id: Option<String>,
    #[serde(default)]
    max_points: Option<usize>,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct TelemetryEventsQuery {
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct LiveFlowsQuery {
    #[serde(default)]
    since_seq: Option<u64>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    protocol: Option<String>,
    #[serde(default)]
    endpoint_id: Option<String>,
    #[serde(default)]
    authorization_id: Option<String>,
    #[serde(default)]
    network: Option<String>,
    #[serde(default)]
    query: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LiveFlowsLeaseBody {
    action: String,
    #[serde(default)]
    ttl_secs: Option<u64>,
    #[serde(default)]
    clear: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LiveFlowsConfigBody {
    mode: String,
    #[serde(default)]
    grace_secs: Option<u64>,
    #[serde(default)]
    clear_on_idle: Option<bool>,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct SseStreamQuery {
    #[serde(default)]
    alias: Option<String>,
    #[serde(default)]
    last_event_id: Option<String>,
}

async fn telemetry_capabilities(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
) -> Response {
    proxy_v2_read(
        &state,
        &headers,
        &alias,
        "telemetry.capabilities",
        json!({}),
    )
    .await
}

async fn telemetry_snapshot(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
) -> Response {
    proxy_v2_read(&state, &headers, &alias, "telemetry.snapshot", json!({})).await
}

async fn telemetry_series(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    Query(q): Query<TelemetrySeriesQuery>,
    headers: HeaderMap,
) -> Response {
    let req_id = new_request_id();
    if let Some(res) = q.resolution.as_deref()
        && !matches!(res, "raw_5s" | "minute" | "hour" | "day")
    {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            "resolution must be one of raw_5s, minute, hour, day",
        );
    }
    if let Some(proto) = q.protocol.as_deref()
        && !matches!(proto, "hysteria2" | "vless_reality")
    {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            "protocol must be hysteria2 or vless_reality",
        );
    }
    if let (Some(from_ts), Some(to_ts)) = (q.from_ts, q.to_ts)
        && from_ts > to_ts
    {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            "from_ts must not exceed to_ts",
        );
    }
    let mut params = serde_json::Map::new();
    if let Some(v) = q.resolution {
        params.insert("resolution".into(), Value::String(v));
    }
    if let Some(v) = q.from_ts {
        params.insert("from_ts".into(), json!(v));
    }
    if let Some(v) = q.to_ts {
        params.insert("to_ts".into(), json!(v));
    }
    if let Some(v) = q.outpost_instance_id {
        params.insert("outpost_instance_id".into(), Value::String(v));
    }
    if let Some(v) = q.endpoint_id {
        params.insert("endpoint_id".into(), Value::String(v));
    }
    if let Some(v) = q.protocol {
        params.insert("protocol".into(), Value::String(v));
    }
    if let Some(v) = q.authorization_id {
        params.insert("authorization_id".into(), Value::String(v));
    }
    if let Some(v) = q.user_id {
        params.insert("user_id".into(), Value::String(v));
    }
    if let Some(v) = q.device_id {
        params.insert("device_id".into(), Value::String(v));
    }
    if let Some(v) = q.subscription_id {
        params.insert("subscription_id".into(), Value::String(v));
    }
    if let Some(v) = q.max_points {
        params.insert("max_points".into(), json!(v.clamp(1, 720)));
    }
    proxy_v2_read(
        &state,
        &headers,
        &alias,
        "telemetry.series",
        Value::Object(params),
    )
    .await
}

async fn telemetry_events(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    Query(q): Query<TelemetryEventsQuery>,
    headers: HeaderMap,
) -> Response {
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    proxy_v2_read(
        &state,
        &headers,
        &alias,
        "telemetry.events",
        json!({"limit": limit}),
    )
    .await
}

fn require_outpost_instance<'a>(
    state: &'a Shared,
    alias: &str,
    req_id: &str,
) -> Result<&'a Instance, Response> {
    let instance = get_instance(state, alias, req_id)?;
    if instance.product != "outpost" {
        return Err(json_err(
            StatusCode::BAD_REQUEST,
            req_id,
            "unsupported_product",
            "live proxy flows are only available on Outpost instances",
        ));
    }
    Ok(instance)
}

async fn live_flows_list(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    Query(q): Query<LiveFlowsQuery>,
    headers: HeaderMap,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::GET, false, false, &req_id).await
    {
        return resp;
    }
    let instance = match require_outpost_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    if let Some(proto) = q.protocol.as_deref()
        && !matches!(proto, "hysteria2" | "vless_reality")
    {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            "protocol must be hysteria2 or vless_reality",
        );
    }
    if let Some(net) = q.network.as_deref()
        && !matches!(net, "tcp" | "udp")
    {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            "network must be tcp or udp",
        );
    }
    let mut params = serde_json::Map::new();
    if let Some(v) = q.since_seq {
        params.insert("since_seq".into(), json!(v));
    }
    if let Some(v) = q.limit {
        params.insert("limit".into(), json!(v.clamp(1, 500)));
    }
    if let Some(v) = q.protocol {
        params.insert("protocol".into(), Value::String(v));
    }
    if let Some(v) = q.endpoint_id {
        params.insert("endpoint_id".into(), Value::String(v));
    }
    if let Some(v) = q.authorization_id {
        params.insert("authorization_id".into(), Value::String(v));
    }
    if let Some(v) = q.network {
        params.insert("network".into(), Value::String(v));
    }
    if let Some(v) = q.query {
        params.insert("query".into(), Value::String(v));
    }
    match call_v2(
        instance,
        &req_id,
        "telemetry.live_flows",
        Value::Object(params),
        Duration::from_secs(10),
    )
    .await
    {
        Ok(ok) => json_ok(
            &req_id,
            json!({
                "revision": ok.revision,
                "observed_at": ok.observed_at,
                "data": ok.result,
            }),
        ),
        Err(err) => map_v2_error(&req_id, err),
    }
}

async fn live_flows_lease(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
    Json(body): Json<LiveFlowsLeaseBody>,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::POST, true, true, &req_id).await {
        return resp;
    }
    let instance = match require_outpost_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    let (method, params) = match body.action.as_str() {
        "touch" => {
            if let Some(ttl) = body.ttl_secs
                && !(30..=1800).contains(&ttl)
            {
                return json_err(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    &req_id,
                    "validation_failed",
                    "ttl_secs must be between 30 and 1800",
                );
            }
            let mut map = serde_json::Map::new();
            if let Some(ttl) = body.ttl_secs {
                map.insert("ttl_secs".into(), json!(ttl));
            }
            ("telemetry.live_flows.touch_lease", Value::Object(map))
        }
        "stop" => {
            let mut map = serde_json::Map::new();
            if let Some(clear) = body.clear {
                map.insert("clear".into(), json!(clear));
            }
            ("telemetry.live_flows.stop_lease", Value::Object(map))
        }
        _ => {
            return json_err(
                StatusCode::UNPROCESSABLE_ENTITY,
                &req_id,
                "validation_failed",
                "action must be 'touch' or 'stop'",
            );
        }
    };
    match call_v2(instance, &req_id, method, params, Duration::from_secs(10)).await {
        Ok(ok) => json_ok(
            &req_id,
            json!({
                "revision": ok.revision,
                "observed_at": ok.observed_at,
                "data": ok.result,
            }),
        ),
        Err(err) => map_v2_error(&req_id, err),
    }
}

async fn live_flows_clear(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::POST, true, true, &req_id).await {
        return resp;
    }
    let instance = match require_outpost_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    match call_v2(
        instance,
        &req_id,
        "telemetry.live_flows.clear",
        json!({}),
        Duration::from_secs(10),
    )
    .await
    {
        Ok(ok) => json_ok(
            &req_id,
            json!({
                "revision": ok.revision,
                "observed_at": ok.observed_at,
                "data": ok.result,
            }),
        ),
        Err(err) => map_v2_error(&req_id, err),
    }
}

async fn live_flows_configure(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
    Json(body): Json<LiveFlowsConfigBody>,
) -> Response {
    let req_id = new_request_id();
    if let Err(resp) = require_session(&state, &headers, &Method::PUT, true, true, &req_id).await {
        return resp;
    }
    let instance = match require_outpost_instance(&state, &alias, &req_id) {
        Ok(i) => i,
        Err(resp) => return resp,
    };
    if !matches!(body.mode.as_str(), "off" | "on_demand" | "always_on") {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            "mode must be one of off, on_demand, always_on",
        );
    }
    if let Some(grace) = body.grace_secs
        && !(60..=1800).contains(&grace)
    {
        return json_err(
            StatusCode::UNPROCESSABLE_ENTITY,
            &req_id,
            "validation_failed",
            "grace_secs must be between 60 and 1800",
        );
    }
    let mut map = serde_json::Map::new();
    map.insert("mode".into(), Value::String(body.mode));
    if let Some(grace) = body.grace_secs {
        map.insert("grace_secs".into(), json!(grace));
    }
    if let Some(clear) = body.clear_on_idle {
        map.insert("clear_on_idle".into(), json!(clear));
    }
    match call_v2(
        instance,
        &req_id,
        "telemetry.live_flows.configure",
        Value::Object(map),
        Duration::from_secs(10),
    )
    .await
    {
        Ok(ok) => json_ok(
            &req_id,
            json!({
                "revision": ok.revision,
                "observed_at": ok.observed_at,
                "data": ok.result,
            }),
        ),
        Err(err) => map_v2_error(&req_id, err),
    }
}

async fn sse_stream_handler(
    State(state): State<Shared>,
    Query(q): Query<SseStreamQuery>,
    headers: HeaderMap,
) -> Response {
    let req_id = new_request_id();
    let rec = match require_session(&state, &headers, &Method::GET, false, false, &req_id).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let Some(session_token) = session_cookie(&headers).map(ToOwned::to_owned) else {
        return json_err(
            StatusCode::UNAUTHORIZED,
            &req_id,
            "unauthorized",
            "active operator session required",
        );
    };
    let target_instances: Vec<Instance> = match q.alias.as_deref() {
        None | Some("") | Some("all") => {
            let list: Vec<Instance> = state.instances.values().cloned().collect();
            if list.is_empty() {
                return json_err(
                    StatusCode::NOT_FOUND,
                    &req_id,
                    "no_instances",
                    "no registered instances available for SSE stream",
                );
            }
            list
        }
        Some(alias) => match get_instance(&state, alias, &req_id) {
            Ok(i) => vec![i.clone()],
            Err(resp) => return resp,
        },
    };
    let Some(guard) = state.sse.try_acquire_stream(&rec.session_id).await else {
        return json_err(
            StatusCode::TOO_MANY_REQUESTS,
            &req_id,
            "rate_limited",
            "too many concurrent event streams for this session (max 4)",
        );
    };
    let last_event_id = headers
        .get("last-event-id")
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned)
        .or(q.last_event_id);

    let (sender, stream) = create_bounded_stream(
        conn_queue_capacity(),
        MAX_CONN_QUEUE_BYTES,
        state.sse.epoch.clone(),
        Some(guard),
    );
    spawn_sse_session_task(
        Arc::clone(&state.sse),
        Arc::clone(&state.sessions),
        session_token,
        rec.session_id,
        target_instances,
        last_event_id,
        sender,
    );
    sse_response(stream)
}

async fn origin_guard(State(state): State<Shared>, req: Request, next: Next) -> Response {
    if !headers_ok(req.headers(), &state.authority, req.method()) {
        let req_id = new_request_id();
        return json_err(
            StatusCode::FORBIDDEN,
            &req_id,
            "invalid_origin",
            "request Host or Origin does not match local loopback origin",
        );
    }
    next.run(req).await
}

fn build_router(shared: Shared) -> Router {
    let guard_state = shared.clone();
    Router::new()
        .route("/api/v1/auth/providers", get(auth_providers))
        .route("/api/v1/auth/users", get(auth_users_list))
        .route("/api/v1/auth/password", post(auth_set_password))
        .route("/api/v1/auth/oidc/login", get(auth_oidc_reserved))
        .route("/api/v1/auth/oidc/callback", get(auth_oidc_reserved))
        .route(
            "/api/v1/session",
            post(session_login).get(session_get).delete(session_logout),
        )
        .route("/api/v1/session/revoke-all", post(session_revoke_others))
        .route(
            "/api/v1/preferences",
            get(preferences_get).put(preferences_put),
        )
        .route("/api/v1/skins", get(skins_get))
        .route("/api/v1/skins/validate", post(skins_validate))
        .route("/api/v1/instances", get(instances_list))
        .route(
            "/api/v1/instances/{alias}/capabilities",
            get(instance_capabilities),
        )
        .route("/api/v1/instances/{alias}/status", get(instance_status))
        .route("/api/v1/instances/{alias}/snapshot", get(instance_snapshot))
        .route(
            "/api/v1/instances/{alias}/users",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "users.list")),
        )
        .route(
            "/api/v1/instances/{alias}/users/{id}",
            get(|s, p, h| get_by_id_endpoint(s, p, h, "users.get")),
        )
        .route(
            "/api/v1/instances/{alias}/devices",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "devices.list")),
        )
        .route(
            "/api/v1/instances/{alias}/devices/{id}",
            get(|s, p, h| get_by_id_endpoint(s, p, h, "devices.get")),
        )
        .route(
            "/api/v1/instances/{alias}/subscriptions",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "subscriptions.list")),
        )
        .route(
            "/api/v1/instances/{alias}/subscriptions/{id}",
            get(|s, p, h| get_by_id_endpoint(s, p, h, "subscriptions.get")),
        )
        .route(
            "/api/v1/instances/{alias}/routing",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "routing.policy")),
        )
        .route(
            "/api/v1/instances/{alias}/rules/catalog",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "rules.catalog")),
        )
        .route("/api/v1/instances/{alias}/rules/search", post(rules_search))
        .route(
            "/api/v1/instances/{alias}/rules/explain",
            post(rules_explain),
        )
        .route(
            "/api/v1/instances/{alias}/federation/pairs",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "federation.pairs")),
        )
        .route(
            "/api/v1/instances/{alias}/federation/grants",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "federation.grants")),
        )
        .route(
            "/api/v1/instances/{alias}/endpoints",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "endpoints.list")),
        )
        .route(
            "/api/v1/instances/{alias}/endpoints/{id}",
            get(|s, p, h| get_by_id_endpoint(s, p, h, "endpoints.get")),
        )
        .route(
            "/api/v1/instances/{alias}/cores",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "cores.catalog")),
        )
        .route(
            "/api/v1/instances/{alias}/certificates",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "certificates.status")),
        )
        .route(
            "/api/v1/instances/{alias}/beacon",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "beacon.status")),
        )
        .route(
            "/api/v1/instances/{alias}/lifecycle",
            get(instance_lifecycle),
        )
        .route(
            "/api/v1/instances/{alias}/diagnostics",
            get(|s, p, q, h| list_endpoint(s, p, q, h, "diagnostics.summary")),
        )
        .route(
            "/api/v1/instances/{alias}/telemetry/capabilities",
            get(telemetry_capabilities),
        )
        .route(
            "/api/v1/instances/{alias}/telemetry/snapshot",
            get(telemetry_snapshot),
        )
        .route(
            "/api/v1/instances/{alias}/telemetry/series",
            get(telemetry_series),
        )
        .route(
            "/api/v1/instances/{alias}/telemetry/events",
            get(telemetry_events),
        )
        .route("/api/v1/instances/{alias}/live-flows", get(live_flows_list))
        .route(
            "/api/v1/instances/{alias}/live-flows/lease",
            post(live_flows_lease),
        )
        .route(
            "/api/v1/instances/{alias}/live-flows/clear",
            post(live_flows_clear),
        )
        .route(
            "/api/v1/instances/{alias}/live-flows/config",
            put(live_flows_configure),
        )
        .route("/api/v1/events/stream", get(sse_stream_handler))
        .route("/api/v1/instances/{alias}/audit", get(instance_audit))
        .route(
            "/api/v1/instances/{alias}/operations/plan",
            post(operations_plan),
        )
        .route(
            "/api/v1/instances/{alias}/operations/{plan_id}/commit",
            post(operations_commit),
        )
        .route(
            "/api/v1/instances/{alias}/operations/{id}",
            get(operations_get),
        )
        .route(
            "/api/v1/instances/{alias}/operations/{id}/delivery",
            post(operations_delivery),
        )
        .route(
            "/api/v1/instances/{alias}/delivery/reveal",
            post(delivery_reveal),
        )
        .route(
            "/api/v1/instances/{alias}/delivery/export",
            post(delivery_export),
        )
        .fallback(get(static_handler))
        .layer(middleware::from_fn_with_state(guard_state, origin_guard))
        .with_state(shared)
}

fn handle_auth_cli(state_dir: &std::path::Path, action: AuthCliAction) -> Result<()> {
    match action {
        AuthCliAction::SetPassword {
            username,
            role,
            password_stdin,
        } => {
            ensure!(
                password_stdin,
                "pass --password-stdin and pipe the password via stdin so it never appears in argv or shell history"
            );
            let mut line = String::new();
            std::io::stdin()
                .read_line(&mut line)
                .context("read password from stdin")?;
            let password = line.trim_end_matches(['\r', '\n']);
            let parsed_role = parse_role(&role)?;
            let mut store = AuthStore::open(state_dir);
            let summary = store.set_user_password(&username, password, parsed_role)?;
            println!(
                "Updated local operator account '{}' (role={}, file={})",
                summary.username,
                summary.role,
                store.path().display()
            );
            Ok(())
        }
        AuthCliAction::ListUsers => {
            let mut store = AuthStore::open(state_dir);
            let users = store.list_users();
            println!("{}", serde_json::to_string_pretty(&users)?);
            Ok(())
        }
        AuthCliAction::RemoveUser { username } => {
            let mut store = AuthStore::open(state_dir);
            let removed = store.remove_user(&username)?;
            println!("removed={removed}");
            Ok(())
        }
        AuthCliAction::OidcStatus => {
            let mut store = AuthStore::open(state_dir);
            println!(
                "{}",
                serde_json::to_string_pretty(&store.oidc_public_status())?
            );
            Ok(())
        }
        AuthCliAction::RevokeSessions => {
            let mut store = SessionStore::open(state_dir);
            let revoked = store.revoke_all_except(None);
            println!("revoked_sessions={}", revoked.len());
            Ok(())
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let options = Options::parse();
    let state_dir = resolve_console_state_dir(options.data_dir)?;
    if let Some(ConsoleCommand::Auth { action }) = options.command {
        return handle_auth_cli(&state_dir, action);
    }
    let authority = local_host(options.listen)?;
    ensure!(
        options.instances.len() <= MAX_INSTANCES,
        "too many instances"
    );
    let mut instances = BTreeMap::new();
    for value in &options.instances {
        let instance = parse_declared(value)?;
        ensure!(
            instances.insert(instance.alias.clone(), instance).is_none(),
            "duplicate alias"
        );
    }
    let admin_code = random_hex(32)?;
    let readonly_code = if options.enable_readonly_code {
        Some(random_hex(32)?)
    } else {
        None
    };
    let mut auth_store = AuthStore::open(&state_dir);
    let has_local_users = auth_store.has_users();
    let shared = Shared {
        instances,
        authority,
        read_only_global: options.read_only,
        login: Arc::new(Mutex::new(LoginState::new(
            admin_code.clone(),
            readonly_code.clone(),
        ))),
        auth: Arc::new(Mutex::new(auth_store)),
        sessions: Arc::new(Mutex::new(SessionStore::open(&state_dir))),
        preferences: Arc::new(Mutex::new(PreferenceStore::open(&state_dir))),
        audit: Arc::new(Mutex::new(AuditLog::open(&state_dir))),
        local_plans: Arc::new(Mutex::new(BTreeMap::new())),
        sse: Arc::new(SseManager::new()),
    };
    let app = build_router(shared);
    let listener = TcpListener::bind(options.listen)
        .await
        .context("bind local Console")?;
    eprintln!("FTL Nav Console at http://{}", listener.local_addr()?);
    if has_local_users {
        eprintln!("Local username+password auth enabled (persistent sessions active).");
    }
    eprintln!("One-time login code (valid 10 minutes): {admin_code}");
    if let Some(ro) = readonly_code {
        eprintln!("One-time read-only login code (valid 10 minutes): {ro}");
    }
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::exchange;
    use tokio::{io::AsyncReadExt, net::UnixStream};

    #[tokio::test]
    async fn closed_peer_is_ambiguous_only_before_the_first_page() {
        for offset in [0, 100] {
            let expected = if offset == 0 {
                "no_v1_reply"
            } else {
                "invalid_response"
            };
            let (client, peer) = UnixStream::pair().unwrap();
            drop(peer);
            let err = exchange(client, b"{}", offset, 64, Duration::from_secs(2))
                .await
                .unwrap_err();
            assert_eq!(err.to_string(), expected);
            let (client, mut peer) = UnixStream::pair().unwrap();
            let server = tokio::spawn(async move {
                let mut request = Vec::new();
                peer.read_to_end(&mut request).await.unwrap();
                assert_eq!(request, b"{}");
            });
            let err = exchange(client, b"{}", offset, 64, Duration::from_secs(2))
                .await
                .unwrap_err();
            server.await.unwrap();
            assert_eq!(err.to_string(), expected);
        }
    }

    #[test]
    fn listener_stays_on_loopback() {
        assert!(local_host("127.0.0.1:38080".parse().unwrap()).is_ok());
        assert!(local_host("[::1]:38080".parse().unwrap()).is_ok());
        assert!(local_host("0.0.0.0:38080".parse().unwrap()).is_err());
        assert!(local_host("192.0.2.10:38080".parse().unwrap()).is_err());
        assert!(local_host("127.0.0.1:0".parse().unwrap()).is_err());
    }

    #[test]
    fn browser_cannot_supply_a_state_path() {
        let valid = "lab,hub,00000000-0000-4000-8000-000000000001,/tmp/lab";
        assert!(parse_declared(valid).is_ok());
        assert!(
            parse_declared("../../other,hub,00000000-0000-4000-8000-000000000001,/tmp/lab")
                .is_err()
        );
        assert!(parse_declared("lab,pilot,00000000-0000-4000-8000-000000000001,/tmp/lab").is_err());
        assert!(parse_declared("lab,hub,00000000-0000-4000-8000-000000000001,relative").is_err());
        assert!(
            parse_declared("lab,hub,00000000-0000-4000-8000-000000000001,/tmp/../other").is_err()
        );
    }

    #[test]
    fn login_code_one_time_expiry_and_rate_limit() {
        let now = Instant::now();
        let mut login = LoginState::new("admin123".into(), Some("view123".into()));
        for _ in 0..4 {
            assert_eq!(login.verify("wrong", now).unwrap_err(), "invalid_code");
        }
        assert_eq!(login.verify("wrong", now).unwrap_err(), "rate_limited");
        // Still locked even with right code during lockout.
        assert_eq!(login.verify("admin123", now).unwrap_err(), "rate_limited");
        // After lockout, valid code succeeds once and is consumed.
        let after = now + Duration::from_secs(61);
        assert_eq!(login.verify("admin123", after).unwrap(), Role::Admin);
        assert_eq!(login.verify("admin123", after).unwrap_err(), "invalid_code");
        // Read-only code still works once.
        assert_eq!(login.verify("view123", after).unwrap(), Role::ReadOnly);
    }

    #[test]
    fn headers_reject_dns_rebinding_and_forwarded_headers() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:38080"));
        assert!(headers_ok(&h, "127.0.0.1:38080", &Method::GET));
        assert!(!headers_ok(&h, "127.0.0.1:38080", &Method::POST));

        h.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:38080"),
        );
        assert!(headers_ok(&h, "127.0.0.1:38080", &Method::POST));

        let mut evil = h.clone();
        evil.insert(header::ORIGIN, HeaderValue::from_static("http://evil.test"));
        assert!(!headers_ok(&evil, "127.0.0.1:38080", &Method::POST));

        let mut fwd = h.clone();
        fwd.insert("x-forwarded-host", HeaderValue::from_static("evil.test"));
        assert!(!headers_ok(&fwd, "127.0.0.1:38080", &Method::GET));
    }

    #[test]
    fn skin_validation_rejects_injection_and_unknown_schema() {
        let good = serde_json::to_value(&appearance::builtin_skins()[0]).unwrap();
        assert!(validate_skin(&good).is_ok());

        let mut bad_schema = good.clone();
        bad_schema["schema"] = json!("ftlnav.console.skin.v99");
        assert!(validate_skin(&bad_schema).is_err());

        let mut xss = good.clone();
        xss["localizedName"]["en"] = json!("<script>alert(1)</script>");
        assert!(validate_skin(&xss).is_err());

        let mut ext_url = good.clone();
        ext_url["localizedName"]["en"] = json!("url(https://evil.test/a.css)");
        assert!(validate_skin(&ext_url).is_err());

        let mut extra = good;
        extra["customCss"] = json!("body { display: none }");
        assert!(validate_skin(&extra).is_err());

        // All 4 built-in skins (Classic, Command Deck, Flight HUD, Minimal) validate cleanly.
        let builtins = appearance::builtin_skins();
        assert_eq!(builtins.len(), 4);
        assert!(builtins.iter().any(|s| s.id == "flight-hud"));
        for skin in &builtins {
            let v = serde_json::to_value(skin).unwrap();
            assert!(validate_skin(&v).is_ok());
        }
        // Motion and sidebar_collapsed preference fields validate and reject invalid values.
        let mut prefs = serde_json::to_value(appearance::Preferences::default()).unwrap();
        prefs["skin"] = json!("flight-hud");
        prefs["motion"] = json!("off");
        prefs["sidebar_collapsed"] = json!(true);
        assert!(appearance::validate_preferences(&prefs).is_ok());
        prefs["motion"] = json!("turbo");
        assert!(appearance::validate_preferences(&prefs).is_err());
    }

    #[tokio::test]
    async fn commit_oversized_and_eof_map_to_outcome_unknown_while_missing_socket_is_not_sent() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::io::AsyncWriteExt;
        use tokio::net::UnixListener;

        let dir = std::env::temp_dir().join(format!("ftl-console-ux08-{}", random_hex(8).unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let inst_id = uuid::Uuid::parse_str("11111111-2222-4333-8444-555555555555").unwrap();
        let instance = Instance {
            alias: "fault".into(),
            product: "hub".into(),
            instance_id: inst_id,
            directory: dir.clone(),
            unit_name: "ftlnav-hub-fault.service".into(),
            reading: Arc::new(Mutex::new(())),
        };

        // 1. Missing socket -> definitely NOT sent (not_sent == true, api_unavailable, NOT outcome_unknown).
        let missing_err = call_v2(
            &instance,
            "req-nosock",
            "operations.commit",
            json!({"plan_id": "p1", "idempotency_key": "k1", "confirm": true}),
            Duration::from_secs(2),
        )
        .await
        .err()
        .expect("missing socket should fail");
        assert_eq!(missing_err.code, "api_unavailable");
        assert!(missing_err.not_sent);
        assert_eq!(
            map_v2_status(&missing_err.code),
            StatusCode::SERVICE_UNAVAILABLE
        );

        // 2. Oversized (>1 MiB) reply on operations.commit -> outcome_unknown (HTTP 504, not_sent == false).
        let sock_path = dir.join("admin.sock");
        let listener = UnixListener::bind(&sock_path).unwrap();
        std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let server = tokio::spawn(async move {
            // Connection A: oversized reply (> 1 MiB)
            let (mut s, _) = listener.accept().await.unwrap();
            let mut req = Vec::new();
            s.read_to_end(&mut req).await.unwrap();
            let pad = "x".repeat(crate::adapter::MAX_MESSAGE + 16_384);
            let resp = format!(
                r#"{{"request_id":"req-big","version":2,"instance_id":"{inst_id}","schema_version":1,"revision":"r1","observed_at":"2026-12-20T00:00:00Z","result":{{"pad":"{pad}"}}}}"#
            );
            let _ = s.write_all(resp.as_bytes()).await;
            let _ = s.shutdown().await;

            // Connection B: EOF right after reading commit
            let (mut s2, _) = listener.accept().await.unwrap();
            let mut req2 = Vec::new();
            s2.read_to_end(&mut req2).await.unwrap();
            drop(s2);

            // Connection C: malformed JSON after reading commit
            let (mut s3, _) = listener.accept().await.unwrap();
            let mut req3 = Vec::new();
            s3.read_to_end(&mut req3).await.unwrap();
            let _ = s3.write_all(b"{corrupt").await;
            let _ = s3.shutdown().await;
        });

        let big_err = call_v2(
            &instance,
            "req-big",
            "operations.commit",
            json!({"plan_id": "p1", "idempotency_key": "k1", "confirm": true}),
            Duration::from_secs(3),
        )
        .await
        .err()
        .expect("oversized commit reply should error");
        assert_eq!(big_err.code, "outcome_unknown");
        assert!(!big_err.not_sent);
        assert_eq!(map_v2_status(&big_err.code), StatusCode::GATEWAY_TIMEOUT);

        let eof_err = call_v2(
            &instance,
            "req-eof",
            "operations.commit",
            json!({"plan_id": "p2", "idempotency_key": "k2", "confirm": true}),
            Duration::from_secs(3),
        )
        .await
        .err()
        .expect("eof commit reply should error");
        assert_eq!(eof_err.code, "outcome_unknown");
        assert!(!eof_err.not_sent);

        let bad_json_err = call_v2(
            &instance,
            "req-badjson",
            "operations.commit",
            json!({"plan_id": "p3", "idempotency_key": "k3", "confirm": true}),
            Duration::from_secs(3),
        )
        .await
        .err()
        .expect("malformed json commit reply should error");
        assert_eq!(bad_json_err.code, "outcome_unknown");
        assert!(!bad_json_err.not_sent);

        server.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn live_flows_bff_rejects_hub_instances_and_enforces_csrf() {
        let dir = std::env::temp_dir().join(format!(
            "ftlnav-console-liveflows-test-{}",
            random_hex(8).unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let hub_inst = parse_declared(&format!(
            "hub-a,hub,00000000-0000-4000-8000-0000000000a1,{}",
            dir.join("hub-a").display()
        ))
        .unwrap();
        let outpost_inst = parse_declared(&format!(
            "out-a,outpost,00000000-0000-4000-8000-0000000000b1,{}",
            dir.join("out-a").display()
        ))
        .unwrap();
        let mut instances = BTreeMap::new();
        instances.insert(hub_inst.alias.clone(), hub_inst);
        instances.insert(outpost_inst.alias.clone(), outpost_inst);
        let shared = Shared {
            authority: "127.0.0.1:38084".into(),
            read_only_global: false,
            instances,
            sessions: Arc::new(Mutex::new(SessionStore::in_memory())),
            auth: Arc::new(Mutex::new(AuthStore::open(&dir))),
            login: Arc::new(Mutex::new(LoginState::new("code123".into(), None))),
            local_plans: Arc::new(Mutex::new(BTreeMap::new())),
            preferences: Arc::new(Mutex::new(PreferenceStore::open(&dir))),
            audit: Arc::new(Mutex::new(AuditLog::open(&dir))),
            sse: Arc::new(SseManager::new()),
        };
        let session_id = random_hex(32).unwrap();
        let csrf = random_hex(32).unwrap();
        let now_u = now_unix_secs();
        shared.sessions.lock().await.insert(
            &session_id,
            SessionRecord {
                session_id: session_id.clone(),
                actor_id: "test-owner".into(),
                username: None,
                auth_method: "login_code".into(),
                role: Role::Admin,
                csrf_token: csrf.clone(),
                persistent: false,
                created_at_unix: now_u,
                last_seen_unix: now_u,
                expires_at_unix: now_u + SESSION_LIFE.as_secs(),
            },
        );
        // 1. Hub alias rejected with 400 unsupported_product
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:38084"));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:38084"),
        );
        headers.insert(
            header::COOKIE,
            HeaderValue::from_str(&format!("ftlnav_session={session_id}")).unwrap(),
        );
        let resp = live_flows_list(
            State(shared.clone()),
            RoutePath("hub-a".into()),
            Query(LiveFlowsQuery::default()),
            headers.clone(),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);

        // 2. Write endpoint without CSRF rejected with 403
        let resp_csrf = live_flows_configure(
            State(shared.clone()),
            RoutePath("out-a".into()),
            headers,
            Json(LiveFlowsConfigBody {
                mode: "always_on".into(),
                grace_secs: Some(300),
                clear_on_idle: Some(true),
            }),
        )
        .await;
        assert_eq!(resp_csrf.status(), StatusCode::FORBIDDEN);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

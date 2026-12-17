use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json, Router,
    extract::{Path as RoutePath, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use clap::Parser;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    net::SocketAddr,
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::{Component, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, UnixStream},
    sync::Mutex,
    time::timeout,
};
use uuid::Uuid;

const MAX_MESSAGE: usize = 1_048_576;
const MAX_INSTANCES: usize = 32;
const MAX_SNAPSHOT_BYTES: usize = 2 * MAX_MESSAGE;
const PAGE_LIMIT: u64 = 100;
const MAX_PAGES: usize = 100;
const SESSION_LIFE: Duration = Duration::from_secs(30 * 60);
const LOGIN_LIFE: Duration = Duration::from_secs(10 * 60);
const INDEX: &str = include_str!("../web/dist/index.html");
const SCRIPT: &str = include_str!("../web/dist/assets/app.js");
const STYLE: &str = include_str!("../web/dist/assets/index.css");

#[derive(Parser)]
#[command(
    name = "ftlnav-console",
    version,
    about = "Local read-only FTL Nav Console"
)]
struct Options {
    #[arg(long, default_value = "127.0.0.1:38080")]
    listen: SocketAddr,
    /// Declare alias,hub|outpost,expected UUID[,absolute state directory]. Repeat per instance.
    #[arg(long = "instance", value_name = "ALIAS,PRODUCT,UUID[,STATE_DIR]")]
    instances: Vec<String>,
}

#[derive(Clone, Serialize)]
struct Instance {
    alias: String,
    product: String,
    instance_id: Uuid,
    #[serde(skip)]
    directory: PathBuf,
    #[serde(skip)]
    reading: Arc<Mutex<()>>,
}

#[derive(Clone)]
struct Shared {
    instances: BTreeMap<String, Instance>,
    authority: String,
    login: Arc<Mutex<Option<(String, Instant)>>>,
    sessions: Arc<Mutex<BTreeMap<String, Instant>>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    code: String,
}

fn token() -> Result<String> {
    let mut raw = [0u8; 32];
    getrandom::fill(&mut raw).map_err(|_| anyhow::anyhow!("entropy_unavailable"))?;
    Ok(hex::encode(raw))
}

fn declared(value: &str) -> Result<Instance> {
    let fields: Vec<_> = value.split(',').collect();
    ensure!(
        matches!(fields.len(), 3 | 4),
        "instance requires alias,product,UUID[,state directory]"
    );
    let alias = fields[0].to_owned();
    ensure!(
        (1..=40).contains(&alias.len())
            && alias
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "instance alias must be 1–40 ASCII letters, numbers, '_' or '-'"
    );
    ensure!(matches!(fields[1], "hub" | "outpost"), "unknown product");
    let instance_id = Uuid::parse_str(fields[2]).context("invalid expected instance UUID")?;
    let directory = if fields.len() == 4 {
        PathBuf::from(fields[3])
    } else {
        discover_state(&alias, fields[1])?
    };
    ensure!(directory.is_absolute(), "state directory must be absolute");
    ensure!(
        !directory
            .components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir)),
        "state directory cannot contain '..'"
    );
    Ok(Instance {
        alias,
        product: fields[1].into(),
        instance_id,
        directory,
        reading: Arc::new(Mutex::new(())),
    })
}

fn discover_state(name: &str, product: &str) -> Result<PathBuf> {
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .context("HOME is required")?;
    ensure!(home.is_absolute(), "HOME must be absolute");
    let base = env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| home.join(".local/state"));
    let executable = format!("ftlnav-{product}");
    let root = base.join(&executable);
    let current = root.join(name);
    let share = home.join(".local/share").join(&executable).join(name);
    let mut candidates = vec![current.clone(), share];
    if name == "default" {
        candidates.push(root);
    }
    candidates.sort();
    candidates.dedup();
    let present: Vec<_> = candidates
        .into_iter()
        .filter(|path| path.join("instance.json").exists())
        .collect();
    ensure!(
        present.len() <= 1,
        "ambiguous instance state; specify an absolute state directory"
    );
    Ok(present.into_iter().next().unwrap_or(current))
}

fn local_host(address: SocketAddr) -> Result<String> {
    ensure!(
        address.ip().is_loopback(),
        "Console must bind a loopback address"
    );
    ensure!(address.port() != 0, "choose a fixed loopback port");
    Ok(address.to_string())
}

fn headers_ok(headers: &HeaderMap, shared: &Shared, method: &Method) -> bool {
    let host = headers.get(header::HOST).and_then(|v| v.to_str().ok());
    if host != Some(shared.authority.as_str()) {
        return false;
    }
    if let Some(origin) = headers.get(header::ORIGIN) {
        if origin.to_str().ok() != Some(format!("http://{}", shared.authority).as_str()) {
            return false;
        }
    } else if *method != Method::GET && *method != Method::HEAD {
        return false;
    }
    !(headers.contains_key("forwarded")
        || headers.contains_key("x-forwarded-host")
        || headers.contains_key("x-forwarded-proto"))
}

fn cookie(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .map(str::trim)
        .find_map(|part| part.strip_prefix("ftlnav_session="))
        .filter(|part| part.len() == 64 && part.bytes().all(|b| b.is_ascii_hexdigit()))
}

async fn authenticated(headers: &HeaderMap, state: &Shared, method: Method) -> bool {
    if !headers_ok(headers, state, &method) {
        return false;
    }
    let Some(value) = cookie(headers) else {
        return false;
    };
    let mut sessions = state.sessions.lock().await;
    sessions.retain(|_, expiry| *expiry > Instant::now());
    sessions.contains_key(value)
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
        .headers_mut()
        .insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    response
        .headers_mut()
        .insert("x-frame-options", HeaderValue::from_static("DENY"));
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"),
    );
    response
}

fn fail(status: StatusCode, error: &str) -> Response {
    no_store((status, Json(json!({"error": error}))).into_response())
}

async fn index(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if !headers_ok(&headers, &state, &Method::GET) {
        return fail(StatusCode::FORBIDDEN, "invalid_host");
    }
    no_store(([(header::CONTENT_TYPE, "text/html; charset=utf-8")], INDEX).into_response())
}

async fn script(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if !headers_ok(&headers, &state, &Method::GET) {
        return fail(StatusCode::FORBIDDEN, "invalid_host");
    }
    no_store(
        (
            [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
            SCRIPT,
        )
            .into_response(),
    )
}

async fn style(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if !headers_ok(&headers, &state, &Method::GET) {
        return fail(StatusCode::FORBIDDEN, "invalid_host");
    }
    no_store(([(header::CONTENT_TYPE, "text/css; charset=utf-8")], STYLE).into_response())
}

async fn login(
    State(state): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Login>,
) -> Response {
    if !headers_ok(&headers, &state, &Method::POST) {
        return fail(StatusCode::FORBIDDEN, "invalid_origin");
    }
    let mut pending = state.login.lock().await;
    let valid = pending.as_ref().is_some_and(|(expected, expiry)| {
        *expiry > Instant::now() && bool::from(expected.as_bytes().ct_eq(body.code.as_bytes()))
    });
    if !valid {
        return fail(StatusCode::UNAUTHORIZED, "invalid_code");
    }
    *pending = None;
    drop(pending);
    let session = match token() {
        Ok(token) => token,
        Err(_) => return fail(StatusCode::SERVICE_UNAVAILABLE, "entropy_unavailable"),
    };
    state
        .sessions
        .lock()
        .await
        .insert(session.clone(), Instant::now() + SESSION_LIFE);
    let mut response = no_store(Json(json!({"ok":true})).into_response());
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&format!(
            "ftlnav_session={session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=1800"
        ))
        .unwrap(),
    );
    response
}

async fn logout(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if !headers_ok(&headers, &state, &Method::POST) {
        return fail(StatusCode::FORBIDDEN, "invalid_origin");
    }
    if let Some(value) = cookie(&headers) {
        state.sessions.lock().await.remove(value);
    }
    let mut response = no_store(Json(json!({"ok":true})).into_response());
    response.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_static("ftlnav_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"),
    );
    response
}

async fn registry(State(state): State<Shared>, headers: HeaderMap) -> Response {
    if !authenticated(&headers, &state, Method::GET).await {
        return fail(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let items: Vec<_> = state.instances.values().map(|item| json!({"alias":item.alias,"product":item.product,"instance_id":item.instance_id})).collect();
    no_store(Json(json!({"instances":items})).into_response())
}

async fn exchange(
    mut stream: UnixStream,
    request: &[u8],
    offset: u64,
    limit: usize,
) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    let transfer = async {
        stream.write_all(request).await?;
        stream.shutdown().await?;
        stream.take((limit + 1) as u64).read_to_end(&mut body).await
    };
    let result = timeout(Duration::from_secs(4), transfer)
        .await
        .context("api_unavailable")?;
    // rc.5 can close on an unknown operation. A broken first exchange is
    // indistinguishable. Never infer the version or send another command.
    if let Err(error) = result {
        use std::io::ErrorKind::{BrokenPipe, ConnectionAborted, ConnectionReset, NotConnected};
        match error.kind() {
            BrokenPipe | ConnectionAborted | ConnectionReset | NotConnected => {
                ensure!(body.is_empty(), "invalid_response");
            }
            _ => bail!("api_unavailable"),
        }
    }
    if offset == 0 {
        ensure!(!body.is_empty(), "no_v1_reply");
    }
    ensure!(!body.is_empty(), "invalid_response");
    Ok(body)
}

async fn read_snapshot_page(
    instance: &Instance,
    offset: u64,
    remaining: &mut usize,
) -> Result<Value> {
    let mut component_path = PathBuf::new();
    for component in instance.directory.components() {
        ensure!(
            matches!(component, Component::RootDir | Component::Normal(_)),
            "invalid_state_path"
        );
        component_path.push(component);
        let metadata = fs::symlink_metadata(&component_path).context("state_offline")?;
        ensure!(!metadata.file_type().is_symlink(), "state_symlink");
    }
    let metadata = fs::symlink_metadata(&instance.directory).context("state_offline")?;
    let uid = unsafe { libc::geteuid() };
    ensure!(
        metadata.is_dir() && metadata.uid() == uid && metadata.mode() & 0o077 == 0,
        "state_not_owned"
    );
    let socket = instance.directory.join("admin.sock");
    let metadata = fs::symlink_metadata(&socket).context("api_unavailable")?;
    ensure!(
        metadata.file_type().is_socket() && metadata.uid() == uid,
        "socket_not_owned"
    );
    let stream = timeout(Duration::from_secs(2), UnixStream::connect(&socket))
        .await
        .context("connect_timeout")??;
    let request = json!({"operation":"local_snapshot","version":1,"product":instance.product,"instance_id":instance.instance_id,"offset":offset,"limit":PAGE_LIMIT});
    let request = serde_json::to_vec(&request)?;
    let body = exchange(stream, &request, offset, MAX_MESSAGE.min(*remaining)).await?;
    ensure!(body.len() <= MAX_MESSAGE, "too_large");
    *remaining = remaining.checked_sub(body.len()).context("too_large")?;
    let mut parsed: Value = serde_json::from_slice(&body).context("invalid_response")?;
    if let Some(error) = parsed.get("error") {
        match error.as_str() {
            Some("not_supported") => bail!("not_supported"),
            Some("wrong_instance") => bail!("wrong_instance"),
            Some("invalid_request") => bail!("invalid_request"),
            Some("too_large") => bail!("too_large"),
            Some("unavailable") => bail!("api_unavailable"),
            _ => bail!("invalid_response"),
        }
    }
    let result = parsed.get_mut("result").context("invalid_response")?;
    ensure!(result.is_object(), "invalid_response");
    let version = result["version"].as_u64().context("invalid_response")?;
    ensure!(version == 1, "not_supported");
    ensure!(
        result["product"] == instance.product
            && result["instance_id"] == instance.instance_id.to_string(),
        "wrong_instance"
    );
    // No unrecognized fields travel to the browser. This also limits accidental
    // leakage if a future product extends its private admin response.
    const KEYS: &[&str] = &[
        "version",
        "product",
        "instance_id",
        "name",
        "product_version",
        "observed_at",
        "health",
        "capabilities",
        "next_offset",
        "resources",
        "users",
        "devices",
        "subscriptions",
        "policy",
        "endpoints",
        "cores",
        "beacon",
        "certificates",
        "pairs",
    ];
    scrub(result, KEYS)?;
    scrub(
        &mut result["resources"],
        &["source", "rss_bytes", "cpu_ticks", "pid"],
    )?;
    scrub(
        &mut result["policy"],
        &[
            "default_policy",
            "source",
            "updated_at",
            "status",
            "rule_count",
        ],
    )?;
    scrub(
        &mut result["beacon"],
        &["mode", "status", "port", "server_name"],
    )?;
    scrub_list(
        &mut result["users"],
        &["id", "name", "disabled", "deleting"],
    )?;
    scrub_list(
        &mut result["devices"],
        &["id", "user_id", "name", "disabled", "revoked"],
    )?;
    scrub_list(
        &mut result["subscriptions"],
        &[
            "id",
            "device_id",
            "phase",
            "expires_at",
            "expired",
            "policy",
            "enabled",
            "binding_count",
        ],
    )?;
    scrub_list(
        &mut result["endpoints"],
        &[
            "id", "pair_id", "label", "protocol", "host", "port", "health",
        ],
    )?;
    scrub_list(
        &mut result["cores"],
        &["endpoint_id", "engine", "pid", "status"],
    )?;
    scrub_list(
        &mut result["certificates"],
        &["role", "status", "expires_at"],
    )?;
    scrub_list(
        &mut result["pairs"],
        &[
            "id",
            "peer_id",
            "status",
            "desired_revision",
            "acknowledged_revision",
            "last_seen",
            "revocation_confirmed",
            "grant",
        ],
    )?;
    if let Some(pairs) = result["pairs"].as_array_mut() {
        for pair in pairs {
            scrub(
                &mut pair["grant"],
                &[
                    "id",
                    "enabled",
                    "expires_at",
                    "max_authorizations",
                    "endpoint_count",
                ],
            )?;
        }
    }
    validate_snapshot(result)?;
    Ok(result.clone())
}

fn scrub(value: &mut Value, allowed: &[&str]) -> Result<()> {
    if value.is_null() {
        return Ok(());
    }
    let fields = value.as_object_mut().context("invalid_response")?;
    fields.retain(|key, _| allowed.contains(&key.as_str()));
    Ok(())
}

fn scrub_list(value: &mut Value, allowed: &[&str]) -> Result<()> {
    let rows = value.as_array_mut().context("invalid_response")?;
    for row in rows {
        ensure!(row.is_object(), "invalid_response");
        scrub(row, allowed)?;
    }
    Ok(())
}

fn check_shape(
    value: &Value,
    strings: &[&str],
    booleans: &[&str],
    numbers: &[&str],
    nullable_strings: &[&str],
    nullable_numbers: &[&str],
) -> Result<()> {
    let object = value.as_object().context("invalid_response")?;
    for key in strings {
        ensure!(
            object.get(*key).is_some_and(Value::is_string),
            "invalid_response"
        );
    }
    for key in booleans {
        ensure!(
            object.get(*key).is_some_and(Value::is_boolean),
            "invalid_response"
        );
    }
    for key in numbers {
        ensure!(
            object.get(*key).and_then(Value::as_u64).is_some(),
            "invalid_response"
        );
    }
    for key in nullable_strings {
        ensure!(
            object
                .get(*key)
                .is_some_and(|item| item.is_null() || item.is_string()),
            "invalid_response"
        );
    }
    for key in nullable_numbers {
        ensure!(
            object
                .get(*key)
                .is_some_and(|item| item.is_null() || item.as_u64().is_some()),
            "invalid_response"
        );
    }
    Ok(())
}

fn check_time(value: &Value) -> Result<()> {
    let time = value.as_str().context("invalid_response")?;
    let bytes = time.as_bytes();
    ensure!(bytes.len() == 20, "invalid_response");
    for (index, byte) in bytes.iter().enumerate() {
        let valid = match index {
            4 | 7 => *byte == b'-',
            10 => *byte == b'T',
            13 | 16 => *byte == b':',
            19 => *byte == b'Z',
            _ => byte.is_ascii_digit(),
        };
        ensure!(valid, "invalid_response");
    }
    let field =
        |start, end| -> Result<u32> { time[start..end].parse().context("invalid_response") };
    ensure!(
        field(0, 4)? > 0
            && (1..=12).contains(&field(5, 7)?)
            && (1..=31).contains(&field(8, 10)?)
            && field(11, 13)? < 24
            && field(14, 16)? < 60
            && field(17, 19)? < 60,
        "invalid_response"
    );
    Ok(())
}

fn check_optional_time(value: &Value) -> Result<()> {
    if value.is_null() {
        Ok(())
    } else {
        check_time(value)
    }
}

fn validate_snapshot(result: &Value) -> Result<()> {
    check_shape(
        result,
        &[
            "product",
            "instance_id",
            "name",
            "product_version",
            "observed_at",
            "health",
        ],
        &[],
        &["version"],
        &[],
        &["next_offset"],
    )?;
    ensure!(
        matches!(
            result["health"].as_str(),
            Some("ready" | "degraded" | "unknown")
        ),
        "invalid_response"
    );
    check_time(&result["observed_at"])?;
    const CAPABILITIES: &[&str] = &[
        "users",
        "devices",
        "subscriptions",
        "policy",
        "endpoints",
        "cores",
        "beacon",
        "certificates",
        "pairs",
        "resources",
    ];
    ensure!(
        result["capabilities"]
            .as_array()
            .is_some_and(|items| items.iter().all(|item| {
                item.as_str()
                    .is_some_and(|name| CAPABILITIES.contains(&name))
            })),
        "invalid_response"
    );
    ensure!(
        result
            .get("policy")
            .is_some_and(|item| item.is_null() || item.is_object())
            && result
                .get("beacon")
                .is_some_and(|item| item.is_null() || item.is_object()),
        "invalid_response"
    );
    check_shape(
        &result["resources"],
        &["source"],
        &[],
        &[],
        &[],
        &["rss_bytes", "cpu_ticks", "pid"],
    )?;
    ensure!(
        result["resources"]["source"] == "procfs",
        "invalid_response"
    );
    if !result["policy"].is_null() {
        check_shape(
            &result["policy"],
            &["default_policy", "status"],
            &[],
            &["rule_count"],
            &["source", "updated_at"],
            &[],
        )?;
        check_optional_time(&result["policy"]["updated_at"])?;
    }
    if !result["beacon"].is_null() {
        check_shape(
            &result["beacon"],
            &["mode", "status"],
            &[],
            &[],
            &["server_name"],
            &["port"],
        )?;
        ensure!(
            result["beacon"]["port"]
                .as_u64()
                .is_none_or(|port| port <= u16::MAX as u64),
            "invalid_response"
        );
    }
    let lists = [
        (
            "users",
            &["id", "name"][..],
            &["disabled", "deleting"][..],
            &[][..],
            &[][..],
            &[][..],
        ),
        (
            "devices",
            &["id", "user_id", "name"],
            &["disabled", "revoked"],
            &[],
            &[],
            &[],
        ),
        (
            "subscriptions",
            &["id", "device_id", "phase", "policy"],
            &["expired", "enabled"],
            &["binding_count"],
            &["expires_at"],
            &[],
        ),
        (
            "endpoints",
            &["id", "label", "protocol", "host", "health"],
            &[],
            &["port"],
            &["pair_id"],
            &[],
        ),
        (
            "cores",
            &["endpoint_id", "engine", "status"],
            &[],
            &[],
            &[],
            &["pid"],
        ),
        (
            "certificates",
            &["role", "status"],
            &[],
            &[],
            &["expires_at"],
            &[],
        ),
        (
            "pairs",
            &["id", "peer_id", "status"],
            &["revocation_confirmed"],
            &[],
            &["last_seen"],
            &["desired_revision", "acknowledged_revision"],
        ),
    ];
    for (key, strings, booleans, numbers, nullable_strings, nullable_numbers) in lists {
        for row in result[key].as_array().context("invalid_response")? {
            check_shape(
                row,
                strings,
                booleans,
                numbers,
                nullable_strings,
                nullable_numbers,
            )?;
        }
    }
    for subscription in result["subscriptions"]
        .as_array()
        .context("invalid_response")?
    {
        ensure!(
            matches!(
                subscription["phase"].as_str(),
                Some("active" | "suspended" | "revoked" | "deleted")
            ),
            "invalid_response"
        );
        check_optional_time(&subscription["expires_at"])?;
    }
    for endpoint in result["endpoints"].as_array().context("invalid_response")? {
        ensure!(
            endpoint["port"]
                .as_u64()
                .is_some_and(|port| port <= u16::MAX as u64),
            "invalid_response"
        );
    }
    for certificate in result["certificates"]
        .as_array()
        .context("invalid_response")?
    {
        check_optional_time(&certificate["expires_at"])?;
    }
    for pair in result["pairs"].as_array().context("invalid_response")? {
        check_optional_time(&pair["last_seen"])?;
        ensure!(
            pair.get("grant")
                .is_some_and(|item| item.is_null() || item.is_object()),
            "invalid_response"
        );
        if !pair["grant"].is_null() {
            check_shape(
                &pair["grant"],
                &["id"],
                &["enabled"],
                &["max_authorizations", "endpoint_count"],
                &["expires_at"],
                &[],
            )?;
            check_optional_time(&pair["grant"]["expires_at"])?;
        }
    }
    Ok(())
}

async fn read_snapshot(instance: &Instance) -> Result<Value> {
    let mut remaining = MAX_SNAPSHOT_BYTES;
    let mut merged = read_snapshot_page(instance, 0, &mut remaining).await?;
    let mut previous = 0;
    const LISTS: &[&str] = &[
        "users",
        "devices",
        "subscriptions",
        "endpoints",
        "cores",
        "certificates",
        "pairs",
    ];
    for _ in 1..MAX_PAGES {
        let Some(next) = merged["next_offset"].as_u64() else {
            return Ok(merged);
        };
        ensure!(next == previous + PAGE_LIMIT, "invalid_response");
        let page = read_snapshot_page(instance, next, &mut remaining).await?;
        for key in LISTS {
            let rows = page[*key].as_array().context("invalid_response")?;
            merged[*key]
                .as_array_mut()
                .context("invalid_response")?
                .extend(rows.iter().cloned());
        }
        merged["next_offset"] = page["next_offset"].clone();
        previous = next;
    }
    ensure!(merged["next_offset"].is_null(), "too_large");
    Ok(merged)
}

async fn snapshot(
    State(state): State<Shared>,
    RoutePath(alias): RoutePath<String>,
    headers: HeaderMap,
) -> Response {
    if !authenticated(&headers, &state, Method::GET).await {
        return fail(StatusCode::UNAUTHORIZED, "unauthorized");
    }
    let Some(instance) = state.instances.get(&alias) else {
        return fail(StatusCode::NOT_FOUND, "unknown_alias");
    };
    // Router state clones share this gate. Slow or repeated refreshes
    // cannot enqueue additional pages for the same declared instance.
    let Ok(_reading) = instance.reading.try_lock() else {
        return fail(StatusCode::SERVICE_UNAVAILABLE, "api_unavailable");
    };
    let Ok(outcome) = timeout(Duration::from_secs(10), read_snapshot(instance)).await else {
        return fail(StatusCode::GATEWAY_TIMEOUT, "api_unavailable");
    };
    match outcome {
        Ok(result) => no_store(Json(json!({"snapshot":result})).into_response()),
        Err(error) => {
            let reason = error.to_string();
            if reason == "no_v1_reply" {
                let body = json!({"error":"not_supported","reason":"no_v1_reply"});
                return no_store((StatusCode::NOT_IMPLEMENTED, Json(body)).into_response());
            }
            let code = match reason.as_str() {
                "not_supported" | "wrong_instance" | "invalid_request" | "invalid_response"
                | "too_large" | "api_unavailable" | "state_not_owned" | "socket_not_owned" => {
                    reason
                }
                _ => "offline".to_owned(),
            };
            let status = if code == "not_supported" {
                StatusCode::NOT_IMPLEMENTED
            } else if code == "invalid_response" {
                StatusCode::BAD_GATEWAY
            } else if code == "wrong_instance"
                || code == "state_not_owned"
                || code == "socket_not_owned"
            {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            };
            fail(status, &code)
        }
    }
}

async fn missing() -> Response {
    fail(StatusCode::NOT_FOUND, "not_found")
}

#[tokio::main]
async fn main() -> Result<()> {
    let options = Options::parse();
    let authority = local_host(options.listen)?;
    ensure!(
        options.instances.len() <= MAX_INSTANCES,
        "too many instances"
    );
    let mut instances = BTreeMap::new();
    for value in &options.instances {
        let instance = declared(value)?;
        ensure!(
            instances.insert(instance.alias.clone(), instance).is_none(),
            "duplicate alias"
        );
    }
    let code = token()?;
    let shared = Shared {
        instances,
        authority,
        login: Arc::new(Mutex::new(Some((
            code.clone(),
            Instant::now() + LOGIN_LIFE,
        )))),
        sessions: Arc::new(Mutex::new(BTreeMap::new())),
    };
    let app = Router::new()
        .route("/", get(index))
        .route("/assets/app.js", get(script))
        .route("/assets/index.css", get(style))
        .route("/api/login", post(login))
        .route("/api/logout", post(logout))
        .route("/api/instances", get(registry))
        .route("/api/instances/{alias}/snapshot", get(snapshot))
        .fallback(missing)
        .with_state(shared);
    let listener = TcpListener::bind(options.listen)
        .await
        .context("bind local Console")?;
    eprintln!("FTL Nav Console at http://{}", listener.local_addr()?);
    eprintln!("One-time login code (valid 10 minutes): {code}");
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
            let err = exchange(client, b"{}", offset, 64).await.unwrap_err();
            assert_eq!(err.to_string(), expected);
            let (client, mut peer) = UnixStream::pair().unwrap();
            let server = tokio::spawn(async move {
                let mut request = Vec::new();
                peer.read_to_end(&mut request).await.unwrap();
                assert_eq!(request, b"{}");
            });
            let err = exchange(client, b"{}", offset, 64).await.unwrap_err();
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
        assert!(declared(valid).is_ok());
        assert!(declared("../../other,hub,00000000-0000-4000-8000-000000000001,/tmp/lab").is_err());
        assert!(declared("lab,pilot,00000000-0000-4000-8000-000000000001,/tmp/lab").is_err());
        assert!(declared("lab,hub,00000000-0000-4000-8000-000000000001,relative").is_err());
        assert!(declared("lab,hub,00000000-0000-4000-8000-000000000001,/tmp/../other").is_err());
    }
}

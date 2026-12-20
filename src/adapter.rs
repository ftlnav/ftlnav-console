//! Local Unix socket adapter supporting both Local Admin API v2 and legacy
//! read-only Local Admin API v1 fallback.
use crate::registry::{Instance, verify_private_dir};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{FileTypeExt, MetadataExt},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::UnixStream,
    time::timeout,
};

pub const MAX_MESSAGE: usize = 1_048_576;
const MAX_SNAPSHOT_BYTES: usize = 2 * MAX_MESSAGE;
const PAGE_LIMIT: u64 = 100;
const MAX_PAGES: usize = 100;

async fn connect_verified(instance: &Instance) -> Result<UnixStream> {
    verify_private_dir(&instance.directory)?;
    let socket = instance.directory.join("admin.sock");
    let metadata = fs::symlink_metadata(&socket).context("api_unavailable")?;
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    ensure!(
        metadata.file_type().is_socket() && metadata.uid() == uid && metadata.mode() & 0o077 == 0,
        "socket_not_owned"
    );
    let stream = timeout(Duration::from_secs(2), UnixStream::connect(&socket))
        .await
        .context("connect_timeout")??;
    // Verify kernel peer credential matches our effective UID.
    let peer = stream.peer_cred().context("socket_not_owned")?;
    ensure!(peer.uid() == uid, "socket_not_owned");
    Ok(stream)
}

pub async fn exchange(
    mut stream: UnixStream,
    request: &[u8],
    offset: u64,
    limit: usize,
    read_timeout: Duration,
) -> Result<Vec<u8>> {
    let mut body = Vec::new();
    let transfer = async {
        stream.write_all(request).await?;
        stream.shutdown().await?;
        stream.take((limit + 1) as u64).read_to_end(&mut body).await
    };
    let result = timeout(read_timeout, transfer)
        .await
        .context("api_unavailable")?;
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

#[derive(Debug)]
pub struct V2Error {
    pub code: String,
    pub message: String,
    pub revision: Option<String>,
    pub observed_at: Option<String>,
    pub not_sent: bool,
}

pub struct V2Success {
    pub result: Value,
    pub revision: String,
    pub observed_at: String,
    pub schema_version: u64,
}

/// Sends a typed Local Admin v2 request to the registered instance socket.
pub async fn call_v2(
    instance: &Instance,
    request_id: &str,
    method: &str,
    params: Value,
    read_timeout: Duration,
) -> std::result::Result<V2Success, V2Error> {
    let stream = connect_verified(instance).await.map_err(|e| V2Error {
        code: map_transport_err(&e),
        message: "instance local admin socket is unavailable".into(),
        revision: None,
        observed_at: None,
        not_sent: true,
    })?;
    let frame = json!({
        "request_id": request_id,
        "version": 2,
        "product": instance.product,
        "instance_id": instance.instance_id.to_string(),
        "method": method,
        "params": params,
    });
    let payload = serde_json::to_vec(&frame).map_err(|_| V2Error {
        code: "invalid_request".into(),
        message: "could not encode v2 request".into(),
        revision: None,
        observed_at: None,
        not_sent: true,
    })?;
    let body = exchange(stream, &payload, 0, MAX_MESSAGE, read_timeout)
        .await
        .map_err(|e| {
            let reason = e.to_string();
            if method == "operations.commit" {
                return V2Error {
                    code: "outcome_unknown".into(),
                    message: "commit was sent to instance but response was lost or timed out; inspect operations and live state before retrying".into(),
                    revision: None,
                    observed_at: None,
                    not_sent: false,
                };
            }
            let code = if reason == "no_v1_reply" {
                "not_supported".into()
            } else {
                map_transport_err(&e)
            };
            V2Error {
                code,
                message: "no Local Admin v2 response received".into(),
                revision: None,
                observed_at: None,
                not_sent: false,
            }
        })?;
    if body.len() > MAX_MESSAGE {
        if method == "operations.commit" {
            return Err(V2Error {
                code: "outcome_unknown".into(),
                message: "commit was sent but instance response exceeded 1 MiB limit; inspect operations and live state before retrying".into(),
                revision: None,
                observed_at: None,
                not_sent: false,
            });
        }
        return Err(V2Error {
            code: "too_large".into(),
            message: "v2 response exceeded 1 MiB limit".into(),
            revision: None,
            observed_at: None,
            not_sent: false,
        });
    }
    let parsed: Value = serde_json::from_slice(&body).map_err(|_| {
        if method == "operations.commit" {
            V2Error {
                code: "outcome_unknown".into(),
                message: "malformed commit response from instance; inspect operations and live state before retrying".into(),
                revision: None,
                observed_at: None,
                not_sent: false,
            }
        } else {
            V2Error {
                code: "invalid_response".into(),
                message: "malformed JSON response from instance".into(),
                revision: None,
                observed_at: None,
                not_sent: false,
            }
        }
    })?;
    // Legacy v1-only daemon responds with `{"error": "not_supported"}` or `{"error": "invalid_request"}`.
    if let Some(legacy_err) = parsed.get("error").and_then(Value::as_str) {
        return Err(V2Error {
            code: match legacy_err {
                "not_supported" | "wrong_instance" | "forbidden" | "invalid_request"
                | "too_large" => legacy_err.to_owned(),
                _ => "not_supported".into(),
            },
            message: "instance does not support Local Admin v2".into(),
            revision: None,
            observed_at: None,
            not_sent: false,
        });
    }
    if parsed.get("version").and_then(Value::as_u64) != Some(2) {
        return Err(V2Error {
            code: if method == "operations.commit" {
                "outcome_unknown".into()
            } else {
                "not_supported".into()
            },
            message: "unexpected local admin version".into(),
            revision: None,
            observed_at: None,
            not_sent: false,
        });
    }
    if parsed.get("instance_id").and_then(Value::as_str) != Some(&instance.instance_id.to_string())
    {
        return Err(V2Error {
            code: "wrong_instance".into(),
            message: "instance UUID mismatch on response".into(),
            revision: None,
            observed_at: None,
            not_sent: false,
        });
    }
    let revision = parsed
        .get("revision")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let observed_at = parsed
        .get("observed_at")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let schema_version = parsed
        .get("schema_version")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    if let Some(err) = parsed.get("error").and_then(Value::as_object) {
        let raw_code = err
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or("unavailable");
        if method == "operations.commit" && raw_code == "too_large" {
            return Err(V2Error {
                code: "outcome_unknown".into(),
                message: "commit executed or ran but response exceeded 1 MiB limit; inspect operations and live state before retrying".into(),
                revision: (!revision.is_empty()).then_some(revision),
                observed_at: (!observed_at.is_empty()).then_some(observed_at),
                not_sent: false,
            });
        }
        return Err(V2Error {
            code: raw_code.to_owned(),
            message: err
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("operation failed")
                .to_owned(),
            revision: (!revision.is_empty()).then_some(revision),
            observed_at: (!observed_at.is_empty()).then_some(observed_at),
            not_sent: false,
        });
    }
    let Some(result) = parsed.get("result") else {
        return Err(V2Error {
            code: if method == "operations.commit" {
                "outcome_unknown".into()
            } else {
                "invalid_response".into()
            },
            message: if method == "operations.commit" {
                "commit response missing result envelope; inspect operations and live state before retrying".into()
            } else {
                "missing result field in v2 response".into()
            },
            revision: None,
            observed_at: None,
            not_sent: false,
        });
    };
    Ok(V2Success {
        result: result.clone(),
        revision,
        observed_at,
        schema_version,
    })
}

fn map_transport_err(err: &anyhow::Error) -> String {
    let s = err.to_string();
    match s.as_str() {
        "state_not_owned" | "socket_not_owned" | "state_symlink" | "invalid_state_path" => s,
        "state_offline" | "api_unavailable" | "connect_timeout" => "api_unavailable".into(),
        "invalid_response" => "invalid_response".into(),
        _ => "offline".into(),
    }
}

pub async fn probe_instance(instance: &Instance, request_id: &str) -> Value {
    match call_v2(
        instance,
        request_id,
        "capabilities",
        json!({}),
        Duration::from_secs(3),
    )
    .await
    {
        Ok(ok) => json!({
            "alias": instance.alias,
            "product": instance.product,
            "instance_id": instance.instance_id,
            "state": "online",
            "api_version": 2,
            "write_supported": true,
            "revision": ok.revision,
            "observed_at": ok.observed_at,
            "name": ok.result["name"],
            "product_version": ok.result["product_version"],
            "capabilities": ok.result,
        }),
        Err(err) if err.code == "not_supported" || err.code == "invalid_request" => {
            // Try read-only Local Admin v1 fallback explicitly!
            match read_snapshot_v1(instance).await {
                Ok(snap) => json!({
                    "alias": instance.alias,
                    "product": instance.product,
                    "instance_id": instance.instance_id,
                    "state": "online_v1_readonly",
                    "api_version": 1,
                    "write_supported": false,
                    "observed_at": snap["observed_at"],
                    "name": snap["name"],
                    "product_version": snap["product_version"],
                    "health": snap["health"],
                    "capabilities": {
                        "api_versions": [1],
                        "product": instance.product,
                        "instance_id": instance.instance_id,
                        "name": snap["name"],
                        "product_version": snap["product_version"],
                        "read_methods": ["snapshot"],
                        "write_actions": [],
                        "permissions": ["read"],
                    },
                }),
                Err(v1_err) => {
                    let reason = v1_err.to_string();
                    let state = if reason == "no_v1_reply" || reason == "not_supported" {
                        "not_supported"
                    } else if reason == "wrong_instance" {
                        "wrong_instance"
                    } else if reason == "state_not_owned" || reason == "socket_not_owned" {
                        "permission_denied"
                    } else {
                        "unreachable"
                    };
                    json!({
                        "alias": instance.alias,
                        "product": instance.product,
                        "instance_id": instance.instance_id,
                        "state": state,
                        "api_version": Value::Null,
                        "write_supported": false,
                        "error": reason,
                    })
                }
            }
        }
        Err(err) => {
            let state = match err.code.as_str() {
                "wrong_instance" => "wrong_instance",
                "state_not_owned" | "socket_not_owned" | "state_symlink" | "forbidden" => {
                    "permission_denied"
                }
                "api_unavailable" | "offline"
                    if verify_private_dir(&instance.directory).is_ok()
                        && instance.directory.join("instance.json").exists() =>
                {
                    "stopped"
                }
                _ => "unreachable",
            };
            json!({
                "alias": instance.alias,
                "product": instance.product,
                "instance_id": instance.instance_id,
                "state": state,
                "api_version": Value::Null,
                "write_supported": false,
                "error": err.code,
            })
        }
    }
}

// --- Preserved strict Local Admin v1 read-only multi-page snapshot client ---

async fn read_snapshot_page(
    instance: &Instance,
    offset: u64,
    remaining: &mut usize,
) -> Result<Value> {
    let stream = connect_verified(instance).await?;
    let request = json!({
        "operation": "local_snapshot",
        "version": 1,
        "product": instance.product,
        "instance_id": instance.instance_id,
        "offset": offset,
        "limit": PAGE_LIMIT,
    });
    let request = serde_json::to_vec(&request)?;
    let body = exchange(
        stream,
        &request,
        offset,
        MAX_MESSAGE.min(*remaining),
        Duration::from_secs(4),
    )
    .await?;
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

pub async fn read_snapshot_v1(instance: &Instance) -> Result<Value> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::parse_declared;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    use tokio::net::UnixListener;

    #[tokio::test]
    async fn commit_peer_crash_after_send_maps_to_outcome_unknown() {
        let dir =
            std::env::temp_dir().join(format!("ftlnav-console-commit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .unwrap();
        let sock_path = dir.join("admin.sock");
        let listener = UnixListener::bind(&sock_path).unwrap();
        std::fs::set_permissions(&sock_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        // Simulate a daemon that receives the commit frame and immediately dies (EOF without reply).
        let server = tokio::spawn(async move {
            let (mut peer, _) = listener.accept().await.unwrap();
            let mut req = Vec::new();
            let _ = peer.read_to_end(&mut req).await;
            drop(peer);
        });

        let spec = format!(
            "hub-crash,hub,00000000-0000-4000-8000-000000000042,{}",
            dir.display()
        );
        let inst = parse_declared(&spec).unwrap();
        let err = call_v2(
            &inst,
            "req-crash-1",
            "operations.commit",
            json!({"plan_id": "pln_test", "idempotency_key": "idem-1", "confirm": true}),
            Duration::from_secs(2),
        )
        .await
        .err()
        .expect("commit error on peer crash");
        assert_eq!(err.code, "outcome_unknown");
        server.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}

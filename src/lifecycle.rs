//! Strictly bounded local user-systemd lifecycle adapter for explicitly
//! registered instances when `admin.sock` is unavailable (e.g. stopped instance).
//! Never invokes sudo, never accepts arbitrary unit names or paths from the browser.
use crate::registry::Instance;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{env, fs, os::unix::fs::MetadataExt, path::PathBuf, process::Command};

fn systemd_user_unit_path(unit_name: &str) -> Result<PathBuf> {
    ensure!(
        unit_name.ends_with(".service") && !unit_name.contains('/') && !unit_name.contains(".."),
        "invalid unit name"
    );
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .context("HOME is required")?;
    let config = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(".config"));
    Ok(config.join("systemd/user").join(unit_name))
}

fn verify_owned_unit(instance: &Instance) -> Result<PathBuf> {
    let path = systemd_user_unit_path(&instance.unit_name)?;
    let meta = fs::symlink_metadata(&path).context("unit_not_installed")?;
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    ensure!(
        meta.is_file()
            && !meta.file_type().is_symlink()
            && meta.uid() == uid
            && meta.mode() & 0o077 == 0,
        "unit_not_owned"
    );
    let content = fs::read_to_string(&path).context("unit_unreadable")?;
    let expected_dir = instance.directory.to_string_lossy();
    ensure!(
        content.contains(expected_dir.as_ref())
            && content.contains(&format!("ftlnav-{}", instance.product)),
        "unit_mismatch"
    );
    Ok(path)
}

fn run_systemctl(args: &[&str]) -> Result<String> {
    let output = Command::new("systemctl")
        .arg("--user")
        .args(args)
        .output()
        .context("systemctl_unavailable")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("Failed to connect to bus") || stderr.contains("No medium found") {
            bail!("systemd_bus_unavailable");
        }
        bail!("systemctl_failed");
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

pub async fn status(instance: Instance) -> Value {
    tokio::task::spawn_blocking(move || {
        let unit = instance.unit_name.clone();
        let installed = verify_owned_unit(&instance).is_ok();
        if !installed {
            return json!({
                "unit": unit,
                "installed": false,
                "adapter_supported": false,
                "reason": "unit_not_installed",
                "cli_guidance": format!(
                    "ftlnav-{} --instance {} --data-dir <STATE_DIR> service status",
                    instance.product, instance.alias
                ),
            });
        }
        match run_systemctl(&[
            "show",
            &unit,
            "--property=ActiveState,SubState,MainPID,UnitFileState",
        ]) {
            Ok(out) => {
                let mut active_state = String::from("unknown");
                let mut sub_state = String::from("unknown");
                let mut main_pid: Option<u32> = None;
                let mut enabled = false;
                for line in out.lines() {
                    if let Some(v) = line.strip_prefix("ActiveState=") {
                        active_state = v.to_owned();
                    } else if let Some(v) = line.strip_prefix("SubState=") {
                        sub_state = v.to_owned();
                    } else if let Some(v) = line.strip_prefix("MainPID=") {
                        let parsed = v.parse::<u32>().unwrap_or(0);
                        if parsed > 0 {
                            main_pid = Some(parsed);
                        }
                    } else if let Some(v) = line.strip_prefix("UnitFileState=") {
                        enabled = v == "enabled";
                    }
                }
                json!({
                    "unit": unit,
                    "installed": true,
                    "adapter_supported": true,
                    "active": active_state == "active",
                    "active_state": active_state,
                    "sub_state": sub_state,
                    "enabled": enabled,
                    "pid": main_pid,
                })
            }
            Err(err) => json!({
                "unit": unit,
                "installed": true,
                "adapter_supported": false,
                "reason": err.to_string(),
                "cli_guidance": format!(
                    "ftlnav-{} --instance {} service status",
                    instance.product, instance.alias
                ),
            }),
        }
    })
    .await
    .unwrap_or_else(|_| json!({"adapter_supported": false, "reason": "task_failed"}))
}

pub async fn control(instance: Instance, action: &'static str) -> Result<Value> {
    ensure!(
        matches!(action, "start" | "stop" | "restart"),
        "unsupported_lifecycle_action"
    );
    tokio::task::spawn_blocking(move || {
        verify_owned_unit(&instance)?;
        run_systemctl(&[action, &instance.unit_name])?;
        Ok(json!({
            "unit": instance.unit_name,
            "action": action,
            "applied": true,
        }))
    })
    .await
    .context("lifecycle_task_failed")?
}

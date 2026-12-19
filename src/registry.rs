use anyhow::{Context, Result, ensure};
use serde::Serialize;
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Component, Path, PathBuf},
    sync::Arc,
};
use tokio::sync::Mutex;
use uuid::Uuid;

pub const MAX_INSTANCES: usize = 32;

#[derive(Clone, Serialize)]
pub struct Instance {
    pub alias: String,
    pub product: String,
    pub instance_id: Uuid,
    #[serde(skip)]
    pub directory: PathBuf,
    #[serde(skip)]
    pub unit_name: String,
    #[serde(skip)]
    pub reading: Arc<Mutex<()>>,
}

pub fn parse_declared(value: &str) -> Result<Instance> {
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
        "state directory cannot contain '..' or '.'"
    );
    let unit_name = format!("ftlnav-{}-{alias}.service", fields[1]);
    Ok(Instance {
        alias,
        product: fields[1].into(),
        instance_id,
        directory,
        unit_name,
        reading: Arc::new(Mutex::new(())),
    })
}

pub fn discover_state(name: &str, product: &str) -> Result<PathBuf> {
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

pub fn resolve_console_state_dir(explicit: Option<PathBuf>) -> Result<PathBuf> {
    let dir = match explicit {
        Some(path) => path,
        None => {
            let home = env::var_os("HOME")
                .map(PathBuf::from)
                .context("HOME is required")?;
            ensure!(home.is_absolute(), "HOME must be absolute");
            let base = env::var_os("XDG_STATE_HOME")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
                .unwrap_or_else(|| home.join(".local/state"));
            base.join("ftlnav-console")
        }
    };
    ensure!(dir.is_absolute(), "console data dir must be absolute");
    ensure!(
        !dir.components()
            .any(|part| matches!(part, Component::ParentDir | Component::CurDir)),
        "console data dir cannot contain '..'"
    );
    if !dir.exists() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .context("create console state directory")?;
    }
    verify_private_dir(&dir)?;
    Ok(dir)
}

pub fn verify_no_symlinks(path: &Path) -> Result<()> {
    let mut prefix = PathBuf::new();
    for component in path.components() {
        ensure!(
            matches!(component, Component::RootDir | Component::Normal(_)),
            "invalid_state_path"
        );
        prefix.push(component);
        let meta = fs::symlink_metadata(&prefix).context("state_offline")?;
        ensure!(!meta.file_type().is_symlink(), "state_symlink");
    }
    Ok(())
}

pub fn verify_private_dir(path: &Path) -> Result<()> {
    verify_no_symlinks(path)?;
    let meta = fs::symlink_metadata(path).context("state_offline")?;
    // SAFETY: geteuid has no preconditions.
    let uid = unsafe { libc::geteuid() };
    ensure!(
        meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0,
        "state_not_owned"
    );
    Ok(())
}

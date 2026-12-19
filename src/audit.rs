use serde::{Deserialize, Serialize};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const AUDIT_FILE: &str = "audit.jsonl";
const MAX_AUDIT_ENTRIES: usize = 500;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuditEntry {
    pub timestamp: String,
    pub request_id: String,
    pub actor_id: String,
    pub alias: String,
    pub instance_id: String,
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision_before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision_after: Option<String>,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

pub struct AuditLog {
    path: PathBuf,
    entries: Vec<AuditEntry>,
}

impl AuditLog {
    pub fn open(state_dir: &Path) -> Self {
        let path = state_dir.join(AUDIT_FILE);
        let entries = fs::read_to_string(&path)
            .ok()
            .map(|text| {
                text.lines()
                    .filter_map(|line| serde_json::from_str::<AuditEntry>(line).ok())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Self { path, entries }
    }

    pub fn record(&mut self, mut entry: AuditEntry) {
        entry.action = sanitize_token(&entry.action);
        entry.outcome = sanitize_token(&entry.outcome);
        if let Some(code) = entry.error_code.take() {
            entry.error_code = Some(sanitize_token(&code));
        }
        self.entries.push(entry);
        if self.entries.len() > MAX_AUDIT_ENTRIES {
            let drop_n = self.entries.len() - MAX_AUDIT_ENTRIES;
            self.entries.drain(0..drop_n);
        }
        let _ = self.persist();
    }

    pub fn list_for_alias(&self, alias: &str, limit: usize) -> Vec<AuditEntry> {
        self.entries
            .iter()
            .rev()
            .filter(|e| e.alias == alias)
            .take(limit.min(100))
            .cloned()
            .collect()
    }

    fn persist(&self) -> std::io::Result<()> {
        let tmp = self.path.with_extension("jsonl.tmp");
        let mut out = String::new();
        for entry in &self.entries {
            if let Ok(line) = serde_json::to_string(entry) {
                out.push_str(&line);
                out.push('\n');
            }
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(out.as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

pub fn sanitize_token(raw: &str) -> String {
    let first = raw.lines().next().unwrap_or("").trim();
    let mut out = String::new();
    for word in first.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        if word.starts_with('/')
            || word.contains("/s/")
            || word.contains("://")
            || word.starts_with("ftlnav-invite")
            || (word.len() >= 48 && word.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            out.push_str("[redacted]");
        } else {
            out.push_str(word);
        }
        if out.len() >= 120 {
            out.truncate(120);
            break;
        }
    }
    out
}

pub fn utc_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    format_utc(secs)
}

pub fn format_utc(secs: i64) -> String {
    // Civil date conversion from Unix seconds (Howard Hinnant algorithm).
    let z = secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    let rem = secs.rem_euclid(86_400);
    let h = rem / 3600;
    let min = (rem % 3600) / 60;
    let s = rem % 60;
    format!("{year:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}Z")
}

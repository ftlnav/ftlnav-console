//! Declarative skin manifest (`ftlnav.console.skin.v1`) and non-secret
//! Console preference validation & persistence.
use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

pub const SKIN_SCHEMA: &str = "ftlnav.console.skin.v1";
pub const MAX_PREFERENCES_BYTES: usize = 64 * 1024;
const PREFERENCES_FILE: &str = "preferences.json";

const ALLOWED_WIDGETS: &[&str] = &[
    "instance-health",
    "federation-summary",
    "endpoint-status",
    "certificate-expiry",
    "routing-policy",
    "recent-events",
    "action-alerts",
    "resource-telemetry",
];

const ALLOWED_STARTER_THEMES: &[&str] = &[
    "graphite",
    "slate-blue",
    "porcelain",
    "oled-black",
    "jade",
    "warm-paper",
];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LocalizedName {
    pub en: String,
    #[serde(rename = "zh-CN")]
    pub zh_cn: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SkinManifest {
    pub schema: String,
    pub id: String,
    pub version: u32,
    #[serde(rename = "localizedName")]
    pub localized_name: LocalizedName,
    pub shell: String,
    #[serde(rename = "navStyle")]
    pub nav_style: String,
    #[serde(rename = "overviewLayout")]
    pub overview_layout: String,
    #[serde(rename = "cardStyle")]
    pub card_style: String,
    #[serde(rename = "tableDensity")]
    pub table_density: String,
    #[serde(rename = "iconSet")]
    pub icon_set: String,
    #[serde(rename = "appearancePreset")]
    pub appearance_preset: String,
    #[serde(rename = "widgetSlots")]
    pub widget_slots: Vec<String>,
}

pub fn builtin_skins() -> Vec<SkinManifest> {
    vec![
        SkinManifest {
            schema: SKIN_SCHEMA.into(),
            id: "classic".into(),
            version: 1,
            localized_name: LocalizedName {
                en: "Classic".into(),
                zh_cn: "经典看板".into(),
            },
            shell: "topbar".into(),
            nav_style: "tabs".into(),
            overview_layout: "collection-grid".into(),
            card_style: "bordered".into(),
            table_density: "comfortable".into(),
            icon_set: "lucide-standard".into(),
            appearance_preset: "graphite".into(),
            widget_slots: ALLOWED_WIDGETS.iter().map(|s| (*s).into()).collect(),
        },
        SkinManifest {
            schema: SKIN_SCHEMA.into(),
            id: "command-deck".into(),
            version: 1,
            localized_name: LocalizedName {
                en: "Command Deck".into(),
                zh_cn: "航行控制台".into(),
            },
            shell: "sidebar".into(),
            nav_style: "rail-grouped".into(),
            overview_layout: "telemetry-split".into(),
            card_style: "framed-compact".into(),
            table_density: "compact".into(),
            icon_set: "lucide-technical".into(),
            appearance_preset: "slate-blue".into(),
            widget_slots: vec![
                "action-alerts".into(),
                "federation-summary".into(),
                "instance-health".into(),
                "endpoint-status".into(),
                "certificate-expiry".into(),
                "routing-policy".into(),
                "resource-telemetry".into(),
                "recent-events".into(),
            ],
        },
        SkinManifest {
            schema: SKIN_SCHEMA.into(),
            id: "flight-hud".into(),
            version: 1,
            localized_name: LocalizedName {
                en: "Flight HUD".into(),
                zh_cn: "飞行平视仪".into(),
            },
            shell: "flight-hud".into(),
            nav_style: "hud-rail".into(),
            overview_layout: "hud-cockpit".into(),
            card_style: "hud-segmented".into(),
            table_density: "compact".into(),
            icon_set: "lucide-technical".into(),
            appearance_preset: "oled-black".into(),
            widget_slots: vec![
                "federation-summary".into(),
                "instance-health".into(),
                "action-alerts".into(),
                "endpoint-status".into(),
                "certificate-expiry".into(),
                "routing-policy".into(),
                "resource-telemetry".into(),
                "recent-events".into(),
            ],
        },
        SkinManifest {
            schema: SKIN_SCHEMA.into(),
            id: "minimal".into(),
            version: 1,
            localized_name: LocalizedName {
                en: "Minimal".into(),
                zh_cn: "极简清单".into(),
            },
            shell: "minimal".into(),
            nav_style: "list-vertical".into(),
            overview_layout: "linear-stack".into(),
            card_style: "flat".into(),
            table_density: "compact".into(),
            icon_set: "lucide-minimal".into(),
            appearance_preset: "porcelain".into(),
            widget_slots: vec![
                "instance-health".into(),
                "action-alerts".into(),
                "endpoint-status".into(),
                "federation-summary".into(),
                "certificate-expiry".into(),
                "recent-events".into(),
            ],
        },
    ]
}

fn contains_injection(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains('<')
        || lower.contains('>')
        || lower.contains("javascript:")
        || lower.contains("data:")
        || lower.contains("http://")
        || lower.contains("https://")
        || lower.contains("url(")
        || lower.contains("expression(")
        || lower.contains("@import")
        || lower.contains("..")
        || text.chars().any(char::is_control)
}

pub fn validate_skin(raw: &Value) -> Result<SkinManifest> {
    let encoded = serde_json::to_vec(raw)?;
    ensure!(
        encoded.len() <= 16_384,
        "skin manifest exceeds 16 KiB limit"
    );
    let skin: SkinManifest = serde_json::from_value(raw.clone())?;
    ensure!(
        skin.schema == SKIN_SCHEMA,
        "unsupported skin schema version"
    );
    ensure!(skin.version == 1, "unsupported skin version");
    ensure!(
        (1..=40).contains(&skin.id.len())
            && skin
                .id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        "invalid skin id"
    );
    ensure!(
        !skin.localized_name.en.trim().is_empty()
            && !skin.localized_name.zh_cn.trim().is_empty()
            && skin.localized_name.en.len() <= 64
            && skin.localized_name.zh_cn.len() <= 64
            && !contains_injection(&skin.localized_name.en)
            && !contains_injection(&skin.localized_name.zh_cn),
        "invalid localized skin name"
    );
    ensure!(
        matches!(
            skin.shell.as_str(),
            "topbar" | "sidebar" | "flight-hud" | "minimal"
        ),
        "unsupported shell layout"
    );
    ensure!(
        matches!(
            skin.nav_style.as_str(),
            "tabs" | "rail-grouped" | "hud-rail" | "list-vertical"
        ),
        "unsupported navStyle"
    );
    ensure!(
        matches!(
            skin.overview_layout.as_str(),
            "collection-grid" | "telemetry-split" | "hud-cockpit" | "linear-stack"
        ),
        "unsupported overviewLayout"
    );
    ensure!(
        matches!(
            skin.card_style.as_str(),
            "bordered" | "framed-compact" | "hud-segmented" | "flat"
        ),
        "unsupported cardStyle"
    );
    ensure!(
        matches!(
            skin.table_density.as_str(),
            "comfortable" | "compact" | "dense"
        ),
        "unsupported tableDensity"
    );
    ensure!(
        matches!(
            skin.icon_set.as_str(),
            "lucide-standard" | "lucide-technical" | "lucide-minimal"
        ),
        "unsupported iconSet"
    );
    ensure!(
        ALLOWED_STARTER_THEMES.contains(&skin.appearance_preset.as_str()),
        "unsupported appearancePreset"
    );
    ensure!(
        !skin.widget_slots.is_empty() && skin.widget_slots.len() <= ALLOWED_WIDGETS.len(),
        "invalid widgetSlots count"
    );
    let mut seen = BTreeSet::new();
    for slot in &skin.widget_slots {
        ensure!(
            ALLOWED_WIDGETS.contains(&slot.as_str()) && seen.insert(slot.as_str()),
            "invalid or duplicate widget slot"
        );
    }
    Ok(skin)
}

fn default_motion() -> String {
    "system".into()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GeoLocationPref {
    pub label: String,
    pub lat: f64,
    pub lon: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub country_code: Option<String>,
}

fn validate_geo_pref(geo: &GeoLocationPref) -> Result<()> {
    ensure!(
        (1..=64).contains(&geo.label.trim().len()) && !contains_injection(&geo.label),
        "invalid geo label"
    );
    ensure!(
        geo.lat.is_finite() && (-90.0..=90.0).contains(&geo.lat),
        "invalid geo latitude"
    );
    ensure!(
        geo.lon.is_finite() && (-180.0..=180.0).contains(&geo.lon),
        "invalid geo longitude"
    );
    if let Some(cc) = &geo.country_code {
        ensure!(
            (2..=3).contains(&cc.len()) && cc.bytes().all(|b| b.is_ascii_alphabetic()),
            "invalid geo country_code"
        );
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preferences {
    pub schema_version: u16,
    pub locale: String,
    pub skin: String,
    pub theme_id: String,
    pub theme_version: u32,
    pub mode: String,
    pub density: String,
    pub reduced_motion: bool,
    #[serde(default = "default_motion")]
    pub motion: String,
    #[serde(default)]
    pub sidebar_collapsed: bool,
    pub typography: String,
    pub chart_palette: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent: Option<String>,
    pub time_zone: String,
    pub widget_order: Vec<String>,
    pub hidden_widgets: Vec<String>,
    #[serde(default)]
    pub custom_skins: Vec<SkinManifest>,
    #[serde(default)]
    pub appearance_presets: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_geo: Option<GeoLocationPref>,
    #[serde(default)]
    pub instance_geo_overrides: BTreeMap<String, GeoLocationPref>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            schema_version: 1,
            locale: "zh-CN".into(),
            skin: "command-deck".into(),
            theme_id: "slate-blue".into(),
            theme_version: 1,
            mode: "dark".into(),
            density: "comfortable".into(),
            reduced_motion: false,
            motion: default_motion(),
            sidebar_collapsed: false,
            typography: "system".into(),
            chart_palette: "scientific".into(),
            accent: None,
            time_zone: "UTC".into(),
            widget_order: ALLOWED_WIDGETS.iter().map(|s| (*s).into()).collect(),
            hidden_widgets: Vec::new(),
            custom_skins: Vec::new(),
            appearance_presets: Vec::new(),
            client_geo: None,
            instance_geo_overrides: BTreeMap::new(),
        }
    }
}

pub fn validate_preferences(raw: &Value) -> Result<Preferences> {
    let encoded = serde_json::to_vec(raw)?;
    ensure!(
        encoded.len() <= MAX_PREFERENCES_BYTES,
        "preferences payload exceeds 64 KiB"
    );
    let mut prefs: Preferences = serde_json::from_value(raw.clone())?;
    ensure!(
        prefs.schema_version == 1,
        "unsupported preferences schema_version"
    );
    ensure!(
        matches!(prefs.locale.as_str(), "zh-CN" | "en" | "system"),
        "unsupported locale"
    );
    ensure!(
        matches!(prefs.mode.as_str(), "light" | "dark" | "oled" | "system"),
        "unsupported appearance mode"
    );
    ensure!(
        matches!(prefs.density.as_str(), "comfortable" | "compact" | "dense"),
        "unsupported density"
    );
    ensure!(
        matches!(prefs.motion.as_str(), "system" | "off" | "standard"),
        "unsupported motion mode"
    );
    ensure!(
        matches!(prefs.typography.as_str(), "system" | "editorial" | "mono"),
        "unsupported typography"
    );
    ensure!(
        matches!(
            prefs.chart_palette.as_str(),
            "scientific" | "pastel" | "vivid" | "monochrome"
        ),
        "unsupported chart_palette"
    );
    ensure!(
        ALLOWED_STARTER_THEMES.contains(&prefs.theme_id.as_str()) && prefs.theme_version == 1,
        "unsupported theme_id"
    );
    if let Some(accent) = &prefs.accent {
        ensure!(
            accent.len() == 7
                && accent.starts_with('#')
                && accent[1..].bytes().all(|b| b.is_ascii_hexdigit()),
            "accent must be a #RRGGBB hex color"
        );
    }
    ensure!(
        (1..=64).contains(&prefs.time_zone.len()) && !contains_injection(&prefs.time_zone),
        "invalid time_zone"
    );
    ensure!(prefs.custom_skins.len() <= 8, "too many custom skins");
    let mut valid_skin_ids: BTreeSet<String> = builtin_skins().into_iter().map(|s| s.id).collect();
    for skin in &prefs.custom_skins {
        let checked = validate_skin(&serde_json::to_value(skin)?)?;
        valid_skin_ids.insert(checked.id);
    }
    if !valid_skin_ids.contains(&prefs.skin) {
        bail!("unknown skin id");
    }
    let mut seen_order = BTreeSet::new();
    for slot in &prefs.widget_order {
        ensure!(
            ALLOWED_WIDGETS.contains(&slot.as_str()) && seen_order.insert(slot.as_str()),
            "invalid widget_order entry"
        );
    }
    for slot in &prefs.hidden_widgets {
        ensure!(
            ALLOWED_WIDGETS.contains(&slot.as_str()),
            "invalid hidden_widgets entry"
        );
    }
    ensure!(prefs.appearance_presets.len() <= 16, "too many presets");
    // Reject injection strings inside arbitrary preset metadata.
    for preset in &prefs.appearance_presets {
        let serialized = serde_json::to_string(preset)?;
        ensure!(
            serialized.len() <= 4096 && !contains_injection(&serialized),
            "invalid appearance preset"
        );
    }
    if let Some(geo) = &prefs.client_geo {
        validate_geo_pref(geo)?;
    }
    ensure!(
        prefs.instance_geo_overrides.len() <= 32,
        "too many instance_geo_overrides"
    );
    for (alias, geo) in &prefs.instance_geo_overrides {
        ensure!(
            (1..=40).contains(&alias.len())
                && alias
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
            "invalid instance_geo_overrides alias"
        );
        validate_geo_pref(geo)?;
    }
    if prefs.widget_order.is_empty() {
        prefs.widget_order = ALLOWED_WIDGETS.iter().map(|s| (*s).into()).collect();
    }
    Ok(prefs)
}

pub struct PreferenceStore {
    path: PathBuf,
    current: Preferences,
}

impl PreferenceStore {
    pub fn open(state_dir: &Path) -> Self {
        let path = state_dir.join(PREFERENCES_FILE);
        let current = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|val| validate_preferences(&val).ok())
            .unwrap_or_default();
        Self { path, current }
    }

    pub fn get(&self) -> Preferences {
        self.current.clone()
    }

    pub fn update(&mut self, raw: &Value) -> Result<Preferences> {
        let next = validate_preferences(raw)?;
        let bytes = serde_json::to_vec_pretty(&next)?;
        let tmp = self.path.with_extension("json.tmp");
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, &self.path)?;
        self.current = next.clone();
        Ok(next)
    }

    pub fn skins_catalog(&self) -> Value {
        json!({
            "schema": SKIN_SCHEMA,
            "builtin": builtin_skins(),
            "custom": self.current.custom_skins,
            "allowed_widget_slots": ALLOWED_WIDGETS,
            "allowed_starter_themes": ALLOWED_STARTER_THEMES,
        })
    }
}

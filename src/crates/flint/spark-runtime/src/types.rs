//! Spark manifest, permission, and path-safety contracts.
//!
//! Permission aliases deliberately include the legacy `sparkBundle.ts` names so
//! bundles exported before Sparks 2.0 still import. The canonical names are the
//! product-facing ones (`fs`, `shell`, `net`, `flint.items`, `flint.workspace`,
//! `db`, `schedule`).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const SPARK_BUNDLE_FORMAT_VERSION: u32 = 1;
pub const SPARK_BUNDLE_KIND: &str = "flint-spark";
pub const MAX_SPARK_FILES: usize = 512;
pub const MAX_SPARK_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_SPARK_TOTAL_BYTES: u64 = 8 * 1024 * 1024;
pub const MAX_SPARK_ICON_BYTES: u64 = 256 * 1024;
pub const MAX_SPARK_PATH_BYTES: usize = 512;
pub const MAX_SPARK_DESCRIPTION_CHARS: usize = 2000;

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum SparkPermission {
    #[serde(
        rename = "fs",
        alias = "storage",
        alias = "storage.read",
        alias = "storage.write",
        alias = "filesystem.workspace"
    )]
    Fs,
    #[serde(rename = "shell")]
    Shell,
    #[serde(rename = "net", alias = "network")]
    Net,
    #[serde(rename = "flint.items", alias = "spark.flint.items")]
    FlintItems,
    #[serde(rename = "flint.workspace", alias = "spark.flint.workspace")]
    FlintWorkspace,
    #[serde(rename = "db", alias = "spark.db", alias = "database")]
    Db,
    #[serde(rename = "schedule", alias = "spark.schedule")]
    Schedule,
}

impl SparkPermission {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Fs => "fs",
            Self::Shell => "shell",
            Self::Net => "net",
            Self::FlintItems => "flint.items",
            Self::FlintWorkspace => "flint.workspace",
            Self::Db => "db",
            Self::Schedule => "schedule",
        }
    }

    pub const fn description(self) -> &'static str {
        match self {
            Self::Fs => "Read and write files in the Spark workspace",
            Self::Shell => "Run shell commands",
            Self::Net => "Make network requests",
            Self::FlintItems => "Read and write Flint work items",
            Self::FlintWorkspace => "Read and subscribe to Flint workspace events",
            Self::Db => "Use this Spark's private SQLite database",
            Self::Schedule => "Run scheduled Spark tasks",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "fs" | "storage" | "storage.read" | "storage.write" | "filesystem.workspace" => {
                Some(Self::Fs)
            }
            "shell" => Some(Self::Shell),
            "net" | "network" => Some(Self::Net),
            "flint.items" | "spark.flint.items" => Some(Self::FlintItems),
            "flint.workspace" | "spark.flint.workspace" => Some(Self::FlintWorkspace),
            "db" | "database" | "spark.db" => Some(Self::Db),
            "schedule" | "spark.schedule" => Some(Self::Schedule),
            _ => None,
        }
    }

    /// Canonicalize and deduplicate while preserving declaration order.
    pub fn normalize_all(values: &[String]) -> Result<Vec<Self>, String> {
        let mut normalized = Vec::new();
        for value in values {
            let permission =
                Self::parse(value).ok_or_else(|| format!("unknown spark permission: {value}"))?;
            if !normalized.contains(&permission) {
                normalized.push(permission);
            }
        }
        Ok(normalized)
    }
}

impl std::fmt::Display for SparkPermission {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SparkMetadataValue {
    String(String),
    Integer(i64),
    Number(f64),
    Boolean(bool),
}

impl SparkMetadataValue {
    pub fn type_name(&self) -> &'static str {
        match self {
            Self::String(_) => "string",
            Self::Integer(_) => "integer",
            Self::Number(_) => "number",
            Self::Boolean(_) => "boolean",
        }
    }
}

/// Canonical `.spark` manifest. Field names match the legacy frontend
/// `FlintSparkBundle` JSON shape so a future JSON export remains readable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkManifest {
    #[serde(default = "default_format_version")]
    pub format_version: u32,
    #[serde(default = "default_kind")]
    pub kind: String,
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    pub entry: String,
    #[serde(default)]
    pub permissions: Vec<SparkPermission>,
    #[serde(default)]
    pub metadata: BTreeMap<String, SparkMetadataValue>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_revision: Option<String>,
}

impl SparkManifest {
    pub fn new(id: impl Into<String>, name: impl Into<String>, version: impl Into<String>) -> Self {
        Self {
            format_version: SPARK_BUNDLE_FORMAT_VERSION,
            kind: SPARK_BUNDLE_KIND.to_string(),
            id: id.into(),
            name: name.into(),
            version: version.into(),
            description: None,
            icon: None,
            entry: "index.html".to_string(),
            permissions: Vec::new(),
            metadata: BTreeMap::new(),
            source_revision: None,
        }
    }

    pub fn normalize_permissions(&mut self) {
        let mut permissions = Vec::new();
        for permission in &self.permissions {
            if !permissions.contains(permission) {
                permissions.push(*permission);
            }
        }
        self.permissions = permissions;
    }

    pub fn has_permission(&self, permission: SparkPermission) -> bool {
        self.permissions.contains(&permission)
    }
}

pub type SparkBundle = SparkManifest;

fn default_format_version() -> u32 {
    SPARK_BUNDLE_FORMAT_VERSION
}

fn default_kind() -> String {
    SPARK_BUNDLE_KIND.to_string()
}

pub fn validate_spark_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    if id.ends_with('.') || is_windows_reserved_segment(id) {
        // The id becomes a directory name below the Spark root. Windows strips
        // a trailing dot and reserves device names, so either would alias a
        // different Spark's database and source tree.
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
    })
}

pub fn validate_spark_version(version: &str) -> bool {
    let version = version.trim();
    if version.is_empty() || version.len() > 64 {
        return false;
    }
    let (without_build, build) = match version.split_once('+') {
        Some((left, right)) => (left, Some(right)),
        None => (version, None),
    };
    if let Some(build) = build {
        if build.is_empty() || !valid_semver_identifier(build) {
            return false;
        }
    }
    let (core, prerelease) = match without_build.split_once('-') {
        Some((left, right)) => (left, Some(right)),
        None => (without_build, None),
    };
    if let Some(prerelease) = prerelease {
        if prerelease.is_empty() || !valid_semver_identifier(prerelease) {
            return false;
        }
    }
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn valid_semver_identifier(value: &str) -> bool {
    value.split('.').all(|part| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    })
}

pub fn validate_spark_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty()
        && name.chars().count() <= 120
        && !name.chars().any(|character| character.is_control())
}

pub fn validate_metadata_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// Safe archive-relative Spark source path. Forward slashes only; no absolute
/// paths, drive prefixes, `.`/`..`, backslashes, control characters, or empty
/// segments. A trailing slash is not allowed; directory archive entries strip
/// it before calling this helper.
pub fn is_safe_spark_relative_path(path: &str) -> bool {
    if path.is_empty() || path.len() > MAX_SPARK_PATH_BYTES {
        return false;
    }
    if path.contains('\\')
        || path.contains('\0')
        || path.contains(':')
        || path.starts_with('/')
        || path.starts_with('~')
        || path.ends_with('/')
    {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return false;
    }
    path.split('/').all(|segment| {
        !segment.is_empty()
            && segment.len() <= 255
            && segment != "."
            && segment != ".."
            && !segment.chars().any(|character| {
                character.is_control() || matches!(character, '<' | '>' | '"' | '|' | '?' | '*')
            })
            && !is_windows_reserved_segment(segment)
    })
}

fn is_windows_reserved_segment(segment: &str) -> bool {
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    if segment.ends_with(' ') || segment.ends_with('.') {
        return true;
    }
    let stem = segment.split('.').next().unwrap_or(segment);
    RESERVED.contains(&stem.to_ascii_lowercase().as_str())
}

/// User-data / secret / cache paths that must never enter an exported bundle or
/// a source snapshot. Case-insensitive because Windows and macOS filesystems are.
pub fn is_user_data_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let segments: Vec<&str> = lower
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect();
    if segments.is_empty() {
        return false;
    }
    const DIRECTORIES: &[&str] = &[
        "data",
        "secrets",
        "private",
        "user-data",
        "userdata",
        "storage",
        ".spark-user-data",
        ".git",
        "node_modules",
        "snapshots",
        "snapshot-blobs",
        "cache",
        ".cache",
        "tmp",
        "logs",
        "rewind-safety",
    ];
    if let Some(first) = segments.first() {
        if DIRECTORIES.contains(first) {
            return true;
        }
    }
    if segments.iter().any(|segment| {
        matches!(
            *segment,
            ".git" | "node_modules" | ".spark-user-data" | ".cache"
        )
    }) {
        return true;
    }
    if segments.iter().any(|segment| {
        segment.starts_with("spark.db")
            || segment.starts_with("spark.sqlite")
            || segment.starts_with(".env")
    }) {
        return true;
    }
    let file_name = *segments.last().unwrap_or(&"");
    const FILE_NAMES: &[&str] = &[
        "spark.db",
        "spark.db-wal",
        "spark.db-shm",
        "spark.sqlite",
        "spark.sqlite3",
        "spark.sqlite-wal",
        "spark.sqlite-shm",
        "storage.json",
        "state.json",
        "session.json",
        "sessions.json",
        "secrets.json",
        "credentials.json",
        "cookies.json",
        "memory.json",
        "id_rsa",
        "id_ed25519",
    ];
    if FILE_NAMES.contains(&file_name) {
        return true;
    }
    if file_name.starts_with("spark.db")
        || file_name.starts_with("spark.sqlite")
        || file_name.starts_with(".env")
    {
        return true;
    }
    let stem = file_name.split('.').next().unwrap_or(file_name);
    if matches!(
        stem,
        "secret" | "secrets" | "credential" | "credentials" | "cookie" | "cookies"
    ) {
        return true;
    }
    matches!(
        file_name.rsplit_once('.').map(|(_, extension)| extension),
        Some("pem" | "key" | "p12" | "pfx")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permission_aliases_normalize() {
        let values = vec![
            "storage.read".to_string(),
            "network".to_string(),
            "spark.flint.items".to_string(),
            "spark.flint.workspace".to_string(),
            "spark.db".to_string(),
            "spark.schedule".to_string(),
            "fs".to_string(),
        ];
        let normalized = SparkPermission::normalize_all(&values).unwrap();
        assert_eq!(
            normalized,
            vec![
                SparkPermission::Fs,
                SparkPermission::Net,
                SparkPermission::FlintItems,
                SparkPermission::FlintWorkspace,
                SparkPermission::Db,
                SparkPermission::Schedule,
            ]
        );
    }

    #[test]
    fn user_data_detection_is_case_insensitive() {
        assert!(is_user_data_path("SPARK.DB"));
        assert!(is_user_data_path("data/profile.json"));
        assert!(is_user_data_path(".ENV.local"));
        assert!(is_user_data_path("nested/secrets.json"));
        assert!(!is_user_data_path("src/index.html"));
        assert!(!is_user_data_path("lib/database.js"));
    }

    #[test]
    fn path_safety_rejects_traversal_and_windows_paths() {
        assert!(is_safe_spark_relative_path("src/index.html"));
        assert!(!is_safe_spark_relative_path("../evil.txt"));
        assert!(!is_safe_spark_relative_path("src/../../evil.txt"));
        assert!(!is_safe_spark_relative_path("C:/evil.txt"));
        assert!(!is_safe_spark_relative_path("src\\evil.txt"));
        assert!(!is_safe_spark_relative_path("/etc/passwd"));
    }
}

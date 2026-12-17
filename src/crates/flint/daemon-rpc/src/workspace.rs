//! Local workspace catalog and filesystem browsing JSON-RPC command pack.
//!
//! Persists workspace state to `<user_root>/data/workspace_data.json` using Tauri
//! Flint's exact `WorkspacePersistenceData` schema (with camelCase read aliases for
//! legacy daemon catalogs) and stores personal-assistant workspaces under
//! `<product_home_dir>/personal_assistant` (`~/.flint/personal_assistant`).

use crate::config::{
    atomic_write_json, canonical_workspace_root_norm, local_workspace_stable_storage_id,
    resolve_flint_data_dir, unwrap_request, FlintStorageRoots,
};
use crate::{DaemonEventBus, DaemonRouter};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, MutexGuard};

const WORKSPACE_PERSISTENCE_FORMAT_VERSION: u32 = 1;
const WORKSPACE_PERSISTENCE_PRODUCT_ID: &str = "flint";
const IDENTITY_FILE_NAME: &str = "IDENTITY.md";
const IDENTITY_FIELD_KEYS: [&str; 5] = ["name", "creature", "vibe", "avatar", "emoji"];

fn normalize_identity_value(raw: Option<&Value>) -> Option<String> {
    raw.and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// Parses `IDENTITY.md` frontmatter into the canonical `WorkspaceIdentity` JSON object
/// (omitting empty/null fields such as `emoji:`).
pub(crate) fn parse_identity_markdown(content: &str) -> Result<Option<Value>, String> {
    let (metadata, _) = openbitfun_core::util::FrontMatterMarkdown::load_str(content)?;
    let json_meta = serde_json::to_value(&metadata)
        .map_err(|err| format!("Failed to convert identity frontmatter: {err}"))?;
    let Some(map) = json_meta.as_object() else {
        return Ok(None);
    };

    let mut out = Map::new();
    for key in IDENTITY_FIELD_KEYS {
        if let Some(value) = normalize_identity_value(map.get(key)) {
            out.insert(key.to_string(), Value::String(value));
        }
    }
    if out.is_empty() {
        Ok(None)
    } else {
        Ok(Some(Value::Object(out)))
    }
}

fn load_identity_from_workspace_root_sync(root: &Path) -> Result<(bool, Option<Value>), String> {
    let identity_path = root.join(IDENTITY_FILE_NAME);
    let content = match fs::read_to_string(&identity_path) {
        Ok(content) => content,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok((false, None)),
        Err(err) => {
            return Err(format!(
                "Failed to read identity file '{}': {err}",
                identity_path.display()
            ));
        }
    };
    let parsed = parse_identity_markdown(&content)?;
    Ok((true, parsed))
}

fn identity_field_str<'a>(identity: Option<&'a Value>, key: &str) -> Option<&'a str> {
    identity
        .and_then(Value::as_object)
        .and_then(|obj| obj.get(key))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn collect_identity_changed_fields(
    previous: Option<&Value>,
    current: Option<&Value>,
) -> Vec<String> {
    IDENTITY_FIELD_KEYS
        .iter()
        .filter(|&&key| identity_field_str(previous, key) != identity_field_str(current, key))
        .map(|&key| key.to_string())
        .collect()
}

/// Applies disk `IDENTITY.md` content to an assistant workspace entry without
/// ever altering workspace membership (`opened_workspace_ids`), `status`, `id`,
/// or `assistant_id`. Returns changed field names if anything changed.
fn apply_disk_identity_to_workspace(
    entry: &mut WorkspaceInfoDto,
    file_exists: bool,
    updated_identity: Option<Value>,
) -> Vec<String> {
    if entry.workspace_kind != "assistant" {
        return Vec::new();
    }
    if updated_identity.is_none() && entry.identity.is_some() && !file_exists {
        return Vec::new();
    }

    let mut changed_fields =
        collect_identity_changed_fields(entry.identity.as_ref(), updated_identity.as_ref());
    let mut name_changed = false;

    if let Some(identity_name) = identity_field_str(updated_identity.as_ref(), "name") {
        let name_source = entry
            .metadata
            .as_ref()
            .and_then(Value::as_object)
            .and_then(|meta| meta.get("assistantNameSource"))
            .and_then(Value::as_str);
        if !matches!(name_source, Some("custom")) && entry.name.trim() != identity_name {
            entry.name = identity_name.to_string();
            name_changed = true;
            if let Some(meta) = entry.metadata.as_mut().and_then(Value::as_object_mut) {
                meta.insert(
                    "assistantNameSource".to_string(),
                    Value::String("identity".to_string()),
                );
            }
        }
    }

    if changed_fields.is_empty() && !name_changed {
        return Vec::new();
    }
    if name_changed && !changed_fields.iter().any(|field| field == "name") {
        changed_fields.push("name".to_string());
    }
    entry.identity = updated_identity;
    changed_fields
}

pub(crate) fn is_identity_markdown_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case(IDENTITY_FILE_NAME))
}

/// Resolves Flint's canonical workspace catalog file (`<user_root>/data/workspace_data.json`),
/// matching Tauri Flint's `PathManager::workspace_data_file()`.
pub fn resolve_workspaces_path() -> PathBuf {
    FlintStorageRoots::from_env().workspace_data_file()
}

/// Wire- and persistence-compatible `WorkspaceInfo` DTO matching both
/// `openbitfun_services_core::workspace_records::WorkspaceInfo` (`workspace_data.json`)
/// and `GlobalAPI.ts` / `desktop::api::dto::WorkspaceInfoDto`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfoDto {
    pub id: String,
    pub name: String,
    pub root_path: String,
    #[serde(default = "default_workspace_type")]
    pub workspace_type: String,
    #[serde(default = "default_workspace_kind")]
    pub workspace_kind: String,
    #[serde(default = "default_available")]
    pub is_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(
        default,
        alias = "harness_type",
        skip_serializing_if = "Option::is_none"
    )]
    pub harness_type: Option<String>,
    #[serde(
        default,
        alias = "harness_profile_dir",
        skip_serializing_if = "Option::is_none"
    )]
    pub harness_profile_dir: Option<String>,
    #[serde(
        default,
        alias = "harness_model_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub harness_model_id: Option<String>,
    #[serde(default)]
    pub languages: Vec<String>,
    pub opened_at: String,
    pub last_accessed: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub statistics: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<Value>,
    #[serde(default)]
    pub related_paths: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl WorkspaceInfoDto {
    /// Legacy SSH records don't always have a populated workspaceKind.
    pub(crate) fn has_remote_identity(&self) -> bool {
        self.workspace_kind == "remote"
            || self.workspace_type == "remoteProject"
            || [self.metadata.as_ref(), self.identity.as_ref()]
                .into_iter()
                .flatten()
                .any(|m| {
                    [
                        "connectionId",
                        "connection_id",
                        "remoteConnectionId",
                        "remote_connection_id",
                    ]
                    .iter()
                    .any(|k| {
                        m.get(k)
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty())
                    })
                })
            || self.extra.get("connectionId").is_some_and(|v| !v.is_null())
    }
}

impl Default for WorkspaceInfoDto {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            root_path: String::new(),
            workspace_type: default_workspace_type(),
            workspace_kind: default_workspace_kind(),
            is_available: default_available(),
            assistant_id: None,
            status: Some("Active".to_string()),
            harness_type: None,
            harness_profile_dir: None,
            harness_model_id: None,
            languages: Vec::new(),
            opened_at: String::new(),
            last_accessed: String::new(),
            description: None,
            tags: Vec::new(),
            statistics: None,
            identity: None,
            worktree: None,
            related_paths: Vec::new(),
            metadata: Some(Value::Object(Map::new())),
            extra: Map::new(),
        }
    }
}

fn default_workspace_type() -> String {
    "Other".to_string()
}

fn default_workspace_kind() -> String {
    "normal".to_string()
}

fn default_available() -> bool {
    true
}

fn default_format_version() -> u32 {
    WORKSPACE_PERSISTENCE_FORMAT_VERSION
}

fn default_product_id() -> String {
    WORKSPACE_PERSISTENCE_PRODUCT_ID.to_string()
}

/// Wire-compatible `ExplorerNodeDto` matching `tauri-commands.ts` and `commands.rs`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExplorerNodeDto {
    pub path: String,
    pub name: String,
    pub is_directory: bool,
    pub size: Option<u64>,
    pub extension: Option<String>,
    pub last_modified: Option<u64>,
}

/// Bidirectional persistence catalog matching Tauri Flint's `WorkspacePersistenceData`
/// (canonical snake_case on write, with camelCase aliases for legacy daemon catalogs).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct WorkspaceCatalog {
    #[serde(default = "default_format_version")]
    format_version: u32,
    #[serde(default = "default_product_id")]
    product_id: String,
    #[serde(default)]
    workspaces: HashMap<String, WorkspaceInfoDto>,
    #[serde(default, alias = "openedIds")]
    opened_workspace_ids: Vec<String>,
    #[serde(default, alias = "activeId")]
    current_workspace_id: Option<String>,
    #[serde(default, alias = "recentIds")]
    recent_workspaces: Vec<String>,
    #[serde(default)]
    recent_assistant_workspaces: Vec<String>,
    #[serde(default)]
    primary_assistant_key: Option<Value>,
    #[serde(default)]
    assistant_name_sequence: u64,
    #[serde(default)]
    saved_at: String,
    #[serde(flatten)]
    extra: Map<String, Value>,
}

impl Default for WorkspaceCatalog {
    fn default() -> Self {
        Self {
            format_version: WORKSPACE_PERSISTENCE_FORMAT_VERSION,
            product_id: WORKSPACE_PERSISTENCE_PRODUCT_ID.to_string(),
            workspaces: HashMap::new(),
            opened_workspace_ids: Vec::new(),
            current_workspace_id: None,
            recent_workspaces: Vec::new(),
            recent_assistant_workspaces: Vec::new(),
            primary_assistant_key: None,
            assistant_name_sequence: 0,
            saved_at: current_iso8601_utc(),
            extra: Map::new(),
        }
    }
}

fn current_iso8601_utc() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_secs_iso8601(secs)
}

/// Converts Unix epoch seconds to RFC-3339 / ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SSZ`)
/// using Howard Hinnant's civil-from-days algorithm (zero external crate deps).
fn format_unix_secs_iso8601(total_secs: u64) -> String {
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let z = (total_secs / 86_400) as i64 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let day = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let month = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + if month <= 2 { 1 } else { 0 };

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

fn detect_workspace_type(dir: &Path) -> String {
    if dir.join("Cargo.toml").is_file() {
        "RustProject".to_string()
    } else if dir.join("package.json").is_file() {
        "NodeProject".to_string()
    } else if dir.join("pyproject.toml").is_file()
        || dir.join("requirements.txt").is_file()
        || dir.join("setup.py").is_file()
    {
        "PythonProject".to_string()
    } else if dir.join("pom.xml").is_file()
        || dir.join("build.gradle").is_file()
        || dir.join("build.gradle.kts").is_file()
    {
        "JavaProject".to_string()
    } else if dir.join("CMakeLists.txt").is_file() {
        "CppProject".to_string()
    } else {
        "Other".to_string()
    }
}

fn is_valid_tauri_workspace_type(value: &str) -> bool {
    matches!(
        value,
        "RustProject"
            | "NodeProject"
            | "PythonProject"
            | "JavaProject"
            | "CppProject"
            | "WebProject"
            | "MobileProject"
            | "Other"
    )
}

fn is_valid_tauri_workspace_status(value: &str) -> bool {
    matches!(
        value,
        "Active" | "Inactive" | "Loading" | "Error" | "Archived"
    )
}

fn is_valid_tauri_workspace_kind(value: &str) -> bool {
    matches!(value, "normal" | "assistant" | "remote")
}

/// Strips Windows extended-length verbatim path prefix (`\\?\`) so serialized paths
/// remain compatible with standard Node/Electron and web-ui path handling.
fn strip_windows_verbatim_prefix(path: PathBuf) -> String {
    let raw = path.to_string_lossy().into_owned();
    #[cfg(target_os = "windows")]
    {
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    raw
}

fn canonicalize_display_path(path: &Path) -> String {
    match fs::canonicalize(path) {
        Ok(canonical) => strip_windows_verbatim_prefix(canonical),
        Err(_) => path.to_string_lossy().into_owned(),
    }
}

/// Local catalog roots are canonicalized on registration. Path equality also folds
/// redundant separators and internal "." components without touching an offline mount.
fn path_comparison_key(path: &str) -> PathBuf {
    #[cfg(windows)]
    {
        let path = strip_windows_verbatim_prefix(PathBuf::from(path.replace('/', "\\")));
        PathBuf::from(path.to_ascii_lowercase())
    }
    #[cfg(not(windows))]
    {
        PathBuf::from(path)
    }
}

fn matches_primary_assistant_key(key: &Value, ws: &WorkspaceInfoDto) -> bool {
    if ws.workspace_kind != "assistant" {
        return false;
    }
    match key.get("kind").and_then(Value::as_str) {
        Some("built_in") => ws.assistant_id.is_none(),
        Some("named") => {
            let expected = key
                .get("assistant_id")
                .or_else(|| key.get("assistantId"))
                .and_then(Value::as_str);
            matches!((expected, ws.assistant_id.as_deref()), (Some(a), Some(b)) if a == b)
        }
        _ => false,
    }
}

/// Enforces all Tauri `validate_workspace_persistence_data` invariants without
/// dropping unknown/preserved metadata fields.
fn normalize_catalog_for_persistence(catalog: &mut WorkspaceCatalog) {
    let now = current_iso8601_utc();

    if catalog.format_version == 0 {
        catalog.format_version = WORKSPACE_PERSISTENCE_FORMAT_VERSION;
    }
    if catalog.product_id.trim().is_empty() {
        catalog.product_id = WORKSPACE_PERSISTENCE_PRODUCT_ID.to_string();
    }

    catalog.workspaces.retain(|k, _| !k.trim().is_empty());

    // Deduplicate opened_workspace_ids and ensure every ID exists in `workspaces`.
    let mut opened_seen = HashSet::new();
    let mut opened_clean = Vec::with_capacity(catalog.opened_workspace_ids.len());
    for id in catalog.opened_workspace_ids.drain(..) {
        if catalog.workspaces.contains_key(&id) && opened_seen.insert(id.clone()) {
            opened_clean.push(id);
        }
    }
    catalog.opened_workspace_ids = opened_clean;

    // Ensure `current_workspace_id` references a known workspace and is present in `opened_workspace_ids`.
    match catalog.current_workspace_id.clone() {
        Some(ref current_id) if catalog.workspaces.contains_key(current_id) => {
            if !opened_seen.contains(current_id) {
                opened_seen.insert(current_id.clone());
                catalog.opened_workspace_ids.push(current_id.clone());
            }
        }
        Some(_) => {
            catalog.current_workspace_id = catalog.opened_workspace_ids.first().cloned();
        }
        None => {}
    }

    // Normalize workspace records so Tauri's strict deserialization always succeeds.
    for (storage_id, ws) in &mut catalog.workspaces {
        ws.id = storage_id.clone();
        // Preserve the old remote type's routing information before converting
        // it to a Tauri-compatible project type.
        if ws.workspace_type == "remoteProject" && ws.workspace_kind != "assistant" {
            ws.workspace_kind = "remote".to_string();
        }
        if !is_valid_tauri_workspace_type(&ws.workspace_type) {
            ws.workspace_type = "Other".to_string();
        }
        if !is_valid_tauri_workspace_kind(&ws.workspace_kind) {
            ws.workspace_kind = "normal".to_string();
        }
        if !ws
            .status
            .as_deref()
            .is_some_and(is_valid_tauri_workspace_status)
        {
            ws.status = Some(
                if opened_seen.contains(storage_id) {
                    "Active"
                } else {
                    "Inactive"
                }
                .to_string(),
            );
        }
        if !matches!(ws.metadata, Some(Value::Object(_))) {
            ws.metadata = Some(Value::Object(Map::new()));
        }
        if ws.opened_at.trim().is_empty() {
            ws.opened_at = now.clone();
        }
        if ws.last_accessed.trim().is_empty() {
            ws.last_accessed = now.clone();
        }
    }

    // Strictly partition recent history:
    // - `recent_workspaces`: non-assistant workspaces only
    // - `recent_assistant_workspaces`: assistant workspaces only
    let mut normal_recent = Vec::new();
    let mut normal_seen = HashSet::new();
    let mut assistant_recent = Vec::new();
    let mut assistant_seen = HashSet::new();

    for id in catalog.recent_assistant_workspaces.drain(..) {
        let Some(ws) = catalog.workspaces.get(&id) else {
            continue;
        };
        if ws.workspace_kind == "assistant" {
            if assistant_seen.insert(id.clone()) {
                assistant_recent.push(id);
            }
        } else if normal_seen.insert(id.clone()) {
            normal_recent.push(id);
        }
    }

    for id in catalog.recent_workspaces.drain(..) {
        let Some(ws) = catalog.workspaces.get(&id) else {
            continue;
        };
        if ws.workspace_kind == "assistant" {
            if assistant_seen.insert(id.clone()) {
                assistant_recent.push(id);
            }
        } else if normal_seen.insert(id.clone()) {
            normal_recent.push(id);
        }
    }

    catalog.recent_workspaces = normal_recent;
    catalog.recent_assistant_workspaces = assistant_recent;

    if catalog.saved_at.trim().is_empty() {
        catalog.saved_at = now;
    }
}

fn record_recent(catalog: &mut WorkspaceCatalog, workspace_id: &str) {
    let is_assistant = catalog
        .workspaces
        .get(workspace_id)
        .map(|ws| ws.workspace_kind == "assistant")
        .unwrap_or(false);
    if is_assistant {
        catalog.recent_workspaces.retain(|id| id != workspace_id);
        catalog
            .recent_assistant_workspaces
            .retain(|id| id != workspace_id);
        catalog
            .recent_assistant_workspaces
            .insert(0, workspace_id.to_string());
    } else {
        catalog
            .recent_assistant_workspaces
            .retain(|id| id != workspace_id);
        catalog.recent_workspaces.retain(|id| id != workspace_id);
        catalog.recent_workspaces.insert(0, workspace_id.to_string());
    }
}

fn load_catalog(path: &Path) -> Result<WorkspaceCatalog, String> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) => {
            // A dangling symlink also reads as NotFound, but is not ours to replace.
            if err.kind() == ErrorKind::NotFound
                && matches!(fs::symlink_metadata(path), Err(e) if e.kind() == ErrorKind::NotFound)
            {
                return Ok(WorkspaceCatalog::default());
            }
            return Err(format!("Failed to read workspace catalog '{}': {err}", path.display()));
        }
    };
    let mut catalog = serde_json::from_str(&content)
        .map_err(|err| format!("Failed to parse workspace catalog '{}': {err}", path.display()))?;
    normalize_catalog_for_persistence(&mut catalog);
    Ok(catalog)
}

fn save_catalog(path: &Path, catalog: &mut WorkspaceCatalog) -> Result<(), String> {
    normalize_catalog_for_persistence(catalog);
    catalog.saved_at = current_iso8601_utc();
    let value = serde_json::to_value(&*catalog)
        .map_err(|err| format!("Failed to serialize workspace catalog: {err}"))?;
    atomic_write_json(path, &value)
}

fn project_availability(
    info: &WorkspaceInfoDto,
    local_is_dir: impl FnOnce(&str) -> bool,
) -> WorkspaceInfoDto {
    let mut projected = info.clone();
    projected.is_available = info.has_remote_identity() || local_is_dir(&info.root_path);
    projected
}

fn refresh_availability(info: &WorkspaceInfoDto) -> WorkspaceInfoDto {
    project_availability(info, |root| Path::new(root).is_dir())
}

/// One observation per normalized local root for this invocation only. In
/// particular, an offline result must not stick once a drive is reconnected.
fn cached_directory_probe(mut probe: impl FnMut(&Path) -> bool) -> impl FnMut(&str) -> bool {
    let mut by_path = HashMap::new();
    move |root| {
        *by_path
            .entry(path_comparison_key(root))
            .or_insert_with(|| probe(Path::new(root)))
    }
}

impl WorkspaceCatalog {
    fn opened(
        &self,
        project: impl FnMut(&WorkspaceInfoDto) -> WorkspaceInfoDto,
    ) -> Vec<WorkspaceInfoDto> {
        self
            .opened_workspace_ids
            .iter()
            .filter_map(|id| self.workspaces.get(id))
            .map(project)
            .collect()
    }

    fn recent(
        &self,
        project: impl FnMut(&WorkspaceInfoDto) -> WorkspaceInfoDto,
    ) -> Vec<WorkspaceInfoDto> {
        self
            .recent_workspaces
            .iter()
            .filter_map(|id| self.workspaces.get(id))
            .filter(|ws| ws.workspace_kind != "assistant")
            .map(project)
            .collect()
    }

    fn active(
        &self,
        project: impl FnMut(&WorkspaceInfoDto) -> WorkspaceInfoDto,
    ) -> Option<WorkspaceInfoDto> {
        self
            .current_workspace_id
            .as_deref()
            .and_then(|id| self.workspaces.get(id))
            .map(project)
    }

    fn assistant_workspaces(
        &self,
        project: impl FnMut(&WorkspaceInfoDto) -> WorkspaceInfoDto,
    ) -> Vec<WorkspaceInfoDto> {
        let recent_rank: HashMap<&str, usize> = self
            .recent_assistant_workspaces
            .iter()
            .enumerate()
            .map(|(idx, id)| (id.as_str(), idx))
            .collect();

        let mut assistants: Vec<WorkspaceInfoDto> = self
            .workspaces
            .values()
            .filter(|ws| ws.workspace_kind == "assistant")
            .map(project)
            .collect();
        assistants.sort_by(|a, b| {
            let rank_a = recent_rank.get(a.id.as_str()).copied();
            let rank_b = recent_rank.get(b.id.as_str()).copied();
            match (rank_a, rank_b) {
                (Some(ra), Some(rb)) => ra.cmp(&rb),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => b
                    .last_accessed
                    .cmp(&a.last_accessed)
                    .then_with(|| a.opened_at.cmp(&b.opened_at))
                    .then_with(|| a.id.cmp(&b.id)),
            }
        });
        assistants
    }

    fn startup_state(&self, mut local_is_dir: impl FnMut(&str) -> bool) -> Value {
        let mut project = |ws: &WorkspaceInfoDto| project_availability(ws, &mut local_is_dir);
        let current_workspace = self.active(&mut project);
        let recent_workspaces = self.recent(&mut project);
        let opened_workspaces = self.opened(&mut project);
        let assistant_workspaces = self.assistant_workspaces(project);
        let primary_assistant_workspace_id = self.primary_assistant_key
            .as_ref()
            .and_then(|key| {
                assistant_workspaces
                    .iter()
                    .find(|ws| matches_primary_assistant_key(key, ws))
                    .map(|ws| ws.id.clone())
            })
            .or_else(|| assistant_workspaces.first().map(|w| w.id.clone()));

        serde_json::json!({
            "cleanupRemovedCount": 0,
            "currentWorkspace": current_workspace,
            "recentWorkspaces": recent_workspaces,
            "openedWorkspaces": opened_workspaces,
            "assistantWorkspaces": assistant_workspaces,
            "primaryAssistantWorkspaceId": primary_assistant_workspace_id,
            "legacyRemoteWorkspace": Value::Null,
        })
    }
}

fn discover_assistant_workspaces(
    dir: &Path,
    mut local_is_dir: impl FnMut(&str) -> bool,
) -> Result<Vec<WorkspaceInfoDto>, String> {
    let read_error = |err| format!("Failed to list assistant workspaces '{}': {err}", dir.display());
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(read_error(err)),
    };
    let mut discovered = Vec::new();
    for entry in entries {
        let path = entry.map_err(read_error)?.path();
        let Some(dir_name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let (assistant_id, name) = if dir_name == "workspace" {
            (None, "Assistant".to_string())
        } else if let Some(suffix) = dir_name.strip_prefix("workspace-").filter(|s| !s.trim().is_empty()) {
            (Some(suffix.to_string()), format!("Assistant {suffix}"))
        } else {
            continue;
        };

        // Use the same canonical path for the stable ID, display path and probe key.
        let canonical = dunce::canonicalize(&path).unwrap_or(path);
        let normalized = canonical.to_string_lossy().replace('\\', "/");
        let root_path = strip_windows_verbatim_prefix(canonical);
        if !local_is_dir(&root_path) {
            continue;
        }
        let (file_exists, disk_identity) = match load_identity_from_workspace_root_sync(Path::new(&root_path)) {
            Ok(loaded) => loaded,
            Err(err) => {
                log::warn!(
                    "Ignoring unreadable IDENTITY.md during assistant discovery: path='{}' error={err}",
                    root_path
                );
                (false, None)
            }
        };
        let now = current_iso8601_utc();
        let mut ws = WorkspaceInfoDto {
            id: local_workspace_stable_storage_id(&normalized),
            name,
            root_path,
            workspace_kind: "assistant".to_string(),
            assistant_id,
            status: Some("Inactive".to_string()),
            opened_at: now.clone(),
            last_accessed: now,
            tags: vec!["assistant".to_string()],
            ..WorkspaceInfoDto::default()
        };
        apply_disk_identity_to_workspace(&mut ws, file_exists, disk_identity);
        discovered.push(ws);
    }
    Ok(discovered)
}

type CatalogSnapshot = Result<Arc<WorkspaceCatalog>, String>;

/// Stage against the actual file, not an empty fallback or a stale startup copy.
/// Holding the writer lock until publication serializes the daemon's mutations.
struct CatalogUpdate<'a> {
    path: &'a Path,
    cache: MutexGuard<'a, CatalogSnapshot>,
    next: WorkspaceCatalog,
}

impl CatalogUpdate<'_> {
    fn publish(mut self) -> Arc<WorkspaceCatalog> {
        let snapshot = Arc::new(self.next);
        *self.cache = Ok(Arc::clone(&snapshot));
        snapshot
    }

    async fn commit(mut self) -> Result<Arc<WorkspaceCatalog>, String> {
        let path = self.path.to_path_buf();
        let mut next = std::mem::take(&mut self.next);
        next = tokio::task::spawn_blocking(move || {
            save_catalog(&path, &mut next)?;
            Ok::<_, String>(next)
        })
        .await
        .map_err(|err| format!("Workspace catalog save task failed: {err}"))??;
        self.next = next;
        Ok(self.publish())
    }
}

/// Thread-safe, disk-persisted local workspace catalog store.
pub struct WorkspaceStore {
    user_root: PathBuf,
    catalog_path: PathBuf,
    personal_assistant_root: PathBuf,
    catalog: Mutex<CatalogSnapshot>,
}

impl WorkspaceStore {
    /// Creates a hermetic store rooted at an explicit `catalog_path` (deriving
    /// `personal_assistant_root` as `<catalog_path.parent()>/personal_assistant`).
    pub fn new(catalog_path: PathBuf) -> Self {
        let parent = catalog_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .unwrap_or_else(resolve_flint_data_dir);
        let personal_assistant_root = parent.join("personal_assistant");
        let user_root = if parent.file_name().and_then(|n| n.to_str()) == Some("data") {
            parent
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .map(Path::to_path_buf)
                .unwrap_or_else(|| parent.clone())
        } else {
            parent
        };
        let initial = load_catalog(&catalog_path).map(Arc::new);
        Self {
            user_root,
            catalog_path,
            personal_assistant_root,
            catalog: Mutex::new(initial),
        }
    }

    /// Creates a store backed by authoritative Tauri-compatible `FlintStorageRoots`.
    pub fn with_roots(roots: FlintStorageRoots) -> Self {
        let catalog_path = roots.workspace_data_file();
        let personal_assistant_root = roots.personal_assistant_dir();
        let user_root = roots.user_root;
        let initial = load_catalog(&catalog_path).map(Arc::new);
        Self {
            user_root,
            catalog_path,
            personal_assistant_root,
            catalog: Mutex::new(initial),
        }
    }

    pub fn from_env() -> Self {
        Self::with_roots(FlintStorageRoots::from_env())
    }

    pub fn catalog_path(&self) -> &Path {
        &self.catalog_path
    }

    pub fn personal_assistant_root(&self) -> &Path {
        &self.personal_assistant_root
    }

    pub fn storage_roots_user_root(&self) -> PathBuf {
        self.user_root.clone()
    }

    async fn catalog_snapshot(&self) -> CatalogSnapshot {
        let mut cache = self.catalog.lock().await;
        if cache.is_err() {
            // A repaired catalog can be read again without restarting the daemon.
            let path = self.catalog_path.clone();
            *cache = tokio::task::spawn_blocking(move || load_catalog(&path))
                .await
                .map_err(|err| format!("Workspace catalog load task failed: {err}"))
                .and_then(|res| res)
                .map(Arc::new);
        }
        cache.clone().inspect_err(|err| log::warn!("{err}"))
    }

    async fn begin_catalog_update(&self) -> Result<CatalogUpdate<'_>, String> {
        let mut cache = self.catalog.lock().await;
        let path = self.catalog_path.clone();
        let next = tokio::task::spawn_blocking(move || load_catalog(&path))
            .await
            .map_err(|err| format!("Workspace catalog load task failed: {err}"))
            .and_then(|res| res)
            .map_err(|err| {
                *cache = Err(err.clone());
                err
            })?;
        Ok(CatalogUpdate {
            path: &self.catalog_path,
            cache,
            next,
        })
    }

    /// Include closed/non-recent owners. An unreadable catalog is not an empty
    /// one: do not checkpoint a periodic sweep against an incomplete view.
    pub(crate) async fn local_memory_workspaces(&self) -> Result<Vec<WorkspaceInfoDto>, String> {
        Ok(self
            .catalog_snapshot()
            .await?
            .workspaces
            .values()
            .filter(|ws| !ws.has_remote_identity())
            .cloned()
            .collect())
    }

    /// Both the workspace storage id and the persona id designate a catalog
    /// record, not a directory name. Prefer an exact id over display aliases.
    pub(crate) async fn find_assistant_workspace(
        &self,
        selector: &str,
    ) -> Option<WorkspaceInfoDto> {
        let selector = selector.trim();
        if selector.is_empty() {
            return None;
        }
        let catalog = self.catalog_snapshot().await.ok()?;
        let found = if let Some(ws) = catalog
            .workspaces
            .get(selector)
            .filter(|ws| ws.workspace_kind == "assistant" && !ws.has_remote_identity())
        {
            ws.clone()
        } else {
            let mut rows = catalog.assistant_workspaces(Clone::clone);
            rows.retain(|ws| !ws.has_remote_identity());
            rows.iter()
                .find(|ws| ws.assistant_id.as_deref() == Some(selector))
                .or_else(|| {
                    rows.iter()
                        .find(|ws| ws.name.trim().eq_ignore_ascii_case(selector))
                })
                .or_else(|| {
                    rows.iter()
                        .find(|ws| selector == "assistant-default" && ws.assistant_id.is_none())
                })?
                .clone()
        };
        tokio::task::spawn_blocking(move || refresh_availability(&found))
            .await
            .ok()
    }

    pub async fn get_opened(&self) -> Vec<WorkspaceInfoDto> {
        let Ok(catalog) = self.catalog_snapshot().await else {
            return Vec::new();
        };
        tokio::task::spawn_blocking(move || {
            let mut probe = cached_directory_probe(Path::is_dir);
            catalog.opened(|ws| project_availability(ws, &mut probe))
        })
        .await
        .unwrap_or_default()
    }

    pub async fn get_recent(&self) -> Vec<WorkspaceInfoDto> {
        let Ok(catalog) = self.catalog_snapshot().await else {
            return Vec::new();
        };
        tokio::task::spawn_blocking(move || {
            let mut probe = cached_directory_probe(Path::is_dir);
            catalog.recent(|ws| project_availability(ws, &mut probe))
        })
        .await
        .unwrap_or_default()
    }

    pub async fn get_active(&self) -> Option<WorkspaceInfoDto> {
        let Ok(catalog) = self.catalog_snapshot().await else {
            return None;
        };
        tokio::task::spawn_blocking(move || catalog.active(refresh_availability))
            .await
            .ok()
            .flatten()
    }

    async fn project_list_blocking<F, T>(catalog: Arc<WorkspaceCatalog>, f: F) -> Result<T, String>
    where
        F: FnOnce(&WorkspaceCatalog) -> T + Send + 'static,
        T: Send + 'static,
    {
        tokio::task::spawn_blocking(move || f(&catalog))
            .await
            .map_err(|err| format!("Workspace availability probe task failed: {err}"))
    }

    pub async fn get_workspace_root(&self, workspace_id: &str) -> Option<PathBuf> {
        let guard = self.catalog_snapshot().await.ok()?;
        guard
            .workspaces
            .get(workspace_id)
            .map(|ws| PathBuf::from(&ws.root_path))
    }

    /// Looks up any workspace by ID across opened, recent, and the full persisted
    /// `catalog.workspaces` map (including closed/non-recent remote and worktree workspaces).
    pub async fn find_workspace_any(&self, workspace_id: &str) -> Option<WorkspaceInfoDto> {
        let trimmed = workspace_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        let guard = self.catalog_snapshot().await.ok()?;
        let ws = guard.workspaces.get(trimmed)?.clone();
        tokio::task::spawn_blocking(move || refresh_availability(&ws))
            .await
            .ok()
    }

    /// Looks up any workspace in the full catalog by normalized root path.
    pub async fn find_workspace_by_path(&self, raw_path: &str) -> Option<WorkspaceInfoDto> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return None;
        }
        let key = path_comparison_key(trimmed);
        let guard = self.catalog_snapshot().await.ok()?;
        let ws = guard
            .workspaces
            .values()
            .find(|ws| path_comparison_key(&ws.root_path) == key)?
            .clone();
        tokio::task::spawn_blocking(move || refresh_availability(&ws))
            .await
            .ok()
    }

    /// Resolves the project workspace record that owns session storage for `workspace_id`.
    ///
    /// For non-main local Git worktrees (`worktree.isMain == false`), follows
    /// `worktree.mainWorkspaceId` (or falls back to `worktree.mainRepoPath`) so sessions
    /// share the main repository's `<24-hex>` storage directory, matching Tauri's
    /// `SessionStorePort::resolve_workspace_storage` and `WorkspaceInfo::project_workspace_id`.
    pub async fn resolve_project_storage_info(
        &self,
        workspace_id: &str,
    ) -> Option<WorkspaceInfoDto> {
        let trimmed = workspace_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        let guard = self.catalog_snapshot().await.ok()?;
        let ws = guard.workspaces.get(trimmed)?.clone();
        let candidate = if !ws.workspace_kind.eq_ignore_ascii_case("remote") {
            if let Some(worktree) = ws.worktree.as_ref().and_then(Value::as_object) {
                let is_main = worktree
                    .get("isMain")
                    .or_else(|| worktree.get("is_main"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                if !is_main {
                    let main_id = worktree
                        .get("mainWorkspaceId")
                        .or_else(|| worktree.get("main_workspace_id"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|id| !id.is_empty());
                    if let Some(main_id) = main_id {
                        if let Some(main_ws) = guard.workspaces.get(main_id) {
                            let main_ws = main_ws.clone();
                            return tokio::task::spawn_blocking(move || {
                                refresh_availability(&main_ws)
                            })
                            .await
                            .ok();
                        }
                    }

                    let main_repo_path = worktree
                        .get("mainRepoPath")
                        .or_else(|| worktree.get("main_repo_path"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|p| !p.is_empty());
                    if let Some(main_path) = main_repo_path {
                        let main_key = path_comparison_key(main_path);
                        if let Some(main_ws) = guard
                            .workspaces
                            .values()
                            .find(|candidate| path_comparison_key(&candidate.root_path) == main_key)
                        {
                            let main_ws = main_ws.clone();
                            return tokio::task::spawn_blocking(move || {
                                refresh_availability(&main_ws)
                            })
                            .await
                            .ok();
                        }

                        // Synthesize a project storage projection anchored at `mainRepoPath`
                        // when the main repository is not yet present in `catalog.workspaces`.
                        let mut projected = ws.clone();
                        projected.root_path = main_path.to_string();
                        let explicit_main_id = main_id.map(str::to_string);
                        let main_path_owned = main_path.to_string();
                        return tokio::task::spawn_blocking(move || {
                            projected.id = explicit_main_id.unwrap_or_else(|| {
                                local_workspace_stable_storage_id(&canonical_workspace_root_norm(
                                    Path::new(&main_path_owned),
                                ))
                            });
                            refresh_availability(&projected)
                        })
                        .await
                        .ok();
                    }
                }
            }
            ws
        } else {
            ws
        };
        tokio::task::spawn_blocking(move || refresh_availability(&candidate))
            .await
            .ok()
    }

    pub async fn open_by_id(&self, workspace_id: &str) -> Result<WorkspaceInfoDto, String> {
        let mut update = self.begin_catalog_update().await?;
        let catalog = &mut update.next;
        let now = current_iso8601_utc();
        let check_dir = {
            let entry = catalog
                .workspaces
                .get(workspace_id)
                .ok_or_else(|| format!("Workspace not found: '{workspace_id}'"))?;
            (!entry.has_remote_identity()).then(|| entry.root_path.clone())
        };
        if let Some(root_path) = check_dir {
            let check_path = PathBuf::from(&root_path);
            let is_dir = tokio::task::spawn_blocking(move || check_path.is_dir())
                .await
                .map_err(|err| format!("Workspace path check task failed: {err}"))?;
            if !is_dir {
                return Err(format!(
                    "Workspace path does not exist or is not a directory: '{root_path}'"
                ));
            }
        }
        let updated = {
            let entry = catalog
                .workspaces
                .get_mut(workspace_id)
                .ok_or_else(|| format!("Workspace not found: '{workspace_id}'"))?;
            entry.last_accessed = now;
            entry.is_available = true;
            entry.status = Some("Active".to_string());
            entry.clone()
        };

        if !catalog
            .opened_workspace_ids
            .iter()
            .any(|id| id == workspace_id)
        {
            catalog.opened_workspace_ids.push(workspace_id.to_string());
        }
        record_recent(catalog, workspace_id);
        catalog.current_workspace_id = Some(workspace_id.to_string());

        update.commit().await?;
        Ok(updated)
    }

    pub async fn open_path(&self, raw_path: &str) -> Result<WorkspaceInfoDto, String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err("Workspace path must not be empty".to_string());
        }

        let trimmed_owned = trimmed.to_string();
        let (normalized_root, key, stable_id, default_name, workspace_type) =
            tokio::task::spawn_blocking(move || {
                let input_path = Path::new(&trimmed_owned);
                if !input_path.exists() {
                    return Err(format!("Workspace path does not exist: '{trimmed_owned}'"));
                }
                if !input_path.is_dir() {
                    return Err(format!(
                        "Workspace path is not a directory: '{trimmed_owned}'"
                    ));
                }
                let normalized_root = canonicalize_display_path(input_path);
                let key = path_comparison_key(&normalized_root);
                let stable_id =
                    local_workspace_stable_storage_id(&canonical_workspace_root_norm(input_path));
                let default_name = Path::new(&normalized_root)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|n| !n.is_empty())
                    .unwrap_or(&normalized_root)
                    .to_string();
                let workspace_type = detect_workspace_type(input_path);
                Ok((
                    normalized_root,
                    key,
                    stable_id,
                    default_name,
                    workspace_type,
                ))
            })
            .await
            .map_err(|err| format!("Workspace path inspection task failed: {err}"))??;
        let mut update = self.begin_catalog_update().await?;
        let catalog = &mut update.next;
        let now = current_iso8601_utc();

        let existing_id = if catalog.workspaces.contains_key(&stable_id) {
            Some(stable_id.clone())
        } else {
            catalog
                .workspaces
                .values()
                .find(|ws| path_comparison_key(&ws.root_path) == key)
                .map(|ws| ws.id.clone())
        };

        let (id, info) = if let Some(id) = existing_id {
            let entry = catalog
                .workspaces
                .get_mut(&id)
                .ok_or_else(|| format!("Workspace not found: '{id}'"))?;
            entry.root_path = normalized_root;
            if entry.name.trim().is_empty() {
                entry.name = default_name;
            }
            entry.last_accessed = now;
            entry.is_available = true;
            entry.status = Some("Active".to_string());
            (id, entry.clone())
        } else {
            let id = stable_id;
            let info = WorkspaceInfoDto {
                id: id.clone(),
                name: default_name,
                root_path: normalized_root,
                workspace_type,
                workspace_kind: "normal".to_string(),
                is_available: true,
                assistant_id: None,
                status: Some("Active".to_string()),
                harness_type: None,
                harness_profile_dir: None,
                harness_model_id: None,
                languages: Vec::new(),
                opened_at: now.clone(),
                last_accessed: now,
                description: None,
                tags: Vec::new(),
                statistics: None,
                identity: None,
                worktree: None,
                related_paths: Vec::new(),
                metadata: Some(Value::Object(Map::new())),
                extra: Map::new(),
            };
            catalog.workspaces.insert(id.clone(), info.clone());
            (id, info)
        };

        if !catalog.opened_workspace_ids.iter().any(|opened| opened == &id) {
            catalog.opened_workspace_ids.push(id.clone());
        }
        record_recent(catalog, &id);
        catalog.current_workspace_id = Some(id);

        update.commit().await?;
        Ok(info)
    }

    pub async fn set_active(&self, workspace_id: &str) -> Result<WorkspaceInfoDto, String> {
        let mut update = self.begin_catalog_update().await?;
        let catalog = &mut update.next;
        if !catalog
            .opened_workspace_ids
            .iter()
            .any(|id| id == workspace_id)
        {
            return Err(format!("Workspace is not opened: '{workspace_id}'"));
        }
        let now = current_iso8601_utc();
        let updated = {
            let entry = catalog
                .workspaces
                .get_mut(workspace_id)
                .ok_or_else(|| format!("Workspace not found: '{workspace_id}'"))?;
            entry.last_accessed = now;
            entry.status = Some("Active".to_string());
            entry.clone()
        };
        catalog.current_workspace_id = Some(workspace_id.to_string());
        record_recent(catalog, workspace_id);
        update.commit().await?;
        let updated = tokio::task::spawn_blocking(move || refresh_availability(&updated))
            .await
            .map_err(|err| format!("Workspace availability probe task failed: {err}"))?;
        Ok(updated)
    }

    pub async fn close(&self, workspace_id: Option<&str>) -> Result<(), String> {
        let mut update = self.begin_catalog_update().await?;
        let catalog = &mut update.next;
        let target_id = match workspace_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => id.to_string(),
            None => match catalog.current_workspace_id.clone() {
                Some(active) => active,
                None => {
                    update.publish();
                    return Ok(());
                }
            },
        };

        catalog.opened_workspace_ids.retain(|id| id != &target_id);
        if let Some(entry) = catalog.workspaces.get_mut(&target_id) {
            if entry.status.as_deref() == Some("Active") {
                entry.status = Some("Inactive".to_string());
            }
        }
        if catalog.current_workspace_id.as_deref() == Some(target_id.as_str()) {
            catalog.current_workspace_id = catalog.opened_workspace_ids.first().cloned();
        }
        update.commit().await?;
        Ok(())
    }

    /// Compatibility entry point matching Tauri's `WorkspaceManager::cleanup_invalid_workspaces`.
    /// Unavailable local paths (offline external drives, mapped network shares,
    /// temporarily unmounted folders) are preserved so workspace IDs, recent
    /// history, and session entry points recover automatically once the path
    /// returns. Deletion only happens on explicit user removal.
    pub async fn cleanup_invalid(&self) -> Result<usize, String> {
        let snapshot = self.catalog_snapshot().await?;
        tokio::task::spawn_blocking(move || {
            let mut local_is_dir = cached_directory_probe(Path::is_dir);
            for ws in snapshot.workspaces.values() {
                if !ws.has_remote_identity() && !local_is_dir(&ws.root_path) {
                    log::warn!(
                        "Workspace is unavailable; preserving its record: workspace_id={}", ws.id
                    );
                }
            }
            0
        })
        .await
        .map_err(|err| format!("Workspace cleanup task failed: {err}"))
    }

    pub async fn get_assistant_workspaces(&self) -> Vec<WorkspaceInfoDto> {
        let Ok(catalog) = self.catalog_snapshot().await else {
            return Vec::new();
        };
        tokio::task::spawn_blocking(move || {
            let mut probe = cached_directory_probe(Path::is_dir);
            catalog.assistant_workspaces(|ws| project_availability(ws, &mut probe))
        })
        .await
        .unwrap_or_default()
    }

    /// Creates (and registers) a local personal-assistant workspace directory
    /// under `<personal_assistant_root>/workspace-<short-id>`.
    pub async fn create_assistant_workspace(
        &self,
        name: Option<&str>,
        description: Option<&str>,
        system_prompt: Option<&str>,
    ) -> Result<WorkspaceInfoDto, String> {
        let mut update = self.begin_catalog_update().await?;
        let catalog = &mut update.next;
        let assistant_id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
        let ws_dir = self
            .personal_assistant_root
            .join(format!("workspace-{assistant_id}"));
        let prompt_owned = system_prompt
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let (normalized_root, ws_id) = tokio::task::spawn_blocking(move || {
            fs::create_dir_all(&ws_dir).map_err(|err| {
                format!(
                    "Failed to create assistant workspace directory '{}': {err}",
                    ws_dir.display()
                )
            })?;
            if let Some(prompt) = prompt_owned {
                let soul_path = ws_dir.join("SOUL.md");
                if !soul_path.exists() {
                    let _ = fs::write(&soul_path, prompt);
                }
            }
            let normalized_root = canonicalize_display_path(&ws_dir);
            let ws_id = local_workspace_stable_storage_id(&canonical_workspace_root_norm(&ws_dir));
            Ok::<_, String>((normalized_root, ws_id))
        })
        .await
        .map_err(|err| format!("Assistant workspace directory creation task failed: {err}"))??;

        let display_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Assistant")
            .to_string();
        let now = current_iso8601_utc();
        let info = WorkspaceInfoDto {
            id: ws_id.clone(),
            name: display_name,
            root_path: normalized_root,
            workspace_type: "Other".to_string(),
            workspace_kind: "assistant".to_string(),
            is_available: true,
            assistant_id: Some(assistant_id),
            status: Some("Active".to_string()),
            harness_type: None,
            harness_profile_dir: None,
            harness_model_id: None,
            languages: Vec::new(),
            opened_at: now.clone(),
            last_accessed: now,
            description: description
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            tags: vec!["assistant".to_string()],
            statistics: None,
            identity: None,
            worktree: None,
            related_paths: Vec::new(),
            metadata: Some(Value::Object(Map::new())),
            extra: Map::new(),
        };

        catalog.workspaces.insert(ws_id.clone(), info.clone());
        if !catalog.opened_workspace_ids.iter().any(|id| id == &ws_id) {
            catalog.opened_workspace_ids.push(ws_id.clone());
        }
        record_recent(catalog, &ws_id);
        if catalog.current_workspace_id.is_none() {
            catalog.current_workspace_id = Some(ws_id);
        }
        update.commit().await?;
        Ok(info)
    }

    /// Discover assistants and project all views from one immutable catalog and
    /// one request-local set of path observations; neither cleanup nor a view
    /// can remove records just because a mount is offline.
    pub async fn initialize_startup_state(&self) -> Result<Value, String> {
        self.initialize_startup_with_probe(Path::is_dir).await
    }

    async fn initialize_startup_with_probe(
        &self,
        probe: impl FnMut(&Path) -> bool + Send + 'static,
    ) -> Result<Value, String> {
        let dir = self.personal_assistant_root.clone();
        let existing_assistant_roots: Vec<(String, String)> = self
            .catalog_snapshot()
            .await?
            .workspaces
            .values()
            .filter(|ws| ws.workspace_kind == "assistant" && !ws.has_remote_identity())
            .map(|ws| (ws.id.clone(), ws.root_path.clone()))
            .collect();

        let (discovered, disk_identities, availability) = tokio::task::spawn_blocking(move || {
            let mut availability = cached_directory_probe(probe);
            let discovered = discover_assistant_workspaces(&dir, &mut availability)?;
            let mut disk_identities = Vec::new();
            for (ws_id, root_path) in existing_assistant_roots {
                if !availability(&root_path) {
                    continue;
                }
                match load_identity_from_workspace_root_sync(Path::new(&root_path)) {
                    Ok((file_exists, identity)) => {
                        disk_identities.push((ws_id, file_exists, identity));
                    }
                    Err(err) => {
                        log::warn!(
                            "Ignoring unreadable IDENTITY.md on startup: workspace_id={ws_id} error={err}"
                        );
                    }
                }
            }
            Ok::<_, String>((discovered, disk_identities, availability))
        })
        .await
        .map_err(|err| format!("Assistant discovery task failed: {err}"))??;

        let snapshot = {
            let mut update = self.begin_catalog_update().await?;
            let catalog = &mut update.next;
            let mut changed = false;
            if !discovered.is_empty() {
                let mut known_paths: HashSet<_> = catalog.workspaces.values()
                    .filter(|ws| !ws.has_remote_identity())
                    .map(|ws| path_comparison_key(&ws.root_path))
                    .collect();
                for ws in discovered {
                    if !catalog.workspaces.contains_key(&ws.id)
                        && known_paths.insert(path_comparison_key(&ws.root_path))
                    {
                        catalog.workspaces.insert(ws.id.clone(), ws);
                        changed = true;
                    }
                }
            }
            for (ws_id, file_exists, identity) in disk_identities {
                if let Some(entry) = catalog.workspaces.get_mut(&ws_id) {
                    if !apply_disk_identity_to_workspace(entry, file_exists, identity).is_empty() {
                        changed = true;
                    }
                }
            }
            if changed { update.commit().await? } else { update.publish() }
        };

        // Potentially slow filesystem probes run outside the catalog lock and
        // off the async executor. Only explicit discovery can write the catalog.
        tokio::task::spawn_blocking(move || snapshot.startup_state(availability))
            .await
            .map_err(|err| format!("Workspace startup projection task failed: {err}"))
    }

    /// Updates mutable metadata fields (`name`, `description`, `tags`, `relatedPaths`,
    /// and optional harness fields) on an existing workspace catalog entry and persists atomically.
    pub async fn update_workspace_info(&self, req: &Value) -> Result<WorkspaceInfoDto, String> {
        let workspace_id = req
            .get("workspaceId")
            .or_else(|| req.get("workspace_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Missing 'workspaceId' parameter".to_string())?;
        let mut update = self.begin_catalog_update().await?;
        let catalog = &mut update.next;
        let updated = {
            let entry = catalog
                .workspaces
                .get_mut(workspace_id)
                .ok_or_else(|| format!("Workspace not found: '{workspace_id}'"))?;
            if let Some(name) = req
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                entry.name = name.to_string();
            }
            if let Some(desc) = req.get("description") {
                entry.description = desc.as_str().map(str::to_string);
            }
            if let Some(tags) = req.get("tags").and_then(Value::as_array) {
                entry.tags = tags
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect();
            }
            if let Some(related) = req
                .get("relatedPaths")
                .or_else(|| req.get("related_paths"))
                .and_then(Value::as_array)
            {
                entry.related_paths = related.clone();
            }
            if let Some(harness_type) = req.get("harnessType").or_else(|| req.get("harness_type")) {
                entry.harness_type = harness_type
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
            }
            if let Some(harness_model_id) = req
                .get("harnessModelId")
                .or_else(|| req.get("harness_model_id"))
            {
                entry.harness_model_id = harness_model_id
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
            }
            if let Some(harness_profile_dir) = req
                .get("harnessProfileDir")
                .or_else(|| req.get("harness_profile_dir"))
            {
                entry.harness_profile_dir = harness_profile_dir
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
            }
            if let Some(identity) = req.get("identity") {
                entry.identity = if identity.is_null() {
                    None
                } else {
                    Some(identity.clone())
                };
            }
            entry.last_accessed = current_iso8601_utc();
            entry.clone()
        };
        update.commit().await?;
        Ok(updated)
    }

    /// Synchronizes an assistant workspace's cached `identity` (and identity-derived
    /// `name`) from its on-disk `IDENTITY.md` without modifying `opened_workspace_ids`,
    /// `current_workspace_id`, `status`, or `assistant_id`.
    pub async fn sync_identity_from_disk_by_id(
        &self,
        workspace_id: &str,
    ) -> Result<Option<(WorkspaceInfoDto, Vec<String>)>, String> {
        let trimmed = workspace_id.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let target_root = {
            let snapshot = self.catalog_snapshot().await?;
            let Some(ws) = snapshot.workspaces.get(trimmed) else {
                return Ok(None);
            };
            if ws.workspace_kind != "assistant" || ws.has_remote_identity() {
                return Ok(None);
            }
            PathBuf::from(&ws.root_path)
        };

        let ws_id_for_log = trimmed.to_string();
        let loaded = tokio::task::spawn_blocking(move || {
            load_identity_from_workspace_root_sync(&target_root)
        })
        .await
        .map_err(|err| format!("Identity refresh task failed: {err}"))?;

        let (file_exists, updated_identity) = match loaded {
            Ok(pair) => pair,
            Err(err) => {
                log::warn!(
                    "Failed to parse IDENTITY.md during refresh; preserving existing workspace record: workspace_id={ws_id_for_log} error={err}"
                );
                return Ok(None);
            }
        };

        let mut update = self.begin_catalog_update().await?;
        let catalog = &mut update.next;
        let Some(entry) = catalog.workspaces.get_mut(trimmed) else {
            update.publish();
            return Ok(None);
        };
        let changed_fields = apply_disk_identity_to_workspace(entry, file_exists, updated_identity);
        if changed_fields.is_empty() {
            update.publish();
            return Ok(None);
        }
        let updated_ws = entry.clone();
        update.commit().await?;
        let updated_ws = tokio::task::spawn_blocking(move || refresh_availability(&updated_ws))
            .await
            .map_err(|err| format!("Workspace availability probe task failed: {err}"))?;
        Ok(Some((updated_ws, changed_fields)))
    }

    /// Synchronizes the owning assistant workspace's cached identity whenever a
    /// local write targets `<assistant_root>/IDENTITY.md`.
    pub async fn sync_identity_for_file_path(
        &self,
        file_path: &Path,
    ) -> Result<Option<(WorkspaceInfoDto, Vec<String>)>, String> {
        if !is_identity_markdown_path(file_path) {
            return Ok(None);
        }
        let Some(parent) = file_path.parent() else {
            return Ok(None);
        };
        let parent_buf = parent.to_path_buf();
        let raw_parent_key = path_comparison_key(&parent.to_string_lossy());
        let parent_display = tokio::task::spawn_blocking(move || canonicalize_display_path(&parent_buf))
            .await
            .map_err(|err| format!("Workspace identity path task failed: {err}"))?;
        let parent_key = path_comparison_key(&parent_display);

        let workspace_id = {
            let snapshot = self.catalog_snapshot().await?;
            snapshot
                .workspaces
                .values()
                .find(|ws| {
                    ws.workspace_kind == "assistant"
                        && !ws.has_remote_identity()
                        && {
                            let ws_key = path_comparison_key(&ws.root_path);
                            ws_key == parent_key || ws_key == raw_parent_key
                        }
                })
                .map(|ws| ws.id.clone())
        };

        let Some(workspace_id) = workspace_id else {
            return Ok(None);
        };
        self.sync_identity_from_disk_by_id(&workspace_id).await
    }

    pub async fn delete_assistant_workspace(&self, workspace_id: &str) -> Result<(), String> {
        let mut update = self.begin_catalog_update().await?;
        let catalog = &mut update.next;
        let removed = catalog.workspaces.remove(workspace_id);
        catalog.opened_workspace_ids.retain(|id| id != workspace_id);
        catalog.recent_workspaces.retain(|id| id != workspace_id);
        catalog
            .recent_assistant_workspaces
            .retain(|id| id != workspace_id);
        if let (Some(ws), Some(key)) = (&removed, &catalog.primary_assistant_key) {
            if matches_primary_assistant_key(key, ws) {
                catalog.primary_assistant_key = None;
            }
        }
        if catalog.current_workspace_id.as_deref() == Some(workspace_id) {
            catalog.current_workspace_id = catalog.opened_workspace_ids.first().cloned();
        }
        update.commit().await?;
        Ok(())
    }
}

async fn resolve_operand_path(
    store: &WorkspaceStore,
    raw_path: &str,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
) -> Result<PathBuf, String> {
    let candidate = PathBuf::from(raw_path);
    if candidate.is_absolute() {
        return Ok(candidate);
    }
    if let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
        let snapshot = store.catalog_snapshot().await?;
        if let Some(ws) = snapshot.workspaces.get(ws_id) {
            return Ok(Path::new(&ws.root_path).join(candidate));
        }
    }
    if let Some(ws_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(PathBuf::from(ws_path).join(candidate));
    }
    Ok(candidate)
}

fn read_directory_children_sync(dir_path: &Path) -> Result<Vec<ExplorerNodeDto>, String> {
    if !dir_path.exists() {
        return Err(format!(
            "Directory does not exist: '{}'",
            dir_path.display()
        ));
    }
    if !dir_path.is_dir() {
        return Err(format!("Path is not a directory: '{}'", dir_path.display()));
    }

    let entries = fs::read_dir(dir_path)
        .map_err(|err| format!("Failed to read directory '{}': {err}", dir_path.display()))?;

    let mut nodes = Vec::new();
    for entry in entries {
        let entry = match entry {
            Ok(item) => item,
            Err(_) => continue,
        };
        let entry_path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let metadata = fs::metadata(&entry_path).ok();
        let is_directory = metadata
            .as_ref()
            .map(|m| m.is_dir())
            .unwrap_or_else(|| entry.file_type().map(|t| t.is_dir()).unwrap_or(false));
        let size = if is_directory {
            None
        } else {
            metadata.as_ref().map(|m| m.len())
        };
        let extension = if is_directory {
            None
        } else {
            entry_path
                .extension()
                .and_then(|ext| ext.to_str())
                .map(str::to_string)
        };
        let last_modified = metadata
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs());

        nodes.push(ExplorerNodeDto {
            path: strip_windows_verbatim_prefix(entry_path),
            name,
            is_directory,
            size,
            extension,
            last_modified,
        });
    }

    // Standard explorer sort: directories first, then case-insensitive alphabetical.
    nodes.sort_by(|a, b| {
        b.is_directory
            .cmp(&a.is_directory)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });

    Ok(nodes)
}

async fn handle_list_directory_children(
    store: &WorkspaceStore,
    params: &Value,
) -> Result<Vec<ExplorerNodeDto>, String> {
    let req = unwrap_request(params);
    let raw_path = req
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| "Missing 'path' parameter".to_string())?;
    let workspace_id = req.get("workspaceId").and_then(Value::as_str);
    let workspace_path = req.get("workspacePath").and_then(Value::as_str);

    let resolved = resolve_operand_path(store, raw_path, workspace_id, workspace_path).await?;
    tokio::task::spawn_blocking(move || read_directory_children_sync(&resolved))
        .await
        .map_err(|err| format!("Directory listing task failed: {err}"))?
}

pub(crate) fn emit_workspace_identity_changed(
    events: &DaemonEventBus,
    ws: &WorkspaceInfoDto,
    changed_fields: &[&str],
) {
    let default_name_number = ws
        .metadata
        .as_ref()
        .and_then(|m| {
            m.get("defaultNameNumber")
                .or_else(|| m.get("default_name_number"))
                .or_else(|| m.get("assistantNameNumber"))
                .or_else(|| m.get("assistant_name_number"))
        })
        .and_then(Value::as_u64);
    let mut payload = serde_json::json!({
        "workspaceId": ws.id,
        "workspacePath": ws.root_path,
        "name": ws.name,
        "identity": ws.identity,
        "changedFields": changed_fields,
    });
    if let (Some(num), Some(obj)) = (default_name_number, payload.as_object_mut()) {
        obj.insert("defaultNameNumber".to_string(), Value::from(num));
    }
    events.emit("workspace-identity-changed", payload);
}

/// Registers workspace & filesystem JSON-RPC commands:
/// - `get_opened_workspaces`, `get_recent_workspaces`, `get_active_workspace`,
///   `get_current_workspace`, `open_workspace`, `close_workspace`, `set_active_workspace`
/// - `list_directory_children`, `get_directory_children`, `explorer_get_children`,
///   `get_directory_children_paginated`, `read_file_content`
pub fn register_workspace_commands(router: &mut DaemonRouter, store: Arc<WorkspaceStore>) {
    {
        let store = Arc::clone(&store);
        router.register("get_opened_workspaces", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let catalog = store.catalog_snapshot().await?;
                let rows = WorkspaceStore::project_list_blocking(catalog, |cat| {
                    let mut probe = cached_directory_probe(Path::is_dir);
                    cat.opened(|ws| project_availability(ws, &mut probe))
                })
                .await?;
                serde_json::to_value(rows)
                    .map_err(|err| format!("Failed to serialize opened workspaces: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_recent_workspaces", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let catalog = store.catalog_snapshot().await?;
                let rows = WorkspaceStore::project_list_blocking(catalog, |cat| {
                    let mut probe = cached_directory_probe(Path::is_dir);
                    cat.recent(|ws| project_availability(ws, &mut probe))
                })
                .await?;
                serde_json::to_value(rows)
                    .map_err(|err| format!("Failed to serialize recent workspaces: {err}"))
            }
        });
    }

    for cmd in ["get_active_workspace", "get_current_workspace"] {
        let store = Arc::clone(&store);
        router.register(cmd, move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let catalog = store.catalog_snapshot().await?;
                let active = WorkspaceStore::project_list_blocking(catalog, |cat| {
                    cat.active(refresh_availability)
                })
                .await?;
                serde_json::to_value(active)
                    .map_err(|err| format!("Failed to serialize active workspace: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("open_workspace", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = req
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let path = req
                    .get("path")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());

                let info = match (workspace_id, path) {
                    (Some(id), None) => store.open_by_id(id).await?,
                    (_, Some(p)) => store.open_path(p).await?,
                    (None, None) => {
                        return Err("Missing 'path' or 'workspaceId' parameter".to_string());
                    }
                };
                emit_workspace_identity_changed(&events, &info, &["activeWorkspace"]);
                serde_json::to_value(info)
                    .map_err(|err| format!("Failed to serialize workspace: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("close_workspace", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = req.get("workspaceId").and_then(Value::as_str);
                let prev_active_id = store.get_active().await.map(|ws| ws.id);
                store.close(workspace_id).await?;
                let next_active = store.get_active().await;
                if let Some(active) = next_active {
                    if prev_active_id.as_deref() != Some(active.id.as_str()) {
                        emit_workspace_identity_changed(&events, &active, &["activeWorkspace"]);
                    }
                }
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("set_active_workspace", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = req
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'workspaceId' parameter".to_string())?;
                let info = store.set_active(workspace_id).await?;
                emit_workspace_identity_changed(&events, &info, &["activeWorkspace"]);
                serde_json::to_value(info)
                    .map_err(|err| format!("Failed to serialize workspace: {err}"))
            }
        });
    }

    for cmd in [
        "list_directory_children",
        "get_directory_children",
        "explorer_get_children",
    ] {
        let store = Arc::clone(&store);
        router.register(cmd, move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let nodes = handle_list_directory_children(&store, &params).await?;
                serde_json::to_value(nodes)
                    .map_err(|err| format!("Failed to serialize directory children: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_directory_children_paginated", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let offset = req
                    .get("offset")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize;
                let limit = req
                    .get("limit")
                    .and_then(Value::as_u64)
                    .unwrap_or(100) as usize;
                let nodes = handle_list_directory_children(&store, &params).await?;
                let total = nodes.len();
                let has_more = total > offset.saturating_add(limit);
                let children: Vec<ExplorerNodeDto> =
                    nodes.into_iter().skip(offset).take(limit).collect();

                Ok(serde_json::json!({
                    "children": children,
                    "total": total,
                    "hasMore": has_more,
                    "offset": offset,
                    "limit": limit,
                }))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("initialize_workspace_startup_state", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { store.initialize_startup_state().await }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("create_assistant_workspace", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let name = req.get("name").and_then(Value::as_str);
                let description = req.get("description").and_then(Value::as_str);
                let system_prompt = req
                    .get("systemPrompt")
                    .or_else(|| req.get("system_prompt"))
                    .and_then(Value::as_str);
                let info = store
                    .create_assistant_workspace(name, description, system_prompt)
                    .await?;
                emit_workspace_identity_changed(&events, &info, &["name", "identity"]);
                serde_json::to_value(info)
                    .map_err(|err| format!("Failed to serialize assistant workspace: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_assistant_workspaces", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let catalog = store.catalog_snapshot().await?;
                let rows = WorkspaceStore::project_list_blocking(catalog, |cat| {
                    let mut probe = cached_directory_probe(Path::is_dir);
                    cat.assistant_workspaces(|ws| project_availability(ws, &mut probe))
                })
                .await?;
                serde_json::to_value(rows)
                    .map_err(|err| format!("Failed to serialize assistant workspaces: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("cleanup_invalid_workspaces", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { Ok(Value::from(store.cleanup_invalid().await?)) }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("update_workspace_info", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let mut changed_fields: Vec<&str> = Vec::new();
                if req.get("name").and_then(Value::as_str).is_some() {
                    changed_fields.push("name");
                }
                if req.get("identity").is_some() {
                    changed_fields.push("identity");
                }
                if req.get("description").is_some() {
                    changed_fields.push("description");
                }
                if req.get("tags").is_some() {
                    changed_fields.push("tags");
                }
                if req.get("relatedPaths").or_else(|| req.get("related_paths")).is_some() {
                    changed_fields.push("relatedPaths");
                }
                if changed_fields.is_empty() {
                    changed_fields.push("metadata");
                }
                let info = store.update_workspace_info(req).await?;
                emit_workspace_identity_changed(&events, &info, &changed_fields);
                serde_json::to_value(info)
                    .map_err(|err| format!("Failed to serialize updated workspace: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("delete_assistant_workspace", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = req
                    .get("workspaceId")
                    .or_else(|| req.get("workspace_id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'workspaceId' parameter".to_string())?;
                store.delete_assistant_workspace(workspace_id).await?;
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("read_file_content", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let file_path = req
                    .get("filePath")
                    .or_else(|| req.get("path"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'filePath' parameter".to_string())?;
                let workspace_id = req.get("workspaceId").and_then(Value::as_str);
                let workspace_path = req.get("workspacePath").and_then(Value::as_str);
                let resolved =
                    resolve_operand_path(&store, file_path, workspace_id, workspace_path).await?;
                let content = tokio::task::spawn_blocking(move || {
                    fs::read_to_string(&resolved).map_err(|err| {
                        format!("Failed to read file '{}': {err}", resolved.display())
                    })
                })
                .await
                .map_err(|err| format!("Read file task failed: {err}"))??;
                Ok(Value::String(content))
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonEventBus;
    use serde_json::json;

    fn fresh_temp_root(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-ws-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        }
        #[cfg(not(unix))]
        fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn iso8601_formatter_matches_known_epochs() {
        assert_eq!(format_unix_secs_iso8601(0), "1970-01-01T00:00:00Z");
        assert_eq!(
            format_unix_secs_iso8601(1_700_000_000),
            "2023-11-14T22:13:20Z"
        );
    }

    #[tokio::test]
    async fn missing_catalog_can_be_created_without_resetting_config_files() {
        let root = fresh_temp_root("first-write");
        let path = root.join("data").join("workspace_data.json");
        let config = root.join("config.json");
        let bad_config = b"{ unfinished config";
        fs::write(&config, bad_config).unwrap();

        let store = Arc::new(WorkspaceStore::new(path.clone()));
        let mut router = DaemonRouter::new();
        register_workspace_commands(&mut router, Arc::clone(&store));
        assert!(store.local_memory_workspaces().await.unwrap().is_empty());
        assert!(!path.exists());
        let assistant = store
            .create_assistant_workspace(Some("Original"), None, None)
            .await
            .unwrap();
        assert!(path.is_file());
        assert_eq!(fs::read(&config).unwrap().as_slice(), bad_config);

        // Registration and metadata live in the catalog, not config.json.
        let workspace_config = Path::new(&assistant.root_path).join("config.json");
        let unreadable = b"\xffinvalid UTF-8";
        fs::write(&workspace_config, unreadable).unwrap();
        let read = router
            .dispatch(
                "read_file_content",
                json!({"request": {"workspaceId": assistant.id, "filePath": "config.json"}}),
                DaemonEventBus::new(4),
            )
            .await;
        assert!(read
            .error
            .expect("invalid UTF-8 must fail the read")
            .message
            .contains("config.json"));
        store
            .update_workspace_info(&json!({"workspaceId": assistant.id, "name": "Updated"}))
            .await
            .unwrap();
        store.open_path(&assistant.root_path).await.unwrap();
        store.open_by_id(&assistant.id).await.unwrap();
        assert_eq!(fs::read(&config).unwrap().as_slice(), bad_config);
        assert_eq!(fs::read(&workspace_config).unwrap().as_slice(), unreadable);
        let saved = WorkspaceStore::new(path).get_active().await.unwrap();
        assert_eq!(saved.id, assistant.id);
        assert_eq!(saved.name, "Updated");
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn unreadable_catalog_on_first_load_is_not_treated_as_empty_and_recovers_in_place() {
        let root = fresh_temp_root("bad-at-start");
        let path = root.join("workspace_data.json");
        let existing = WorkspaceStore::new(path.clone())
            .open_path(&root.to_string_lossy())
            .await
            .unwrap();
        let original = fs::read(&path).unwrap();

        // A directory gives a real read error even under a privileged test runner.
        for as_directory in [false, true] {
            let marker = path.join("keep");
            if as_directory {
                fs::remove_file(&path).unwrap();
                fs::create_dir(&path).unwrap();
                fs::write(&marker, b"preserve me").unwrap();
            } else {
                fs::write(&path, b"{bad").unwrap();
            }

            let store = WorkspaceStore::new(path.clone());
            assert!(store.local_memory_workspaces().await.is_err());
            assert!(store.initialize_startup_state().await.is_err());
            let error = store
                .create_assistant_workspace(None, None, None)
                .await
                .unwrap_err();
            assert!(error.contains(path.to_string_lossy().as_ref()), "{error}");
            assert!(!store.personal_assistant_root().exists());
            if as_directory {
                assert_eq!(fs::read(&marker).unwrap().as_slice(), b"preserve me");
                fs::remove_dir_all(&path).unwrap();
            } else {
                assert_eq!(fs::read(&path).unwrap().as_slice(), b"{bad");
            }

            fs::write(&path, &original).unwrap();
            assert_eq!(store.get_active().await.unwrap(), existing);
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn startup_short_circuits_before_probing_when_catalog_is_unreadable() {
        let root = fresh_temp_root("startup-short-circuit-corrupt");
        let path = root.join("workspace_data.json");
        let assistant_dir = root.join("personal_assistant").join("workspace-existing");
        fs::create_dir_all(&assistant_dir).unwrap();
        fs::write(&path, b"{corrupt").unwrap();

        let store = WorkspaceStore::new(path.clone());
        let probe_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = Arc::clone(&probe_calls);
        let error = store
            .initialize_startup_with_probe(move |_| {
                observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                true
            })
            .await
            .unwrap_err();
        assert!(
            error.contains("Failed to parse workspace catalog"),
            "unexpected error: {error}"
        );
        assert_eq!(
            probe_calls.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "corrupt catalog must fail fast before scanning assistant directories"
        );
        assert_eq!(fs::read(&path).unwrap().as_slice(), b"{corrupt");

        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dangling_symlink_catalog_is_refused_and_never_overwritten() {
        let root = fresh_temp_root("dangling-symlink-catalog");
        let path = root.join("workspace_data.json");
        let missing_target = root.join("unmounted-volume").join("workspace_data.json");
        std::os::unix::fs::symlink(&missing_target, &path).unwrap();

        let store = WorkspaceStore::new(path.clone());
        let err = store
            .open_path(&root.to_string_lossy())
            .await
            .unwrap_err();
        assert!(
            err.contains("Failed to read workspace catalog"),
            "dangling symlink must be refused: {err}"
        );
        assert!(
            fs::symlink_metadata(&path).unwrap().file_type().is_symlink(),
            "dangling symlink must remain intact"
        );
        assert!(!missing_target.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn each_catalog_writer_refuses_runtime_corruption_and_recovers_after_repair() {
        let root = fresh_temp_root("bad-after-load");
        let path = root.join("workspace_data.json");
        let seed = WorkspaceStore::new(path.clone());
        let ws = seed
            .create_assistant_workspace(Some("Before"), None, None)
            .await
            .unwrap();
        // Give startup discovery a pending addition, so it would write a healthy catalog.
        fs::create_dir(seed.personal_assistant_root().join("workspace-pending")).unwrap();
        let original = fs::read(&path).unwrap();
        let mut repaired: Value = serde_json::from_slice(&original).unwrap();
        repaired["workspaces"][&ws.id]["name"] = json!("Restored from backup");
        let repaired = serde_json::to_vec(&repaired).unwrap();

        let by_id = json!({"workspaceId": ws.id});
        for (command, request) in [
            ("open_workspace", json!({"path": root})),
            ("open_workspace", by_id.clone()),
            ("set_active_workspace", by_id.clone()),
            ("close_workspace", by_id.clone()),
            (
                "update_workspace_info",
                json!({"workspaceId": ws.id, "name": "Wrong"}),
            ),
            ("delete_assistant_workspace", by_id),
            (
                "create_assistant_workspace",
                json!({"name": "Wrong", "systemPrompt": "Wrong"}),
            ),
            ("initialize_workspace_startup_state", json!({})),
        ] {
            // Each writer starts with a healthy cache: a previous writer's cached
            // error must not be the reason the next one refuses the update.
            fs::write(&path, &original).unwrap();
            let store = Arc::new(WorkspaceStore::new(path.clone()));
            assert_eq!(store.get_active().await.unwrap().name, "Before");
            let mut router = DaemonRouter::new();
            register_workspace_commands(&mut router, Arc::clone(&store));
            let events = DaemonEventBus::new(4);
            let mut rx = events.subscribe();
            fs::write(&path, b"{ truncated").unwrap();

            let response = router
                .dispatch(command, json!({"request": request}), events.clone())
                .await;
            let error = response
                .error
                .unwrap_or_else(|| panic!("{command} accepted a broken catalog"));
            assert!(
                error.message.contains("Failed to parse workspace catalog"),
                "{command}: {error:?}"
            );
            assert_eq!(
                fs::read(&path).unwrap().as_slice(),
                b"{ truncated",
                "{command}"
            );
            assert_eq!(
                fs::read_dir(seed.personal_assistant_root())
                    .unwrap()
                    .count(),
                2,
                "{command}"
            );
            assert!(store.local_memory_workspaces().await.is_err(), "{command}");
            assert!(
                matches!(
                    rx.try_recv(),
                    Err(tokio::sync::broadcast::error::TryRecvError::Empty)
                ),
                "{command}"
            );

            fs::write(&path, &repaired).unwrap();
            let recovered = store
                .get_active()
                .await
                .expect("repair must not require restart");
            assert_eq!(recovered.id, ws.id, "{command}");
            assert_eq!(recovered.name, "Restored from backup", "{command}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn startup_probes_each_local_root_once_across_aliases_and_skips_remote() {
        let root = fresh_temp_root("count-startup-probes");
        let path = root.join("workspace_data.json");
        let assistant_dir = root.join("personal_assistant").join("workspace-known");
        fs::create_dir_all(&assistant_dir).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            &assistant_dir,
            assistant_dir.with_file_name("workspace-link"),
        )
        .unwrap();
        let online = canonicalize_display_path(&assistant_dir);
        let offline = root.join("unmounted");
        let row = |id: &str, kind: &str, path: &str| {
            json!({
                "id": id, "name": id, "workspaceKind": kind, "rootPath": path,
                "openedAt": "2026-01-01T00:00:00Z", "lastAccessed": "2026-01-01T00:00:00Z",
                "isAvailable": false
            })
        };
        let mut legacy_remote = row("legacy", "normal", "/old-ssh-only");
        legacy_remote["workspaceType"] = json!("remoteProject");
        // Legacy ID and alternate spelling for the assistant discovered on disk.
        let catalog = json!({
            "workspaces": {
                "known": row("known", "assistant", &format!("{online}/./")),
                "offline": row("offline", "normal", &offline.to_string_lossy()),
                "alias": row("alias", "normal", &format!("{}/./", offline.display())),
                "remote": row("remote", "remote", "/remote-only/workspace"),
                "legacy": legacy_remote
            },
            "openedIds": ["known", "offline", "alias", "remote", "legacy"],
            "activeId": "offline",
            "recentIds": ["offline", "alias", "remote", "known"]
        });
        let original = serde_json::to_vec(&catalog).unwrap();
        fs::write(&path, &original).unwrap();
        let store = WorkspaceStore::new(path.clone());
        let counts = Arc::new(std::sync::Mutex::new(HashMap::<PathBuf, usize>::new()));
        let observed = Arc::clone(&counts);
        let online_path = PathBuf::from(&online);
        let startup = store
            .initialize_startup_with_probe(move |path| {
                *observed.lock().unwrap().entry(path.to_owned()).or_default() += 1;
                path == online_path.as_path()
            })
            .await
            .unwrap();

        assert_eq!(
            *counts.lock().unwrap(),
            HashMap::from([(PathBuf::from(online), 1), (offline.clone(), 1)])
        );
        assert_eq!(startup["cleanupRemovedCount"], 0);
        assert_eq!(startup["currentWorkspace"]["id"], "offline");
        assert_eq!(startup["currentWorkspace"]["isAvailable"], false);
        assert_eq!(startup["primaryAssistantWorkspaceId"], "known");
        assert_eq!(startup["assistantWorkspaces"].as_array().unwrap().len(), 1);
        assert_eq!(startup["assistantWorkspaces"][0]["isAvailable"], true);
        assert_eq!(startup["openedWorkspaces"].as_array().unwrap().len(), 5);
        assert_eq!(startup["openedWorkspaces"][4]["workspaceKind"], "remote");
        assert_eq!(startup["openedWorkspaces"][4]["isAvailable"], true);
        let recent = startup["recentWorkspaces"].as_array().unwrap();
        assert_eq!(recent.len(), 3);
        for (ws, (id, available)) in
            recent
                .iter()
                .zip([("offline", false), ("alias", false), ("remote", true)])
        {
            assert_eq!(ws["id"], id);
            assert_eq!(ws["isAvailable"], available);
        }

        assert_eq!(store.cleanup_invalid().await.unwrap(), 0);
        fs::create_dir(&offline).unwrap();
        let next = store.initialize_startup_state().await.unwrap();
        assert_eq!(next["currentWorkspace"]["isAvailable"], true);
        assert_eq!(
            fs::read(path).unwrap(),
            original,
            "availability must not rewrite history"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn workspace_lifecycle_and_directory_listing_work_against_real_temp_dirs() {
        let root = fresh_temp_root("lifecycle");
        let catalog_path = root.join("data").join("workspaces.json");
        let proj_a = root.join("project-alpha");
        let proj_b = root.join("project-beta");
        fs::create_dir_all(proj_a.join("src")).unwrap();
        fs::create_dir_all(&proj_b).unwrap();
        fs::write(proj_a.join("README.md"), "# Hello Flint\n").unwrap();
        fs::write(proj_a.join("src").join("main.rs"), "fn main() {}\n").unwrap();

        let store = Arc::new(WorkspaceStore::new(catalog_path.clone()));
        let mut router = DaemonRouter::new();
        register_workspace_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        // Initially empty.
        let active_initial = router
            .dispatch("get_active_workspace", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(active_initial.result, Some(Value::Null));

        // Open project-alpha.
        let open_a = router
            .dispatch(
                "open_workspace",
                serde_json::json!({ "request": { "path": proj_a.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(open_a.error.is_none(), "unexpected error: {:?}", open_a.error);
        let ws_a = open_a.result.unwrap();
        assert_eq!(ws_a["name"], "project-alpha");
        assert_eq!(ws_a["workspaceKind"], "normal");
        assert_eq!(ws_a["isAvailable"], true);
        assert_eq!(ws_a["status"], "Active");
        let ws_a_id = ws_a["id"].as_str().unwrap().to_string();

        // Open project-beta; active switches to beta.
        let open_b = router
            .dispatch(
                "open_workspace",
                serde_json::json!({ "request": { "path": proj_b.to_string_lossy(), "createLocal": true } }),
                events.clone(),
            )
            .await;
        let ws_b_id = open_b.result.unwrap()["id"].as_str().unwrap().to_string();

        let opened = router
            .dispatch("get_opened_workspaces", serde_json::json!({ "request": {} }), events.clone())
            .await;
        assert_eq!(opened.result.as_ref().unwrap().as_array().unwrap().len(), 2);

        let active = router
            .dispatch("get_active_workspace", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(active.result.as_ref().unwrap()["id"], ws_b_id);

        // Re-open alpha by path deduplicates and returns same ID.
        let reopen_a = router
            .dispatch(
                "open_workspace",
                serde_json::json!({ "request": { "path": proj_a.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert_eq!(reopen_a.result.as_ref().unwrap()["id"], ws_a_id);

        // Reloading store from disk preserves catalog state.
        let reloaded = WorkspaceStore::new(catalog_path.clone());
        assert_eq!(reloaded.get_opened().await.len(), 2);
        assert_eq!(reloaded.get_active().await.unwrap().id, ws_a_id);

        // List directory children of project-alpha (directories first, then files).
        let children_resp = router
            .dispatch(
                "list_directory_children",
                serde_json::json!({ "request": { "path": proj_a.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        let children = children_resp.result.unwrap();
        let arr = children.as_array().unwrap();
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0]["name"], "src");
        assert_eq!(arr[0]["isDirectory"], true);
        assert_eq!(arr[1]["name"], "README.md");
        assert_eq!(arr[1]["isDirectory"], false);
        assert_eq!(arr[1]["extension"], "md");

        // Read file content using workspaceId + relative path.
        let file_resp = router
            .dispatch(
                "read_file_content",
                serde_json::json!({
                    "request": { "workspaceId": ws_a_id, "filePath": "README.md" }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            file_resp.result,
            Some(Value::String("# Hello Flint\n".to_string()))
        );

        // Close alpha; beta remains opened and becomes active; alpha stays in recent.
        let close_resp = router
            .dispatch(
                "close_workspace",
                serde_json::json!({ "request": { "workspaceId": ws_a_id } }),
                events.clone(),
            )
            .await;
        assert!(close_resp.error.is_none());

        let opened_after = router
            .dispatch("get_opened_workspaces", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(opened_after.result.as_ref().unwrap().as_array().unwrap().len(), 1);
        assert_eq!(opened_after.result.as_ref().unwrap()[0]["id"], ws_b_id);

        let recent_after = router
            .dispatch("get_recent_workspaces", serde_json::json!({}), events)
            .await;
        let recent = recent_after.result.unwrap();
        assert_eq!(recent.as_array().unwrap().len(), 2);
        assert_eq!(recent[0]["id"], ws_a_id);
        assert_eq!(recent[0]["status"], "Inactive");
        assert_eq!(recent[1]["id"], ws_b_id);
        assert_eq!(recent[1]["status"], "Active");

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn assistant_workspaces_startup_cleanup_update_and_paginated_children() {
        let root = fresh_temp_root("assistant-and-paging");
        let data_dir = root.join("data");
        let catalog_path = data_dir.join("workspaces.json");

        // Pre-seed a discovered personal_assistant directory on disk before startup.
        let discovered_pa = data_dir
            .join("personal_assistant")
            .join("workspace-disc0001");
        fs::create_dir_all(&discovered_pa).unwrap();

        // Create a temporary project directory with multiple entries for pagination + cleanup test.
        let proj = root.join("proj");
        fs::create_dir_all(proj.join("dir_a")).unwrap();
        fs::write(proj.join("file_1.txt"), "1").unwrap();
        fs::write(proj.join("file_2.txt"), "2").unwrap();
        fs::write(proj.join("file_3.txt"), "3").unwrap();

        let ephemeral_proj = root.join("ephemeral");
        fs::create_dir_all(&ephemeral_proj).unwrap();

        let store = Arc::new(WorkspaceStore::new(catalog_path));
        let mut router = DaemonRouter::new();
        register_workspace_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        // Open both normal workspaces, then remove ephemeral_proj from disk.
        let open_proj = router
            .dispatch(
                "open_workspace",
                serde_json::json!({ "request": { "path": proj.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        let proj_id = open_proj.result.unwrap()["id"].as_str().unwrap().to_string();

        let open_eph = router
            .dispatch(
                "open_workspace",
                serde_json::json!({ "request": { "path": ephemeral_proj.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        let eph_id = open_eph.result.unwrap()["id"].as_str().unwrap().to_string();

        // `set_active_workspace` & `get_current_workspace`
        let set_active = router
            .dispatch(
                "set_active_workspace",
                serde_json::json!({ "request": { "workspaceId": proj_id } }),
                events.clone(),
            )
            .await;
        assert!(set_active.error.is_none());
        let current = router
            .dispatch("get_current_workspace", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(current.result.as_ref().unwrap()["id"], proj_id);

        // Remove ephemeral_proj on disk and verify `initialize_workspace_startup_state`
        // preserves unavailable workspace records (marking `isAvailable: false`)
        // and auto-discovers `workspace-disc0001`.
        fs::remove_dir_all(&ephemeral_proj).unwrap();
        let startup = router
            .dispatch(
                "initialize_workspace_startup_state",
                serde_json::json!({}),
                events.clone(),
            )
            .await;
        assert!(startup.error.is_none(), "unexpected error: {:?}", startup.error);
        let startup_val = startup.result.unwrap();
        assert_eq!(startup_val["cleanupRemovedCount"], 0);
        assert_eq!(
            startup_val["assistantWorkspaces"].as_array().unwrap().len(),
            1
        );
        assert_eq!(
            startup_val["assistantWorkspaces"][0]["assistantId"],
            "disc0001"
        );
        assert_eq!(startup_val["assistantWorkspaces"][0]["status"], "Inactive");
        let preserved_eph = startup_val["openedWorkspaces"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["id"] == eph_id)
            .expect("unavailable workspace must remain registered at startup");
        assert_eq!(preserved_eph["isAvailable"], false);

        // `create_assistant_workspace` with name, description, and systemPrompt.
        let created_asst = router
            .dispatch(
                "create_assistant_workspace",
                serde_json::json!({
                    "request": {
                        "name": "Researcher",
                        "description": "Deep research assistant",
                        "systemPrompt": "Be concise."
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(created_asst.error.is_none());
        let asst_val = created_asst.result.unwrap();
        let asst_id = asst_val["id"].as_str().unwrap().to_string();
        assert_eq!(asst_val["name"], "Researcher");
        assert_eq!(asst_val["workspaceKind"], "assistant");
        assert_eq!(asst_val["status"], "Active");
        let soul_path = Path::new(asst_val["rootPath"].as_str().unwrap()).join("SOUL.md");
        assert_eq!(fs::read_to_string(&soul_path).unwrap(), "Be concise.");

        // `get_assistant_workspaces` now lists both assistants.
        let assistants_resp = router
            .dispatch("get_assistant_workspaces", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(
            assistants_resp.result.as_ref().unwrap().as_array().unwrap().len(),
            2
        );

        // `update_workspace_info` updates metadata fields.
        let updated_resp = router
            .dispatch(
                "update_workspace_info",
                serde_json::json!({
                    "request": {
                        "workspaceId": proj_id,
                        "name": "Renamed Project",
                        "description": "Updated desc",
                        "tags": ["rust", "daemon"],
                        "relatedPaths": ["/tmp/extra"]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(updated_resp.error.is_none());
        let updated = updated_resp.result.unwrap();
        assert_eq!(updated["name"], "Renamed Project");
        assert_eq!(updated["description"], "Updated desc");
        assert_eq!(updated["tags"], serde_json::json!(["rust", "daemon"]));
        assert_eq!(updated["relatedPaths"], serde_json::json!(["/tmp/extra"]));

        // `get_directory_children` & `get_directory_children_paginated`.
        let all_children = router
            .dispatch(
                "get_directory_children",
                serde_json::json!({ "request": { "path": proj.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert_eq!(all_children.result.as_ref().unwrap().as_array().unwrap().len(), 4);

        let page1 = router
            .dispatch(
                "get_directory_children_paginated",
                serde_json::json!({
                    "request": { "path": proj.to_string_lossy(), "offset": 0, "limit": 2 }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(page1["total"], 4);
        assert_eq!(page1["hasMore"], true);
        assert_eq!(page1["children"].as_array().unwrap().len(), 2);
        assert_eq!(page1["children"][0]["name"], "dir_a");

        let page2 = router
            .dispatch(
                "get_directory_children_paginated",
                serde_json::json!({
                    "request": { "path": proj.to_string_lossy(), "offset": 2, "limit": 2 }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(page2["hasMore"], false);
        assert_eq!(page2["children"].as_array().unwrap().len(), 2);

        // `cleanup_invalid_workspaces` preserves unavailable workspace records
        // (e.g., offline external/mapped drives on Windows) and marks them
        // unavailable until the directory returns.
        let dead_dir = root.join("dead-ws");
        fs::create_dir_all(&dead_dir).unwrap();
        let opened_dead = router
            .dispatch(
                "open_workspace",
                serde_json::json!({ "request": { "path": dead_dir.to_string_lossy() } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let dead_id = opened_dead["id"].as_str().unwrap().to_string();
        fs::remove_dir_all(&dead_dir).unwrap();
        let cleanup_resp = router
            .dispatch("cleanup_invalid_workspaces", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(cleanup_resp.result, Some(Value::from(0)));
        let opened_after_offline = router
            .dispatch("get_opened_workspaces", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        let preserved = opened_after_offline
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["id"] == dead_id)
            .expect("unavailable workspace must remain registered");
        assert_eq!(preserved["isAvailable"], false);
        fs::create_dir_all(&dead_dir).unwrap();
        let opened_after_recovery = router
            .dispatch("get_opened_workspaces", serde_json::json!({}), events.clone())
            .await
            .result
            .unwrap();
        let recovered = opened_after_recovery
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["id"] == dead_id)
            .expect("recovered workspace must preserve original id");
        assert_eq!(recovered["isAvailable"], true);

        // `delete_assistant_workspace` removes the created assistant.
        let del_asst = router
            .dispatch(
                "delete_assistant_workspace",
                serde_json::json!({ "request": { "workspaceId": asst_id } }),
                events.clone(),
            )
            .await;
        assert!(del_asst.error.is_none());
        let assistants_after = router
            .dispatch("get_assistant_workspaces", serde_json::json!({}), events)
            .await;
        assert_eq!(
            assistants_after.result.as_ref().unwrap().as_array().unwrap().len(),
            1
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn loads_and_roundtrips_real_tauri_workspace_data_schema() {
        let root = fresh_temp_root("tauri-schema-roundtrip");
        let user_root = root.join("user-root");
        let user_data_dir = user_root.join("data");
        let product_home_dir = root.join("flint-home");
        let normal_repo = root.join("my-rust-repo");
        let new_node_repo = root.join("my-node-repo");
        let assistant_dir = product_home_dir
            .join("personal_assistant")
            .join("workspace-ashi01");

        fs::create_dir_all(&user_data_dir).unwrap();
        fs::create_dir_all(&normal_repo).unwrap();
        fs::write(normal_repo.join("Cargo.toml"), "[package]\nname = \"demo\"\n").unwrap();
        fs::create_dir_all(&new_node_repo).unwrap();
        fs::write(new_node_repo.join("package.json"), "{}\n").unwrap();
        fs::create_dir_all(&assistant_dir).unwrap();

        let normal_id =
            local_workspace_stable_storage_id(&canonical_workspace_root_norm(&normal_repo));
        let assistant_id =
            local_workspace_stable_storage_id(&canonical_workspace_root_norm(&assistant_dir));
        let normal_root_str = canonicalize_display_path(&normal_repo);
        let assistant_root_str = canonicalize_display_path(&assistant_dir);

        let catalog_file = user_data_dir.join("workspace_data.json");
        let mut tauri_workspaces = Map::new();
        tauri_workspaces.insert(
            normal_id.clone(),
            serde_json::json!({
                "id": normal_id,
                "name": "My Rust Repo",
                "rootPath": normal_root_str,
                "workspaceType": "RustProject",
                "workspaceKind": "normal",
                "status": "Active",
                "languages": ["Rust"],
                "openedAt": "2026-10-01T08:00:00Z",
                "lastAccessed": "2026-10-01T10:00:00Z",
                "description": "Primary Rust repository",
                "tags": ["core", "rust"],
                "statistics": null,
                "worktree": {
                    "mainWorkspaceId": normal_id,
                    "path": normal_root_str,
                    "branch": "main",
                    "mainRepoPath": normal_root_str,
                    "isMain": true
                },
                "relatedPaths": [],
                "metadata": {
                    "customTag": "preserved-normal"
                },
                "futureTauriWorkspaceField": 42
            }),
        );
        tauri_workspaces.insert(
            assistant_id.clone(),
            serde_json::json!({
                "id": assistant_id,
                "name": "Ashi",
                "rootPath": assistant_root_str,
                "workspaceType": "Other",
                "workspaceKind": "assistant",
                "assistantId": "ashi01",
                "harnessType": "antigravity",
                "harnessModelId": "gemini-3.1-pro",
                "harnessProfileDir": "/profiles/ashi",
                "status": "Inactive",
                "languages": [],
                "openedAt": "2026-10-01T09:00:00Z",
                "lastAccessed": "2026-10-01T09:30:00Z",
                "description": "Personal assistant",
                "tags": ["assistant"],
                "statistics": null,
                "identity": {
                    "name": "Ashi",
                    "creature": "fox",
                    "vibe": "focused",
                    "emoji": "🔥"
                },
                "relatedPaths": [],
                "metadata": {
                    "defaultNameNumber": 3
                }
            }),
        );
        let tauri_fixture = serde_json::json!({
            "format_version": 1,
            "product_id": "flint",
            "workspaces": Value::Object(tauri_workspaces),
            "opened_workspace_ids": [normal_id],
            "current_workspace_id": normal_id,
            "recent_workspaces": [normal_id],
            "recent_assistant_workspaces": [assistant_id],
            "primary_assistant_key": {
                "kind": "named",
                "assistant_id": "ashi01"
            },
            "assistant_name_sequence": 7,
            "saved_at": "2026-10-01T12:00:00Z",
            "futureCatalogExtension": "keep-me"
        });
        fs::write(
            &catalog_file,
            serde_json::to_string_pretty(&tauri_fixture).unwrap(),
        )
        .unwrap();

        let roots = FlintStorageRoots::new(
            user_root.clone(),
            user_data_dir.clone(),
            product_home_dir.clone(),
        );
        let store = WorkspaceStore::with_roots(roots);
        assert_eq!(store.catalog_path(), catalog_file.as_path());
        assert_eq!(
            store.personal_assistant_root(),
            product_home_dir.join("personal_assistant").as_path()
        );
        assert_eq!(store.storage_roots_user_root(), user_root);

        // Active, recent, and assistant views load cleanly from Tauri's schema.
        let active = store.get_active().await.expect("active workspace");
        assert_eq!(active.id, normal_id);
        assert_eq!(active.workspace_type, "RustProject");
        assert_eq!(active.status.as_deref(), Some("Active"));
        assert_eq!(active.worktree.as_ref().unwrap()["branch"], "main");
        assert_eq!(
            active.metadata.as_ref().unwrap()["customTag"],
            "preserved-normal"
        );
        assert_eq!(active.extra.get("futureTauriWorkspaceField"), Some(&Value::from(42)));

        let recent = store.get_recent().await;
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].id, normal_id);

        let assistants = store.get_assistant_workspaces().await;
        assert_eq!(assistants.len(), 1);
        assert_eq!(assistants[0].id, assistant_id);
        assert_eq!(assistants[0].harness_type.as_deref(), Some("antigravity"));
        assert_eq!(
            assistants[0].harness_model_id.as_deref(),
            Some("gemini-3.1-pro")
        );
        assert_eq!(
            assistants[0].harness_profile_dir.as_deref(),
            Some("/profiles/ashi")
        );
        assert_eq!(assistants[0].identity.as_ref().unwrap()["name"], "Ashi");

        let startup = store.initialize_startup_state().await.unwrap();
        assert_eq!(startup["primaryAssistantWorkspaceId"], assistant_id);
        assert_eq!(startup["recentWorkspaces"].as_array().unwrap().len(), 1);

        // Mutate catalog via daemon operations: open a new normal workspace & create a new assistant.
        let opened_node = store
            .open_path(&new_node_repo.to_string_lossy())
            .await
            .unwrap();
        let expected_node_id =
            local_workspace_stable_storage_id(&canonical_workspace_root_norm(&new_node_repo));
        assert_eq!(opened_node.id, expected_node_id);
        assert!(opened_node.id.starts_with("local_"));
        assert_eq!(opened_node.workspace_type, "NodeProject");

        let created_asst = store
            .create_assistant_workspace(Some("Planner"), Some("Planning helper"), Some("Plan cleanly."))
            .await
            .unwrap();
        let created_asst_path = PathBuf::from(&created_asst.root_path);
        let expected_pa_root =
            PathBuf::from(canonicalize_display_path(&product_home_dir.join("personal_assistant")));
        assert!(created_asst_path.starts_with(&expected_pa_root));
        let expected_created_asst_id =
            local_workspace_stable_storage_id(&canonical_workspace_root_norm(&created_asst_path));
        assert_eq!(created_asst.id, expected_created_asst_id);
        assert!(created_asst.id.starts_with("local_"));

        // Verify persisted JSON preserves every Tauri field and satisfies all Tauri invariants.
        let raw_saved: Value =
            serde_json::from_str(&fs::read_to_string(&catalog_file).unwrap()).unwrap();
        assert_eq!(raw_saved["format_version"], 1);
        assert_eq!(raw_saved["product_id"], "flint");
        assert_eq!(raw_saved["assistant_name_sequence"], 7);
        assert_eq!(
            raw_saved["primary_assistant_key"],
            serde_json::json!({ "kind": "named", "assistant_id": "ashi01" })
        );
        assert_eq!(raw_saved["futureCatalogExtension"], "keep-me");
        assert!(raw_saved["saved_at"]
            .as_str()
            .is_some_and(|s| s.ends_with('Z') && s.len() >= 20));

        let workspaces_map = raw_saved["workspaces"].as_object().unwrap();
        assert_eq!(workspaces_map.len(), 4);
        for (storage_id, ws) in workspaces_map {
            assert_eq!(ws["id"].as_str(), Some(storage_id.as_str()));
            assert!(is_valid_tauri_workspace_type(
                ws["workspaceType"].as_str().unwrap()
            ));
            assert!(is_valid_tauri_workspace_status(
                ws["status"].as_str().unwrap()
            ));
            assert!(ws["metadata"].is_object());
        }

        // Preserved Tauri fields survive save untouched.
        assert_eq!(
            workspaces_map[&normal_id]["worktree"]["branch"],
            "main"
        );
        assert_eq!(
            workspaces_map[&normal_id]["metadata"]["customTag"],
            "preserved-normal"
        );
        assert_eq!(
            workspaces_map[&normal_id]["futureTauriWorkspaceField"],
            42
        );
        assert_eq!(
            workspaces_map[&assistant_id]["harnessType"],
            "antigravity"
        );
        assert_eq!(
            workspaces_map[&assistant_id]["harnessModelId"],
            "gemini-3.1-pro"
        );
        assert_eq!(
            workspaces_map[&assistant_id]["harnessProfileDir"],
            "/profiles/ashi"
        );
        assert_eq!(
            workspaces_map[&assistant_id]["identity"]["name"],
            "Ashi"
        );
        assert_eq!(
            workspaces_map[&assistant_id]["metadata"]["defaultNameNumber"],
            3
        );

        // `recent_workspaces` contains ONLY normal workspaces (no duplicates, no assistants).
        let recent_normal: Vec<&str> = raw_saved["recent_workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(recent_normal, vec![expected_node_id.as_str(), normal_id.as_str()]);
        for id in &recent_normal {
            assert_ne!(workspaces_map[*id]["workspaceKind"], "assistant");
        }

        // `recent_assistant_workspaces` contains ONLY assistant workspaces (no duplicates).
        let recent_assistants: Vec<&str> = raw_saved["recent_assistant_workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(
            recent_assistants,
            vec![expected_created_asst_id.as_str(), assistant_id.as_str()]
        );
        for id in &recent_assistants {
            assert_eq!(workspaces_map[*id]["workspaceKind"], "assistant");
        }

        // `current_workspace_id` is in both `workspaces` and `opened_workspace_ids`.
        let opened_ids: Vec<&str> = raw_saved["opened_workspace_ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        let unique_opened: HashSet<&str> = opened_ids.iter().copied().collect();
        assert_eq!(unique_opened.len(), opened_ids.len());
        let current_id = raw_saved["current_workspace_id"].as_str().unwrap();
        assert!(workspaces_map.contains_key(current_id));
        assert!(unique_opened.contains(current_id));

        // Legacy camelCase daemon catalog migrates cleanly to separated snake_case on load/save.
        let legacy_path = root.join("legacy-workspaces.json");
        let mut legacy_workspaces = Map::new();
        legacy_workspaces.insert(
            normal_id.clone(),
            serde_json::json!({
                "id": normal_id,
                "name": "Legacy Normal",
                "rootPath": normal_root_str,
                "workspaceType": "singleProject",
                "workspaceKind": "normal",
                "openedAt": "2026-09-01T00:00:00Z",
                "lastAccessed": "2026-09-01T00:00:00Z"
            }),
        );
        legacy_workspaces.insert(
            assistant_id.clone(),
            serde_json::json!({
                "id": assistant_id,
                "name": "Legacy Assistant",
                "rootPath": assistant_root_str,
                "workspaceType": "assistant",
                "workspaceKind": "assistant",
                "assistantId": "ashi01",
                "openedAt": "2026-09-01T00:00:00Z",
                "lastAccessed": "2026-09-01T00:00:00Z"
            }),
        );
        let legacy_json = serde_json::json!({
            "workspaces": Value::Object(legacy_workspaces),
            "openedIds": [normal_id],
            "recentIds": [assistant_id, normal_id],
            "activeId": normal_id
        });
        fs::write(&legacy_path, serde_json::to_string_pretty(&legacy_json).unwrap()).unwrap();
        let legacy_store = WorkspaceStore::new(legacy_path.clone());
        assert_eq!(legacy_store.get_recent().await.len(), 1);
        assert_eq!(legacy_store.get_recent().await[0].id, normal_id);
        assert_eq!(legacy_store.get_assistant_workspaces().await.len(), 1);
        assert_eq!(legacy_store.get_assistant_workspaces().await[0].id, assistant_id);
        assert_eq!(legacy_store.get_active().await.unwrap().id, normal_id);

        // Re-saving legacy catalog writes canonical Tauri snake_case schema.
        let _ = legacy_store.open_by_id(&normal_id).await.unwrap();
        let migrated: Value =
            serde_json::from_str(&fs::read_to_string(&legacy_path).unwrap()).unwrap();
        assert_eq!(migrated["format_version"], 1);
        assert_eq!(migrated["product_id"], "flint");
        assert_eq!(migrated["current_workspace_id"], normal_id);
        assert_eq!(migrated["recent_workspaces"], serde_json::json!([normal_id]));
        assert_eq!(
            migrated["recent_assistant_workspaces"],
            serde_json::json!([assistant_id])
        );
        assert_eq!(
            migrated["workspaces"][&normal_id]["workspaceType"],
            "Other"
        );
        assert_eq!(
            migrated["workspaces"][&assistant_id]["workspaceType"],
            "Other"
        );
        assert!(migrated["workspaces"][&normal_id]["metadata"].is_object());
        assert!(migrated["workspaces"][&assistant_id]["metadata"].is_object());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn find_workspace_any_resolve_project_storage_info_and_identity_events() {
        let root = fresh_temp_root("any-worktree-events");
        let catalog_path = root.join("data").join("workspace_data.json");
        let main_repo = root.join("main-repo");
        let wt_repo = root.join("worktree-feat");
        fs::create_dir_all(&main_repo).unwrap();
        fs::create_dir_all(&wt_repo).unwrap();

        let main_id = local_workspace_stable_storage_id(&canonical_workspace_root_norm(&main_repo));
        let wt_id = local_workspace_stable_storage_id(&canonical_workspace_root_norm(&wt_repo));
        let closed_remote_id = "remote_closed_001".to_string();
        let main_path_str = canonicalize_display_path(&main_repo);
        let wt_path_str = canonicalize_display_path(&wt_repo);

        let mut workspaces = Map::new();
        workspaces.insert(
            main_id.clone(),
            serde_json::json!({
                "id": main_id,
                "name": "Main Repo",
                "rootPath": main_path_str,
                "workspaceType": "RustProject",
                "workspaceKind": "normal",
                "status": "Active",
                "openedAt": "2026-10-01T08:00:00Z",
                "lastAccessed": "2026-10-01T08:00:00Z",
                "metadata": {}
            }),
        );
        workspaces.insert(
            wt_id.clone(),
            serde_json::json!({
                "id": wt_id,
                "name": "Feature Worktree",
                "rootPath": wt_path_str,
                "workspaceType": "RustProject",
                "workspaceKind": "normal",
                "status": "Inactive",
                "openedAt": "2026-10-01T09:00:00Z",
                "lastAccessed": "2026-10-01T09:00:00Z",
                "worktree": {
                    "mainWorkspaceId": main_id,
                    "mainRepoPath": main_path_str,
                    "path": wt_path_str,
                    "branch": "feat/parity",
                    "isMain": false
                },
                "metadata": {}
            }),
        );
        workspaces.insert(
            closed_remote_id.clone(),
            serde_json::json!({
                "id": closed_remote_id,
                "name": "Closed Remote",
                "rootPath": "/home/dev/flint",
                "workspaceType": "Other",
                "workspaceKind": "remote",
                "status": "Inactive",
                "openedAt": "2026-10-01T07:00:00Z",
                "lastAccessed": "2026-10-01T07:00:00Z",
                "metadata": {
                    "sshHost": "devbox-01",
                    "connectionId": "ssh-dev@devbox-01#2222"
                }
            }),
        );
        fs::create_dir_all(catalog_path.parent().unwrap()).unwrap();
        fs::write(
            &catalog_path,
            serde_json::to_string_pretty(&serde_json::json!({
                "format_version": 1,
                "product_id": "flint",
                "workspaces": Value::Object(workspaces),
                "opened_workspace_ids": [main_id],
                "current_workspace_id": main_id,
                "recent_workspaces": [main_id],
                "recent_assistant_workspaces": [],
                "saved_at": "2026-10-01T12:00:00Z"
            }))
            .unwrap(),
        )
        .unwrap();

        let store = Arc::new(WorkspaceStore::new(catalog_path));

        // Closed/non-recent remote workspace is still found via `find_workspace_any`.
        let found_remote = store
            .find_workspace_any(&closed_remote_id)
            .await
            .expect("closed remote workspace should be found");
        assert_eq!(found_remote.workspace_kind, "remote");
        assert_eq!(
            found_remote.metadata.as_ref().unwrap()["connectionId"],
            "ssh-dev@devbox-01#2222"
        );

        // Non-main worktree resolves project storage to main workspace.
        let resolved_project = store
            .resolve_project_storage_info(&wt_id)
            .await
            .expect("worktree should resolve to main repo");
        assert_eq!(resolved_project.id, main_id);
        assert_eq!(resolved_project.root_path, main_path_str);

        // Switching/updating workspace emits `workspace-identity-changed`.
        let mut router = DaemonRouter::new();
        register_workspace_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);
        let mut rx = events.subscribe();

        let upd = router
            .dispatch(
                "update_workspace_info",
                serde_json::json!({
                    "request": {
                        "workspaceId": main_id,
                        "name": "Main Repo Renamed"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(upd.error.is_none());
        let evt = rx.recv().await.expect("expected workspace-identity-changed event");
        assert_eq!(evt.event, "workspace-identity-changed");
        assert_eq!(evt.payload["workspaceId"], main_id);
        assert_eq!(evt.payload["name"], "Main Repo Renamed");

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn writing_identity_md_with_empty_emoji_updates_default_assistant_without_hiding_it() {
        let root = fresh_temp_root("avatar-empty-emoji");
        let user_data_dir = root.join("data");
        let personal_assistant_dir = root.join("personal_assistant");
        let default_assistant_dir = personal_assistant_dir.join("workspace");
        let shadow_assistant_dir = personal_assistant_dir.join("workspace-shadow-dup");
        fs::create_dir_all(&user_data_dir).unwrap();
        fs::create_dir_all(&default_assistant_dir).unwrap();
        fs::create_dir_all(&shadow_assistant_dir).unwrap();

        let normalized_default =
            crate::config::canonical_workspace_root_norm(&default_assistant_dir);
        let default_id = local_workspace_stable_storage_id(&normalized_default);
        let default_display = canonicalize_display_path(&default_assistant_dir);

        let catalog_path = user_data_dir.join("workspace_data.json");
        fs::write(
            &catalog_path,
            serde_json::to_string_pretty(&json!({
                "format_version": 1,
                "product_id": "flint",
                "current_workspace_id": default_id,
                "opened_workspace_ids": [default_id],
                "recent_assistant_workspaces": [default_id],
                "primary_assistant_key": { "kind": "built_in" },
                "workspaces": {
                    default_id.clone(): {
                        "id": default_id,
                        "name": "小熊",
                        "rootPath": default_display,
                        "workspaceType": "Other",
                        "workspaceKind": "assistant",
                        "isAvailable": true,
                        "status": "Active",
                        "harnessType": "builtin",
                        "openedAt": "2026-11-27T21:17:43Z",
                        "lastAccessed": "2026-12-14T23:22:00Z",
                        "metadata": {
                            "assistantNameNumber": 1,
                            "assistantNameSource": "identity"
                        },
                        "identity": {
                            "name": "小熊",
                            "creature": "AI 助手",
                            "vibe": "温和、靠谱、简洁",
                            "avatar": "flint-char:v1:tufts:2"
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let roots = FlintStorageRoots {
            user_root: root.clone(),
            user_data_dir: user_data_dir.clone(),
            product_home_dir: root.clone(),
        };
        let store = Arc::new(WorkspaceStore::with_roots(roots));
        let config_store = Arc::new(crate::config::ConfigStore::new(root.join("config.json")));
        let infra_ext = Arc::new(crate::infra_ext::InfraExtStore::new(
            root.clone(),
            config_store,
            Arc::clone(&store),
            "0.0.0-test",
        ));

        let mut router = DaemonRouter::new();
        register_workspace_commands(&mut router, Arc::clone(&store));
        crate::filesystem::register_filesystem_commands_with_infra_ext(
            &mut router,
            Some(Arc::clone(&infra_ext)),
        );
        let events = DaemonEventBus::new(16);
        let mut rx = events.subscribe();

        let identity_path = default_assistant_dir.join("IDENTITY.md");
        let new_identity_md = "---\nname: 小熊\ncreature: AI 助手\nvibe: 温和、靠谱、简洁\navatar: flint-char:v1:tufts:19\nemoji:\n---\n";

        let write_resp = router
            .dispatch(
                "write_file_content",
                json!({
                    "request": {
                        "workspaceId": default_id,
                        "filePath": identity_path.to_string_lossy().to_string(),
                        "content": new_identity_md
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(
            write_resp.error.is_none(),
            "write_file_content failed: {:?}",
            write_resp.error
        );

        let evt = rx
            .recv()
            .await
            .expect("expected workspace-identity-changed event after writing IDENTITY.md");
        assert_eq!(evt.event, "workspace-identity-changed");
        assert_eq!(evt.payload["workspaceId"], default_id);
        assert_eq!(evt.payload["name"], "小熊");
        assert_eq!(evt.payload["defaultNameNumber"], 1);
        assert_eq!(evt.payload["identity"]["avatar"], "flint-char:v1:tufts:19");
        assert!(
            evt.payload["identity"].get("emoji").is_none(),
            "empty YAML emoji scalar should be omitted, not fail parsing"
        );
        assert_eq!(evt.payload["changedFields"], json!(["avatar"]));

        // Default assistant must remain opened, active, and present in workspace_data.json.
        let opened = store.get_opened().await;
        assert_eq!(opened.len(), 1);
        assert_eq!(opened[0].id, default_id);
        assert_eq!(opened[0].status.as_deref(), Some("Active"));
        assert_eq!(
            opened[0]
                .identity
                .as_ref()
                .and_then(|id| id.get("avatar"))
                .and_then(Value::as_str),
            Some("flint-char:v1:tufts:19")
        );
        assert_eq!(store.get_active().await.map(|w| w.id), Some(default_id.clone()));

        // Malformed IDENTITY.md must degrade gracefully without dropping or closing the assistant.
        let bad_write = router
            .dispatch(
                "write_file_content",
                json!({
                    "request": {
                        "workspaceId": default_id,
                        "filePath": identity_path.to_string_lossy().to_string(),
                        "content": "---\nname: [unclosed\n---\n"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(bad_write.error.is_none());
        let still_opened = store.get_opened().await;
        assert_eq!(still_opened.len(), 1);
        assert_eq!(still_opened[0].id, default_id);
        assert_eq!(
            still_opened[0]
                .identity
                .as_ref()
                .and_then(|id| id.get("avatar"))
                .and_then(Value::as_str),
            Some("flint-char:v1:tufts:19")
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn startup_state_syncs_stale_cached_avatar_from_disk_identity_md() {
        let root = fresh_temp_root("startup-identity-sync");
        let user_data_dir = root.join("data");
        let personal_assistant_dir = root.join("personal_assistant");
        let default_assistant_dir = personal_assistant_dir.join("workspace");
        fs::create_dir_all(&user_data_dir).unwrap();
        fs::create_dir_all(&default_assistant_dir).unwrap();

        let normalized_default =
            crate::config::canonical_workspace_root_norm(&default_assistant_dir);
        let default_id = local_workspace_stable_storage_id(&normalized_default);
        let default_display = canonicalize_display_path(&default_assistant_dir);

        // Disk IDENTITY.md already has the updated avatar & empty emoji:.
        fs::write(
            default_assistant_dir.join("IDENTITY.md"),
            "---\nname: 小熊\ncreature: AI 助手\nvibe: 温和、靠谱、简洁\navatar: flint-char:v1:tufts:19\nemoji:\n---\n",
        )
        .unwrap();

        // Persisted catalog still holds the stale avatar from before the fix.
        let catalog_path = user_data_dir.join("workspace_data.json");
        fs::write(
            &catalog_path,
            serde_json::to_string_pretty(&json!({
                "format_version": 1,
                "product_id": "flint",
                "current_workspace_id": default_id,
                "opened_workspace_ids": [default_id],
                "recent_assistant_workspaces": [default_id],
                "primary_assistant_key": { "kind": "built_in" },
                "workspaces": {
                    default_id.clone(): {
                        "id": default_id,
                        "name": "小熊",
                        "rootPath": default_display,
                        "workspaceType": "Other",
                        "workspaceKind": "assistant",
                        "isAvailable": true,
                        "status": "Active",
                        "openedAt": "2026-11-27T21:17:43Z",
                        "lastAccessed": "2026-12-14T23:22:00Z",
                        "metadata": {
                            "assistantNameNumber": 1,
                            "assistantNameSource": "identity"
                        },
                        "identity": {
                            "name": "小熊",
                            "creature": "AI 助手",
                            "vibe": "温和、靠谱、简洁",
                            "avatar": "flint-char:v1:tufts:2"
                        }
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let roots = FlintStorageRoots {
            user_root: root.clone(),
            user_data_dir: user_data_dir.clone(),
            product_home_dir: root.clone(),
        };
        let store = WorkspaceStore::with_roots(roots);
        let startup = store.initialize_startup_state().await.unwrap();

        assert_eq!(startup["openedWorkspaces"].as_array().unwrap().len(), 1);
        assert_eq!(
            startup["openedWorkspaces"][0]["identity"]["avatar"],
            "flint-char:v1:tufts:19"
        );
        assert_eq!(
            startup["assistantWorkspaces"][0]["identity"]["avatar"],
            "flint-char:v1:tufts:19"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn async_catalog_mutations_and_availability_reads_preserve_contract_under_concurrency() {
        let root = fresh_temp_root("async-blocking-offload");
        let catalog_path = root.join("data").join("workspace_data.json");
        let ws_a = root.join("proj-a");
        let ws_b = root.join("proj-b");
        fs::create_dir_all(&ws_a).unwrap();
        fs::create_dir_all(&ws_b).unwrap();

        let store = Arc::new(WorkspaceStore::new(catalog_path));
        let opened_a = store.open_path(&ws_a.to_string_lossy()).await.unwrap();
        let opened_b = store.open_path(&ws_b.to_string_lossy()).await.unwrap();
        assert_eq!(store.get_opened().await.len(), 2);
        assert_eq!(store.get_active().await.unwrap().id, opened_b.id);

        let switched = store.set_active(&opened_a.id).await.unwrap();
        assert_eq!(switched.id, opened_a.id);
        assert!(switched.is_available);

        // Concurrent read calls while switching active workspace must not panic or lose records.
        let (opened, recent, found) = tokio::join!(
            store.get_opened(),
            store.get_recent(),
            store.find_workspace_any(&opened_b.id)
        );
        assert_eq!(opened.len(), 2);
        assert_eq!(recent.len(), 2);
        assert_eq!(found.unwrap().id, opened_b.id);

        let _ = fs::remove_dir_all(&root);
    }
}

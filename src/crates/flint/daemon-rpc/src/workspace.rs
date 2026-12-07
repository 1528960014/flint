//! Local workspace catalog and filesystem browsing JSON-RPC command pack.
//!
//! Persists workspace state to `<FLINT_DATA_DIR>/workspaces.json` (or OS app data dir)
//! and matches the exact camelCase DTO contracts of `GlobalAPI.ts` and `WorkspaceAPI.ts`.

use crate::config::{atomic_write_json, resolve_flint_data_dir, unwrap_request};
use crate::DaemonRouter;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

static WORKSPACE_ID_SEQ: AtomicU64 = AtomicU64::new(0);

/// Resolves `<FLINT_DATA_DIR>/workspaces.json` (or OS default data directory).
pub fn resolve_workspaces_path() -> PathBuf {
    resolve_flint_data_dir().join("workspaces.json")
}

/// Wire-compatible `WorkspaceInfo` DTO matching `GlobalAPI.ts` and `desktop::api::dto::WorkspaceInfoDto`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfoDto {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub workspace_type: String,
    pub workspace_kind: String,
    #[serde(default = "default_available")]
    pub is_available: bool,
    #[serde(default)]
    pub assistant_id: Option<String>,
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
    #[serde(default)]
    pub identity: Option<Value>,
    #[serde(default)]
    pub related_paths: Vec<Value>,
}

fn default_available() -> bool {
    true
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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceCatalog {
    #[serde(default)]
    workspaces: HashMap<String, WorkspaceInfoDto>,
    #[serde(default)]
    opened_ids: Vec<String>,
    #[serde(default)]
    recent_ids: Vec<String>,
    #[serde(default)]
    active_id: Option<String>,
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

fn generate_workspace_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = WORKSPACE_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("ws-{:x}-{}-{seq}", nanos, std::process::id())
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

fn path_comparison_key(path: &str) -> String {
    let trimmed = path.trim_end_matches(['/', '\\']);
    #[cfg(target_os = "windows")]
    {
        trimmed.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        if trimmed.is_empty() && path.starts_with('/') {
            "/".to_string()
        } else {
            trimmed.to_string()
        }
    }
}

fn load_catalog(path: &Path) -> WorkspaceCatalog {
    match fs::read_to_string(path) {
        Ok(content) => match serde_json::from_str::<WorkspaceCatalog>(&content) {
            Ok(catalog) => catalog,
            Err(err) => {
                eprintln!(
                    "[flint-daemon] failed to parse workspace catalog '{}': {err}; starting empty",
                    path.display()
                );
                WorkspaceCatalog::default()
            }
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => WorkspaceCatalog::default(),
        Err(err) => {
            eprintln!(
                "[flint-daemon] failed to read workspace catalog '{}': {err}; starting empty",
                path.display()
            );
            WorkspaceCatalog::default()
        }
    }
}

fn save_catalog(path: &Path, catalog: &WorkspaceCatalog) -> Result<(), String> {
    let value = serde_json::to_value(catalog)
        .map_err(|err| format!("Failed to serialize workspace catalog: {err}"))?;
    atomic_write_json(path, &value)
}

fn refresh_availability(info: &WorkspaceInfoDto) -> WorkspaceInfoDto {
    let mut cloned = info.clone();
    cloned.is_available = Path::new(&cloned.root_path).is_dir();
    cloned
}

/// Thread-safe, disk-persisted local workspace catalog store.
pub struct WorkspaceStore {
    catalog_path: PathBuf,
    catalog: Mutex<WorkspaceCatalog>,
}

impl WorkspaceStore {
    pub fn new(catalog_path: PathBuf) -> Self {
        let initial = load_catalog(&catalog_path);
        Self {
            catalog_path,
            catalog: Mutex::new(initial),
        }
    }

    pub fn from_env() -> Self {
        Self::new(resolve_workspaces_path())
    }

    pub fn catalog_path(&self) -> &Path {
        &self.catalog_path
    }

    pub async fn get_opened(&self) -> Vec<WorkspaceInfoDto> {
        let guard = self.catalog.lock().await;
        guard
            .opened_ids
            .iter()
            .filter_map(|id| guard.workspaces.get(id))
            .map(refresh_availability)
            .collect()
    }

    pub async fn get_recent(&self) -> Vec<WorkspaceInfoDto> {
        let guard = self.catalog.lock().await;
        guard
            .recent_ids
            .iter()
            .filter_map(|id| guard.workspaces.get(id))
            .map(refresh_availability)
            .collect()
    }

    pub async fn get_active(&self) -> Option<WorkspaceInfoDto> {
        let guard = self.catalog.lock().await;
        guard
            .active_id
            .as_deref()
            .and_then(|id| guard.workspaces.get(id))
            .map(refresh_availability)
    }

    pub async fn get_workspace_root(&self, workspace_id: &str) -> Option<PathBuf> {
        let guard = self.catalog.lock().await;
        guard
            .workspaces
            .get(workspace_id)
            .map(|ws| PathBuf::from(&ws.root_path))
    }

    pub async fn open_by_id(&self, workspace_id: &str) -> Result<WorkspaceInfoDto, String> {
        let mut guard = self.catalog.lock().await;
        let now = current_iso8601_utc();
        let updated = {
            let entry = guard
                .workspaces
                .get_mut(workspace_id)
                .ok_or_else(|| format!("Workspace not found: '{workspace_id}'"))?;
            let dir = Path::new(&entry.root_path);
            if !dir.is_dir() {
                return Err(format!(
                    "Workspace path does not exist or is not a directory: '{}'",
                    entry.root_path
                ));
            }
            entry.last_accessed = now;
            entry.is_available = true;
            entry.clone()
        };

        if !guard.opened_ids.iter().any(|id| id == workspace_id) {
            guard.opened_ids.push(workspace_id.to_string());
        }
        guard.recent_ids.retain(|id| id != workspace_id);
        guard.recent_ids.insert(0, workspace_id.to_string());
        guard.active_id = Some(workspace_id.to_string());

        save_catalog(&self.catalog_path, &guard)?;
        Ok(updated)
    }

    pub async fn open_path(&self, raw_path: &str) -> Result<WorkspaceInfoDto, String> {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return Err("Workspace path must not be empty".to_string());
        }

        let input_path = Path::new(trimmed);
        if !input_path.exists() {
            return Err(format!("Workspace path does not exist: '{trimmed}'"));
        }
        if !input_path.is_dir() {
            return Err(format!("Workspace path is not a directory: '{trimmed}'"));
        }

        let normalized_root = canonicalize_display_path(input_path);
        let key = path_comparison_key(&normalized_root);
        let name = Path::new(&normalized_root)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(&normalized_root)
            .to_string();

        let mut guard = self.catalog.lock().await;
        let now = current_iso8601_utc();

        let existing_id = guard
            .workspaces
            .values()
            .find(|ws| path_comparison_key(&ws.root_path) == key)
            .map(|ws| ws.id.clone());

        let (id, info) = if let Some(id) = existing_id {
            let entry = guard.workspaces.get_mut(&id).expect("workspace exists");
            entry.root_path = normalized_root;
            entry.name = name;
            entry.last_accessed = now;
            entry.is_available = true;
            (id, entry.clone())
        } else {
            let id = generate_workspace_id();
            let info = WorkspaceInfoDto {
                id: id.clone(),
                name,
                root_path: normalized_root,
                workspace_type: "singleProject".to_string(),
                workspace_kind: "normal".to_string(),
                is_available: true,
                assistant_id: None,
                languages: Vec::new(),
                opened_at: now.clone(),
                last_accessed: now,
                description: None,
                tags: Vec::new(),
                statistics: None,
                identity: None,
                related_paths: Vec::new(),
            };
            guard.workspaces.insert(id.clone(), info.clone());
            (id, info)
        };

        if !guard.opened_ids.iter().any(|opened| opened == &id) {
            guard.opened_ids.push(id.clone());
        }
        guard.recent_ids.retain(|recent| recent != &id);
        guard.recent_ids.insert(0, id.clone());
        guard.active_id = Some(id);

        save_catalog(&self.catalog_path, &guard)?;
        Ok(info)
    }

    pub async fn set_active(&self, workspace_id: &str) -> Result<WorkspaceInfoDto, String> {
        let mut guard = self.catalog.lock().await;
        if !guard.opened_ids.iter().any(|id| id == workspace_id) {
            return Err(format!("Workspace is not opened: '{workspace_id}'"));
        }
        let now = current_iso8601_utc();
        let updated = {
            let entry = guard
                .workspaces
                .get_mut(workspace_id)
                .ok_or_else(|| format!("Workspace not found: '{workspace_id}'"))?;
            entry.last_accessed = now;
            refresh_availability(entry)
        };
        guard.active_id = Some(workspace_id.to_string());
        guard.recent_ids.retain(|id| id != workspace_id);
        guard.recent_ids.insert(0, workspace_id.to_string());
        save_catalog(&self.catalog_path, &guard)?;
        Ok(updated)
    }

    pub async fn close(&self, workspace_id: Option<&str>) -> Result<(), String> {
        let mut guard = self.catalog.lock().await;
        let target_id = match workspace_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => id.to_string(),
            None => match guard.active_id.clone() {
                Some(active) => active,
                None => return Ok(()),
            },
        };

        guard.opened_ids.retain(|id| id != &target_id);
        if guard.active_id.as_deref() == Some(target_id.as_str()) {
            guard.active_id = guard.opened_ids.first().cloned();
        }
        save_catalog(&self.catalog_path, &guard)?;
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
        if let Some(root) = store.get_workspace_root(ws_id).await {
            return Ok(root.join(candidate));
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
                serde_json::to_value(store.get_opened().await)
                    .map_err(|err| format!("Failed to serialize opened workspaces: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_recent_workspaces", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                serde_json::to_value(store.get_recent().await)
                    .map_err(|err| format!("Failed to serialize recent workspaces: {err}"))
            }
        });
    }

    for cmd in ["get_active_workspace", "get_current_workspace"] {
        let store = Arc::clone(&store);
        router.register(cmd, move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                serde_json::to_value(store.get_active().await)
                    .map_err(|err| format!("Failed to serialize active workspace: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("open_workspace", move |params, _events| {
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
                serde_json::to_value(info)
                    .map_err(|err| format!("Failed to serialize workspace: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("close_workspace", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = req.get("workspaceId").and_then(Value::as_str);
                store.close(workspace_id).await?;
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("set_active_workspace", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = req
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'workspaceId' parameter".to_string())?;
                let info = store.set_active(workspace_id).await?;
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
    use std::sync::atomic::AtomicUsize;

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_temp_root(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-ws-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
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
        assert_eq!(recent_after.result.as_ref().unwrap().as_array().unwrap().len(), 2);

        let _ = fs::remove_dir_all(&root);
    }
}

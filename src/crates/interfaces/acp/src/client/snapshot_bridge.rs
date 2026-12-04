use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use log::{debug, warn};
use openbitfun_core::service::snapshot::{
    get_or_create_snapshot_manager, OperationType, SnapshotManager,
};
use openbitfun_events::ToolEventData;
use serde_json::{Map, Value};

use super::stream::AcpClientStreamEvent;
use super::tool_card_bridge::normalize_windows_leading_slash_path;

/// Cap cached pre-edit file bytes to avoid holding huge binaries in memory
/// between ACP `Started` and `Completed` notifications.
const MAX_PRE_EDIT_CACHE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone)]
struct PreEditSnapshot {
    file_path: Option<PathBuf>,
    tool_input: Value,
    existed_before: bool,
    before_bytes: Option<Vec<u8>>,
}

#[derive(Debug, Clone)]
struct AcpDiffPayload {
    path: Option<PathBuf>,
    old_text: Option<String>,
    new_text: Option<String>,
}

/// Bridges file modifications reported by external ACP agents (such as
/// Antigravity, Claude Code, Codex, etc.) into Flint's `SnapshotManager` so
/// ACP sessions get the same session-level file change bar, review diff view,
/// accept/reject controls, and accurate diff stats as native sessions.
pub(super) struct AcpTurnSnapshotTracker {
    workspace_id: Option<String>,
    workspace_root: Option<PathBuf>,
    session_id: String,
    turn_index: usize,
    manager: Option<Arc<SnapshotManager>>,
    manager_init_failed: bool,
    pre_edit_cache: HashMap<String, PreEditSnapshot>,
}

impl AcpTurnSnapshotTracker {
    pub(super) fn new(
        workspace_id: Option<String>,
        workspace_root: Option<PathBuf>,
        session_id: String,
        turn_index: usize,
    ) -> Self {
        Self {
            workspace_id: workspace_id.filter(|id| !id.trim().is_empty()),
            workspace_root,
            session_id,
            turn_index,
            manager: None,
            manager_init_failed: false,
            pre_edit_cache: HashMap::new(),
        }
    }

    pub(super) async fn observe_event(&mut self, event: &mut AcpClientStreamEvent) {
        if self.workspace_id.is_none() {
            return;
        }
        let AcpClientStreamEvent::ToolEvent(tool_event) = event else {
            return;
        };

        match tool_event {
            ToolEventData::Started {
                identity, params, ..
            } => {
                if !is_file_modification_tool(identity.effective_name()) {
                    return;
                }
                let tool_id = identity.tool_id.clone();
                let resolved_path = extract_file_path_from_params(params)
                    .map(|raw| resolve_workspace_path(&raw, self.workspace_root.as_deref()));

                if let Some(existing) = self.pre_edit_cache.get_mut(&tool_id) {
                    existing.tool_input = params.clone();
                    if existing.file_path.is_none() {
                        if let Some(path) = resolved_path {
                            let (existed_before, before_bytes) = capture_pre_edit_bytes(&path).await;
                            existing.file_path = Some(path);
                            existing.existed_before = existed_before;
                            existing.before_bytes = before_bytes;
                        }
                    }
                    return;
                }

                let (existed_before, before_bytes) = match resolved_path.as_deref() {
                    Some(path) => capture_pre_edit_bytes(path).await,
                    None => (false, None),
                };
                self.pre_edit_cache.insert(
                    tool_id,
                    PreEditSnapshot {
                        file_path: resolved_path,
                        tool_input: params.clone(),
                        existed_before,
                        before_bytes,
                    },
                );
            }
            ToolEventData::Failed { identity, .. } | ToolEventData::Cancelled { identity, .. } => {
                self.pre_edit_cache.remove(&identity.tool_id);
            }
            ToolEventData::Completed {
                identity,
                result,
                duration_ms,
                ..
            } => {
                let tool_name = identity.effective_name().to_string();
                if !is_file_modification_tool(&tool_name) {
                    return;
                }
                let tool_id = identity.tool_id.clone();
                let cached = self.pre_edit_cache.remove(&tool_id);
                let diff = extract_diff_from_result(result, self.workspace_root.as_deref());

                let file_path = diff
                    .as_ref()
                    .and_then(|d| d.path.clone())
                    .or_else(|| {
                        extract_file_path_from_result(result)
                            .map(|raw| resolve_workspace_path(&raw, self.workspace_root.as_deref()))
                    })
                    .or_else(|| cached.as_ref().and_then(|c| c.file_path.clone()));

                let Some(file_path) = file_path else {
                    return;
                };

                let before_content: Option<Vec<u8>> = match diff
                    .as_ref()
                    .and_then(|d| d.old_text.as_ref())
                {
                    Some(old_text) => Some(old_text.as_bytes().to_vec()),
                    None => cached
                        .as_ref()
                        .filter(|c| c.existed_before)
                        .and_then(|c| c.before_bytes.clone()),
                };

                let after_content: Option<Vec<u8>> = diff
                    .as_ref()
                    .and_then(|d| d.new_text.as_ref())
                    .map(|text| text.as_bytes().to_vec());

                let file_exists_after = tokio::fs::try_exists(&file_path).await.unwrap_or(false);
                let operation_type = if tool_name == "Delete" && !file_exists_after {
                    OperationType::Delete
                } else if before_content.is_none() {
                    OperationType::Create
                } else {
                    OperationType::Modify
                };

                // Skip recording if we have neither pre-edit content nor a new file
                // nor an existing file after the tool ran (e.g., an empty/no-op call).
                if before_content.is_none() && after_content.is_none() && !file_exists_after {
                    return;
                }

                let tool_input = cached
                    .map(|c| c.tool_input)
                    .unwrap_or_else(|| serde_json::json!({ "file_path": file_path.to_string_lossy() }));

                let Some(manager) = self.ensure_manager().await else {
                    return;
                };

                match manager
                    .record_external_file_modification(
                        &self.session_id,
                        self.turn_index,
                        &file_path,
                        operation_type,
                        &tool_name,
                        tool_input,
                        Some(tool_id.clone()),
                        before_content.as_deref(),
                        after_content.as_deref(),
                        *duration_ms,
                    )
                    .await
                {
                    Ok(operation_id) => {
                        debug!(
                            "Recorded ACP file modification snapshot: session_id={} operation_id={} file_path={}",
                            self.session_id,
                            operation_id,
                            file_path.display()
                        );
                        mark_result_snapshot_recorded(result, &file_path);
                    }
                    Err(error) => {
                        debug!(
                            "Skipped ACP file modification snapshot: session_id={} tool_id={} file_path={} reason={}",
                            self.session_id,
                            tool_id,
                            file_path.display(),
                            error
                        );
                    }
                }
            }
            _ => {}
        }
    }

    async fn ensure_manager(&mut self) -> Option<Arc<SnapshotManager>> {
        if let Some(manager) = &self.manager {
            return Some(manager.clone());
        }
        if self.manager_init_failed {
            return None;
        }
        let workspace_id = self.workspace_id.as_deref()?;
        match get_or_create_snapshot_manager(workspace_id, None).await {
            Ok(manager) => {
                self.manager = Some(manager.clone());
                Some(manager)
            }
            Err(error) => {
                self.manager_init_failed = true;
                warn!(
                    "Failed to initialize SnapshotManager for ACP session: workspace_id={} session_id={} error={}",
                    workspace_id, self.session_id, error
                );
                None
            }
        }
    }
}

fn is_file_modification_tool(tool_name: &str) -> bool {
    matches!(tool_name, "Edit" | "Write" | "Delete")
}

async fn capture_pre_edit_bytes(path: &Path) -> (bool, Option<Vec<u8>>) {
    let Ok(metadata) = tokio::fs::metadata(path).await else {
        return (false, None);
    };
    if !metadata.is_file() {
        return (false, None);
    }
    if metadata.len() > MAX_PRE_EDIT_CACHE_BYTES {
        return (true, None);
    }
    match tokio::fs::read(path).await {
        Ok(bytes) => (true, Some(bytes)),
        Err(_) => (true, None),
    }
}

fn resolve_workspace_path(raw: &str, workspace_root: Option<&Path>) -> PathBuf {
    let cleaned = normalize_windows_leading_slash_path(raw.trim());
    let candidate = PathBuf::from(&cleaned);
    if candidate.is_absolute() {
        return candidate;
    }
    match workspace_root {
        Some(root) => root.join(candidate),
        None => candidate,
    }
}

fn extract_file_path_from_params(params: &Value) -> Option<String> {
    let object = params.as_object()?;
    for key in [
        "file_path",
        "filePath",
        "target_file",
        "targetFile",
        "TargetFile",
        "path",
        "Path",
        "filename",
    ] {
        if let Some(path) = object
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(path.to_string());
        }
    }
    None
}

fn extract_file_path_from_result(result: &Value) -> Option<String> {
    let object = result.as_object()?;
    for key in ["file_path", "filePath", "path"] {
        if let Some(path) = object
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(path.to_string());
        }
    }
    if let Some(locations) = object.get("locations").and_then(Value::as_array) {
        for location in locations {
            if let Some(path) = location
                .as_object()
                .and_then(|loc| {
                    loc.get("path")
                        .or_else(|| loc.get("file_path"))
                        .or_else(|| loc.get("filePath"))
                })
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(path.to_string());
            }
        }
    }
    None
}

fn extract_diff_from_result(
    result: &Value,
    workspace_root: Option<&Path>,
) -> Option<AcpDiffPayload> {
    let content = result.get("content")?.as_array()?;
    for item in content {
        let Some(object) = item.as_object() else {
            continue;
        };
        if object.get("type").and_then(Value::as_str) != Some("diff") {
            continue;
        }
        let path = object
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|raw| resolve_workspace_path(raw, workspace_root));
        let old_text = object
            .get("oldText")
            .or_else(|| object.get("old_text"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let new_text = object
            .get("newText")
            .or_else(|| object.get("new_text"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        return Some(AcpDiffPayload {
            path,
            old_text,
            new_text,
        });
    }
    None
}

fn mark_result_snapshot_recorded(result: &mut Value, file_path: &Path) {
    let file_path_str = file_path.to_string_lossy().to_string();
    match result {
        Value::Object(map) => {
            map.insert("snapshot_recorded".to_string(), Value::Bool(true));
            map.entry("file_path".to_string())
                .or_insert_with(|| Value::String(file_path_str));
        }
        _ => {
            let mut map = Map::new();
            if !result.is_null() {
                map.insert("rawOutput".to_string(), result.clone());
            }
            map.insert("snapshot_recorded".to_string(), Value::Bool(true));
            map.insert("file_path".to_string(), Value::String(file_path_str));
            *result = Value::Object(map);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolves_windows_leading_slash_paths_and_extracts_diff_blocks() {
        let result = json!({
            "content": [{
                "type": "diff",
                "path": "/C:/repo/src/lib.rs",
                "oldText": "fn old() {}\n",
                "newText": "fn new() {}\n"
            }]
        });
        let diff = extract_diff_from_result(&result, None).expect("diff payload");
        assert_eq!(diff.path, Some(PathBuf::from("C:/repo/src/lib.rs")));
        assert_eq!(diff.old_text.as_deref(), Some("fn old() {}\n"));
        assert_eq!(diff.new_text.as_deref(), Some("fn new() {}\n"));
    }

    #[test]
    fn marks_snapshot_recorded_and_lifts_file_path() {
        let mut result = json!({ "content": [] });
        mark_result_snapshot_recorded(&mut result, Path::new("C:/repo/src/lib.rs"));
        assert_eq!(result["snapshot_recorded"], true);
        assert_eq!(result["file_path"], "C:/repo/src/lib.rs");

        let mut null_result = Value::Null;
        mark_result_snapshot_recorded(&mut null_result, Path::new("C:/repo/new.rs"));
        assert_eq!(null_result["snapshot_recorded"], true);
        assert_eq!(null_result["file_path"], "C:/repo/new.rs");
    }

    #[tokio::test]
    async fn captures_pre_edit_bytes_for_existing_and_missing_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let existing = dir.path().join("before.txt");
        tokio::fs::write(&existing, "hello before\n")
            .await
            .expect("write");

        let (existed, bytes) = capture_pre_edit_bytes(&existing).await;
        assert!(existed);
        assert_eq!(bytes.as_deref(), Some(b"hello before\n".as_slice()));

        let missing = dir.path().join("missing.txt");
        let (existed, bytes) = capture_pre_edit_bytes(&missing).await;
        assert!(!existed);
        assert!(bytes.is_none());
    }
}

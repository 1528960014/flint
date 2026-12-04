//! Persisted Workspace record types shared by the live service and offline import.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

pub use openbitfun_runtime_ports::RelatedPath;

/// Workspace type.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub enum WorkspaceType {
    RustProject,
    NodeProject,
    PythonProject,
    JavaProject,
    CppProject,
    WebProject,
    MobileProject,
    Other,
}

/// Workspace status.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum WorkspaceStatus {
    Active,
    Inactive,
    Loading,
    Error,
    Archived,
}

pub use openbitfun_core_types::WorkspaceKind;

/// Stable identity of the assistant workspace that owns the primary role.
///
/// Local workspace ids are derived from canonical storage paths, so the primary
/// selection is persisted using the assistant identity instead of that path-derived id.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PrimaryAssistantKey {
    BuiltIn,
    Named { assistant_id: String },
}

impl PrimaryAssistantKey {
    pub fn from_workspace(workspace: &WorkspaceInfo) -> Option<Self> {
        if workspace.workspace_kind != WorkspaceKind::Assistant {
            return None;
        }
        Some(match workspace.assistant_id.as_deref() {
            Some(assistant_id) if !assistant_id.trim().is_empty() => Self::Named {
                assistant_id: assistant_id.trim().to_string(),
            },
            _ => Self::BuiltIn,
        })
    }

    pub fn matches(&self, workspace: &WorkspaceInfo) -> bool {
        if workspace.workspace_kind != WorkspaceKind::Assistant {
            return false;
        }
        match (self, workspace.assistant_id.as_deref()) {
            (Self::BuiltIn, None) => true,
            (Self::Named { assistant_id }, Some(candidate)) => assistant_id == candidate,
            _ => false,
        }
    }
}

/// Parsed agent identity fields from `IDENTITY.md` frontmatter.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceIdentity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creature: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vibe: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
}

/// Git worktree metadata attached to a workspace.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceWorktreeInfo {
    /// Authoritative project relationship. `main_repo_path` remains an IO projection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_workspace_id: Option<String>,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub main_repo_path: String,
    pub is_main: bool,
}

/// Workspace metadata.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceInfo {
    pub id: String,
    pub name: String,
    #[serde(rename = "rootPath")]
    pub root_path: PathBuf,
    #[serde(rename = "workspaceType")]
    pub workspace_type: WorkspaceType,
    #[serde(rename = "workspaceKind", default)]
    pub workspace_kind: WorkspaceKind,
    #[serde(
        rename = "assistantId",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub assistant_id: Option<String>,
    /// Execution engine for an Assistant workspace. `None` or `Some("builtin")`
    /// uses Flint's built-in Rust kernel; any other non-empty value (e.g.
    /// `"antigravity"`, `"claude-code"`, `"codex"`, `"opencode"`, `"cursor"`)
    /// routes sessions to the corresponding ACP harness client.
    #[serde(
        rename = "harnessType",
        alias = "harness_type",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub harness_type: Option<String>,
    /// Optional default model ID for an ACP harness-backed Assistant.
    #[serde(
        rename = "harnessModelId",
        alias = "harness_model_id",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub harness_model_id: Option<String>,
    /// Optional isolated profile directory for an ACP harness-backed Assistant
    /// (e.g. `--gemini-dir` for Antigravity).
    #[serde(
        rename = "harnessProfileDir",
        alias = "harness_profile_dir",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub harness_profile_dir: Option<String>,
    pub status: WorkspaceStatus,
    pub languages: Vec<String>,
    #[serde(rename = "openedAt")]
    pub opened_at: chrono::DateTime<chrono::Utc>,
    #[serde(rename = "lastAccessed")]
    pub last_accessed: chrono::DateTime<chrono::Utc>,
    pub description: Option<String>,
    pub tags: Vec<String>,
    pub statistics: Option<WorkspaceStatistics>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<WorkspaceIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<WorkspaceWorktreeInfo>,
    #[serde(rename = "relatedPaths", default)]
    pub related_paths: Vec<RelatedPath>,
    pub metadata: HashMap<String, serde_json::Value>,
}

impl WorkspaceInfo {
    /// Workspace owning this execution workspace's sessions.
    pub fn project_workspace_id(&self) -> Result<&str, String> {
        if self.workspace_kind != WorkspaceKind::Remote {
            if let Some(tree) = self.worktree.as_ref().filter(|tree| !tree.is_main) {
                return tree
                    .main_workspace_id
                    .as_deref()
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| {
                        format!(
                            "Workspace '{}' has an unresolved project workspace ID",
                            self.id
                        )
                    });
            }
        }
        Ok(&self.id)
    }

    /// Select the filesystem provider from the authoritative workspace kind.
    /// Paths and stale SSH metadata never change a local workspace into a remote one.
    pub fn filesystem_connection_id(&self) -> Result<Option<&str>, String> {
        if self.workspace_kind != WorkspaceKind::Remote {
            return Ok(None);
        }
        self.remote_ssh_connection_id().map(Some).ok_or_else(|| {
            format!(
                "Remote workspace '{}' has no saved SSH connection ID",
                self.id
            )
        })
    }

    /// SSH connection id persisted in [`WorkspaceInfo::metadata`] for remote workspaces.
    pub fn remote_ssh_connection_id(&self) -> Option<&str> {
        self.metadata
            .get("connectionId")
            .and_then(|value| value.as_str())
            .filter(|value| !value.is_empty())
    }

    /// Returns the external ACP harness client id when this workspace is an
    /// Assistant configured with a non-builtin harness.
    pub fn external_acp_harness_id(&self) -> Option<&str> {
        if self.workspace_kind != WorkspaceKind::Assistant {
            return None;
        }
        self.harness_type
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("builtin"))
    }
}

/// Workspace statistics.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceStatistics {
    pub total_files: usize,
    pub total_directories: usize,
    pub total_size_bytes: u64,
    pub file_extensions: HashMap<String, usize>,
    pub last_modified: Option<chrono::DateTime<chrono::Utc>>,
    pub git_info: Option<GitInfo>,
}

/// Git information.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitInfo {
    pub is_git_repo: bool,
    pub current_branch: Option<String>,
    pub remote_url: Option<String>,
    pub has_uncommitted_changes: bool,
    pub total_commits: Option<usize>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_info_round_trips_legacy_and_acp_harness_fields() {
        let now = chrono::Utc::now();
        let legacy_json = serde_json::json!({
            "id": "assistant-1",
            "name": "Legacy Assistant",
            "rootPath": "/tmp/assistant-1",
            "workspaceType": "Other",
            "workspaceKind": "assistant",
            "assistantId": "a1",
            "status": "Active",
            "languages": [],
            "openedAt": now,
            "lastAccessed": now,
            "description": null,
            "tags": [],
            "statistics": null,
            "metadata": {}
        });
        let legacy: WorkspaceInfo = serde_json::from_value(legacy_json).unwrap();
        assert!(legacy.harness_type.is_none());
        assert!(legacy.harness_model_id.is_none());
        assert!(legacy.harness_profile_dir.is_none());
        assert_eq!(legacy.external_acp_harness_id(), None);

        let mut antigravity = legacy.clone();
        antigravity.harness_type = Some("antigravity".into());
        antigravity.harness_model_id = Some("gemini-3.1-pro".into());
        antigravity.harness_profile_dir = Some("/profiles/ashi".into());
        assert_eq!(antigravity.external_acp_harness_id(), Some("antigravity"));

        let wire = serde_json::to_value(&antigravity).unwrap();
        assert_eq!(wire["harnessType"], "antigravity");
        assert_eq!(wire["harnessModelId"], "gemini-3.1-pro");
        assert_eq!(wire["harnessProfileDir"], "/profiles/ashi");

        let restored: WorkspaceInfo = serde_json::from_value(wire).unwrap();
        assert_eq!(restored.harness_type.as_deref(), Some("antigravity"));
        assert_eq!(restored.harness_model_id.as_deref(), Some("gemini-3.1-pro"));
        assert_eq!(
            restored.harness_profile_dir.as_deref(),
            Some("/profiles/ashi")
        );

        let mut builtin = legacy.clone();
        builtin.harness_type = Some("builtin".into());
        assert_eq!(builtin.external_acp_harness_id(), None);

        let mut normal_ws = antigravity.clone();
        normal_ws.workspace_kind = WorkspaceKind::Normal;
        assert_eq!(normal_ws.external_acp_harness_id(), None);
    }
}

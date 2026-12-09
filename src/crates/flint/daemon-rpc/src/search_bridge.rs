//! Real workspace search index bridge for `flint-daemon` backed by
//! [`openbitfun_core::service::search::WorkspaceSearchService`] (managed
//! `flashgrep` daemon).
//!
//! Mirrors Tauri's `src/apps/desktop/src/api/search_api.rs` behavior:
//! - Checks `app.ai_experience.enable_workspace_search`, `flashgrep` binary
//!   availability, and Git worktree + HEAD prerequisite instead of fabricating
//!   completed tasks.
//! - Normalizes non-Git workspace errors to the shared UI-recognized sentence.
//! - Reuses the real `WorkspaceSearchService` session lifecycle and shuts down
//!   spawned `flashgrep` daemons cleanly on `InfraExtStore::shutdown_all`.

use crate::config::ConfigStore;
use openbitfun_core::service::search::{
    set_global_workspace_search_service, workspace_search_daemon_available, WorkspaceSearchService,
};
use openbitfun_core::util::process_manager;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::Mutex;

/// Stable sentence recognized by the frontend when a workspace is not a Git
/// worktree with a HEAD commit (matches `src/apps/desktop/src/api/search_api.rs`).
pub const NON_GIT_WORKSPACE_MESSAGE: &str =
    "Workspace search requires a Git worktree with a HEAD commit";

pub const WORKSPACE_SEARCH_DISABLED_MESSAGE: &str =
    "Workspace search is disabled. Enable it in Settings > Session Config to use accelerated workspace search.";

pub const WORKSPACE_SEARCH_DAEMON_UNAVAILABLE_MESSAGE: &str =
    "Workspace search daemon is unavailable. OpenBitFun will continue using legacy search.";

pub const REMOTE_WORKSPACE_UNSUPPORTED_MESSAGE: &str =
    "Flashgrep is not supported for remote workspaces";

pub fn repo_status_error_message(error: impl std::fmt::Display) -> String {
    let message = error.to_string();
    if message.contains("requires a Git worktree with a HEAD commit") {
        return NON_GIT_WORKSPACE_MESSAGE.to_string();
    }
    format!("Failed to get search repository status: {message}")
}

/// Reads `app.ai_experience.enable_workspace_search` from the daemon's
/// [`ConfigStore`] (defaulting to `false` when unset, matching
/// `AIExperienceConfig::default()`).
pub async fn is_workspace_search_enabled(config_store: &ConfigStore) -> bool {
    for path in [
        "app.ai_experience.enable_workspace_search",
        "app.aiExperience.enableWorkspaceSearch",
    ] {
        if let Ok(val) = config_store.get_path(Some(path)).await {
            if let Some(enabled) = val.as_bool() {
                return enabled;
            }
        }
    }
    false
}

fn check_git_worktree_with_head_sync(repo_root: &Path) -> Result<PathBuf, String> {
    if !repo_root.is_dir() {
        return Err(format!(
            "Workspace root directory does not exist: {}",
            repo_root.display()
        ));
    }
    let output = process_manager::create_command("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(repo_root)
        .output()
        .map_err(|error| format!("git worktree discovery unavailable: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "git worktree discovery exited with {}",
            output.status
        ));
    }
    let root = String::from_utf8_lossy(&output.stdout);
    let root = root.trim();
    if root.is_empty() {
        return Err("git worktree discovery returned an empty root".to_string());
    }
    let worktree_root = dunce::canonicalize(root)
        .map_err(|error| format!("cannot canonicalize Git worktree root: {error}"))?;
    let head = process_manager::create_command("git")
        .args(["rev-parse", "--verify", "HEAD^{commit}"])
        .current_dir(&worktree_root)
        .output()
        .map_err(|error| format!("Git HEAD discovery unavailable: {error}"))?;
    if !head.status.success() {
        return Err("flashgrep requires a Git worktree with a HEAD commit".to_string());
    }
    Ok(worktree_root)
}

/// Checks whether a local directory satisfies flashgrep's Git worktree + HEAD
/// prerequisite without starting the daemon.
pub async fn local_workspace_search_supports_root(root_path: &Path) -> bool {
    let root = root_path.to_path_buf();
    tokio::task::spawn_blocking(move || check_git_worktree_with_head_sync(&root).is_ok())
        .await
        .unwrap_or(false)
}

/// Evaluates whether local workspace search indexing can run for `root_path`.
/// Returns `Some(reason)` whenever disabled, daemon binary missing, or root is
/// not a Git worktree with a HEAD commit.
pub async fn local_workspace_search_unavailable_message(
    config_store: &ConfigStore,
    root_path: &Path,
) -> Option<String> {
    if !is_workspace_search_enabled(config_store).await {
        return Some(WORKSPACE_SEARCH_DISABLED_MESSAGE.to_string());
    }
    if !workspace_search_daemon_available() {
        return Some(WORKSPACE_SEARCH_DAEMON_UNAVAILABLE_MESSAGE.to_string());
    }
    if !local_workspace_search_supports_root(root_path).await {
        return Some(NON_GIT_WORKSPACE_MESSAGE.to_string());
    }
    None
}

/// Lazily initialized wrapper around [`WorkspaceSearchService`] owned by
/// [`crate::infra_ext::InfraExtStore`].
pub struct SearchIndexBridge {
    service: Mutex<Option<Arc<WorkspaceSearchService>>>,
}

impl Default for SearchIndexBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl SearchIndexBridge {
    pub fn new() -> Self {
        Self {
            service: Mutex::new(None),
        }
    }

    async fn get_or_init_service(&self) -> Arc<WorkspaceSearchService> {
        let mut guard = self.service.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Arc::clone(existing);
        }
        let svc = Arc::new(WorkspaceSearchService::new());
        set_global_workspace_search_service(Arc::clone(&svc));
        *guard = Some(Arc::clone(&svc));
        svc
    }

    pub async fn get_repo_status(
        &self,
        config_store: &ConfigStore,
        root_path: &Path,
    ) -> Result<Value, String> {
        if let Some(message) =
            local_workspace_search_unavailable_message(config_store, root_path).await
        {
            return Err(message);
        }
        let svc = self.get_or_init_service().await;
        let status = svc
            .get_index_status(root_path)
            .await
            .map_err(repo_status_error_message)?;
        serde_json::to_value(status)
            .map_err(|e| format!("Failed to serialize search repository status: {e}"))
    }

    pub async fn build_index(
        &self,
        config_store: &ConfigStore,
        root_path: &Path,
    ) -> Result<Value, String> {
        if let Some(message) =
            local_workspace_search_unavailable_message(config_store, root_path).await
        {
            return Err(message);
        }
        let svc = self.get_or_init_service().await;
        let task = svc
            .build_index(root_path)
            .await
            .map_err(|error| format!("Failed to build workspace index: {error}"))?;
        serde_json::to_value(task)
            .map_err(|e| format!("Failed to serialize build index task: {e}"))
    }

    pub async fn rebuild_index(
        &self,
        config_store: &ConfigStore,
        root_path: &Path,
    ) -> Result<Value, String> {
        if let Some(message) =
            local_workspace_search_unavailable_message(config_store, root_path).await
        {
            return Err(message);
        }
        let svc = self.get_or_init_service().await;
        let task = svc
            .rebuild_index(root_path)
            .await
            .map_err(|error| format!("Failed to rebuild workspace index: {error}"))?;
        serde_json::to_value(task)
            .map_err(|e| format!("Failed to serialize rebuild index task: {e}"))
    }

    pub async fn shutdown(&self) {
        let svc = self.service.lock().await.take();
        if let Some(svc) = svc {
            svc.shutdown_all_daemons().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("flint-{prefix}-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn non_git_workspace_error_is_normalized() {
        let raw = "protocol error: indexed daemon workspace requires a Git worktree with a HEAD commit: /tmp/foo";
        assert_eq!(repo_status_error_message(raw), NON_GIT_WORKSPACE_MESSAGE);
    }

    #[test]
    fn other_errors_keep_their_prefix() {
        let raw = "flashgrep daemon timed out";
        assert_eq!(
            repo_status_error_message(raw),
            "Failed to get search repository status: flashgrep daemon timed out"
        );
    }

    #[tokio::test]
    async fn disabled_workspace_search_reports_explicit_unavailable_reason() {
        let dir = make_temp_dir("search-bridge-disabled");
        let cfg_store = ConfigStore::new(dir.join("app.json"));
        let bridge = SearchIndexBridge::new();

        let status_err = bridge
            .get_repo_status(&cfg_store, &dir)
            .await
            .expect_err("disabled workspace search must not report fake ready status");
        assert_eq!(status_err, WORKSPACE_SEARCH_DISABLED_MESSAGE);

        let build_err = bridge
            .build_index(&cfg_store, &dir)
            .await
            .expect_err("disabled workspace search must not fabricate completed build task");
        assert_eq!(build_err, WORKSPACE_SEARCH_DISABLED_MESSAGE);

        let rebuild_err = bridge
            .rebuild_index(&cfg_store, &dir)
            .await
            .expect_err("disabled workspace search must not fabricate completed rebuild task");
        assert_eq!(rebuild_err, WORKSPACE_SEARCH_DISABLED_MESSAGE);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn git_worktree_prerequisite_distinguishes_non_git_and_committed_repo() {
        let non_git = make_temp_dir("search-bridge-nongit");
        assert!(!local_workspace_search_supports_root(&non_git).await);

        let git_repo = make_temp_dir("search-bridge-git");
        let init_ok = process_manager::create_command("git")
            .args(["init", "--quiet"])
            .current_dir(&git_repo)
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if init_ok {
            // Without HEAD commit, still unsupported.
            assert!(!local_workspace_search_supports_root(&git_repo).await);

            fs::write(git_repo.join("README.md"), "# test\n").expect("write readme");
            let _ = process_manager::create_command("git")
                .args(["add", "README.md"])
                .current_dir(&git_repo)
                .status();
            let committed = process_manager::create_command("git")
                .args([
                    "-c",
                    "user.name=Flint Test",
                    "-c",
                    "user.email=flint-test@example.invalid",
                    "commit",
                    "--quiet",
                    "-m",
                    "init",
                ])
                .current_dir(&git_repo)
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            if committed {
                assert!(local_workspace_search_supports_root(&git_repo).await);
            }
        }

        let _ = fs::remove_dir_all(&non_git);
        let _ = fs::remove_dir_all(&git_repo);
    }
}

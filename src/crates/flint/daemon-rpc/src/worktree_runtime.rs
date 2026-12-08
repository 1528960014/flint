//! Zero-Tauri isolated Git worktree manager and unified worker runtime for
//! `flint-daemon`.
//!
//! Responsibilities:
//! - Create, inspect, auto-commit, merge, and clean up isolated Git worktrees
//!   for Super-Agent L0 write workers and isolated standalone background workers
//!   under `<repo_root>/.flint-worktrees/<worktree_id>` (automatically excluded
//!   via `<git-common-dir>/info/exclude` so the main checkout stays clean).
//! - Provide cross-platform async `git` helpers (`CREATE_NO_WINDOW` on Windows,
//!   per-repository async locking to serialize concurrent worktree/merge ops).
//! - Maintain [`DaemonWorkerRuntime`], a unified live view + transcript store
//!   covering standalone background workers, Super-Agent L0 workers (`wrk_*`),
//!   and Super-Agent delegations (`dlg_*`) for `flint_worker_*` RPC commands.

use crate::config::atomic_write_json;
use chrono::Utc;
use dashmap::DashMap;
use flint_super_agent::{DelegationRecord, DelegationStatus, WorkerRunRecord, WorkerRunStatus};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex as StdMutex, Weak};
use tokio::sync::{Mutex, OwnedMutexGuard};
use uuid::Uuid;

/// Host event emitted whenever a background worker or Super-Agent worker/delegation
/// changes status or metadata (matches desktop `flint_api/workers.rs` and web-ui).
pub const WORKER_UPDATED_EVENT: &str = "flint://worker-updated";

/// Directory name inside a repository root holding daemon-managed isolated worktrees.
pub const FLINT_WORKTREES_DIR: &str = ".flint-worktrees";

const WORKTREE_EXCLUDE_PATTERN: &str = ".flint-worktrees/";
const MAX_TRANSCRIPT_BYTES: usize = 128 * 1024;
const MAX_REPORT_CHARS: usize = 1_600;
const FALLBACK_GIT_USER_NAME: &str = "Flint Worker";
const FALLBACK_GIT_USER_EMAIL: &str = "worker@flint.local";

static REPOSITORY_LOCKS: LazyLock<StdMutex<HashMap<PathBuf, Weak<Mutex<()>>>>> =
    LazyLock::new(|| StdMutex::new(HashMap::new()));

// ============================================================================
// Git Process & Repository Locking Helpers
// ============================================================================

/// Builds a non-interactive async `git` command rooted at `root` with
/// `CREATE_NO_WINDOW` on Windows so daemon Git calls never flash console windows.
pub fn git_command(root: &str) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new("git");
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.arg("-C")
        .arg(root)
        .arg("-c")
        .arg("core.quotepath=false")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("LC_MESSAGES", "C")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    cmd
}

pub async fn git_output(root: &str, args: &[&str]) -> Result<std::process::Output, String> {
    git_command(root)
        .args(args)
        .output()
        .await
        .map_err(|err| format!("Failed to invoke git {}: {err}", args.first().copied().unwrap_or("")))
}

pub fn git_error(operation: &str, output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let detail = if stderr.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    format!("git {operation} failed ({}): {detail}", output.status)
}

pub async fn git_checked(root: &str, args: &[&str]) -> Result<String, String> {
    let output = git_output(root, args).await?;
    if !output.status.success() {
        return Err(git_error(args.first().copied().unwrap_or("git"), &output));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Acquires an exclusive async lock keyed by canonical `--git-common-dir` so
/// concurrent worktree creation, merges, and cleanup on the same repository are
/// serialized cleanly.
pub async fn lock_repository(root: &str) -> Result<OwnedMutexGuard<()>, String> {
    let common = git_checked(
        root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    let common = dunce::canonicalize(Path::new(common.trim_end_matches(['\r', '\n'])))
        .map_err(|err| format!("Cannot resolve Git repository: {err}"))?;
    let lock = {
        let mut locks = REPOSITORY_LOCKS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        locks.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = locks.get(&common).and_then(Weak::upgrade) {
            existing
        } else {
            let fresh = Arc::new(Mutex::new(()));
            locks.insert(common, Arc::downgrade(&fresh));
            fresh
        }
    };
    Ok(lock.lock_owned().await)
}

pub async fn symbolic_head(root: &str) -> Result<String, String> {
    git_checked(root, &["symbolic-ref", "HEAD"])
        .await
        .map(|value| value.trim().to_owned())
}

pub async fn commit_oid(root: &str, git_ref: &str) -> Result<String, String> {
    git_checked(root, &["rev-parse", "--verify", git_ref])
        .await
        .map(|value| value.trim().to_owned())
}

pub async fn list_conflicting_files(root: &str) -> Result<Vec<String>, String> {
    Ok(
        git_checked(root, &["diff", "--name-only", "-z", "--diff-filter=U"])
            .await?
            .split_terminator('\0')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
    )
}

async fn has_git_config(root: &str, key: &str) -> bool {
    git_output(root, &["config", "--get", key])
        .await
        .ok()
        .is_some_and(|out| {
            out.status.success() && !String::from_utf8_lossy(&out.stdout).trim().is_empty()
        })
}

async fn git_output_with_fallback_identity(
    root: &str,
    args: &[&str],
) -> Result<std::process::Output, String> {
    let mut cmd = git_command(root);
    if !has_git_config(root, "user.name").await {
        cmd.arg("-c")
            .arg(format!("user.name={FALLBACK_GIT_USER_NAME}"));
    }
    if !has_git_config(root, "user.email").await {
        cmd.arg("-c")
            .arg(format!("user.email={FALLBACK_GIT_USER_EMAIL}"));
    }
    cmd.args(args)
        .output()
        .await
        .map_err(|err| format!("Failed to invoke git {}: {err}", args.first().copied().unwrap_or("")))
}

async fn git_branch_exists(root: &str, branch: &str) -> bool {
    let ref_name = format!("refs/heads/{branch}");
    git_output(root, &["show-ref", "--verify", "--quiet", &ref_name])
        .await
        .ok()
        .is_some_and(|out| out.status.success())
}

fn canonical_path_lossy(path: &Path) -> String {
    dunce::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn sanitize_slug(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if matches!(ch, '-' | '_' | ' ' | '/' | '.') {
            if !out.is_empty() && !prev_dash {
                out.push('-');
                prev_dash = true;
            }
        }
        if out.len() >= max_len {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

fn sanitize_branch_name(hint: Option<&str>, worker_id: &str) -> String {
    if let Some(raw) = hint.map(str::trim).filter(|s| !s.is_empty()) {
        let stripped = raw.strip_prefix("refs/heads/").unwrap_or(raw);
        let stripped = stripped.strip_prefix("flint/").unwrap_or(stripped);
        let slug = sanitize_slug(stripped, 44);
        if !slug.is_empty() {
            return format!("flint/{slug}");
        }
    }
    let id_slug = sanitize_slug(worker_id, 36);
    if id_slug.is_empty() {
        format!("flint/worker-{}", &Uuid::new_v4().simple().to_string()[..8])
    } else {
        format!("flint/{id_slug}")
    }
}

fn sanitize_worktree_id(worker_id: &str) -> String {
    let slug = sanitize_slug(worker_id, 40);
    if slug.is_empty() {
        format!("wt-{}", &Uuid::new_v4().simple().to_string()[..8])
    } else if slug.starts_with("wt-") {
        slug
    } else {
        format!("wt-{slug}")
    }
}

async fn ensure_git_exclude_worktrees_dir(repo_root: &str) -> Result<(), String> {
    let common_dir = git_checked(
        repo_root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    let exclude_path = Path::new(common_dir.trim_end_matches(['\r', '\n']))
        .join("info")
        .join("exclude");
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        if let Some(parent) = exclude_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("Failed to create git info dir: {err}"))?;
        }
        let existing = fs::read_to_string(&exclude_path).unwrap_or_default();
        if existing
            .lines()
            .any(|line| line.trim() == WORKTREE_EXCLUDE_PATTERN || line.trim() == FLINT_WORKTREES_DIR)
        {
            return Ok(());
        }
        let mut updated = existing;
        if !updated.is_empty() && !updated.ends_with('\n') {
            updated.push('\n');
        }
        updated.push_str(WORKTREE_EXCLUDE_PATTERN);
        updated.push('\n');
        fs::write(&exclude_path, updated)
            .map_err(|err| format!("Failed to update git exclude file: {err}"))?;
        Ok(())
    })
    .await
    .map_err(|err| format!("Git exclude task failed: {err}"))?
}

// ============================================================================
// Porcelain Worktree Parsing & Verification
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PorcelainWorktreeEntry {
    pub path: String,
    pub branch: Option<String>,
    pub is_main: bool,
    pub is_prunable: bool,
}

pub fn parse_worktree_porcelain(stdout: &str) -> Vec<PorcelainWorktreeEntry> {
    let mut list = Vec::new();
    let mut current: Option<PorcelainWorktreeEntry> = None;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            if let Some(wt) = current.take() {
                list.push(wt);
            }
            continue;
        }
        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(wt) = current.take() {
                list.push(wt);
            }
            let is_main = list.is_empty();
            current = Some(PorcelainWorktreeEntry {
                path: path.trim().to_string(),
                branch: None,
                is_main,
                is_prunable: false,
            });
        } else if let Some(wt) = current.as_mut() {
            if let Some(branch_ref) = line.strip_prefix("branch ") {
                let trimmed = branch_ref.trim();
                let clean = trimmed.strip_prefix("refs/heads/").unwrap_or(trimmed);
                wt.branch = Some(clean.to_string());
            } else if line == "prunable" || line.starts_with("prunable ") {
                wt.is_prunable = true;
            }
        }
    }
    if let Some(wt) = current {
        list.push(wt);
    }
    list
}

/// Verifies that `path` is a real, non-main, non-prunable Git worktree belonging
/// to the Git repository rooted at `source`.
pub async fn verify_isolated_worktree(
    source: Option<&str>,
    id: Option<&str>,
    path: Option<&str>,
) -> Result<(String, PorcelainWorktreeEntry), String> {
    let invalid = "Cannot verify an isolated Git worktree";
    let source = source
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or(invalid)?;
    if let Some(raw_id) = id {
        if raw_id.trim().is_empty() {
            return Err(invalid.to_string());
        }
    }
    let path = path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or(invalid)?;

    let actual_dir = dunce::canonicalize(Path::new(path))
        .map_err(|err| format!("{invalid}: {path}: {err}"))?;
    let source_dir = dunce::canonicalize(Path::new(source))
        .map_err(|err| format!("{invalid}: {source}: {err}"))?;
    let toplevel = git_checked(source, &["rev-parse", "--show-toplevel"])
        .await
        .map_err(|err| format!("{invalid}: {err}"))?;
    let project = toplevel.trim().to_string();
    let project_dir = dunce::canonicalize(Path::new(&project))
        .map_err(|err| format!("{invalid}: {err}"))?;

    if !actual_dir.is_dir() || actual_dir == source_dir || actual_dir == project_dir {
        return Err(invalid.to_string());
    }

    let porcelain = git_checked(&project, &["worktree", "list", "--porcelain"])
        .await
        .map_err(|err| format!("{invalid}: {err}"))?;
    let entries = parse_worktree_porcelain(&porcelain);
    let main_dir = entries
        .iter()
        .find(|wt| wt.is_main)
        .and_then(|wt| dunce::canonicalize(Path::new(&wt.path)).ok());
    if main_dir.as_ref() == Some(&actual_dir) {
        return Err(invalid.to_string());
    }

    let worktree = entries
        .into_iter()
        .find(|wt| {
            !wt.is_main
                && !wt.is_prunable
                && dunce::canonicalize(Path::new(&wt.path)).ok().as_ref() == Some(&actual_dir)
        })
        .ok_or_else(|| invalid.to_string())?;
    Ok((project, worktree))
}

// ============================================================================
// Daemon Worktree Registry & Claim Cleanup Helpers
// ============================================================================

pub fn remove_worktree_from_daemon_registry(
    base_dir: &Path,
    worktree_id: Option<&str>,
    path: &str,
) {
    let reg_path = base_dir.join("worktrees").join("registry.json");
    if !reg_path.is_file() {
        return;
    }
    let Ok(raw) = fs::read_to_string(&reg_path) else {
        return;
    };
    let Ok(mut doc) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let norm_target = dunce::canonicalize(Path::new(path)).ok();
    let mut changed = false;
    if let Some(entries) = doc.get_mut("entries").and_then(Value::as_array_mut) {
        let before = entries.len();
        entries.retain(|entry| {
            let id_match = worktree_id.is_some_and(|wid| {
                entry.get("worktreeId").and_then(Value::as_str) == Some(wid)
            });
            let path_match = entry
                .get("path")
                .and_then(Value::as_str)
                .and_then(|p| dunce::canonicalize(Path::new(p)).ok())
                .is_some_and(|p| Some(p) == norm_target);
            !(id_match || path_match)
        });
        if entries.len() != before {
            changed = true;
        }
    }
    if let (Some(wid), Some(receipts)) = (
        worktree_id,
        doc.get_mut("requestReceipts").and_then(Value::as_object_mut),
    ) {
        let before = receipts.len();
        receipts.retain(|_, v| v.as_str() != Some(wid));
        if receipts.len() != before {
            changed = true;
        }
    }
    if changed {
        let _ = atomic_write_json(&reg_path, &doc);
    }
}

pub async fn release_git_claim_file_if_present(
    root: &str,
    worktree_id: Option<&str>,
    worktree_path: &str,
    claim_key: &str,
) -> Result<(), String> {
    let common_dir = git_checked(
        root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    let claim_registry = Path::new(common_dir.trim())
        .join("flint-worktrees")
        .join("registry.json");
    if !claim_registry.is_file() {
        return Ok(());
    }
    let wt_canon = dunce::canonicalize(Path::new(worktree_path)).ok();
    let wid = worktree_id.map(str::to_string);
    let key = claim_key.to_string();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let raw = fs::read_to_string(&claim_registry)
            .map_err(|err| format!("Failed to read worktree claim registry: {err}"))?;
        let mut doc: Value = serde_json::from_str(&raw)
            .map_err(|err| format!("Invalid worktree claim registry: {err}"))?;
        let mut modified = false;
        if let Some(items) = doc.get_mut("worktrees").and_then(Value::as_array_mut) {
            for item in items {
                let id_matches = wid.as_deref().is_some_and(|expected| {
                    item.get("worktreeId").and_then(Value::as_str) == Some(expected)
                });
                let path_matches = item
                    .get("path")
                    .and_then(Value::as_str)
                    .and_then(|p| dunce::canonicalize(Path::new(p)).ok())
                    .is_some_and(|p| Some(p) == wt_canon);
                if (id_matches || path_matches)
                    && item.get("claimedBy").and_then(Value::as_str) == Some(key.as_str())
                {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("claimedBy".to_string(), Value::Null);
                        modified = true;
                    }
                }
            }
        }
        if modified {
            atomic_write_json(&claim_registry, &doc)?;
        }
        Ok(())
    })
    .await
    .map_err(|err| format!("Claim release task failed: {err}"))?
}

// ============================================================================
// DaemonWorktreeManager
// ============================================================================

/// Handle describing an isolated Git worktree created for a daemon worker.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IsolatedWorktreeHandle {
    pub worktree_id: String,
    pub worktree_path: String,
    pub branch: String,
    pub base_ref: String,
    pub repo_root: String,
}

/// Summary returned after cleanly merging a worker worktree into the main repo.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MergeWorktreeResult {
    pub target_ref: String,
    pub merge_commit: String,
    pub note: String,
}

/// Zero-Tauri Git worktree lifecycle manager for daemon workers.
#[derive(Debug, Clone, Default)]
pub struct DaemonWorktreeManager {
    base_dir: Option<PathBuf>,
}

impl DaemonWorktreeManager {
    pub fn new(base_dir: Option<PathBuf>) -> Self {
        Self { base_dir }
    }

    pub fn base_dir(&self) -> Option<&Path> {
        self.base_dir.as_deref()
    }

    /// Creates a new isolated Git worktree for `worker_id` under
    /// `<repo_root>/.flint-worktrees/<worktree_id>` on a dedicated branch.
    pub async fn create_isolated_worktree(
        &self,
        repo_root: &str,
        worker_id: &str,
        base_ref: Option<&str>,
        branch_hint: Option<&str>,
    ) -> Result<IsolatedWorktreeHandle, String> {
        let trimmed_root = repo_root.trim();
        if trimmed_root.is_empty() {
            return Err("Repository root path is required to create an isolated worktree".into());
        }
        let toplevel_raw = git_checked(trimmed_root, &["rev-parse", "--show-toplevel"])
            .await
            .map_err(|err| format!("Target directory is not a Git repository: {err}"))?;
        let toplevel = canonical_path_lossy(Path::new(toplevel_raw.trim()));

        let _guard = lock_repository(&toplevel).await?;

        let requested_base = base_ref.map(str::trim).filter(|s| !s.is_empty());
        let base_target = requested_base.unwrap_or("HEAD");
        let base_commit = commit_oid(&toplevel, base_target)
            .await
            .map_err(|err| format!("Cannot resolve base ref '{base_target}': {err}"))?;
        let resolved_base_ref = if let Some(explicit) = requested_base {
            explicit.to_string()
        } else {
            git_output(&toplevel, &["symbolic-ref", "--short", "HEAD"])
                .await
                .ok()
                .filter(|out| out.status.success())
                .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| base_commit.clone())
        };

        ensure_git_exclude_worktrees_dir(&toplevel).await?;

        let base_wt_id = sanitize_worktree_id(worker_id);
        let worktrees_parent = Path::new(&toplevel).join(FLINT_WORKTREES_DIR);
        tokio::fs::create_dir_all(&worktrees_parent)
            .await
            .map_err(|err| format!("Failed to create worktrees directory: {err}"))?;

        let mut worktree_id = base_wt_id.clone();
        let mut worktree_dir = worktrees_parent.join(&worktree_id);
        let mut dir_suffix = 2usize;
        while worktree_dir.exists() {
            worktree_id = format!("{base_wt_id}-{dir_suffix}");
            worktree_dir = worktrees_parent.join(&worktree_id);
            dir_suffix += 1;
        }

        let base_branch = sanitize_branch_name(branch_hint, worker_id);
        let mut branch = base_branch.clone();
        let mut branch_suffix = 2usize;
        while git_branch_exists(&toplevel, &branch).await {
            branch = format!("{base_branch}-{branch_suffix}");
            branch_suffix += 1;
        }

        let wt_str = worktree_dir.to_string_lossy().into_owned();
        git_checked(
            &toplevel,
            &["worktree", "add", "-b", &branch, &wt_str, &base_commit],
        )
        .await
        .map_err(|err| format!("Failed to create isolated Git worktree: {err}"))?;

        let final_wt_path = canonical_path_lossy(&worktree_dir);
        Ok(IsolatedWorktreeHandle {
            worktree_id,
            worktree_path: final_wt_path,
            branch,
            base_ref: resolved_base_ref,
            repo_root: toplevel,
        })
    }

    /// Inspects committed + unstaged + untracked changes inside `worktree_path`
    /// relative to `base_ref` (or the main repository branch / `HEAD` when omitted).
    pub async fn inspect_worktree_diff(
        &self,
        worktree_path: &str,
        base_ref: Option<&str>,
    ) -> Result<(Vec<String>, String), String> {
        inspect_worktree_diff(worktree_path, base_ref).await
    }

    /// Stages and commits any dirty tracked/untracked changes in `worktree_path`
    /// onto its current branch. Returns `Ok(true)` if a commit was created or
    /// `Ok(false)` if the worktree was already clean.
    pub async fn commit_dirty_worktree_changes(
        &self,
        worktree_path: &str,
        commit_message: &str,
    ) -> Result<bool, String> {
        commit_dirty_worktree_changes(worktree_path, commit_message).await
    }

    /// Auto-commits any dirty worker changes in `worktree_path`, cleanly merges
    /// `branch` into `repo_root`, aborts cleanly on merge conflict without leaving
    /// `repo_root` corrupted, and removes the worktree + temporary branch on success.
    pub async fn merge_worktree_into_repo(
        &self,
        repo_root: &str,
        worktree_path: &str,
        branch: &str,
    ) -> Result<MergeWorktreeResult, String> {
        let (project, worktree) =
            verify_isolated_worktree(Some(repo_root), None, Some(worktree_path)).await?;
        let clean_branch = branch.trim();
        if clean_branch.is_empty() || worktree.branch.as_deref() != Some(clean_branch) {
            return Err("Worker branch does not match the isolated worktree".into());
        }

        let _guard = lock_repository(&project).await?;

        // 1. Auto-commit any dirty changes inside the worktree onto the worker branch.
        commit_dirty_worktree_changes(
            &worktree.path,
            &format!("flint(worker): commit changes from {clean_branch}"),
        )
        .await?;

        // 2. Ensure main repo is clean and not mid-merge.
        let merge_head_raw = git_checked(
            &project,
            &[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "MERGE_HEAD",
            ],
        )
        .await?;
        let merge_head = Path::new(merge_head_raw.trim());
        if merge_head.try_exists().map_err(|e| e.to_string())?
            || !list_conflicting_files(&project).await?.is_empty()
        {
            return Err(
                "The repository already has a merge or unresolved conflicts; finish it before merging"
                    .into(),
            );
        }
        if !git_checked(&project, &["status", "--porcelain", "--untracked-files=no"])
            .await?
            .is_empty()
        {
            return Err(
                "The target checkout has uncommitted changes; commit or stash them before merging"
                    .into(),
            );
        }

        let target_ref = symbolic_head(&project).await?;
        let source_ref = format!("refs/heads/{clean_branch}");
        if target_ref == source_ref {
            return Err("Worker branch cannot be merged into itself".into());
        }
        let source_oid = commit_oid(&worktree.path, "HEAD").await?;

        // 3. Merge worker branch into main checkout.
        let output = git_output_with_fallback_identity(
            &project,
            &["merge", "--no-ff", "--no-edit", "--", &source_oid],
        )
        .await?;

        if !output.status.success() {
            let conflicts = list_conflicting_files(&project).await.unwrap_or_default();
            if !conflicts.is_empty() || merge_head.try_exists().unwrap_or(false) {
                let _ = git_checked(&project, &["merge", "--abort"]).await;
                return Err(format!(
                    "Merge conflict while merging {clean_branch} (aborted cleanly; conflicting files: {})",
                    conflicts.join(", ")
                ));
            }
            return Err(git_error("merge", &output));
        }

        let merge_commit = commit_oid(&project, &target_ref).await?;

        // 4. Clean up worktree and temporary branch after successful merge.
        cleanup_worktree_unlocked(
            &project,
            &worktree.path,
            Some(clean_branch),
            self.base_dir.as_deref(),
            None,
        )
        .await?;

        Ok(MergeWorktreeResult {
            target_ref,
            merge_commit,
            note: format!("Merged branch {clean_branch}"),
        })
    }

    /// Safely removes an isolated worktree (`git worktree remove --force` +
    /// fallback fs cleanup + `git worktree prune`) and deletes its temporary branch.
    pub async fn cleanup_worktree(
        &self,
        repo_root: &str,
        worktree_path: &str,
        branch: Option<&str>,
    ) -> Result<(), String> {
        cleanup_worktree_with_base(
            repo_root,
            worktree_path,
            branch,
            self.base_dir.as_deref(),
            None,
        )
        .await
    }

    /// Variant of [`Self::cleanup_worktree`] that also removes `worktree_id` from
    /// the daemon's `worktrees/registry.json` when `base_dir` is configured.
    pub async fn cleanup_worktree_with_id(
        &self,
        repo_root: &str,
        worktree_path: &str,
        branch: Option<&str>,
        worktree_id: Option<&str>,
    ) -> Result<(), String> {
        cleanup_worktree_with_base(
            repo_root,
            worktree_path,
            branch,
            self.base_dir.as_deref(),
            worktree_id,
        )
        .await
    }
}

/// Standalone convenience helper to create an isolated Git worktree under
/// `<repo_root>/.flint-worktrees/<worktree_id>`.
pub async fn create_isolated_worktree(
    repo_root: &str,
    worker_id: &str,
    base_ref: Option<&str>,
    branch_hint: Option<&str>,
) -> Result<IsolatedWorktreeHandle, String> {
    DaemonWorktreeManager::default()
        .create_isolated_worktree(repo_root, worker_id, base_ref, branch_hint)
        .await
}

/// Inspects committed, staged, unstaged, and untracked changes in `worktree_path`
/// relative to `base_ref`, returning `(files_changed, diff_stats)`.
pub async fn inspect_worktree_diff(
    worktree_path: &str,
    base_ref: Option<&str>,
) -> Result<(Vec<String>, String), String> {
    let wt = worktree_path.trim();
    if wt.is_empty() || !Path::new(wt).is_dir() {
        return Err(format!("Worktree directory does not exist: {worktree_path}"));
    }

    // Resolve the comparison base commit:
    // 1. Explicit `base_ref` -> `git merge-base <base_ref> HEAD` (fallback `<base_ref>`)
    // 2. Otherwise main worktree's branch -> `git merge-base <main_branch> HEAD`
    // 3. Fallback `HEAD`
    let base_commit = if let Some(explicit) = base_ref.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(mb) = git_checked(wt, &["merge-base", explicit, "HEAD"]).await {
            mb.trim().to_string()
        } else if let Ok(oid) = commit_oid(wt, explicit).await {
            oid
        } else {
            "HEAD".to_string()
        }
    } else {
        let main_branch = git_checked(wt, &["worktree", "list", "--porcelain"])
            .await
            .ok()
            .and_then(|out| {
                parse_worktree_porcelain(&out)
                    .into_iter()
                    .find(|entry| entry.is_main)
                    .and_then(|entry| entry.branch)
            });
        if let Some(mb_branch) = main_branch {
            git_checked(wt, &["merge-base", &mb_branch, "HEAD"])
                .await
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "HEAD".to_string())
        } else {
            "HEAD".to_string()
        }
    };

    let mut files = BTreeSet::new();

    // Tracked changes (committed on worker branch + staged + unstaged working tree) vs base.
    if let Ok(name_only) = git_checked(wt, &["diff", "--name-only", "-z", &base_commit]).await {
        for path in name_only.split_terminator('\0').filter(|s| !s.is_empty()) {
            files.insert(path.to_string());
        }
    }

    // Untracked non-ignored files created in the worktree.
    let mut untracked = Vec::new();
    if let Ok(others) = git_checked(wt, &["ls-files", "--others", "--exclude-standard", "-z"]).await
    {
        for path in others.split_terminator('\0').filter(|s| !s.is_empty()) {
            if files.insert(path.to_string()) {
                untracked.push(path.to_string());
            }
        }
    }

    let tracked_stat = git_checked(wt, &["diff", "--stat", &base_commit])
        .await
        .unwrap_or_default();
    let mut diff_stats = tracked_stat.trim_end().to_string();

    if !untracked.is_empty() {
        let mut extra_lines = Vec::with_capacity(untracked.len() + 1);
        for rel in &untracked {
            let line_count = fs::read_to_string(Path::new(wt).join(rel))
                .map(|content| content.lines().count())
                .unwrap_or(0);
            extra_lines.push(format!(" {rel} | +{line_count} (new file)"));
        }
        if !diff_stats.is_empty() {
            diff_stats.push('\n');
        }
        diff_stats.push_str(&extra_lines.join("\n"));
    }

    Ok((files.into_iter().collect(), diff_stats))
}

/// Auto-commits dirty tracked/untracked edits inside `worktree_path` onto its
/// checked-out branch so review snapshots and merges include every worker edit.
pub async fn commit_dirty_worktree_changes(
    worktree_path: &str,
    commit_message: &str,
) -> Result<bool, String> {
    let wt = worktree_path.trim();
    if wt.is_empty() || !Path::new(wt).is_dir() {
        return Err(format!("Worktree directory does not exist: {worktree_path}"));
    }
    let status = git_checked(wt, &["status", "--porcelain"]).await?;
    if status.trim().is_empty() {
        return Ok(false);
    }
    git_checked(wt, &["add", "-A"]).await?;
    // Re-check staged diff in case ignored/empty changes produced nothing to commit.
    let cached = git_checked(wt, &["diff", "--cached", "--name-only"]).await?;
    if cached.trim().is_empty() {
        return Ok(false);
    }
    let msg = if commit_message.trim().is_empty() {
        "flint(worker): commit worktree changes"
    } else {
        commit_message.trim()
    };
    let output = git_output_with_fallback_identity(wt, &["commit", "-m", msg]).await?;
    if !output.status.success() {
        return Err(git_error("commit", &output));
    }
    Ok(true)
}

/// Standalone convenience helper to merge an isolated worktree branch into `repo_root`
/// and clean up the worktree + branch on success.
pub async fn merge_worktree_into_repo(
    repo_root: &str,
    worktree_path: &str,
    branch: &str,
) -> Result<MergeWorktreeResult, String> {
    DaemonWorktreeManager::default()
        .merge_worktree_into_repo(repo_root, worktree_path, branch)
        .await
}

/// Standalone convenience helper to clean up an isolated worktree and its branch.
pub async fn cleanup_worktree(
    repo_root: &str,
    worktree_path: &str,
    branch: Option<&str>,
) -> Result<(), String> {
    cleanup_worktree_with_base(repo_root, worktree_path, branch, None, None).await
}

async fn cleanup_worktree_with_base(
    repo_root: &str,
    worktree_path: &str,
    branch: Option<&str>,
    base_dir: Option<&Path>,
    worktree_id: Option<&str>,
) -> Result<(), String> {
    let trimmed_root = repo_root.trim();
    let trimmed_wt = worktree_path.trim();
    if trimmed_root.is_empty() || trimmed_wt.is_empty() {
        return Ok(());
    }
    let toplevel = git_checked(trimmed_root, &["rev-parse", "--show-toplevel"])
        .await
        .map(|s| canonical_path_lossy(Path::new(s.trim())))
        .unwrap_or_else(|_| canonical_path_lossy(Path::new(trimmed_root)));

    let _guard = lock_repository(&toplevel).await.ok();
    cleanup_worktree_unlocked(&toplevel, trimmed_wt, branch, base_dir, worktree_id).await
}

/// Internal cleanup helper that assumes the caller already holds the repo lock
/// (if the repo is valid). Never removes the main repository checkout.
pub(crate) async fn cleanup_worktree_unlocked(
    repo_root: &str,
    worktree_path: &str,
    branch: Option<&str>,
    base_dir: Option<&Path>,
    worktree_id: Option<&str>,
) -> Result<(), String> {
    let wt_path = Path::new(worktree_path);
    let repo_canon = dunce::canonicalize(Path::new(repo_root)).ok();
    let wt_canon = dunce::canonicalize(wt_path).ok();

    if repo_canon.is_some() && wt_canon == repo_canon {
        return Err("Refusing to remove the main repository checkout as a worktree".into());
    }

    if wt_path.exists() {
        let remove_res =
            git_checked(repo_root, &["worktree", "remove", "--force", worktree_path]).await;
        if remove_res.is_err() || wt_path.exists() {
            // Fallback filesystem removal (e.g., broken/partially removed worktree)
            let _ = tokio::fs::remove_dir_all(wt_path).await;
        }
    }

    let _ = git_checked(repo_root, &["worktree", "prune"]).await;

    // Best-effort removal of empty `.flint-worktrees` parent directory.
    if let Some(parent) = wt_path.parent() {
        if parent
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name == FLINT_WORKTREES_DIR)
        {
            let _ = tokio::fs::remove_dir(parent).await;
        }
    }

    if let Some(base) = base_dir.map(Path::to_path_buf) {
        let wid = worktree_id.map(str::to_string);
        let wt_str = worktree_path.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            remove_worktree_from_daemon_registry(&base, wid.as_deref(), &wt_str);
        })
        .await;
    }

    if let Some(raw_branch) = branch.map(str::trim).filter(|b| !b.is_empty()) {
        let current_head = symbolic_head(repo_root).await.ok();
        let target_ref = format!("refs/heads/{raw_branch}");
        if current_head.as_deref() != Some(target_ref.as_str())
            && git_branch_exists(repo_root, raw_branch).await
        {
            git_checked(repo_root, &["branch", "-D", "--", raw_branch])
                .await
                .map_err(|err| {
                    format!("Worktree removed, but branch {raw_branch} could not be deleted: {err}")
                })?;
        }
    }

    Ok(())
}

// ============================================================================
// Unified Worker Runtime Views & Registry (`flint_worker_*`)
// ============================================================================

/// Wire-compatible worker summary matching frontend `FlintBackgroundWorker`
/// (`src/web-ui/src/core/orchestration/types.ts`) and MCP `WorkerView`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerSummaryView {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub title: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_report: Option<String>,
    pub started_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

/// Wire response for `flint_worker_read` (status + transcript + optional diff).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerReadView {
    pub worker: WorkerSummaryView,
    pub transcript: String,
    pub transcript_truncated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files_changed: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_stats: Option<String>,
}

/// Optional filters accepted by `flint_worker_list`.
#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkerListFilter {
    /// When `Some(false)`, omits terminal workers (`completed`, `failed`, `stopped`).
    /// Defaults to `true` (matching desktop `flint_worker_list` for the UI worker bar).
    pub all: Option<bool>,
    pub status: Option<String>,
    pub item_id: Option<String>,
}

pub fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn truncate_report(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", truncated.trim_end())
    } else {
        truncated
    }
}

pub fn is_terminal_wire_status(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "stopped")
}

pub fn worker_run_status_to_wire(status: WorkerRunStatus) -> &'static str {
    match status {
        WorkerRunStatus::Queued | WorkerRunStatus::Starting => "starting",
        WorkerRunStatus::Running => "working",
        WorkerRunStatus::Waiting => "waiting",
        WorkerRunStatus::ReadyForApproval
        | WorkerRunStatus::Merged
        | WorkerRunStatus::Completed => "completed",
        WorkerRunStatus::Interrupted => "interrupted",
        WorkerRunStatus::Failed => "failed",
        WorkerRunStatus::Stopped => "stopped",
    }
}

pub fn delegation_status_to_wire(status: DelegationStatus) -> &'static str {
    match status {
        DelegationStatus::Queued | DelegationStatus::Starting => "starting",
        DelegationStatus::Running => "working",
        DelegationStatus::Waiting => "waiting",
        DelegationStatus::Completed => "completed",
        DelegationStatus::Interrupted => "interrupted",
        DelegationStatus::Failed => "failed",
        DelegationStatus::Cancelled => "stopped",
    }
}

pub fn worker_summary_from_super_agent(
    worker: &WorkerRunRecord,
    session_id: Option<String>,
) -> WorkerSummaryView {
    let last_report = worker
        .handoff
        .as_ref()
        .map(|h| truncate_report(h.summary.trim(), MAX_REPORT_CHARS))
        .filter(|s| !s.is_empty());
    WorkerSummaryView {
        id: worker.id.clone(),
        item_id: worker.item_id.clone(),
        title: worker.title.clone(),
        status: worker_run_status_to_wire(worker.status).to_string(),
        session_id,
        workspace_id: None,
        worktree_path: worker.worktree_path.clone(),
        branch: worker.branch.clone(),
        engine: if worker.engine.trim().is_empty() {
            "Standard".to_string()
        } else {
            worker.engine.clone()
        },
        last_report,
        started_at: worker.started_at.clone(),
        updated_at: worker.updated_at.clone(),
        mission_id: Some(worker.mission_id.clone()),
        worktree_id: worker.worktree_id.clone(),
        model: worker.mandate.model_id.clone(),
        kind: Some("super_agent_worker".to_string()),
    }
}

pub fn worker_summary_from_delegation(
    delegation: &DelegationRecord,
    session_id: Option<String>,
) -> WorkerSummaryView {
    WorkerSummaryView {
        id: delegation.delegation_id.clone(),
        item_id: None,
        title: delegation.title.clone(),
        status: delegation_status_to_wire(delegation.status).to_string(),
        session_id: session_id.or_else(|| delegation.session_id.clone()),
        workspace_id: delegation.target_workspace_id.clone(),
        worktree_path: None,
        branch: None,
        engine: delegation
            .engine
            .clone()
            .filter(|e| !e.trim().is_empty())
            .unwrap_or_else(|| "Standard".to_string()),
        last_report: delegation
            .last_report
            .as_deref()
            .map(|s| truncate_report(s.trim(), MAX_REPORT_CHARS))
            .filter(|s| !s.is_empty()),
        started_at: delegation.created_at.clone(),
        updated_at: delegation.updated_at.clone(),
        mission_id: Some(delegation.mission_id.clone()),
        worktree_id: None,
        model: None,
        kind: Some("super_agent_delegation".to_string()),
    }
}

#[derive(Debug, Clone)]
pub struct TrackedWorkerEntry {
    pub view: WorkerSummaryView,
    pub transcript: String,
    pub transcript_truncated: bool,
    pub worktree_handle: Option<IsolatedWorktreeHandle>,
    pub stop_requested: bool,
}

/// Thread-safe unified runtime registry for standalone background workers and
/// live Super-Agent L0 workers / delegations.
#[derive(Debug, Default)]
pub struct DaemonWorkerRuntime {
    entries: DashMap<String, TrackedWorkerEntry>,
}

impl DaemonWorkerRuntime {
    pub fn new() -> Self {
        Self {
            entries: DashMap::new(),
        }
    }

    pub fn upsert_view(&self, view: WorkerSummaryView) -> WorkerSummaryView {
        let id = view.id.clone();
        self.entries
            .entry(id)
            .and_modify(|entry| {
                entry.view = view.clone();
            })
            .or_insert_with(|| TrackedWorkerEntry {
                view: view.clone(),
                transcript: String::new(),
                transcript_truncated: false,
                worktree_handle: None,
                stop_requested: false,
            });
        view
    }

    pub fn register_standalone(
        &self,
        view: WorkerSummaryView,
        worktree_handle: Option<IsolatedWorktreeHandle>,
    ) -> Result<WorkerSummaryView, String> {
        if self.entries.contains_key(&view.id) {
            return Err(format!("Worker attempt is already registered: {}", view.id));
        }
        let id = view.id.clone();
        self.entries.insert(
            id,
            TrackedWorkerEntry {
                view: view.clone(),
                transcript: String::new(),
                transcript_truncated: false,
                worktree_handle,
                stop_requested: false,
            },
        );
        Ok(view)
    }

    pub fn attach_worktree(&self, worker_id: &str, handle: IsolatedWorktreeHandle) -> Option<WorkerSummaryView> {
        let mut entry = self.entries.get_mut(worker_id)?;
        entry.view.worktree_id = Some(handle.worktree_id.clone());
        entry.view.worktree_path = Some(handle.worktree_path.clone());
        entry.view.branch = Some(handle.branch.clone());
        entry.view.updated_at = now_rfc3339();
        entry.worktree_handle = Some(handle);
        Some(entry.view.clone())
    }

    pub fn set_status(
        &self,
        worker_id: &str,
        status: &str,
        last_report: Option<String>,
    ) -> Option<WorkerSummaryView> {
        let mut entry = self.entries.get_mut(worker_id)?;
        entry.view.status = status.to_string();
        if let Some(report) = last_report {
            let trimmed = report.trim();
            if !trimmed.is_empty() {
                entry.view.last_report = Some(truncate_report(trimmed, MAX_REPORT_CHARS));
            }
        }
        entry.view.updated_at = now_rfc3339();
        Some(entry.view.clone())
    }

    pub fn set_session_id(&self, worker_id: &str, session_id: String) -> Option<WorkerSummaryView> {
        let mut entry = self.entries.get_mut(worker_id)?;
        entry.view.session_id = Some(session_id);
        entry.view.updated_at = now_rfc3339();
        Some(entry.view.clone())
    }

    pub fn mark_stop_requested(&self, worker_id: &str) -> bool {
        if let Some(mut entry) = self.entries.get_mut(worker_id) {
            entry.stop_requested = true;
            true
        } else {
            false
        }
    }

    pub fn is_stop_requested(&self, worker_id: &str) -> bool {
        self.entries
            .get(worker_id)
            .is_some_and(|entry| entry.stop_requested)
    }

    pub fn append_transcript(&self, worker_id: &str, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        if let Some(mut entry) = self.entries.get_mut(worker_id) {
            entry.transcript.push_str(chunk);
            if entry.transcript.len() > MAX_TRANSCRIPT_BYTES {
                let mut start = entry.transcript.len() - MAX_TRANSCRIPT_BYTES;
                while start < entry.transcript.len() && !entry.transcript.is_char_boundary(start) {
                    start += 1;
                }
                entry.transcript = entry.transcript[start..].to_string();
                entry.transcript_truncated = true;
            }
        }
    }

    pub fn take_worktree_handle(&self, worker_id: &str) -> Option<IsolatedWorktreeHandle> {
        self.entries
            .get_mut(worker_id)
            .and_then(|mut entry| entry.worktree_handle.take())
    }

    pub fn get_worktree_handle(&self, worker_id: &str) -> Option<IsolatedWorktreeHandle> {
        self.entries
            .get(worker_id)
            .and_then(|entry| entry.worktree_handle.clone())
    }

    pub fn get_entry(&self, worker_id: &str) -> Option<TrackedWorkerEntry> {
        self.entries.get(worker_id).map(|e| e.value().clone())
    }

    pub fn get_view(&self, worker_id: &str) -> Option<WorkerSummaryView> {
        self.entries.get(worker_id).map(|e| e.view.clone())
    }

    /// Lists all tracked entries merged with Super-Agent workers and delegations
    /// (live in-memory entries take precedence for active session/report state,
    /// while persisted Super-Agent ledger rows fill in any historical or
    /// ledger-only entries).
    pub fn list_unified(
        &self,
        super_agent_workers: &[WorkerRunRecord],
        super_agent_delegations: &[DelegationRecord],
        tracked_worker_sessions: &DashMap<String, String>,
        tracked_delegation_sessions: &DashMap<String, String>,
        filter: &WorkerListFilter,
    ) -> Vec<WorkerSummaryView> {
        let mut by_id: HashMap<String, WorkerSummaryView> = HashMap::new();

        for worker in super_agent_workers {
            let sid = tracked_worker_sessions
                .get(&worker.id)
                .map(|r| r.value().clone());
            by_id.insert(
                worker.id.clone(),
                worker_summary_from_super_agent(worker, sid),
            );
        }

        for delegation in super_agent_delegations {
            let sid = tracked_delegation_sessions
                .get(&delegation.delegation_id)
                .map(|r| r.value().clone());
            by_id.insert(
                delegation.delegation_id.clone(),
                worker_summary_from_delegation(delegation, sid),
            );
        }

        for item in self.entries.iter() {
            let id = item.key();
            let live = &item.value().view;
            match by_id.get_mut(id) {
                Some(existing) => {
                    // Preserve authoritative Super-Agent terminal/status state while
                    // enriching with live session_id, worktree fields, and latest report.
                    if existing.session_id.is_none() {
                        existing.session_id = live.session_id.clone();
                    }
                    if existing.worktree_path.is_none() {
                        existing.worktree_path = live.worktree_path.clone();
                    }
                    if existing.worktree_id.is_none() {
                        existing.worktree_id = live.worktree_id.clone();
                    }
                    if existing.branch.is_none() {
                        existing.branch = live.branch.clone();
                    }
                    if existing.last_report.is_none() {
                        existing.last_report = live.last_report.clone();
                    }
                }
                None => {
                    by_id.insert(id.clone(), live.clone());
                }
            }
        }

        let include_terminal = filter.all.unwrap_or(true);
        let status_filter = filter
            .status
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let item_filter = filter
            .item_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let mut list: Vec<WorkerSummaryView> = by_id
            .into_values()
            .filter(|view| {
                if !include_terminal && is_terminal_wire_status(&view.status) {
                    return false;
                }
                if let Some(expected) = status_filter {
                    if !view.status.eq_ignore_ascii_case(expected) {
                        return false;
                    }
                }
                if let Some(expected_item) = item_filter {
                    if view.item_id.as_deref() != Some(expected_item) {
                        return false;
                    }
                }
                true
            })
            .collect();

        list.sort_unstable_by(|a, b| {
            a.started_at
                .cmp(&b.started_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        list
    }

    /// Formats a `WorkerReadView` with optional tail line truncation.
    pub fn build_read_view(
        &self,
        worker: WorkerSummaryView,
        tail_lines: Option<usize>,
        files_changed: Vec<String>,
        diff_stats: Option<String>,
    ) -> WorkerReadView {
        let (raw_transcript, mut truncated) = match self.entries.get(&worker.id) {
            Some(entry) if !entry.transcript.trim().is_empty() => {
                (entry.transcript.clone(), entry.transcript_truncated)
            }
            _ => (worker.last_report.clone().unwrap_or_default(), false),
        };

        let transcript = if let Some(limit) = tail_lines.filter(|n| *n > 0) {
            let lines: Vec<&str> = raw_transcript.lines().collect();
            if lines.len() > limit {
                truncated = true;
                lines[lines.len() - limit..].join("\n")
            } else {
                raw_transcript
            }
        } else {
            raw_transcript
        };

        WorkerReadView {
            worker,
            transcript,
            transcript_truncated: truncated,
            files_changed,
            diff_stats,
        }
    }
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn fresh_temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "flint-wt-rt-{prefix}-{}",
            &Uuid::new_v4().simple().to_string()[..10]
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn run_git_sync(dir: &Path, args: &[&str]) -> String {
        let mut cmd = Command::new("git");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let out = cmd
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?} failed in {}:\nstdout={}\nstderr={}",
            args,
            dir.display(),
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn init_sample_repo(dir: &Path) -> PathBuf {
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();
        run_git_sync(&repo, &["init", "-q"]);
        run_git_sync(&repo, &["config", "user.email", "test@flint.local"]);
        run_git_sync(&repo, &["config", "user.name", "Flint Test"]);
        run_git_sync(&repo, &["checkout", "-B", "main"]);
        fs::write(repo.join("README.md"), "# Flint\nbase line\n").unwrap();
        run_git_sync(&repo, &["add", "."]);
        run_git_sync(&repo, &["commit", "-m", "initial commit"]);
        repo
    }

    #[tokio::test]
    async fn worktree_create_modify_inspect_merge_and_cleanup() {
        let dir = fresh_temp_dir("merge-lifecycle");
        let repo = init_sample_repo(&dir);
        let repo_str = repo.to_string_lossy().into_owned();
        let mgr = DaemonWorktreeManager::new(Some(dir.clone()));

        let handle = mgr
            .create_isolated_worktree(&repo_str, "wrk_alpha_01", Some("main"), Some("Add Feature"))
            .await
            .expect("create isolated worktree");

        assert!(Path::new(&handle.worktree_path).is_dir());
        assert_eq!(handle.base_ref, "main");
        assert!(handle.branch.starts_with("flint/"));

        // Main checkout must remain clean while worktree exists inside .flint-worktrees/.
        assert!(
            run_git_sync(&repo, &["status", "--porcelain"])
                .trim()
                .is_empty(),
            "main repo should ignore .flint-worktrees/"
        );

        // Modify an existing tracked file and add a brand-new untracked file inside the worktree.
        let wt_dir = Path::new(&handle.worktree_path);
        fs::write(wt_dir.join("README.md"), "# Flint\nbase line\nworker edit\n").unwrap();
        fs::write(wt_dir.join("feature.rs"), "pub fn answer() -> u32 { 42 }\n").unwrap();

        // Main checkout must still be untouched!
        assert_eq!(
            fs::read_to_string(repo.join("README.md")).unwrap(),
            "# Flint\nbase line\n"
        );
        assert!(!repo.join("feature.rs").exists());

        // Inspect diff stats before merge.
        let (files_changed, diff_stats) = mgr
            .inspect_worktree_diff(&handle.worktree_path, Some(&handle.base_ref))
            .await
            .expect("inspect diff");
        assert!(files_changed.contains(&"README.md".to_string()));
        assert!(files_changed.contains(&"feature.rs".to_string()));
        assert!(diff_stats.contains("README.md"));
        assert!(diff_stats.contains("feature.rs"));

        // Merge worktree back into main repo (auto-commits dirty worktree changes, merges, cleans up).
        let merged = mgr
            .merge_worktree_into_repo(&repo_str, &handle.worktree_path, &handle.branch)
            .await
            .expect("merge worktree into repo");
        assert_eq!(merged.target_ref, "refs/heads/main");
        assert!(!merged.merge_commit.is_empty());

        // Verify both files now exist with expected contents in main checkout.
        assert_eq!(
            fs::read_to_string(repo.join("README.md")).unwrap(),
            "# Flint\nbase line\nworker edit\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("feature.rs")).unwrap(),
            "pub fn answer() -> u32 { 42 }\n"
        );

        // Verify worktree directory and temporary branch were cleaned up.
        assert!(
            !Path::new(&handle.worktree_path).exists(),
            "worktree directory must be removed after merge"
        );
        assert!(
            run_git_sync(&repo, &["branch", "--list", &handle.branch])
                .trim()
                .is_empty(),
            "worker branch must be deleted after merge"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn worktree_reject_cleanup_discards_edits_and_keeps_main_clean() {
        let dir = fresh_temp_dir("reject-cleanup");
        let repo = init_sample_repo(&dir);
        let repo_str = repo.to_string_lossy().into_owned();
        let mgr = DaemonWorktreeManager::new(Some(dir.clone()));

        let handle = mgr
            .create_isolated_worktree(&repo_str, "wrk_reject_01", None, Some("discard-me"))
            .await
            .expect("create isolated worktree");

        let wt_dir = Path::new(&handle.worktree_path);
        fs::write(wt_dir.join("README.md"), "rejected content\n").unwrap();
        fs::write(wt_dir.join("orphan.txt"), "should disappear\n").unwrap();

        mgr.cleanup_worktree(&repo_str, &handle.worktree_path, Some(&handle.branch))
            .await
            .expect("cleanup worktree");

        assert!(
            !wt_dir.exists(),
            "worktree directory must be deleted on reject/cancel"
        );
        assert!(
            run_git_sync(&repo, &["branch", "--list", &handle.branch])
                .trim()
                .is_empty(),
            "branch must be deleted on reject/cancel"
        );
        assert_eq!(
            fs::read_to_string(repo.join("README.md")).unwrap(),
            "# Flint\nbase line\n"
        );
        assert!(!repo.join("orphan.txt").exists());
        assert!(
            run_git_sync(&repo, &["status", "--porcelain"])
                .trim()
                .is_empty()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn worktree_merge_conflict_aborts_cleanly_without_corrupting_main() {
        let dir = fresh_temp_dir("merge-conflict");
        let repo = init_sample_repo(&dir);
        let repo_str = repo.to_string_lossy().into_owned();
        let mgr = DaemonWorktreeManager::new(Some(dir.clone()));

        let handle = mgr
            .create_isolated_worktree(&repo_str, "wrk_conflict_01", None, Some("conflict"))
            .await
            .expect("create worktree");

        fs::write(Path::new(&handle.worktree_path).join("README.md"), "worker version\n").unwrap();
        fs::write(repo.join("README.md"), "main version\n").unwrap();
        run_git_sync(&repo, &["add", "."]);
        run_git_sync(&repo, &["commit", "-m", "main divergent change"]);

        let err = mgr
            .merge_worktree_into_repo(&repo_str, &handle.worktree_path, &handle.branch)
            .await
            .expect_err("expected merge conflict error");
        assert!(
            err.contains("Merge conflict") && err.contains("README.md"),
            "unexpected conflict error: {err}"
        );

        // Main repo must be completely clean (merge aborted, no MERGE_HEAD).
        assert!(!repo.join(".git").join("MERGE_HEAD").exists());
        assert!(
            run_git_sync(&repo, &["status", "--porcelain"])
                .trim()
                .is_empty()
        );
        assert_eq!(
            fs::read_to_string(repo.join("README.md")).unwrap(),
            "main version\n"
        );

        mgr.cleanup_worktree(&repo_str, &handle.worktree_path, Some(&handle.branch))
            .await
            .expect("cleanup after conflict");
        let _ = fs::remove_dir_all(&dir);
    }
}

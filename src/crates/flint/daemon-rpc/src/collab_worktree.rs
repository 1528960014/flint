//! Room-managed isolated Git worktrees for Flint Collab Room Phase 2 (`collab_worktree`).
//!
//! All Git plumbing is delegated to the existing [`crate::worktree_runtime`] helpers
//! (`git_command`, `git_output`, `git_checked`, `git_error`, `lock_repository`, `commit_oid`,
//! `parse_worktree_porcelain`, `inspect_worktree_diff`, `commit_dirty_worktree_changes`) — no
//! new Git command wheels. Room worktrees live under
//! `<repo_root>/.flint-worktrees/collab-<room_short>-<slug>` and are excluded from the main
//! checkout via `<git-common-dir>/info/exclude` (same pattern as daemon worker worktrees).
//!
//! Hard guarantees:
//! - Never touches the main checkout working tree (only reads refs and creates worktrees).
//! - `ensure_room_worktree` is idempotent: an existing room worktree is reused as-is (never
//!   reset, never rebased), so in-flight agent work can never be clobbered.
//! - Every path returned to the room ledger is a validated POSIX relative path
//!   (`flint_collab_room::policy::validate_posix_relative_path`).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::worktree_runtime::{
    commit_dirty_worktree_changes, commit_oid, git_checked, git_error, git_output, inspect_worktree_diff,
    lock_repository, parse_worktree_porcelain, FLINT_WORKTREES_DIR,
};

/// Directory prefix for room-managed worktrees under `.flint-worktrees/`.
pub const COLLAB_WORKTREE_PREFIX: &str = "collab-";
/// Branch namespace for room-managed worktree branches.
pub const COLLAB_BRANCH_PREFIX: &str = "flint-collab";
/// Hard cap for `diff_text` (bytes) to keep daemon memory bounded.
pub const MAX_DIFF_TEXT_BYTES: usize = 512 * 1024;
/// Hard cap for a single playbook guide file (bytes).
pub const MAX_PLAYBOOK_GUIDE_BYTES: usize = 16 * 1024;

/// Read-only view of one room-managed isolated worktree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomWorktreeView {
    pub room_id: String,
    pub worktree_id: String,
    pub worktree_path: String,
    pub branch: String,
    pub head_sha: Option<String>,
    pub dirty: bool,
    pub ahead_count: Option<u64>,
    pub repo_root: String,
}

/// Committed + staged + unstaged + untracked diff snapshot relative to a base ref.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiffSnapshot {
    pub diff_text: String,
    pub diff_stats: String,
    pub files: Vec<String>,
    /// True when `diff_text` was truncated to [`MAX_DIFF_TEXT_BYTES`].
    pub truncated: bool,
}

/// Output of publishing a room worktree as a room artifact (commit + optional push).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishWorktreeArtifactOutput {
    pub branch: String,
    pub commit_sha: String,
    pub diff_stats: String,
    pub relative_paths: Vec<String>,
}

fn sanitize_slug(raw: &str, max_len: usize) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            if out.len() >= max_len {
                break;
            }
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if matches!(ch, '-' | '_' | ' ' | '/' | '.') {
            if !out.is_empty() && !prev_dash && out.len() < max_len {
                out.push('-');
                prev_dash = true;
            }
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "x".to_string()
    } else {
        out
    }
}

/// Short deterministic room token used in worktree directory & branch names.
/// Uses the first 6 bytes (12 hex chars) of SHA-256(room_id) so distinct rooms created by the
/// same device (`rm_<device_id>_<nonce>`) NEVER collide on the same worktree dir or branch.
fn room_short(room_id: &str) -> String {
    let digest = Sha256::digest(room_id.trim().as_bytes());
    flint_collab_protocol::hex_encode(&digest[..6])
}

pub(crate) fn room_worktree_prefix(room_id: &str) -> String {
    format!("{COLLAB_WORKTREE_PREFIX}{}", room_short(room_id))
}

pub(crate) fn room_branch_prefix(room_id: &str) -> String {
    format!("{COLLAB_BRANCH_PREFIX}/{}-", room_short(room_id))
}

fn room_worktree_dir_name(room_id: &str, agent_slug: &str) -> String {
    format!("{}-{}", room_worktree_prefix(room_id), sanitize_slug(agent_slug, 24))
}

fn room_worktree_branch_name(room_id: &str, agent_slug: &str) -> String {
    format!("{COLLAB_BRANCH_PREFIX}/{}-{}", room_short(room_id), sanitize_slug(agent_slug, 24))
}

/// Appends `.flint-worktrees/` to `<git-common-dir>/info/exclude` (idempotent) so the main
/// checkout never lists daemon-managed worktrees as untracked files.
async fn ensure_git_exclude_worktrees_dir(repo_root: &str) -> Result<(), String> {
    let common_dir_raw = git_checked(
        repo_root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    let info_dir = Path::new(common_dir_raw.trim()).join("info");
    tokio::fs::create_dir_all(&info_dir)
        .await
        .map_err(|err| format!("Failed to create git info directory: {err}"))?;
    let exclude_path = info_dir.join("exclude");
    let existing = tokio::fs::read_to_string(&exclude_path).await.unwrap_or_default();
    let pattern = format!("{FLINT_WORKTREES_DIR}/");
    if existing.lines().any(|line| line.trim() == pattern) {
        return Ok(());
    }
    let mut next = existing;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(&pattern);
    next.push('\n');
    tokio::fs::write(&exclude_path, next)
        .await
        .map_err(|err| format!("Failed to update git info/exclude: {err}"))
}

/// Resolves the absolute top-level of `repo_root`, failing closed when it is not a Git repo.
async fn resolve_repo_root(repo_root: &str) -> Result<String, String> {
    let trimmed = repo_root.trim();
    if trimmed.is_empty() {
        return Err("Repository root path is required for a room worktree".to_string());
    }
    let toplevel = git_checked(trimmed, &["rev-parse", "--show-toplevel"])
        .await
        .map_err(|err| format!("Target directory is not a Git repository: {err}"))?;
    Ok(dunce::canonicalize(Path::new(toplevel.trim()))
        .map_err(|err| format!("Cannot resolve Git repository: {err}"))?
        .to_string_lossy()
        .into_owned())
}

fn worktree_id_from_dir_name(dir_name: &str) -> String {
    dir_name.to_string()
}

/// Lists every room-managed worktree (`collab-<room_short>-*`) of `room_id`.
pub async fn list_room_worktrees(repo_root: &str, room_id: &str) -> Result<Vec<RoomWorktreeView>, String> {
    let toplevel = resolve_repo_root(repo_root).await?;
    let porcelain = git_checked(&toplevel, &["worktree", "list", "--porcelain"]).await?;
    let prefix = room_worktree_prefix(room_id);
    let mut views = Vec::new();
    for entry in parse_worktree_porcelain(&porcelain) {
        let dir_name = Path::new(&entry.path)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default()
            .to_string();
        let prefix_dash = format!("{prefix}-");
        if dir_name != prefix && !dir_name.starts_with(&prefix_dash) {
            continue;
        }
        views.push(
            build_room_worktree_view(&toplevel, room_id, &worktree_id_from_dir_name(&dir_name), &entry.path, entry.branch).await,
        );
    }
    Ok(views)
}

/// Builds a [`RoomWorktreeView`] with live dirty / HEAD / ahead metadata (best-effort counters).
pub async fn build_room_worktree_view(
    repo_root: &str,
    room_id: &str,
    worktree_id: &str,
    worktree_path: &str,
    branch: Option<String>,
) -> RoomWorktreeView {
    let branch = branch.unwrap_or_else(|| "(detached)".to_string());
    let head_sha = commit_oid(worktree_path, "HEAD").await.ok();
    let dirty = git_checked(worktree_path, &["status", "--porcelain"])
        .await
        .map(|status| !status.trim().is_empty())
        .unwrap_or(false);
    let ahead_count = git_checked(worktree_path, &["rev-list", "--count", "@{upstream}..HEAD"])
        .await
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok());
    RoomWorktreeView {
        room_id: room_id.to_string(),
        worktree_id: worktree_id.to_string(),
        worktree_path: worktree_path.to_string(),
        branch,
        head_sha,
        dirty,
        ahead_count,
        repo_root: repo_root.to_string(),
    }
}

/// Idempotently creates (or reuses) the room's isolated worktree
/// `<repo_root>/.flint-worktrees/collab-<room_short>-<slug>` pinned to `base_ref_or_branch`.
///
/// When `base_ref_or_branch` names a remote ref (`origin/...`) or a commit that is not a local
/// branch, a `git fetch` is attempted first. An existing room worktree is ALWAYS reused
/// unmodified (never reset/rebased), and the execution boundary stays inside the worktree.
pub async fn ensure_room_worktree(
    repo_root: &str,
    room_id: &str,
    agent_slug: &str,
    base_ref_or_branch: Option<&str>,
) -> Result<RoomWorktreeView, String> {
    let toplevel = resolve_repo_root(repo_root).await?;
    if room_id.trim().len() < 3 || room_id.len() > 96 {
        return Err("invalid collab room_id for worktree binding".to_string());
    }
    let dir_name = room_worktree_dir_name(room_id, agent_slug);
    let branch = room_worktree_branch_name(room_id, agent_slug);
    let worktrees_parent = Path::new(&toplevel).join(FLINT_WORKTREES_DIR);
    let worktree_dir = worktrees_parent.join(&dir_name);
    let worktree_path = worktree_dir.to_string_lossy().into_owned();

    let _guard = lock_repository(&toplevel).await?;
    ensure_git_exclude_worktrees_dir(&toplevel).await?;

    let registered = git_checked(&toplevel, &["worktree", "list", "--porcelain"])
        .await
        .map(|out| {
            parse_worktree_porcelain(&out)
                .into_iter()
                .any(|entry| paths_equal(&entry.path, &worktree_path))
        })
        .unwrap_or(false);

    if !registered {
        tokio::fs::create_dir_all(&worktrees_parent)
            .await
            .map_err(|err| format!("Failed to create worktrees directory: {err}"))?;
        if worktree_dir.exists() {
            // Leftover broken directory: clean it before re-adding (never touches main checkout).
            let _ = git_checked(&toplevel, &["worktree", "prune"]).await;
            tokio::fs::remove_dir_all(&worktree_dir)
                .await
                .map_err(|err| format!("Failed to clean stale room worktree directory: {err}"))?;
        }

        let requested = base_ref_or_branch.map(str::trim).filter(|s| !s.is_empty());
        if let Some(base) = requested {
            if base.starts_with("origin/") || base.contains('/') && !base.starts_with("refs/") {
                // Best-effort fetch so remote branches / shas are resolvable.
                let _ = git_checked(&toplevel, &["fetch", "--no-tags", "origin"]).await;
            }
        }
        let base_target = requested.unwrap_or("HEAD");
        let base_commit = commit_oid(&toplevel, base_target)
            .await
            .map_err(|err| format!("Cannot resolve room worktree base ref '{base_target}': {err}"))?;

        let branch_exists = git_output(&toplevel, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")])
            .await
            .map(|out| out.status.success())
            .unwrap_or(false);
        if branch_exists {
            git_checked(&toplevel, &["worktree", "add", &worktree_path, &branch])
                .await
                .map_err(|err| format!("Failed to attach room worktree to existing branch: {err}"))?;
        } else {
            git_checked(&toplevel, &["worktree", "add", "-b", &branch, &worktree_path, &base_commit])
                .await
                .map_err(|err| format!("Failed to create room worktree: {err}"))?;
        }
    }

    let porcelain_branch = git_checked(&toplevel, &["worktree", "list", "--porcelain"])
        .await
        .ok()
        .and_then(|out| {
            parse_worktree_porcelain(&out)
                .into_iter()
                .find(|entry| paths_equal(&entry.path, &worktree_path))
                .and_then(|entry| entry.branch)
        });
    Ok(
        build_room_worktree_view(&toplevel, room_id, &dir_name, &worktree_path, porcelain_branch).await,
    )
}

/// Creates a separate read/review worktree for a published artifact branch or commit.
/// `label` disambiguates multiple artifact checkouts within the same room.
pub async fn checkout_room_artifact_worktree(
    repo_root: &str,
    room_id: &str,
    agent_slug: &str,
    branch: Option<&str>,
    commit_sha: Option<&str>,
    label: Option<&str>,
) -> Result<RoomWorktreeView, String> {
    let toplevel = resolve_repo_root(repo_root).await?;
    let dir_name = format!(
        "{}-{}-{}",
        room_worktree_prefix(room_id),
        sanitize_slug(agent_slug, 20),
        sanitize_slug(label.unwrap_or("artifact"), 12),
    );
    let worktrees_parent = Path::new(&toplevel).join(FLINT_WORKTREES_DIR);
    let worktree_dir = worktrees_parent.join(&dir_name);
    let worktree_path = worktree_dir.to_string_lossy().into_owned();

    let _guard = lock_repository(&toplevel).await?;
    ensure_git_exclude_worktrees_dir(&toplevel).await?;

    let registered = git_checked(&toplevel, &["worktree", "list", "--porcelain"])
        .await
        .map(|out| {
            parse_worktree_porcelain(&out)
                .into_iter()
                .any(|entry| paths_equal(&entry.path, &worktree_path))
        })
        .unwrap_or(false);
    if !registered {
        tokio::fs::create_dir_all(&worktrees_parent)
            .await
            .map_err(|err| format!("Failed to create worktrees directory: {err}"))?;
        if worktree_dir.exists() {
            let _ = git_checked(&toplevel, &["worktree", "prune"]).await;
            let _ = tokio::fs::remove_dir_all(&worktree_dir).await;
        }

        let trimmed_branch = branch.map(str::trim).filter(|s| !s.is_empty());
        let trimmed_sha = commit_sha.map(str::trim).filter(|s| !s.is_empty());
        if trimmed_sha.is_none() && trimmed_branch.is_none() {
            return Err("checkout_room_artifact_worktree requires a branch or commit_sha".to_string());
        }
        if let Some(branch) = trimmed_branch {
            if branch.starts_with("origin/") {
                let _ = git_checked(&toplevel, &["fetch", "--no-tags", "origin"]).await;
            }
        }
        let target = trimmed_sha.or(trimmed_branch).unwrap_or("HEAD");
        let target_oid = commit_oid(&toplevel, target)
            .await
            .map_err(|err| format!("Cannot resolve artifact ref '{target}': {err}"))?;

        // Prefer a real branch checkout; fall back to a detached review worktree for commits.
        let mut branch_checkout_ok = false;
        if let Some(branch) = trimmed_branch {
            let local = branch.strip_prefix("origin/").unwrap_or(branch).to_string();
            if git_checked(&toplevel, &["worktree", "add", &worktree_path, &local])
                .await
                .is_ok()
            {
                branch_checkout_ok = true;
            }
        }
        if !branch_checkout_ok {
            git_checked(&toplevel, &["worktree", "add", "--detach", &worktree_path, &target_oid])
                .await
                .map_err(|err| format!("Failed to create artifact review worktree: {err}"))?;
        }
    }

    let porcelain_branch = git_checked(&toplevel, &["worktree", "list", "--porcelain"])
        .await
        .ok()
        .and_then(|out| {
            parse_worktree_porcelain(&out)
                .into_iter()
                .find(|entry| paths_equal(&entry.path, &worktree_path))
                .and_then(|entry| entry.branch)
        });
    Ok(
        build_room_worktree_view(&toplevel, room_id, &dir_name, &worktree_path, porcelain_branch).await,
    )
}

fn paths_equal(a: &str, b: &str) -> bool {
    Path::new(a) == Path::new(b)
        || dunce::canonicalize(Path::new(a)).ok()
            == dunce::canonicalize(Path::new(b)).ok()
}

/// Collects the diff snapshot of a worktree path (or a ref/sha) relative to `base_ref`.
/// The full `diff_text` is capped at [`MAX_DIFF_TEXT_BYTES`] to bound memory.
pub async fn collect_worktree_diff(
    repo_root: &str,
    worktree_path_or_ref: &str,
    base_ref: Option<&str>,
) -> Result<WorktreeDiffSnapshot, String> {
    let trimmed = worktree_path_or_ref.trim();
    if trimmed.is_empty() {
        return Err("worktree path or ref is required".to_string());
    }
    if Path::new(trimmed).is_dir() {
        let wt_root = resolve_repo_root(trimmed).await?;
        let _ = repo_root;
        return collect_diff_in_worktree(&wt_root, base_ref).await;
    }
    // Ref/sha mode: diff directly on the main repository against the merge base.
    let toplevel = resolve_repo_root(repo_root).await?;
    let target = commit_oid(&toplevel, trimmed)
        .await
        .map_err(|err| format!("Cannot resolve diff target ref '{trimmed}': {err}"))?;
    let base = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(base) => commit_oid(&toplevel, base)
            .await
            .map_err(|err| format!("Cannot resolve diff base ref '{base}': {err}"))?,
        None => git_checked(&toplevel, &["rev-list", "--max-parents=1", "-n", "1", &target])
            .await
            .ok()
            .and_then(|raw| raw.lines().last().map(str::to_string))
            .unwrap_or_else(|| format!("{target}~1")),
    };
    let merge_base = git_checked(&toplevel, &["merge-base", &base, &target])
        .await
        .map(|raw| raw.trim().to_string())
        .unwrap_or(base);
    let raw = git_checked(&toplevel, &["diff", &merge_base, &target]).await?;
    let diff_text = truncate_diff(&raw);
    let truncated = raw.len() > MAX_DIFF_TEXT_BYTES;
    let diff_stats = git_checked(&toplevel, &["diff", "--stat", &merge_base, &target]).await?;
    let files: Vec<String> = git_checked(&toplevel, &["diff", "--name-only", "-z", &merge_base, &target])
        .await?
        .split_terminator('\0')
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    Ok(WorktreeDiffSnapshot {
        diff_text,
        diff_stats,
        files,
        truncated,
    })
}

async fn collect_diff_in_worktree(worktree_path: &str, base_ref: Option<&str>) -> Result<WorktreeDiffSnapshot, String> {
    let (files, diff_stats) = inspect_worktree_diff(worktree_path, base_ref).await?;
    let base_commit = match base_ref.map(str::trim).filter(|s| !s.is_empty()) {
        Some(explicit) => git_checked(worktree_path, &["merge-base", explicit, "HEAD"])
            .await
            .map(|raw| raw.trim().to_string())
            .unwrap_or_else(|_| explicit.to_string()),
        None => {
            let main_branch = git_checked(worktree_path, &["worktree", "list", "--porcelain"])
                .await
                .ok()
                .and_then(|out| {
                    parse_worktree_porcelain(&out)
                        .into_iter()
                        .find(|entry| entry.is_main)
                        .and_then(|entry| entry.branch)
                });
            match main_branch {
                Some(mb) => git_checked(worktree_path, &["merge-base", &mb, "HEAD"])
                    .await
                    .map(|raw| raw.trim().to_string())
                    .unwrap_or_else(|_| "HEAD".to_string()),
                None => "HEAD".to_string(),
            }
        }
    };
    let raw = git_checked(worktree_path, &["diff", &base_commit]).await.unwrap_or_default();
    Ok(WorktreeDiffSnapshot {
        diff_text: truncate_diff(&raw),
        diff_stats,
        files,
        truncated: raw.len() > MAX_DIFF_TEXT_BYTES,
    })
}

fn truncate_diff(raw: &str) -> String {
    if raw.len() <= MAX_DIFF_TEXT_BYTES {
        raw.to_string()
    } else {
        let mut cut = MAX_DIFF_TEXT_BYTES;
        while !raw.is_char_boundary(cut) {
            cut -= 1;
        }
        format!("{}\n... [diff truncated at {MAX_DIFF_TEXT_BYTES} bytes]", &raw[..cut])
    }
}

/// Auto-commits (optional), resolves the worktree branch + HEAD, collects changed POSIX-relative
/// file paths, and optionally pushes the branch to `origin`.
pub async fn publish_worktree_artifact(
    repo_root: &str,
    worktree_path: &str,
    summary: &str,
    auto_commit: bool,
    push_branch: bool,
) -> Result<PublishWorktreeArtifactOutput, String> {
    let toplevel = resolve_repo_root(repo_root).await?;
    let wt = worktree_path.trim();
    if wt.is_empty() || !Path::new(wt).is_dir() {
        return Err(format!("Worktree directory does not exist: {worktree_path}"));
    }
    // The worktree must belong to `repo_root` — never publish from an unrelated checkout.
    // Compare the shared git common dir (a worktree's `--show-toplevel` is the worktree itself).
    let wt_common = git_checked(
        wt,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    let repo_common = git_checked(
        &toplevel,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    if !paths_equal(wt_common.trim(), repo_common.trim()) {
        return Err("Worktree does not belong to the bound repository".to_string());
    }

    let _guard = lock_repository(&toplevel).await?;

    if auto_commit {
        let message = {
            let clean = summary.trim().replace(['\r', '\n'], " ");
            let mut msg: String = clean.chars().take(120).collect();
            if msg.trim().is_empty() {
                msg = "publish collab room artifact".to_string();
            }
            format!("flint(collab): {msg}")
        };
        commit_dirty_worktree_changes(wt, &message).await?;
    }

    let porcelain = git_checked(&toplevel, &["worktree", "list", "--porcelain"]).await?;
    let entry = parse_worktree_porcelain(&porcelain)
        .into_iter()
        .find(|entry| paths_equal(&entry.path, wt))
        .ok_or_else(|| "Target directory is not a registered worktree of the repository".to_string())?;
    let head_sha = commit_oid(wt, "HEAD").await?;
    let branch = entry
        .branch
        .clone()
        .unwrap_or_else(|| head_sha.clone());
    let commit_sha = head_sha;

    let (files, diff_stats) = inspect_worktree_diff(wt, None).await?;
    let mut relative_paths = Vec::with_capacity(files.len());
    for path in &files {
        match flint_collab_room::policy::validate_posix_relative_path(path) {
            Ok(clean) => relative_paths.push(clean),
            Err(_) => continue, // never surface host-absolute or sensitive paths to the room
        }
    }

    if push_branch && entry.branch.is_some() {
        let push = git_output(&toplevel, &["push", "-u", "origin", &branch]).await?;
        if !push.status.success() {
            return Err(git_error("push", &push));
        }
    }

    Ok(PublishWorktreeArtifactOutput {
        branch,
        commit_sha,
        diff_stats,
        relative_paths,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn init_repo(dir: &Path) -> String {
        let root = dir.to_string_lossy().into_owned();
        git_checked(&root, &["init", "-b", "main"]).await.unwrap();
        git_checked(&root, &["config", "user.name", "test"]).await.unwrap();
        git_checked(&root, &["config", "user.email", "test@flint.local"]).await.unwrap();
        tokio::fs::write(dir.join("README.md"), "hello\n").await.unwrap();
        git_checked(&root, &["add", "-A"]).await.unwrap();
        git_checked(&root, &["commit", "-m", "init"]).await.unwrap();
        root
    }

    #[tokio::test]
    async fn ensure_room_worktree_is_idempotent_and_never_touches_main_checkout() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(dir.path()).await;

        let first = ensure_room_worktree(&repo, "room_alpha_01", "builder-a", None).await.unwrap();
        assert!(first.worktree_path.contains(".flint-worktrees"));
        assert!(first.worktree_id.starts_with(COLLAB_WORKTREE_PREFIX));
        assert!(Path::new(&first.worktree_path).is_dir());

        let second = ensure_room_worktree(&repo, "room_alpha_01", "builder-a", None).await.unwrap();
        assert_eq!(first.worktree_path, second.worktree_path);
        assert_eq!(first.branch, second.branch);

        // Main checkout stays clean (worktrees excluded via info/exclude).
        let status = git_checked(&repo, &["status", "--porcelain"]).await.unwrap();
        assert!(status.trim().is_empty(), "main checkout must stay clean, got {status}");

        let list = list_room_worktrees(&repo, "room_alpha_01").await.unwrap();
        assert_eq!(list.len(), 1);
        assert!(list[0].branch.starts_with(COLLAB_BRANCH_PREFIX));
    }

    #[tokio::test]
    async fn publish_commits_diff_and_respects_push_flag() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(dir.path()).await;
        let view = ensure_room_worktree(&repo, "room_publish_01", "builder", None).await.unwrap();
        tokio::fs::write(
            Path::new(&view.worktree_path).join("feature.rs"),
            "pub fn ok() -> u32 { 1 }\n",
        )
        .await
        .unwrap();

        let out = publish_worktree_artifact(&repo, &view.worktree_path, "add feature", true, false)
            .await
            .unwrap();
        assert_eq!(out.branch, view.branch);
        assert!(!out.commit_sha.is_empty());
        assert!(out.relative_paths.iter().any(|p| p == "feature.rs"));
        assert!(out.diff_stats.contains("feature.rs"));

        let after = build_room_worktree_view(&repo, "room_publish_01", &view.worktree_id, &view.worktree_path, Some(view.branch.clone())).await;
        assert!(!after.dirty);

        let diff = collect_worktree_diff(&repo, &view.worktree_path, None).await.unwrap();
        assert!(diff.files.iter().any(|p| p == "feature.rs"));
        assert!(!diff.diff_text.is_empty());
    }

    #[tokio::test]
    async fn checkout_artifact_worktree_creates_review_copy() {
        let dir = tempfile::tempdir().unwrap();
        let repo = init_repo(dir.path()).await;
        let view = ensure_room_worktree(&repo, "room_checkout_01", "builder", None).await.unwrap();
        tokio::fs::write(Path::new(&view.worktree_path).join("a.txt"), "x\n")
            .await
            .unwrap();
        let out = publish_worktree_artifact(&repo, &view.worktree_path, "artifact", true, false).await.unwrap();

        let review = checkout_room_artifact_worktree(
            &repo,
            "room_checkout_01",
            "builder",
            Some(&out.branch),
            None,
            Some("review"),
        )
        .await
        .unwrap();
        assert_ne!(review.worktree_path, view.worktree_path);
        assert!(Path::new(&review.worktree_path).join("a.txt").is_file());

        let list = list_room_worktrees(&repo, "room_checkout_01").await.unwrap();
        assert_eq!(list.len(), 2);
    }

    #[tokio::test]
    async fn slug_and_prefix_helpers_are_sanitized() {
        let p_a = room_worktree_prefix("rm_same_device_prefix_aaa111");
        let p_b = room_worktree_prefix("rm_same_device_prefix_bbb222");
        assert!(p_a.starts_with(COLLAB_WORKTREE_PREFIX));
        assert_ne!(p_a, p_b, "rooms sharing a device prefix must never share a worktree prefix");
        assert_ne!(
            room_branch_prefix("rm_same_device_prefix_aaa111"),
            room_branch_prefix("rm_same_device_prefix_bbb222")
        );
        assert_eq!(sanitize_slug("../../etc/passwd", 24), "etc-passwd");
        assert_eq!(sanitize_slug("", 24), "x");
    }
}

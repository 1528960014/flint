//! Turn-level workspace snapshot engine.
//!
//! Snapshots are written as Git objects and pinned under
//! `refs/flint/checkpoints/<session>/<checkpoint>`: the user's branch, index,
//! worktree, `HEAD`, and reflog are never moved. Only session-touched tracked
//! paths and safe untracked files are captured; ignored files are never
//! included. Symlinks and oversized files are omitted so a checkpoint can
//! never follow a path outside the workspace.
//!
//! The checkpoint commit is a full workspace tree: HEAD's tree overlaid with
//! the captured delta. Restore can therefore recover a path that was clean at
//! the checkpoint but changed afterwards without trusting the current index.

use super::types::{
    now_ms, CheckpointFileRecord, CheckpointOmission, CheckpointSnapshot,
    TurnWorkspaceCheckpointQuality, CHECKPOINT_SCHEMA_VERSION,
};
use super::CheckpointError;
use git2::{DiffOptions, Oid, Repository, Signature, Status, StatusOptions, Tree};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone)]
pub struct GitSnapshotLimits {
    pub max_untracked_file_bytes: u64,
    pub max_tracked_file_bytes: u64,
    pub max_total_bytes: u64,
    pub max_files: usize,
}

impl Default for GitSnapshotLimits {
    fn default() -> Self {
        Self {
            max_untracked_file_bytes: 5 * 1024 * 1024,
            max_tracked_file_bytes: 20 * 1024 * 1024,
            max_total_bytes: 25 * 1024 * 1024,
            max_files: 1000,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RestoreOutcome {
    pub restored_files: Vec<String>,
    pub removed_files: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct GitSnapshotEngine {
    limits: GitSnapshotLimits,
}

impl Default for GitSnapshotEngine {
    fn default() -> Self {
        Self::new(GitSnapshotLimits::default())
    }
}

impl GitSnapshotEngine {
    pub fn new(limits: GitSnapshotLimits) -> Self {
        Self { limits }
    }

    pub fn limits(&self) -> &GitSnapshotLimits {
        &self.limits
    }

    /// Capture the current workspace boundary.
    ///
    /// A non-Git workspace or a repository whose root is above the workspace
    /// produces a `Unavailable` snapshot instead of an error: the session can
    /// still rewind conversation state, and the UI must not promise files.
    pub fn capture(
        &self,
        workspace: &Path,
        session_id: &str,
        checkpoint_id: &str,
    ) -> Result<CheckpointSnapshot, CheckpointError> {
        let workspace = canonical_workspace(workspace)?;
        let repo = match Repository::discover(&workspace) {
            Ok(repo) => repo,
            Err(_) => {
                return Ok(CheckpointSnapshot::unavailable(
                    workspace_to_string(&workspace),
                    "not_a_git_workspace",
                ))
            }
        };
        let workdir = match repo.workdir() {
            Some(workdir) => workdir.to_path_buf(),
            None => {
                return Ok(CheckpointSnapshot::unavailable(
                    workspace_to_string(&workspace),
                    "bare_repository",
                ))
            }
        };
        let workdir = workdir
            .canonicalize()
            .map_err(|source| CheckpointError::Io {
                path: workdir.display().to_string(),
                source,
            })?;
        if workdir != workspace {
            return Ok(CheckpointSnapshot::unavailable(
                workspace_to_string(&workspace),
                "workspace_not_repository_root",
            ));
        }

        let head_commit = repo.head().ok().and_then(|head| head.peel_to_commit().ok());
        let git_head = head_commit.as_ref().map(|commit| commit.id().to_string());
        let git_branch = if repo.head_detached().unwrap_or(false) {
            None
        } else {
            repo.head()
                .ok()
                .and_then(|head| head.shorthand().ok().map(ToOwned::to_owned))
        };

        let status = read_status(&repo, self.limits.max_files)?;
        let status_entries = status.records;
        let mut omissions: Vec<CheckpointOmission> = Vec::new();
        for path in status.non_utf8_paths {
            // Git can report a changed path whose bytes are not valid UTF-8.
            // It cannot be represented in the wire contract or safely joined
            // back onto the workspace, so record it rather than claiming an
            // exact checkpoint.
            omissions.push(CheckpointOmission {
                path,
                reason: "non_utf8_path".to_string(),
            });
        }
        let mut files: Vec<CheckpointFileRecord> = Vec::new();
        let mut changes: BTreeMap<String, TreeChange> = BTreeMap::new();
        let mut total_bytes: u64 = 0;

        for entry in status_entries {
            if files.len() >= self.limits.max_files {
                omissions.push(CheckpointOmission {
                    path: entry.path.clone(),
                    reason: "file_count_exhausted".to_string(),
                });
                continue;
            }
            if total_bytes >= self.limits.max_total_bytes {
                omissions.push(CheckpointOmission {
                    path: entry.path.clone(),
                    reason: "total_budget_exhausted".to_string(),
                });
                continue;
            }
            if entry.untracked && entry.path.ends_with('/') {
                omissions.push(CheckpointOmission {
                    path: entry.path.trim_end_matches('/').to_string(),
                    reason: "file_count_exhausted".to_string(),
                });
                continue;
            }
            let Some(relative) = safe_relative_path(&entry.path) else {
                omissions.push(CheckpointOmission {
                    path: entry.path.clone(),
                    reason: "invalid_path".to_string(),
                });
                continue;
            };
            let full_path = workspace.join(&relative);
            let metadata = match fs::symlink_metadata(&full_path) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    if entry.deleted {
                        let record = CheckpointFileRecord::deleted(relative.clone());
                        changes.insert(relative.clone(), TreeChange::Delete);
                        files.push(record);
                    } else {
                        omissions.push(CheckpointOmission {
                            path: relative,
                            reason: "missing_worktree_entry".to_string(),
                        });
                    }
                    continue;
                }
                Err(source) => {
                    return Err(CheckpointError::Io {
                        path: full_path.display().to_string(),
                        source,
                    })
                }
            };
            if metadata.file_type().is_symlink() {
                omissions.push(CheckpointOmission {
                    path: relative,
                    reason: "symlink_not_captured".to_string(),
                });
                continue;
            }
            if !metadata.is_file() {
                omissions.push(CheckpointOmission {
                    path: relative,
                    reason: if entry.untracked && metadata.is_dir() {
                        "file_count_exhausted".to_string()
                    } else {
                        "not_a_regular_file".to_string()
                    },
                });
                continue;
            }
            let max_bytes = if entry.untracked {
                self.limits.max_untracked_file_bytes
            } else {
                self.limits.max_tracked_file_bytes
            };
            if metadata.len() > max_bytes {
                omissions.push(CheckpointOmission {
                    path: relative,
                    reason: if entry.untracked {
                        "untracked_file_too_large".to_string()
                    } else {
                        "tracked_file_too_large".to_string()
                    },
                });
                continue;
            }
            if total_bytes.saturating_add(metadata.len()) > self.limits.max_total_bytes {
                omissions.push(CheckpointOmission {
                    path: relative,
                    reason: "total_budget_exhausted".to_string(),
                });
                continue;
            }
            let bytes = fs::read(&full_path).map_err(|source| CheckpointError::Io {
                path: full_path.display().to_string(),
                source,
            })?;
            let actual_bytes = bytes.len() as u64;
            if actual_bytes > max_bytes {
                omissions.push(CheckpointOmission {
                    path: relative,
                    reason: if entry.untracked {
                        "untracked_file_too_large".to_string()
                    } else {
                        "tracked_file_too_large".to_string()
                    },
                });
                continue;
            }
            if total_bytes.saturating_add(actual_bytes) > self.limits.max_total_bytes {
                omissions.push(CheckpointOmission {
                    path: relative,
                    reason: "total_budget_exhausted".to_string(),
                });
                continue;
            }
            let blob_oid = repo.blob(&bytes)?;
            let sha256 = sha256_hex(&bytes);
            let mode = file_mode(&metadata);
            changes.insert(
                relative.clone(),
                TreeChange::Write {
                    oid: blob_oid,
                    mode: mode as i32,
                },
            );
            files.push(CheckpointFileRecord {
                path: relative,
                sha256: Some(sha256),
                blob_oid: Some(blob_oid.to_string()),
                bytes: actual_bytes,
                mode,
                untracked: entry.untracked,
                deleted: false,
            });
            total_bytes = total_bytes.saturating_add(actual_bytes);
        }

        let base_tree = match head_commit.as_ref() {
            Some(commit) => Some(commit.tree()?),
            None => None,
        };
        let tree_oid = match overlay_tree(&repo, base_tree.as_ref(), &changes) {
            Ok(Some(oid)) => oid,
            Ok(None) => repo.treebuilder(None)?.write()?,
            Err(CheckpointError::InvalidPath(reason)) => {
                return Ok(CheckpointSnapshot::unavailable(
                    workspace_to_string(&workspace),
                    &format!("path_type_conflict: {reason}"),
                ))
            }
            Err(error) => return Err(error),
        };
        let tree = repo.find_tree(tree_oid)?;
        let signature = repo
            .signature()
            .or_else(|_| Signature::now("Flint Checkpoint", "checkpoint@flint.local"))?;
        let message = format!(
            "flint checkpoint {} for session {}",
            checkpoint_id, session_id
        );
        let parents: Vec<git2::Commit<'_>> = match head_commit.as_ref() {
            Some(commit) => vec![repo.find_commit(commit.id())?],
            None => Vec::new(),
        };
        let parent_refs: Vec<&git2::Commit<'_>> = parents.iter().collect();
        let commit_oid =
            repo.commit(None, &signature, &signature, &message, &tree, &parent_refs)?;
        let checkpoint_ref = checkpoint_ref_name(session_id, checkpoint_id);
        repo.reference(&checkpoint_ref, commit_oid, true, "flint turn checkpoint")?;

        let quality = if omissions.is_empty() {
            TurnWorkspaceCheckpointQuality::Exact
        } else {
            TurnWorkspaceCheckpointQuality::TrackedOnly
        };

        Ok(CheckpointSnapshot {
            schema_version: CHECKPOINT_SCHEMA_VERSION,
            workspace_path: workspace_to_string(&workspace),
            quality,
            git_head,
            git_branch,
            checkpoint_commit: Some(commit_oid.to_string()),
            checkpoint_ref: Some(checkpoint_ref),
            index_digest: Some(tree_oid.to_string()),
            files,
            omissions,
            unavailable_reason: None,
            captured_at_ms: now_ms(),
        })
    }

    /// Restore a captured snapshot into its workspace.
    ///
    /// Every affected path is rewritten from the checkpoint's Git tree; paths
    /// created after the checkpoint are removed. The caller must create a
    /// safety snapshot first.
    pub fn restore(
        &self,
        workspace: &Path,
        snapshot: &CheckpointSnapshot,
    ) -> Result<RestoreOutcome, CheckpointError> {
        if !snapshot.quality.allows_file_restore() {
            return Err(CheckpointError::CheckpointUnavailable {
                checkpoint_id: snapshot
                    .checkpoint_ref
                    .clone()
                    .unwrap_or_else(|| "unknown".to_string()),
            });
        }
        let workspace = canonical_workspace(workspace)?;
        let snapshot_workspace = Path::new(&snapshot.workspace_path)
            .canonicalize()
            .unwrap_or_else(|_| PathBuf::from(&snapshot.workspace_path));
        if workspace != snapshot_workspace {
            return Err(CheckpointError::InvalidPath(format!(
                "checkpoint belongs to {} but restore target is {}",
                snapshot.workspace_path,
                workspace.display()
            )));
        }
        let repo = Repository::discover(&workspace)?;
        let workdir = repo
            .workdir()
            .ok_or_else(|| CheckpointError::InvalidPath("bare repository".to_string()))?
            .canonicalize()
            .map_err(|source| CheckpointError::Io {
                path: workspace.display().to_string(),
                source,
            })?;
        if workdir != workspace {
            return Err(CheckpointError::InvalidPath(
                "workspace must be the repository root".to_string(),
            ));
        }
        let commit_id =
            snapshot
                .checkpoint_commit
                .as_deref()
                .ok_or(CheckpointError::IncompleteSnapshot {
                    reason: "checkpoint_commit is absent".to_string(),
                })?;
        let commit = repo.find_commit(Oid::from_str(commit_id)?)?;
        let tree = commit.tree()?;

        let current = read_status(&repo, self.limits.max_files)?;
        if let Some(path) = current.non_utf8_paths.first() {
            // A rewind cannot address this path, so restoring and reporting
            // success would leave the workspace partially rewound.
            return Err(CheckpointError::InvalidPath(format!(
                "workspace has a changed path that is not valid UTF-8: {path}"
            )));
        }
        let current_by_path: BTreeMap<String, bool> = current
            .records
            .iter()
            .filter_map(|entry| safe_relative_path(&entry.path).map(|path| (path, entry.untracked)))
            .collect();
        let recorded: BTreeMap<&str, &CheckpointFileRecord> = snapshot
            .files
            .iter()
            .map(|file| (file.path.as_str(), file))
            .collect();
        let omitted: BTreeSet<&str> = snapshot
            .omissions
            .iter()
            .map(|omission| omission.path.as_str())
            .collect();

        let mut affected: BTreeSet<String> = BTreeSet::new();
        affected.extend(snapshot.files.iter().map(|file| file.path.clone()));
        affected.extend(current_by_path.keys().cloned());
        // Status only reports uncommitted worktree changes. Include paths that
        // differ between the checkpoint tree and the worktree so a turn that
        // committed its edits is still rewound.
        affected.extend(checkpoint_diff_paths(&repo, &tree)?);

        let mut removals: BTreeSet<String> = BTreeSet::new();
        let mut record_writes: BTreeMap<String, (Vec<u8>, u32)> = BTreeMap::new();
        let mut tree_writes: BTreeMap<String, (Oid, i32)> = BTreeMap::new();
        for path in &affected {
            let relative = match safe_relative_path(&path) {
                Some(relative) => relative,
                None => continue,
            };
            if omitted.contains(path.as_str()) {
                continue;
            }
            if let Some(record) = recorded.get(path.as_str()) {
                if record.deleted {
                    removals.insert(relative);
                    continue;
                }
                let sha = record.sha256.as_deref().ok_or_else(|| {
                    CheckpointError::IncompleteSnapshot {
                        reason: format!("blob hash is absent for {path}"),
                    }
                })?;
                if record.mode & 0o170000 == 0o120000 {
                    return Err(CheckpointError::InvalidPath(format!(
                        "refusing to restore a symlink from the checkpoint record: {path}"
                    )));
                }
                let blob_oid = record.blob_oid.as_deref().ok_or_else(|| {
                    CheckpointError::IncompleteSnapshot {
                        reason: format!("blob oid is absent for {path}"),
                    }
                })?;
                let blob = repo.find_blob(Oid::from_str(blob_oid)?)?;
                let bytes = blob.content().to_vec();
                if sha256_hex(&bytes) != sha {
                    return Err(CheckpointError::BlobCorrupt { path: relative });
                }
                record_writes.insert(relative, (bytes, record.mode));
                continue;
            }

            let was_untracked = current_by_path.get(path.as_str()).copied().unwrap_or(false);
            if was_untracked {
                removals.insert(relative);
                continue;
            }

            match tree.get_path(Path::new(&relative)) {
                Ok(entry) => {
                    if entry.kind() == Some(git2::ObjectType::Commit) {
                        // A submodule path is a Gitlink; restore never mutates
                        // submodule worktrees.
                        continue;
                    }
                    if entry.kind() != Some(git2::ObjectType::Blob) {
                        return Err(CheckpointError::InvalidPath(format!(
                            "checkpoint path is not a blob: {path}"
                        )));
                    }
                    let filemode = entry.filemode() as u32;
                    if filemode & 0o170000 == 0o120000 {
                        // Checkpoints never capture symlink content. Leave the
                        // current symlink in place rather than following it.
                        continue;
                    }
                    repo.find_blob(entry.id())?;
                    tree_writes.insert(relative, (entry.id(), entry.filemode()));
                }
                Err(error) if error.code() == git2::ErrorCode::NotFound => {
                    // The checkpoint tree does not contain this path, so a
                    // current worktree entry for it was created after capture.
                    removals.insert(relative);
                }
                Err(error) => return Err(CheckpointError::Git(error)),
            }
        }

        // A target file may replace a current directory. Every file below that
        // directory must already be scheduled for removal; otherwise the
        // restore would delete an unrecorded or ignored path, or fail halfway.
        let write_paths: BTreeSet<String> = record_writes
            .keys()
            .chain(tree_writes.keys())
            .cloned()
            .collect();
        for path in &write_paths {
            if write_paths
                .iter()
                .any(|other| other != path && other.starts_with(&format!("{path}/")))
            {
                return Err(CheckpointError::IncompleteSnapshot {
                    reason: format!("checkpoint path is both a file and a directory: {path}"),
                });
            }
            let full = checked_join(&workspace, path)?;
            let is_directory = fs::symlink_metadata(&full)
                .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
                .unwrap_or(false);
            if !is_directory {
                continue;
            }
            let mut nested = BTreeSet::new();
            collect_directory_entries(&workspace, &full, &mut nested)?;
            for nested_path in nested {
                if !removals.contains(&nested_path) {
                    return Err(CheckpointError::InvalidPath(format!(
                        "restore target directory contains an unrecorded path: {nested_path}"
                    )));
                }
            }
        }

        let mut removed = BTreeSet::new();
        for path in removals.iter().rev() {
            let full = checked_join(&workspace, path)?;
            if remove_workspace_file(&workspace, path)? {
                removed.insert(path.clone());
            }
            prune_empty_parents(&workspace, &full);
        }

        let mut restored = BTreeSet::new();
        for (path, (bytes, mode)) in record_writes {
            write_workspace_file(&workspace, &path, &bytes, mode)?;
            restored.insert(path);
        }
        for (path, (oid, mode)) in tree_writes {
            let blob = repo.find_blob(oid)?;
            write_workspace_file(&workspace, &path, blob.content(), mode as u32)?;
            restored.insert(path);
        }

        Ok(RestoreOutcome {
            restored_files: restored.into_iter().collect(),
            removed_files: removed.into_iter().collect(),
        })
    }
}

#[derive(Debug, Clone)]
struct StatusRecord {
    path: String,
    untracked: bool,
    deleted: bool,
}

#[derive(Debug, Clone, Copy)]
enum TreeChange {
    Write { oid: Oid, mode: i32 },
    Delete,
}

fn checkpoint_diff_paths(
    repo: &Repository,
    checkpoint_tree: &Tree<'_>,
) -> Result<Vec<String>, CheckpointError> {
    let mut options = DiffOptions::new();
    options
        .include_typechange(true)
        .include_untracked(false)
        .recurse_untracked_dirs(false);
    let diff = repo.diff_tree_to_workdir(Some(checkpoint_tree), Some(&mut options))?;
    let mut paths = Vec::new();
    for delta in diff.deltas() {
        let path = delta.new_file().path().or_else(|| delta.old_file().path());
        let Some(path) = path else {
            continue;
        };
        // Diff paths are repository-relative with `/` separators. Never use a
        // lossy conversion here: U+FFFD could alias an unrelated ASCII path
        // and make the restore touch the wrong file.
        let Some(path_str) = path.to_str() else {
            return Err(CheckpointError::InvalidPath(format!(
                "workspace has a path that is not valid UTF-8: {}",
                path.display()
            )));
        };
        if safe_relative_path(path_str).is_some() {
            paths.push(path_str.to_string());
        }
    }
    Ok(paths)
}

#[derive(Debug, Default)]
struct StatusScan {
    records: Vec<StatusRecord>,
    non_utf8_paths: Vec<String>,
}

fn read_status_with_mode(
    repo: &Repository,
    recurse_untracked: bool,
) -> Result<StatusScan, CheckpointError> {
    let mut options = StatusOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(recurse_untracked)
        .include_ignored(false)
        .exclude_submodules(false)
        .renames_head_to_index(false)
        .renames_index_to_workdir(false);
    let statuses = repo.statuses(Some(&mut options))?;
    let mut scan = StatusScan::default();
    for entry in statuses.iter() {
        let path_bytes = entry.path_bytes();
        let path = match std::str::from_utf8(path_bytes) {
            Ok(path) => path,
            Err(_) => {
                scan.non_utf8_paths
                    .push(String::from_utf8_lossy(path_bytes).into_owned());
                continue;
            }
        };
        if path.is_empty() {
            continue;
        }
        let status = entry.status();
        let untracked = status.contains(Status::WT_NEW);
        let deleted = status.intersects(Status::WT_DELETED | Status::INDEX_DELETED);
        if status.is_empty() {
            continue;
        }
        scan.records.push(StatusRecord {
            path: path.to_string(),
            untracked,
            deleted,
        });
    }
    scan.records
        .sort_by(|left, right| left.path.cmp(&right.path));
    scan.records.dedup_by(|left, right| left.path == right.path);
    scan.non_utf8_paths.sort();
    scan.non_utf8_paths.dedup();
    Ok(scan)
}

fn untracked_dirs_within_budget(
    repo: &Repository,
    records: &[StatusRecord],
    max_files: usize,
) -> bool {
    let Some(workdir) = repo.workdir() else {
        return false;
    };
    let visit_limit = max_files.saturating_mul(4).max(1024);
    let mut counted = 0usize;
    let mut visited = 0usize;
    let mut stack: Vec<PathBuf> = Vec::new();

    for record in records.iter().filter(|record| record.untracked) {
        let trimmed = record.path.trim_end_matches('/');
        if trimmed.is_empty() {
            continue;
        }
        let rel = PathBuf::from(trimmed);
        let full = workdir.join(&rel);
        let is_dir = record.path.ends_with('/')
            || fs::symlink_metadata(&full)
                .map(|meta| meta.file_type().is_dir())
                .unwrap_or(false);
        if is_dir {
            if full.join(".git").exists() {
                counted += 1;
                if counted > max_files {
                    return false;
                }
            } else {
                stack.push(rel);
            }
        } else {
            counted += 1;
            if counted > max_files {
                return false;
            }
        }
    }

    while let Some(rel_dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(workdir.join(&rel_dir)) else {
            return false;
        };
        for entry_res in entries {
            visited += 1;
            if visited > visit_limit {
                return false;
            }
            let Ok(entry) = entry_res else {
                return false;
            };
            let name = entry.file_name();
            if name == ".git" {
                continue;
            }
            let Ok(file_type) = entry.file_type() else {
                return false;
            };
            let child_rel = rel_dir.join(&name);
            if repo.status_should_ignore(&child_rel).unwrap_or(false) {
                continue;
            }
            if file_type.is_symlink() {
                counted += 1;
                if counted > max_files {
                    return false;
                }
                continue;
            }
            if file_type.is_dir() {
                if workdir.join(&child_rel).join(".git").exists() {
                    counted += 1;
                    if counted > max_files {
                        return false;
                    }
                } else {
                    stack.push(child_rel);
                }
            } else {
                counted += 1;
                if counted > max_files {
                    return false;
                }
            }
        }
    }

    true
}

fn read_status(repo: &Repository, max_files: usize) -> Result<StatusScan, CheckpointError> {
    let shallow = read_status_with_mode(repo, false)?;
    if untracked_dirs_within_budget(repo, &shallow.records, max_files) {
        match read_status_with_mode(repo, true) {
            Ok(detailed) => Ok(detailed),
            Err(error) => {
                log::warn!(
                    "Recursive checkpoint git status failed; falling back to shallow scan: {}",
                    error
                );
                Ok(shallow)
            }
        }
    } else {
        Ok(shallow)
    }
}

fn overlay_tree(
    repo: &Repository,
    base: Option<&Tree<'_>>,
    changes: &BTreeMap<String, TreeChange>,
) -> Result<Option<Oid>, CheckpointError> {
    let mut entries: BTreeMap<Vec<u8>, (Oid, i32)> = BTreeMap::new();
    let mut base_dirs: BTreeMap<Vec<u8>, Oid> = BTreeMap::new();
    if let Some(tree) = base {
        for entry in tree.iter() {
            let name = entry.name_bytes().to_vec();
            if entry.kind() == Some(git2::ObjectType::Tree) {
                base_dirs.insert(name, entry.id());
            } else {
                entries.insert(name, (entry.id(), entry.filemode()));
            }
        }
    }

    let mut file_changes: BTreeMap<Vec<u8>, TreeChange> = BTreeMap::new();
    let mut dir_changes: BTreeMap<Vec<u8>, BTreeMap<String, TreeChange>> = BTreeMap::new();
    for (path, change) in changes {
        let Some((first, rest)) = path.split_once('/') else {
            if base_dirs.contains_key(path.as_bytes()) {
                return Err(CheckpointError::InvalidPath(format!(
                    "path collides with a directory: {path}"
                )));
            }
            file_changes.insert(path.as_bytes().to_vec(), *change);
            continue;
        };
        if first.is_empty() || rest.is_empty() {
            return Err(CheckpointError::InvalidPath(path.clone()));
        }
        dir_changes
            .entry(first.as_bytes().to_vec())
            .or_default()
            .insert(rest.to_string(), *change);
    }

    for (name, change) in file_changes {
        match change {
            TreeChange::Write { oid, mode } => {
                base_dirs.remove(&name);
                entries.insert(name, (oid, mode));
            }
            TreeChange::Delete => {
                entries.remove(&name);
            }
        }
    }

    for (name, nested) in dir_changes {
        if entries.contains_key(&name) && !base_dirs.contains_key(&name) {
            return Err(CheckpointError::InvalidPath(format!(
                "path collides with a file: {}",
                String::from_utf8_lossy(&name)
            )));
        }
        let base_subtree = match base_dirs.get(&name) {
            Some(oid) => Some(repo.find_tree(*oid)?),
            None => None,
        };
        match overlay_tree(repo, base_subtree.as_ref(), &nested)? {
            Some(oid) => {
                entries.remove(&name);
                base_dirs.insert(name, oid);
            }
            None => {
                base_dirs.remove(&name);
            }
        }
    }

    if entries.is_empty() && base_dirs.is_empty() {
        return Ok(None);
    }
    let mut builder = repo.treebuilder(None)?;
    for (name, (oid, mode)) in entries {
        builder.insert(name, oid, mode)?;
    }
    for (name, oid) in base_dirs {
        builder.insert(name, oid, 0o040000)?;
    }
    Ok(Some(builder.write()?))
}

fn canonical_workspace(workspace: &Path) -> Result<PathBuf, CheckpointError> {
    let path = workspace
        .canonicalize()
        .map_err(|source| CheckpointError::Io {
            path: workspace.display().to_string(),
            source,
        })?;
    if !path.is_dir() {
        return Err(CheckpointError::InvalidPath(format!(
            "workspace is not a directory: {}",
            path.display()
        )));
    }
    Ok(path)
}

fn workspace_to_string(workspace: &Path) -> String {
    workspace.to_string_lossy().to_string()
}

fn checkpoint_ref_name(session_id: &str, checkpoint_id: &str) -> String {
    let session = sha256_hex(session_id.as_bytes());
    let safe_checkpoint: String = checkpoint_id
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.') {
                character
            } else {
                '_'
            }
        })
        .collect();
    format!(
        "refs/flint/checkpoints/{}/{}",
        &session[..16],
        safe_checkpoint
    )
}

fn safe_relative_path(path: &str) -> Option<String> {
    if path.is_empty() || path.len() > 1024 {
        return None;
    }
    if path.contains('\\') || path.contains('\0') || path.contains(':') {
        return None;
    }
    if path.starts_with('/') || path.starts_with('~') {
        return None;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return None;
    }
    let mut normalized = Vec::new();
    for segment in path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return None;
        }
        if segment.chars().any(|character| character.is_control()) {
            return None;
        }
        if is_windows_reserved_segment(segment) {
            return None;
        }
        normalized.push(segment);
    }
    if normalized.is_empty() {
        return None;
    }
    if normalized[0].eq_ignore_ascii_case(".git") {
        return None;
    }
    Some(normalized.join("/"))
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

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn file_mode(metadata: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 != 0 {
            return 0o100755;
        }
    }
    let _ = metadata;
    0o100644
}

fn checked_join(root: &Path, relative: &str) -> Result<PathBuf, CheckpointError> {
    let relative = safe_relative_path(relative)
        .ok_or_else(|| CheckpointError::InvalidPath(relative.to_string()))?;
    let mut path = root.to_path_buf();
    for component in Path::new(&relative).components() {
        match component {
            Component::Normal(part) => path.push(part),
            _ => return Err(CheckpointError::InvalidPath(relative)),
        }
    }
    Ok(path)
}

fn ensure_safe_parent(root: &Path, relative: &str) -> Result<(), CheckpointError> {
    let mut current = root.to_path_buf();
    let components: Vec<&str> = relative.split('/').collect();
    for component in components.iter().take(components.len().saturating_sub(1)) {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    return Err(CheckpointError::InvalidPath(format!(
                        "parent directory is a symlink: {}",
                        current.display()
                    )));
                }
                if !metadata.is_dir() {
                    return Err(CheckpointError::InvalidPath(format!(
                        "parent path is not a directory: {}",
                        current.display()
                    )));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|source| CheckpointError::Io {
                    path: current.display().to_string(),
                    source,
                })?;
            }
            Err(source) => {
                return Err(CheckpointError::Io {
                    path: current.display().to_string(),
                    source,
                })
            }
        }
    }
    Ok(())
}

fn collect_directory_entries(
    root: &Path,
    directory: &Path,
    entries: &mut BTreeSet<String>,
) -> Result<(), CheckpointError> {
    let children = fs::read_dir(directory).map_err(|source| CheckpointError::Io {
        path: directory.display().to_string(),
        source,
    })?;
    for child in children {
        let child = child.map_err(|source| CheckpointError::Io {
            path: directory.display().to_string(),
            source,
        })?;
        let path = child.path();
        let relative = match path.strip_prefix(root) {
            Ok(relative) => match relative.to_str() {
                Some(relative) => relative.replace('\\', "/"),
                None => {
                    // A lossy conversion could collide with a scheduled
                    // removal and let `remove_dir_all` delete an unrecorded
                    // file below a directory that a checkpoint entry replaces.
                    return Err(CheckpointError::InvalidPath(format!(
                        "workspace directory contains a non-UTF-8 path: {}",
                        path.display()
                    )));
                }
            },
            Err(_) => continue,
        };
        let metadata = fs::symlink_metadata(&path).map_err(|source| CheckpointError::Io {
            path: path.display().to_string(),
            source,
        })?;
        if metadata.is_dir() && !metadata.file_type().is_symlink() {
            collect_directory_entries(root, &path, entries)?;
        } else {
            entries.insert(relative);
        }
    }
    Ok(())
}

fn prune_empty_parents(root: &Path, path: &Path) {
    let mut current = path.parent();
    while let Some(directory) = current {
        if directory == root || !directory.starts_with(root) {
            break;
        }
        if fs::remove_dir(directory).is_err() {
            break;
        }
        current = directory.parent();
    }
}

fn write_workspace_file(
    root: &Path,
    relative: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), CheckpointError> {
    let target = checked_join(root, relative)?;
    ensure_safe_parent(root, relative)?;
    if let Ok(metadata) = fs::symlink_metadata(&target) {
        if metadata.file_type().is_symlink() {
            fs::remove_file(&target).map_err(|source| CheckpointError::Io {
                path: target.display().to_string(),
                source,
            })?;
        } else if metadata.is_dir() {
            // The preflight verified that every file and symlink below this
            // directory is scheduled for removal, so only empty directories
            // can remain here. Removing the subtree cannot discard unrecorded
            // content and handles empty nested directories.
            fs::remove_dir_all(&target).map_err(|source| CheckpointError::Io {
                path: target.display().to_string(),
                source,
            })?;
        }
    }
    let parent = target
        .parent()
        .ok_or_else(|| CheckpointError::InvalidPath(relative.to_string()))?;
    let temp = parent.join(format!(".flint-checkpoint-{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temp, bytes).map_err(|source| CheckpointError::Io {
        path: temp.display().to_string(),
        source,
    })?;
    if let Err(error) = apply_file_mode(&temp, mode) {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    replace_file(&temp, &target).map_err(|source| CheckpointError::Io {
        path: target.display().to_string(),
        source,
    })?;
    Ok(())
}

fn apply_file_mode(path: &Path, mode: u32) -> Result<(), CheckpointError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let permissions = if mode & 0o111 != 0 { 0o755 } else { 0o644 };
        fs::set_permissions(path, fs::Permissions::from_mode(permissions)).map_err(|source| {
            CheckpointError::Io {
                path: path.display().to_string(),
                source,
            }
        })?;
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
    }
    Ok(())
}

fn replace_file(temp: &Path, target: &Path) -> std::io::Result<()> {
    match fs::rename(temp, target) {
        Ok(()) => Ok(()),
        Err(_) if target.exists() => {
            // Windows cannot rename over an existing file. Keep a backup until
            // the replacement is in place so a failed second rename does not
            // destroy the existing workspace file.
            let parent = target.parent().ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing target parent")
            })?;
            let backup = parent.join(format!(".flint-checkpoint-{}.bak", uuid::Uuid::new_v4()));
            if let Err(error) = fs::rename(target, &backup) {
                let _ = fs::remove_file(temp);
                return Err(error);
            }
            match fs::rename(temp, target) {
                Ok(()) => {
                    let _ = fs::remove_file(&backup);
                    Ok(())
                }
                Err(error) => {
                    let _ = fs::rename(&backup, target);
                    let _ = fs::remove_file(temp);
                    Err(error)
                }
            }
        }
        Err(error) => {
            let _ = fs::remove_file(temp);
            Err(error)
        }
    }
}

fn verify_safe_parent(root: &Path, relative: &str) -> Result<(), CheckpointError> {
    let mut current = root.to_path_buf();
    let components: Vec<&str> = relative.split('/').collect();
    for component in components.iter().take(components.len().saturating_sub(1)) {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() {
                    return Err(CheckpointError::InvalidPath(format!(
                        "parent directory is a symlink: {}",
                        current.display()
                    )));
                }
                if !metadata.is_dir() {
                    return Err(CheckpointError::InvalidPath(format!(
                        "parent path is not a directory: {}",
                        current.display()
                    )));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(source) => {
                return Err(CheckpointError::Io {
                    path: current.display().to_string(),
                    source,
                })
            }
        }
    }
    Ok(())
}

fn remove_workspace_file(root: &Path, relative: &str) -> Result<bool, CheckpointError> {
    let target = checked_join(root, relative)?;
    // `symlink_metadata` only refuses the final component symlink; a symlinked
    // ancestor would make the removal follow the link outside the workspace.
    // Verify every existing ancestor without creating anything.
    verify_safe_parent(root, relative)?;
    match fs::symlink_metadata(&target) {
        Ok(metadata) => {
            if metadata.is_dir() && !metadata.file_type().is_symlink() {
                // Untracked directories are recurse-listed as files. A real
                // directory here is a submodule or an unrecorded tree; never
                // delete it recursively.
                return Ok(false);
            }
            fs::remove_file(&target).map_err(|source| CheckpointError::Io {
                path: target.display().to_string(),
                source,
            })?;
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(source) => Err(CheckpointError::Io {
            path: target.display().to_string(),
            source,
        }),
    }
}

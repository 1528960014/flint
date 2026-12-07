//! Snapshot repository for the Markdown memory workspace.
//!
//! Baseline creation reuses the existing session-git memory workspace helper
//! (libgit2, deterministic `OpenBitFun` signature, `.gitignore`-aware staging).
//! Commit, diff, and rollback shell out to the `git` CLI through the shared
//! process manager: the repository's git service already treats the CLI as the
//! supported engine for history operations, and `openbitfun-core` does not link
//! `git2` directly.
//!
//! Rollback is `git revert --no-commit` followed by a new commit, so history is
//! append-only and a conflicting revert aborts with nothing changed.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use log::debug;

use crate::error::{MemoryError, MemoryResult};
use crate::text::truncate_bytes;
use crate::types::{
    now_rfc3339, MemoryConsolidationDiff, MemoryConsolidationFile, MemoryFileChangeStatus,
    MemoryRollbackResult,
};

const GIT_AUTHOR_NAME: &str = "Flint";
const GIT_AUTHOR_EMAIL: &str = "flint@localhost";
const MAX_FILE_DIFF_BYTES: usize = 200_000;
const CONSOLIDATION_COMMIT_PREFIX: &str = "Memory consolidation: ";
const ROLLBACK_COMMIT_PREFIX: &str = "Memory consolidation rollback of ";

#[derive(Debug, Clone)]
pub struct SnapshotRepo {
    root: PathBuf,
}

struct GitOutput {
    code: i32,
    stdout: String,
    stderr: String,
}

impl SnapshotRepo {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// `true` when `git` is installed and executable. Tests skip snapshot
    /// assertions when this is false instead of failing.
    pub async fn git_available() -> bool {
        let mut command = flint_host_paths::create_tokio_command("git");
        command.arg("--version");
        command.stdin(Stdio::null());
        command.stdout(Stdio::null());
        command.stderr(Stdio::null());
        matches!(command.status().await, Ok(status) if status.success())
    }

    /// Idempotent baseline: initializes the repository and commits the current
    /// workspace when no HEAD exists yet.
    pub async fn ensure_baseline(&self) -> MemoryResult<()> {
        tokio::fs::create_dir_all(&self.root)
            .await
            .map_err(|error| MemoryError::SnapshotUnavailable {
                path: self.root.clone(),
                reason: format!("create memory workspace root: {error}"),
            })?;

        let git_dir = self.root.join(".git");
        if git_dir.is_dir() && matches!(self.has_commits().await, Ok(true)) {
            return Ok(());
        }

        if git_dir.exists() {
            let remove_result = if git_dir.is_dir() {
                tokio::fs::remove_dir_all(&git_dir).await
            } else {
                tokio::fs::remove_file(&git_dir).await
            };
            remove_result.map_err(|error| MemoryError::SnapshotUnavailable {
                path: self.root.clone(),
                reason: format!("remove incomplete git metadata: {error}"),
            })?;
        }

        let init = self
            .run_git(&["init", "--quiet"])
            .await
            .map_err(|error| MemoryError::SnapshotUnavailable {
                path: self.root.clone(),
                reason: error.to_string(),
            })?;
        expect_success(&init, "git init --quiet").map_err(|error| {
            MemoryError::SnapshotUnavailable {
                path: self.root.clone(),
                reason: error.to_string(),
            }
        })?;

        let add = self
            .run_git(&["add", "-A"])
            .await
            .map_err(|error| MemoryError::SnapshotUnavailable {
                path: self.root.clone(),
                reason: error.to_string(),
            })?;
        expect_success(&add, "git add -A").map_err(|error| MemoryError::SnapshotUnavailable {
            path: self.root.clone(),
            reason: error.to_string(),
        })?;

        let commit = self
            .run_git(&["commit", "--allow-empty", "-m", "Memory workspace baseline"])
            .await
            .map_err(|error| MemoryError::SnapshotUnavailable {
                path: self.root.clone(),
                reason: error.to_string(),
            })?;
        expect_success(&commit, "git commit baseline").map_err(|error| {
            MemoryError::SnapshotUnavailable {
                path: self.root.clone(),
                reason: error.to_string(),
            }
        })
    }

    /// A crash between `git revert --no-commit` and its commit leaves
    /// `REVERT_HEAD` plus a half-reverted worktree. Left alone, the next
    /// consolidation would commit that partial reversal as an input snapshot.
    /// Abort it before any other history operation touches the repository.
    pub async fn abort_stale_revert(&self) {
        if self.root.join(".git").join("REVERT_HEAD").is_file() {
            let _ = self.run_git(&["revert", "--abort"]).await;
        }
    }

    pub async fn has_commits(&self) -> MemoryResult<bool> {
        let output = self
            .run_git(&["rev-parse", "--verify", "--quiet", "HEAD"])
            .await?;
        Ok(output.code == 0 && !output.stdout.trim().is_empty())
    }

    /// `true` when this repository can resolve `commit_id`. Used to route a
    /// rollback to the scope that owns the commit.
    pub async fn contains_commit(&self, commit_id: &str) -> bool {
        let Ok(validated) = validate_commit_id(commit_id) else {
            return false;
        };
        self.resolve_commit(validated).await.is_ok()
    }

    pub async fn head_commit(&self) -> MemoryResult<Option<String>> {
        let output = self
            .run_git(&["rev-parse", "--verify", "--quiet", "HEAD"])
            .await?;
        if output.code != 0 {
            return Ok(None);
        }
        let commit = output.stdout.trim().to_string();
        if commit.is_empty() {
            Ok(None)
        } else {
            Ok(Some(commit))
        }
    }

    /// Commit every tracked Markdown change. Returns `None` when the workspace
    /// already matches HEAD, so consolidation never creates empty commits.
    pub async fn commit(&self, message: &str) -> MemoryResult<Option<String>> {
        let message = normalize_commit_message(message);
        let add = self.run_git(&["add", "-A", "--", "."]).await?;
        expect_success(&add, "git add -A")?;
        let staged = self
            .run_git(&["diff", "--cached", "--quiet", "--", "."])
            .await?;
        if staged.code == 0 {
            return Ok(None);
        }
        if staged.code != 1 {
            return Err(command_error("git diff --cached --quiet", &staged));
        }
        let commit = self
            .run_git(&["commit", "--no-verify", "-m", &message])
            .await?;
        expect_success(&commit, "git commit")?;
        let head = self.run_git(&["rev-parse", "HEAD"]).await?;
        expect_success(&head, "git rev-parse HEAD")?;
        let commit_id = head.stdout.trim().to_string();
        if commit_id.is_empty() {
            return Err(MemoryError::Other(format!(
                "git commit in {} succeeded but HEAD could not be resolved",
                self.root.display()
            )));
        }
        debug!(
            "memory: committed snapshot at {} ({})",
            self.root.display(),
            commit_id
        );
        Ok(Some(commit_id))
    }

    pub async fn diff(&self, commit_id: &str) -> MemoryResult<MemoryConsolidationDiff> {
        let validated = validate_commit_id(commit_id)?;
        let full = self.resolve_commit(validated).await?;
        let metadata = self
            .run_git(&["log", "-1", "--format=%s%x1f%cI", &full])
            .await?;
        expect_success(&metadata, "git log")?;
        let mut parts = metadata.stdout.trim_end().split('\u{1f}');
        let subject = parts
            .next()
            .unwrap_or("Memory consolidation")
            .trim()
            .to_string();
        let committed_at = parts
            .next()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(now_rfc3339);

        let files_output = self
            .run_git(&["show", "--name-status", "-z", "--format=", &full])
            .await?;
        expect_success(&files_output, "git show --name-status")?;
        let changes = parse_name_status(&files_output.stdout);

        let mut files = Vec::with_capacity(changes.len());
        for (path, status) in &changes {
            let patch = self
                .run_git(&[
                    "show",
                    "--format=",
                    "--patch",
                    "--no-color",
                    "--no-ext-diff",
                    full.as_str(),
                    "--",
                    path,
                ])
                .await?;
            let diff = if patch.code == 0 {
                truncate_bytes(&patch.stdout, MAX_FILE_DIFF_BYTES, "\n… diff truncated\n")
            } else {
                format!(
                    "Unable to render the diff for {path}: {}",
                    patch.stderr.trim()
                )
            };
            files.push(MemoryConsolidationFile {
                path: path.clone(),
                status: *status,
                diff,
            });
        }

        Ok(MemoryConsolidationDiff {
            commit_id: full,
            committed_at,
            summary: format!(
                "{subject} ({count} file{s})",
                count = files.len(),
                s = if files.len() == 1 { "" } else { "s" }
            ),
            files,
        })
    }

    /// Revert one consolidation commit as a new commit. Refuses to run over
    /// uncommitted Markdown changes so a user's manual edit is never discarded.
    pub async fn rollback(&self, commit_id: &str) -> MemoryResult<MemoryRollbackResult> {
        // Recover from a previous crash before checking the worktree, otherwise
        // the dirty-state guard would block the only recovery path.
        self.abort_stale_revert().await;
        let validated = validate_commit_id(commit_id)?;
        let full = self.resolve_commit(validated).await?;
        let subject = self
            .run_git(&["log", "-1", "--format=%s", full.as_str()])
            .await?;
        expect_success(&subject, "git log")?;
        if !subject
            .stdout
            .trim()
            .starts_with(CONSOLIDATION_COMMIT_PREFIX)
        {
            return Err(MemoryError::InvalidEntry(
                "only consolidation commits can be rolled back".to_string(),
            ));
        }
        let status = self
            .run_git(&["status", "--porcelain", "--untracked-files=no"])
            .await?;
        expect_success(&status, "git status")?;
        if !status.stdout.trim().is_empty() {
            return Err(MemoryError::Unavailable(format!(
                "memory workspace {} has uncommitted changes; commit or discard them before rolling back",
                self.root.display()
            )));
        }

        let revert = self.run_git(&["revert", "--no-commit", &full]).await?;
        if revert.code != 0 {
            let _ = self.run_git(&["revert", "--abort"]).await;
            let combined = format!("{}\n{}", revert.stdout, revert.stderr).to_lowercase();
            if combined.contains("conflict") || combined.contains("could not apply") {
                return Err(MemoryError::SnapshotRollbackConflict {
                    commit_id: full,
                    stderr: text_tail(&revert.stderr, 2_000),
                });
            }
            return Err(command_error("git revert --no-commit", &revert));
        }

        let staged = self
            .run_git(&["diff", "--cached", "--name-only", "-z"])
            .await?;
        expect_success(&staged, "git diff --cached --name-only")?;
        let restored_files = staged
            .stdout
            .split('\0')
            .filter(|path| !path.trim().is_empty())
            .count();
        if restored_files == 0 {
            // `git revert --no-commit` still leaves REVERT_HEAD behind when the
            // reverted change is already absent. Clear it so the next snapshot
            // operation does not inherit a stale sequencer state.
            let _ = self.run_git(&["revert", "--abort"]).await;
            return Ok(MemoryRollbackResult {
                commit_id: full,
                restored_files: 0,
            });
        }

        let message = format!("{ROLLBACK_COMMIT_PREFIX}{}", &full[..full.len().min(12)]);
        let commit = self
            .run_git(&["commit", "--no-verify", "-m", message.as_str()])
            .await?;
        if let Err(error) = expect_success(&commit, "git commit") {
            let _ = self.run_git(&["revert", "--abort"]).await;
            return Err(error);
        }
        debug!(
            "memory: rolled back {} in {} ({} files)",
            full,
            self.root.display(),
            restored_files
        );
        Ok(MemoryRollbackResult {
            commit_id: full,
            restored_files,
        })
    }

    async fn resolve_commit(&self, commit_id: &str) -> MemoryResult<String> {
        let output = self
            .run_git(&["rev-parse", "--verify", &format!("{commit_id}^{{commit}}")])
            .await?;
        if output.code != 0 {
            return Err(MemoryError::SnapshotCommitNotFound {
                commit_id: commit_id.to_string(),
            });
        }
        Ok(output.stdout.trim().to_string())
    }

    async fn run_git(&self, args: &[&str]) -> MemoryResult<GitOutput> {
        let mut command = flint_host_paths::create_tokio_command("git");
        command
            .arg("-C")
            .arg(&self.root)
            .arg("-c")
            .arg("core.quotepath=false")
            .arg("-c")
            .arg("core.autocrlf=false")
            .arg("-c")
            .arg("commit.gpgsign=false")
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_AUTHOR_NAME", GIT_AUTHOR_NAME)
            .env("GIT_AUTHOR_EMAIL", GIT_AUTHOR_EMAIL)
            .env("GIT_COMMITTER_NAME", GIT_AUTHOR_NAME)
            .env("GIT_COMMITTER_EMAIL", GIT_AUTHOR_EMAIL)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let output = command
            .output()
            .await
            .map_err(|error| MemoryError::SnapshotCommand {
                command: format!("git {}", args.join(" ")),
                code: -1,
                stderr: error.to_string(),
            })?;
        Ok(GitOutput {
            code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).to_string(),
            stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        })
    }
}

fn validate_commit_id(commit_id: &str) -> MemoryResult<&str> {
    let trimmed = commit_id.trim();
    if trimmed.len() < 7
        || trimmed.len() > 40
        || !trimmed.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(MemoryError::InvalidEntry(format!(
            "invalid consolidation commit id: {commit_id}"
        )));
    }
    Ok(trimmed)
}

fn normalize_commit_message(message: &str) -> String {
    let trimmed = message.replace('\r', "").trim().to_string();
    if trimmed.is_empty() {
        "Memory consolidation".to_string()
    } else {
        trimmed
    }
}

fn parse_name_status(output: &str) -> Vec<(String, MemoryFileChangeStatus)> {
    let mut tokens: Vec<&str> = output.split('\0').collect();
    while tokens
        .first()
        .map(|token| token.trim().is_empty())
        .unwrap_or(false)
    {
        tokens.remove(0);
    }
    let mut changes = Vec::new();
    let mut index = 0usize;
    while index < tokens.len() {
        let status = tokens[index].trim_start_matches('\n').trim();
        index += 1;
        if status.is_empty() {
            continue;
        }
        let kind = status.chars().next().unwrap_or('M');
        let path = match tokens.get(index) {
            Some(path) => path.to_string(),
            None => break,
        };
        index += 1;
        if kind == 'R' || kind == 'C' {
            // A rename/copy emits the source followed by the destination.
            if let Some(destination) = tokens.get(index) {
                index += 1;
                changes.push((destination.to_string(), MemoryFileChangeStatus::Modified));
            }
            continue;
        }
        let mapped = match kind {
            'A' => MemoryFileChangeStatus::Added,
            'D' => MemoryFileChangeStatus::Removed,
            _ => MemoryFileChangeStatus::Modified,
        };
        changes.push((path, mapped));
    }
    changes.sort_by(|left, right| left.0.cmp(&right.0));
    changes
}

fn expect_success(output: &GitOutput, command: &str) -> MemoryResult<()> {
    if output.code == 0 {
        Ok(())
    } else {
        Err(command_error(command, output))
    }
}

fn command_error(command: &str, output: &GitOutput) -> MemoryError {
    MemoryError::SnapshotCommand {
        command: command.to_string(),
        code: output.code,
        stderr: text_tail(&output.stderr, 2_000),
    }
}

fn text_tail(value: &str, max_chars: usize) -> String {
    let count = value.chars().count();
    if count <= max_chars {
        return value.trim().to_string();
    }
    value
        .chars()
        .skip(count - max_chars)
        .collect::<String>()
        .trim()
        .to_string()
}

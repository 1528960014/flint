//! Snapshot repository for the Markdown memory workspace.
//!
//! Background maintenance uses path-only commits in an owned Memory repository;
//! it never consumes unrelated assistant files or another writer's Git index.
//! Explicit workbench snapshots retain the legacy dedicated-workspace behavior.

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
const BASELINE: &str = "Memory workspace baseline";
const MEMORY_PATHS: [&str; 2] = [":(top,glob)MEMORY.md", ":(top,glob)topics/*.md"];
const MAX_FILE_DIFF_BYTES: usize = 200_000;
const CONSOLIDATION_COMMIT_PREFIX: &str = "Memory consolidation: ";
const ROLLBACK_COMMIT_PREFIX: &str = "Memory consolidation rollback of ";

#[derive(Debug, Clone)]
pub struct SnapshotRepo {
    root: PathBuf,
    memory_only: bool,
}

struct GitOutput {
    code: i32,
    stdout: String,
    stderr: String,
}

impl SnapshotRepo {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            memory_only: false,
        }
    }

    pub(crate) fn for_maintenance(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            memory_only: true,
        }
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

    fn unavailable(&self, reason: impl ToString) -> MemoryError {
        MemoryError::SnapshotUnavailable {
            path: self.root.clone(),
            reason: reason.to_string(),
        }
    }

    /// Reserve a new .git atomically. Never initialize over, repair, or
    /// remove existing metadata, even if Git cannot open it.
    pub async fn ensure_baseline(&self) -> MemoryResult<()> {
        tokio::fs::create_dir_all(&self.root)
            .await
            .map_err(|e| self.unavailable(e))?;
        // A bare repository (or its administrative directory) is not a
        // workspace. Adding a nested .git there would mask the original repo.
        if self.root.join("objects").is_dir()
            && (self.root.join("refs").is_dir() || self.root.join("HEAD").is_file())
            && !self.root.join(".git").is_dir()
        {
            return Err(self.unavailable("workspace is a Git metadata directory"));
        }
        if !self.root.join(".git").exists() && !Self::git_available().await {
            return Err(self.unavailable("Git is unavailable for Memory snapshots"));
        }
        match tokio::fs::create_dir(self.root.join(".git")).await {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return self.require_snapshot().await;
            }
            Err(e) => return Err(self.unavailable(e)),
        }
        let init = self.run_git(&["init", "--quiet", "--template="]).await?;
        expect_success(&init, "git init")?;
        if self.memory_only {
            self.commit_memory(BASELINE, true).await?;
        } else {
            self.commit_workspace(BASELINE, true).await?;
        }
        Ok(())
    }

    async fn require_snapshot(&self) -> MemoryResult<()> {
        if self.has_commits().await? {
            Ok(())
        } else {
            Err(self.unavailable("missing Memory snapshot repository"))
        }
    }

    /// A crash between `git revert --no-commit` and its commit leaves
    /// `REVERT_HEAD` plus a half-reverted worktree. Left alone, the next
    /// consolidation would commit that partial reversal as an input snapshot.
    /// Abort it before any other history operation touches the repository.
    pub async fn abort_stale_revert(&self) {
        if self.root.join(".git").join("REVERT_HEAD").is_file()
            && self.require_snapshot().await.is_ok()
            && self.check_rollback_target("REVERT_HEAD").await.is_ok()
        {
            // --abort resets the index. It must not discard a user's unrelated
            // staging that appeared after the original revert was interrupted.
            if matches!(self.run_git(&["diff", "--cached", "--name-only", "--no-renames", "-z"]).await,
                Ok(out) if out.code == 0 && (!self.memory_only || out.stdout.split('\0').all(|p| p.is_empty() || is_memory_path(p))))
            {
                let _ = self.run_git(&["revert", "--abort"]).await;
            }
        }
    }

    fn check_idle(&self) -> MemoryResult<()> {
        let dir = self.root.join(".git");
        for state in [
            "MERGE_HEAD",
            "REVERT_HEAD",
            "CHERRY_PICK_HEAD",
            "rebase-merge",
            "rebase-apply",
            "sequencer",
        ] {
            if dir
                .join(state)
                .try_exists()
                .map_err(|e| self.unavailable(e))?
            {
                return Err(self.unavailable(format!(
                    "unfinished Git operation ({state}); inspect the workspace before continuing"
                )));
            }
        }
        Ok(())
    }

    pub async fn has_commits(&self) -> MemoryResult<bool> {
        let dir = self.root.join(".git");
        match tokio::fs::symlink_metadata(&dir).await {
            Ok(metadata) if metadata.is_dir() && !metadata.is_symlink() => {}
            Ok(_) => return Err(self.unavailable("expected a standalone .git directory")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(self.unavailable(e)),
        }
        for name in ["commondir", "worktrees", "gitdir"] {
            match tokio::fs::symlink_metadata(dir.join(name)).await {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(self.unavailable(e)),
                Ok(_) => return Err(self.unavailable("refusing a shared Git worktree")),
            }
        }
        let layout = self
            .run_git(&[
                "config",
                "--local",
                "--get-regexp",
                "^core\\.(bare|worktree)$",
            ])
            .await?;
        if layout.code != 0
            || !layout
                .stdout
                .trim_end()
                .eq_ignore_ascii_case("core.bare false")
        {
            return Err(self.unavailable("expected a standalone non-bare worktree"));
        }

        // Both the old libgit2 baseline and the CLI baseline have a fixed
        // root subject and identity. A valid HEAD alone is not ownership.
        let roots = self
            .run_git(&["log", "--max-parents=0", "--format=%an <%ae>%n%s", "HEAD"])
            .await?;
        expect_success(&roots, "read Memory baseline").map_err(|e| self.unavailable(e))?;
        let mut lines = roots.stdout.lines();
        if !matches!(
            lines.next(),
            Some("Flint <flint@localhost>" | "OpenBitFun <openbitfun@localhost>")
        ) || lines.next() != Some(BASELINE)
            || lines.next().is_some()
        {
            return Err(self.unavailable("not a Memory snapshot repository"));
        }
        Ok(true)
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
        if !self.has_commits().await? {
            return Ok(None);
        }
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

    pub async fn commit(&self, message: &str) -> MemoryResult<Option<String>> {
        self.require_snapshot().await?;
        self.check_idle()?;
        let message = normalize_commit_message(message);
        if self.memory_only {
            self.commit_memory(&message, false).await
        } else {
            self.commit_workspace(&message, false).await
        }
    }

    // The interactive workbench historically snapshots a *dedicated* persona
    // workspace, including SOUL.md. Do not narrow that explicit operation.
    async fn commit_workspace(
        &self,
        message: &str,
        baseline: bool,
    ) -> MemoryResult<Option<String>> {
        expect_success(
            &self.run_git(&["add", "-A", "--", "."]).await?,
            "stage Memory workspace",
        )?;
        if !baseline {
            let diff = self.run_git(&["diff", "--cached", "--quiet"]).await?;
            match diff.code {
                0 => return Ok(None),
                1 => {}
                _ => return Err(command_error("git diff --cached --quiet", &diff)),
            }
        }
        let mut args = vec!["commit", "-m", message];
        if baseline {
            args.push("--allow-empty");
        }
        expect_success(&self.run_git(&args).await?, "commit Memory workspace")?;
        let head = self.run_git(&["rev-parse", "HEAD"]).await?;
        expect_success(&head, "git rev-parse HEAD")?;
        Ok(Some(head.stdout.trim().to_owned()))
    }

    /// Mark new files intent-to-add so Git can make a path-only commit.
    /// Unlike a plain commit, --only builds on HEAD, not unrelated entries
    /// in the index. With --allow-empty it also supports an empty baseline.
    async fn commit_memory(&self, message: &str, baseline: bool) -> MemoryResult<Option<String>> {
        self.check_path_type("topics", true).await?;
        // Include HEAD as well as the index: a path-only commit of a.md can
        // otherwise consume staged a.md/private, or implicitly delete a
        // legacy subtree when a directory has been replaced by a file.
        let mut list = vec![
            "ls-files",
            "-t",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ];
        if !baseline {
            list.push("--with-tree=HEAD");
        }
        list.extend(["--", "MEMORY.md", "topics"]);
        let files = self.run_git(&list).await?;
        expect_success(&files, "list Memory paths")?;
        let mut add = vec!["--literal-pathspecs", "add", "--intent-to-add", "--"];
        for entry in files.stdout.split('\0').filter(|p| !p.is_empty()) {
            let (tag, path) = entry
                .split_once(' ')
                .ok_or_else(|| self.unavailable("invalid ls-files record"))?;
            if tag != "?"
                && (path == "topics"
                    || path.starts_with("MEMORY.md/")
                    || path
                        .strip_prefix("topics/")
                        .and_then(|p| p.split_once('/'))
                        .is_some_and(|(name, _)| name.ends_with(".md")))
            {
                return Err(self.unavailable("file/directory conflict in Memory snapshot paths"));
            }
            if is_memory_path(path) {
                self.check_path_type(path, false).await?;
                if tag == "?" {
                    add.push(path);
                }
            }
        }
        if add.len() > 4 {
            expect_success(&self.run_git(&add).await?, "stage new Memory paths")?;
        }

        let changed = if baseline {
            self.memory_git(&["ls-files", "--cached", "-z"]).await?
        } else {
            self.memory_git(&[
                "diff",
                "--no-ext-diff",
                "--no-renames",
                "--name-only",
                "-z",
                "HEAD",
            ])
            .await?
        };
        expect_success(&changed, "list changed Memory files")?;
        let paths: Vec<_> = changed
            .stdout
            .split('\0')
            .filter(|p| is_memory_path(p))
            .collect();
        if paths.is_empty() && !baseline {
            return Ok(None);
        }
        self.commit_paths(message, &paths, baseline).await?;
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

        let args = [
            "show",
            "--no-renames",
            "--name-status",
            "-z",
            "--format=",
            &full,
        ];
        let files_output = if self.memory_only {
            self.memory_git(&args).await?
        } else {
            self.run_git(&args).await?
        };
        expect_success(&files_output, "git show --name-status")?;
        let changes = parse_name_status(&files_output.stdout);

        let mut files = Vec::with_capacity(changes.len());
        for (path, status) in changes
            .iter()
            .filter(|(p, _)| !self.memory_only || is_memory_path(p))
        {
            let literal = format!(":(top,literal){path}");
            let patch = self
                .run_git(&[
                    "show",
                    "--no-renames",
                    "--no-textconv",
                    "--format=",
                    "--patch",
                    "--no-color",
                    "--no-ext-diff",
                    full.as_str(),
                    "--",
                    &literal,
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
        let validated = validate_commit_id(commit_id)?;
        let full = self.resolve_commit(validated).await?;
        self.check_rollback_target(&full).await?;
        // Recover only after verifying the request and before the dirty check.
        self.abort_stale_revert().await;
        self.check_idle()?;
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

        let revert = self
            .run_git(&["revert", "--no-commit", "-Xno-renames", &full])
            .await?;
        if revert.code != 0 {
            self.abort_stale_revert().await;
            self.check_idle()?;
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
            .run_git(&["diff", "--cached", "--no-renames", "--name-only", "-z"])
            .await?;
        expect_success(&staged, "git diff --cached --name-only")?;
        let paths: Vec<_> = staged
            .stdout
            .split('\0')
            .filter(|p| !p.is_empty())
            .collect();
        let restored_files = paths.len();
        if restored_files == 0 {
            // `git revert --no-commit` still leaves REVERT_HEAD behind when the
            // reverted change is already absent. Clear it so the next snapshot
            // operation does not inherit a stale sequencer state.
            self.abort_stale_revert().await;
            return Ok(MemoryRollbackResult {
                commit_id: full,
                restored_files: 0,
            });
        }

        let message = format!("{ROLLBACK_COMMIT_PREFIX}{}", &full[..full.len().min(12)]);
        if let Err(error) = self.commit_paths(&message, &paths, false).await {
            self.abort_stale_revert().await;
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

    async fn commit_paths(
        &self,
        message: &str,
        paths: &[&str],
        baseline: bool,
    ) -> MemoryResult<()> {
        if self.memory_only && paths.iter().any(|p| !is_memory_path(p)) {
            return Err(self.unavailable("refusing to commit paths outside Memory"));
        }
        let mut args = vec!["--literal-pathspecs", "commit", "--only", "-m", message];
        if baseline {
            args.push("--allow-empty");
        }
        args.push("--");
        args.extend_from_slice(paths);
        expect_success(&self.run_git(&args).await?, "commit Memory paths")
    }

    async fn check_rollback_target(&self, revision: &str) -> MemoryResult<()> {
        let subject = self
            .run_git(&["log", "-1", "--format=%s", revision])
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
        if !self.memory_only {
            return Ok(());
        }
        // Legacy consolidation commits could also contain unrelated assistant files.
        let touched = self
            .run_git(&[
                "diff-tree",
                "--root",
                "-r",
                "--no-renames",
                "--no-commit-id",
                "--name-only",
                "-z",
                revision,
            ])
            .await?;
        expect_success(&touched, "inspect rollback paths")?;
        self.check_path_type("topics", true).await?;
        for path in touched.stdout.split('\0').filter(|p| !p.is_empty()) {
            if !is_memory_path(path) {
                return Err(self.unavailable("rollback would change files outside Memory"));
            }
            self.check_path_type(path, false).await?;
        }
        Ok(())
    }

    async fn resolve_commit(&self, commit_id: &str) -> MemoryResult<String> {
        if !self.has_commits().await? {
            return Err(MemoryError::SnapshotCommitNotFound {
                commit_id: commit_id.to_string(),
            });
        }
        let output = self
            .run_git(&["rev-parse", "--verify", &format!("{commit_id}^{{commit}}")])
            .await?;
        if output.code != 0
            || self
                .run_git(&["merge-base", "--is-ancestor", output.stdout.trim(), "HEAD"])
                .await?
                .code
                != 0
        {
            return Err(MemoryError::SnapshotCommitNotFound {
                commit_id: commit_id.to_string(),
            });
        }
        Ok(output.stdout.trim().to_string())
    }

    // Partial commits consult the worktree directly. Do not let a symlinked
    // topics directory redirect reads or a directory pathspec expand recursively.
    async fn check_path_type(&self, path: &str, directory: bool) -> MemoryResult<()> {
        match tokio::fs::symlink_metadata(self.root.join(path)).await {
            Ok(m) if !m.is_symlink() && if directory { m.is_dir() } else { m.is_file() } => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(self.unavailable(e)),
            Ok(_) => Err(self.unavailable(format!("unexpected file type at {path}"))),
        }
    }

    async fn memory_git(&self, args: &[&str]) -> MemoryResult<GitOutput> {
        let mut args = args.to_vec();
        args.push("--");
        args.extend(MEMORY_PATHS);
        self.run_git(&args).await
    }

    async fn run_git(&self, args: &[&str]) -> MemoryResult<GitOutput> {
        let mut command = flint_host_paths::create_tokio_command("git");
        // The host may itself have been launched from another Git worktree or
        // hook, with GIT_INDEX_FILE, GIT_COMMON_DIR, config overrides, etc.
        for (key, _) in std::env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("GIT_")
            {
                command.env_remove(key);
            }
        }
        let safe_dir = git_safe_directory_value(&self.root);
        command
            .arg("-C")
            .arg(&self.root)
            .arg("--git-dir=.git")
            .arg("--work-tree=.")
            .arg("--no-replace-objects")
            .arg("-c")
            .arg(format!("safe.directory={safe_dir}"))
            .arg("-c")
            .arg("core.hooksPath=/dev/null")
            .arg("-c")
            .arg("core.fsmonitor=false")
            .arg("-c")
            .arg("log.showSignature=false")
            .arg("-c")
            .arg("core.quotepath=false")
            .arg("-c")
            .arg("core.autocrlf=false")
            .arg("-c")
            .arg("commit.gpgsign=false")
            .args(args)
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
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
            // Never round-trip lossy filenames through literal Git pathspecs.
            stdout: if args.contains(&"-z") {
                String::from_utf8(output.stdout)
                    .map_err(|_| self.unavailable("non-UTF-8 Git path"))?
            } else {
                String::from_utf8_lossy(&output.stdout).into_owned()
            },
            stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        })
    }
}

fn git_safe_directory_value(root: &Path) -> String {
    // Only canonicalize non-symlink leaf directories so a direct caller passing
    // a symlink cannot inadvertently allowlist an unrelated target directory,
    // while still resolving platform ancestor aliases (e.g. /var -> /private/var).
    let leaf_is_symlink = std::fs::symlink_metadata(root)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false);
    let resolved = if leaf_is_symlink {
        root.to_path_buf()
    } else {
        std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())
    };
    let raw = resolved.to_string_lossy();
    #[cfg(windows)]
    {
        let stripped = raw
            .strip_prefix(r"\\?\UNC\")
            .map(|rest| format!("//{rest}"))
            .or_else(|| raw.strip_prefix(r"\\?\").map(str::to_owned))
            .unwrap_or_else(|| raw.into_owned());
        let forward = stripped.replace('\\', "/");
        let trimmed = forward.trim_end_matches('/');
        // Preserve trailing slash for Windows drive roots (e.g. "C:/").
        if trimmed.len() == 2 && trimmed.as_bytes()[1] == b':' {
            format!("{trimmed}/")
        } else {
            trimmed.to_owned()
        }
    }
    #[cfg(not(windows))]
    {
        if raw == "/" {
            "/".to_owned()
        } else {
            raw.trim_end_matches('/').to_owned()
        }
    }
}

fn is_memory_path(path: &str) -> bool {
    path == "MEMORY.md"
        || path
            .strip_prefix("topics/")
            .is_some_and(|name| !name.contains('/') && name.ends_with(".md"))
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    // Each Git fixture has an explicitly rooted worktree under a fresh TempDir.
    async fn git(repo: &SnapshotRepo, args: &[&str]) -> String {
        let output = repo.run_git(args).await.unwrap();
        expect_success(&output, &args.join(" ")).unwrap();
        output.stdout
    }

    #[tokio::test]
    async fn snapshots_only_commit_memory_and_leave_the_pending_index_alone() {
        if !SnapshotRepo::git_available().await {
            return;
        }
        let dir = tempdir().unwrap();
        let root = dir.path();
        let repo = SnapshotRepo::for_maintenance(root);
        fs::create_dir_all(root.join("topics/nested")).unwrap();
        for path in [
            "MEMORY.md",
            "topics/old.md",
            "topics/nested/private.md",
            "topics/state.json",
            "credentials.md",
        ] {
            fs::write(root.join(path), "before\n").unwrap();
        }
        repo.ensure_baseline().await.unwrap();
        let tree = ["ls-tree", "-r", "--name-only", "-z", "HEAD"];
        assert_eq!(git(&repo, &tree).await, "MEMORY.md\0topics/old.md\0");
        let baseline = repo.head_commit().await.unwrap();
        repo.ensure_baseline().await.unwrap();
        assert_eq!(repo.head_commit().await.unwrap(), baseline);

        let hooks = root.join(".git/custom-hooks");
        fs::create_dir(&hooks).unwrap();
        // --no-verify alone does not suppress prepare-commit-msg or post-commit.
        let hook = hooks.join("prepare-commit-msg");
        fs::write(&hook, "#!/bin/sh\necho ran > hook-ran\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        git(
            &repo,
            &["config", "--local", "core.hooksPath", ".git/custom-hooks"],
        )
        .await;

        git(&repo, &["add", "--", "credentials.md"]).await;
        fs::write(root.join("credentials.md"), "unstaged secret\n").unwrap();
        assert!(repo.commit("no Memory changes").await.unwrap().is_none());
        fs::remove_file(root.join("topics/old.md")).unwrap();
        fs::write(root.join("topics/new[1].md"), "new\n").unwrap();
        fs::write(root.join("MEMORY.md"), "after\n").unwrap();
        let id = repo
            .commit("Memory consolidation: fixture")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(git(&repo, &tree).await, "MEMORY.md\0topics/new[1].md\0");
        assert_eq!(git(&repo, &["show", ":credentials.md"]).await, "before\n");
        assert_eq!(repo.diff(&id).await.unwrap().files.len(), 3);
        assert!(repo.rollback(&id).await.is_err()); // do not consume the user's index
        assert_eq!(
            git(&repo, &["diff", "--cached", "--name-only", "-z"]).await,
            "credentials.md\0"
        );
        git(&repo, &["restore", "--staged", "--", "credentials.md"]).await;
        assert_eq!(repo.rollback(&id).await.unwrap().restored_files, 3);
        assert_eq!(git(&repo, &tree).await, "MEMORY.md\0topics/old.md\0");
        assert_eq!(
            fs::read_to_string(root.join("credentials.md")).unwrap(),
            "unstaged secret\n"
        );
        assert!(!root.join("hook-ran").exists());
    }

    #[tokio::test]
    async fn background_does_not_change_explicit_persona_snapshot_contract() {
        if !SnapshotRepo::git_available().await {
            return;
        }
        let dir = tempdir().unwrap();
        let explicit = SnapshotRepo::new(dir.path());
        let background = SnapshotRepo::for_maintenance(dir.path());
        let persona = dir.path().join("SOUL.md");
        fs::write(&persona, "initial persona").unwrap();
        explicit.ensure_baseline().await.unwrap();
        fs::write(&persona, "edited persona").unwrap();
        fs::write(dir.path().join("MEMORY.md"), "new fact").unwrap();
        background.ensure_baseline().await.unwrap();
        background
            .commit("Memory consolidation: background")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            git(&background, &["show", "HEAD:SOUL.md"]).await,
            "initial persona"
        );
        let id = explicit
            .commit("Memory consolidation: explicit")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(explicit.diff(&id).await.unwrap().files[0].path, "SOUL.md");
        assert_eq!(explicit.rollback(&id).await.unwrap().restored_files, 1);
        assert_eq!(fs::read_to_string(persona).unwrap(), "initial persona");
    }

    #[tokio::test]
    async fn project_history_is_not_adopted_or_discovered_from_a_child() {
        if !SnapshotRepo::git_available().await {
            return;
        }
        let dir = tempdir().unwrap();
        let project = SnapshotRepo::for_maintenance(dir.path());
        git(&project, &["init", "--quiet", "--template="]).await;

        fs::write(dir.path().join("private"), "staged").unwrap();
        git(&project, &["add", "--", "private"]).await;
        let index = dir.path().join(".git/index");
        let staged = fs::read(&index).unwrap();
        assert!(project.ensure_baseline().await.is_err()); // valid, but unborn and not ours
        assert_eq!(fs::read(&index).unwrap(), staged);
        git(
            &project,
            &["commit", "--only", "--allow-empty", "-m", "project history"],
        )
        .await;
        let head = git(&project, &["rev-parse", "HEAD"]).await;
        let child = SnapshotRepo::for_maintenance(dir.path().join("assistant"));
        fs::create_dir(child.root()).unwrap();
        for repo in [&project, &child] {
            assert!(!repo.contains_commit(head.trim()).await);
            assert!(repo.diff(head.trim()).await.is_err());
            assert!(repo.rollback(head.trim()).await.is_err());
            assert!(repo.commit("do not adopt project").await.is_err());
        }
        assert!(project.ensure_baseline().await.is_err());
        child.ensure_baseline().await.unwrap(); // empty, independent snapshot
        assert!(git(&child, &["ls-tree", "HEAD"]).await.is_empty());
        assert_ne!(child.head_commit().await.unwrap().unwrap(), head.trim());
        assert_eq!(git(&project, &["rev-parse", "HEAD"]).await, head);
        assert_eq!(
            git(&project, &["diff", "--cached", "--name-only", "-z"]).await,
            "private\0"
        );
    }

    #[tokio::test]
    async fn legacy_baseline_is_preserved_but_linked_worktrees_are_not_adopted() {
        if !SnapshotRepo::git_available().await {
            return;
        }
        let dir = tempdir().unwrap();
        let repo = SnapshotRepo::for_maintenance(dir.path().join("legacy"));
        fs::create_dir(repo.root()).unwrap();
        git(&repo, &["init", "--quiet", "--template="]).await;
        fs::write(repo.root().join("private"), "legacy contents").unwrap();
        git(&repo, &["add", "--", "private"]).await;
        git(
            &repo,
            &[
                "commit",
                "--author=OpenBitFun <openbitfun@localhost>",
                "-m",
                BASELINE,
            ],
        )
        .await;
        let head = git(&repo, &["rev-parse", "HEAD"]).await;
        repo.ensure_baseline().await.unwrap();
        assert_eq!(repo.head_commit().await.unwrap().unwrap(), head.trim());
        assert!(repo.diff(head.trim()).await.unwrap().files.is_empty());
        fs::write(repo.root().join("private"), "changed private contents").unwrap();
        fs::write(repo.root().join("MEMORY.md"), "new memory").unwrap();
        let id = repo
            .commit("Memory consolidation: legacy")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            git(&repo, &["show", "HEAD:private"]).await,
            "legacy contents"
        );
        assert_eq!(git(&repo, &["rev-parse", "HEAD^"]).await, head);

        let linked = SnapshotRepo::for_maintenance(dir.path().join("linked"));
        git(
            &repo,
            &[
                "worktree",
                "add",
                "--quiet",
                "--detach",
                linked.root().to_str().unwrap(),
                "HEAD",
            ],
        )
        .await;
        let pointer = fs::read(linked.root().join(".git")).unwrap();
        for shared in [&repo, &linked] {
            assert!(shared.ensure_baseline().await.is_err());
            assert!(shared.commit("must refuse").await.is_err());
            assert!(!shared.contains_commit(&id).await);
        }
        assert_eq!(fs::read(linked.root().join(".git")).unwrap(), pointer);
        assert_eq!(git(&repo, &["rev-parse", "HEAD"]).await.trim(), id);
    }

    #[tokio::test]
    async fn incomplete_metadata_is_left_intact() {
        let dir = tempdir().unwrap();
        let repo = SnapshotRepo::for_maintenance(dir.path());
        let metadata = dir.path().join(".git");
        fs::create_dir(&metadata).unwrap();
        fs::write(metadata.join("sentinel"), "keep").unwrap();
        assert!(repo.ensure_baseline().await.is_err());
        assert_eq!(fs::read_dir(&metadata).unwrap().count(), 1);
        assert_eq!(
            fs::read_to_string(metadata.join("sentinel")).unwrap(),
            "keep"
        );

        #[cfg(unix)]
        {
            let root = tempdir().unwrap();
            let link = root.path().join(".git");
            std::os::unix::fs::symlink(&metadata, &link).unwrap();
            assert!(SnapshotRepo::for_maintenance(root.path())
                .ensure_baseline()
                .await
                .is_err());
            assert_eq!(fs::read_link(link).unwrap(), metadata);
        }

        let other = tempdir().unwrap();
        let file = other.path().join(".git");
        fs::write(&file, "gitdir: missing\n").unwrap();
        assert!(SnapshotRepo::for_maintenance(other.path())
            .ensure_baseline()
            .await
            .is_err());
        assert_eq!(fs::read_to_string(file).unwrap(), "gitdir: missing\n");
    }
}

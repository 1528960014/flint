//! Local Git CLI JSON-RPC command pack for `flint-daemon-rpc`.
//!
//! Matches the exact command names, parameter envelopes, and return JSON
//! contracts of `src/web-ui/src/infrastructure/api/service-api/GitAPI.ts` and
//! `src/apps/desktop/src/api/git_api.rs`, backed by the local Git executable.

use crate::config::unwrap_request;
use crate::workspace::WorkspaceStore;
use crate::DaemonRouter;
use openbitfun_core::util::process_manager;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

// Leave time to stop the tree and deliver the outcome before the Web UI's 30s RPC deadline.
const NETWORK_GIT_TIMEOUT: Duration = Duration::from_secs(25);
const LOCAL_GIT_TIMEOUT: Duration = Duration::from_secs(25);
const STATUS_GIT_TIMEOUT: Duration = Duration::from_secs(10);
const PUSH_TIMEOUT_MESSAGE: &str = "Push operation timed out and was terminated; remote state is unknown. Check the remote branch; do not retry automatically.";
const PULL_TIMEOUT_MESSAGE: &str = "Pull operation timed out and was terminated; remote state is unknown. Check the local branch and worktree; do not retry automatically.";
const REPOSITORY_UNTRUSTED_ERROR_PREFIX: &str = "git_repository_untrusted:";

const OWNERSHIP_REJECTION_MARKERS: [&str; 5] = [
    "dubious ownership",
    "is owned by someone else",
    "is not owned by current user",
    "not owned by current user",
    "owned by a different user",
];

const MISSING_REPOSITORY_MARKERS: [&str; 3] = [
    "not a git repository",
    "could not find repository",
    "repository does not exist",
];

const NO_COMMITS_MARKERS: [&str; 3] = [
    "does not have any commits yet",
    "bad default revision 'head'",
    "ambiguous argument 'head'",
];

const SHELL_SAFE_PUNCTUATION: &str = "+-./:=@_";
const DOUBLE_QUOTE_UNSAFE: &[char] = &['"', '$', '`', '\\', '%', '!'];

// ---------------------------------------------------------------------------
// Wire DTOs matching `openbitfun_core::service::git` and `GitAPI.ts`
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitRepository {
    pub path: String,
    pub name: String,
    pub current_branch: String,
    pub is_bare: bool,
    pub has_changes: bool,
    pub remotes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitFileStatus {
    pub path: String,
    pub status: String,
    pub index_status: Option<String>,
    pub workdir_status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitStatus {
    pub staged: Vec<GitFileStatus>,
    pub unstaged: Vec<GitFileStatus>,
    pub untracked: Vec<String>,
    #[serde(default)]
    pub conflicts: Vec<String>,
    pub current_branch: String,
    pub ahead: i32,
    pub behind: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitLinesChanged {
    pub additions: i32,
    pub deletions: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitBranchStats {
    pub commit_count: i32,
    pub contributor_count: i32,
    pub file_changes: i32,
    pub lines_changed: GitLinesChanged,
    pub activity_score: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitBranch {
    pub name: String,
    pub current: bool,
    pub remote: bool,
    pub upstream: Option<String>,
    pub ahead: i32,
    pub behind: i32,
    pub last_commit: Option<String>,
    pub last_commit_date: Option<String>,
    pub base_branch: Option<String>,
    pub child_branches: Option<Vec<String>>,
    pub merged_branches: Option<Vec<String>>,
    pub branch_type: Option<String>,
    pub has_conflicts: Option<bool>,
    pub can_merge: Option<bool>,
    pub is_stale: Option<bool>,
    pub merge_status: Option<String>,
    pub stats: Option<GitBranchStats>,
    pub created_at: Option<String>,
    pub last_activity_at: Option<String>,
    pub tags: Option<Vec<String>>,
    pub description: Option<String>,
    pub linked_issues: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitCommit {
    pub hash: String,
    pub short_hash: String,
    pub message: String,
    pub author: String,
    pub author_email: String,
    pub date: String,
    pub parents: Vec<String>,
    pub additions: Option<i32>,
    pub deletions: Option<i32>,
    pub files_changed: Option<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitChangedFileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitChangedFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: GitChangedFileStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GitOperationResult {
    pub success: bool,
    pub data: Option<Value>,
    pub error: Option<String>,
    pub output: Option<String>,
    pub duration: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeInfo {
    pub path: String,
    pub branch: Option<String>,
    pub head: String,
    pub is_main: bool,
    pub is_locked: bool,
    pub is_prunable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitTrustState {
    Trusted,
    TrustRequired,
    NotARepository,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitTrustReport {
    pub state: GitTrustState,
    pub repository_path: Option<String>,
    pub detail: Option<String>,
    pub manual_command: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitTrustOutcome {
    pub state: GitTrustState,
    pub repository_path: Option<String>,
    pub already_trusted: bool,
    pub added_entries: Vec<String>,
    pub detail: Option<String>,
    pub manual_command: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphRef {
    pub name: String,
    pub ref_type: String,
    pub is_current: bool,
    pub is_head: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphNode {
    pub hash: String,
    pub message: String,
    pub full_message: String,
    pub author_name: String,
    pub author_email: String,
    pub timestamp: i64,
    pub parents: Vec<String>,
    pub children: Vec<String>,
    pub refs: Vec<GraphRef>,
    pub lane: i32,
    pub forking_lanes: Vec<i32>,
    pub merging_lanes: Vec<i32>,
    pub passing_lanes: Vec<i32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitGraph {
    pub nodes: Vec<GraphNode>,
    pub max_lane: i32,
    pub current_branch: Option<String>,
}

// ---------------------------------------------------------------------------
// Subprocess execution
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct GitCommandOutput {
    stdout: String,
    stderr: String,
    exit_code: i32,
}

async fn git_output(
    working_dir: &Path,
    args: Vec<String>,
    deadline: Option<(Duration, &str)>,
) -> Result<GitCommandOutput, String> {
    let mut cmd = process_manager::create_tokio_command("git");
    cmd.current_dir(working_dir)
        .arg("-c")
        .arg("core.quotepath=false")
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("LC_MESSAGES", "C");

    let (limit, timeout_message) = deadline.unwrap_or((
        LOCAL_GIT_TIMEOUT,
        "Git operation timed out and was terminated. Check the repository state.",
    ));
    let output = process_manager::managed_command_output(&mut cmd, limit)
        .await
        .map_err(|err| {
            if err.kind() == std::io::ErrorKind::TimedOut {
                timeout_message.to_owned()
            } else {
                format!("Failed to execute git command: {err}")
            }
        })?;

    Ok(GitCommandOutput {
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        exit_code: output.status.code().unwrap_or(-1),
    })
}

async fn run_git_raw(working_dir: &str, args: Vec<String>) -> Result<GitCommandOutput, String> {
    git_output(Path::new(working_dir), args, None).await
}

async fn run_git_global(args: Vec<String>) -> Result<GitCommandOutput, String> {
    git_output(&std::env::temp_dir(), args, None).await
}

fn git_diagnostic(output: &GitCommandOutput) -> String {
    if output.stderr.trim().is_empty() {
        output.stdout.trim().to_string()
    } else {
        output.stderr.trim().to_string()
    }
}

fn classify_git_error(repo_path: &str, context: &str, diagnostic: &str) -> String {
    if is_untrusted_repository_message(diagnostic) {
        let rejected = untrusted_repository_path_from_message(diagnostic)
            .or_else(|| normalize_trust_path(repo_path))
            .unwrap_or_else(|| repo_path.to_string());
        return format!("{REPOSITORY_UNTRUSTED_ERROR_PREFIX} {rejected}");
    }
    if diagnostic.is_empty() {
        context.to_string()
    } else {
        format!("{context}: {diagnostic}")
    }
}

async fn run_git_checked(
    repo_path: &str,
    args: Vec<String>,
    context: &str,
) -> Result<String, String> {
    run_git_checked_with_deadline(repo_path, args, context, None).await
}

async fn run_git_checked_with_deadline(
    repo_path: &str,
    args: Vec<String>,
    context: &str,
    deadline: Option<(Duration, &str)>,
) -> Result<String, String> {
    let output = git_output(Path::new(repo_path), args, deadline).await?;
    if output.exit_code == 0 {
        Ok(output.stdout)
    } else {
        Err(classify_git_error(
            repo_path,
            context,
            &git_diagnostic(&output),
        ))
    }
}

fn elapsed_ms(started_at: Instant) -> u64 {
    started_at.elapsed().as_millis() as u64
}

// ---------------------------------------------------------------------------
// Ownership trust helpers
// ---------------------------------------------------------------------------

fn contains_any_marker(message: &str, markers: &[&str]) -> bool {
    let lowered = message.to_lowercase();
    markers.iter().any(|marker| lowered.contains(marker))
}

fn is_untrusted_repository_message(message: &str) -> bool {
    contains_any_marker(message, &OWNERSHIP_REJECTION_MARKERS)
}

fn is_missing_repository_message(message: &str) -> bool {
    contains_any_marker(message, &MISSING_REPOSITORY_MARKERS)
}

fn is_no_commits_message(message: &str) -> bool {
    contains_any_marker(message, &NO_COMMITS_MARKERS)
}

fn looks_like_windows_path(value: &str) -> bool {
    if value.starts_with('\\') {
        return true;
    }
    let mut chars = value.chars();
    matches!(
        (chars.next(), chars.next(), chars.next()),
        (Some(drive), Some(':'), Some('\\' | '/')) if drive.is_ascii_alphabetic()
    )
}

fn normalize_trust_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('\'').trim_matches('"').trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut value = if looks_like_windows_path(trimmed) {
        trimmed.replace('\\', "/")
    } else {
        trimmed.to_string()
    };

    if value
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("//?/UNC/"))
    {
        value = format!("//{}", &value[8..]);
    } else if let Some(stripped) = value.strip_prefix("//?/") {
        value = stripped.to_string();
    }

    while value.len() > 1 && value.ends_with('/') && !value.ends_with(":/") {
        value.pop();
    }

    (!value.is_empty()).then_some(value)
}

fn quoted_path_on_line(line: &str) -> Option<String> {
    for quote in ['\'', '"'] {
        let Some(open) = line.find(quote) else {
            continue;
        };
        let start = open + quote.len_utf8();
        let Some(end) = line.rfind(quote) else {
            continue;
        };
        if end < start {
            continue;
        }
        if let Some(path) = normalize_trust_path(&line[start..end]) {
            return Some(path);
        }
    }
    None
}

fn untrusted_repository_path_from_message(message: &str) -> Option<String> {
    if !is_untrusted_repository_message(message) {
        return None;
    }
    message
        .lines()
        .filter(|line| is_untrusted_repository_message(line))
        .find_map(quoted_path_on_line)
        .or_else(|| message.lines().find_map(quoted_path_on_line))
}

fn shell_quote_pretty(value: &str) -> String {
    let bare = !value.is_empty()
        && value.chars().all(|c| {
            (!c.is_ascii() && !c.is_control() && !c.is_whitespace())
                || c.is_ascii_alphanumeric()
                || SHELL_SAFE_PUNCTUATION.contains(c)
        });
    if bare {
        return value.to_string();
    }
    if !value.contains(DOUBLE_QUOTE_UNSAFE) && !value.chars().any(char::is_control) {
        return format!("\"{value}\"");
    }
    format!("'{}'", value.replace('\'', r"'\''"))
}

fn manual_trust_command(repository_path: &str) -> String {
    format!(
        "git config --global --add safe.directory {}",
        shell_quote_pretty(repository_path)
    )
}

fn is_pattern_safe_directory(candidate: &str) -> bool {
    candidate == "*" || candidate.ends_with("/*") || candidate.starts_with("%(prefix)/")
}

fn safe_directory_entry_matches(existing: &str, candidate: &str) -> bool {
    if cfg!(windows) {
        existing.eq_ignore_ascii_case(candidate)
    } else {
        existing == candidate
    }
}

fn trust_candidates(repository_path: &str) -> Vec<String> {
    let mut candidates = Vec::new();
    if let Some(primary) = normalize_trust_path(repository_path) {
        if let Some(worktree) = primary.strip_suffix("/.git") {
            if let Some(parent) = normalize_trust_path(worktree) {
                candidates.push(primary);
                candidates.push(parent);
                return candidates;
            }
        }
        candidates.push(primary);
    }
    candidates
}

// ---------------------------------------------------------------------------
// Request parameter helpers
// ---------------------------------------------------------------------------

fn unwrap_params(req: &Value) -> &Value {
    req.get("params")
        .filter(|value| value.is_object())
        .unwrap_or(req)
}

fn get_str<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|key| obj.get(*key).and_then(Value::as_str))
}

fn get_non_empty_str<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a str> {
    get_str(obj, keys)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

fn get_bool(obj: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|key| obj.get(*key).and_then(Value::as_bool))
}

fn get_i64(obj: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter()
        .find_map(|key| obj.get(*key).and_then(Value::as_i64))
}

fn get_string_vec(obj: &Value, keys: &[&str]) -> Vec<String> {
    for key in keys {
        if let Some(arr) = obj.get(*key).and_then(Value::as_array) {
            return arr
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
        }
    }
    Vec::new()
}

async fn resolve_repo_path(
    req: &Value,
    workspace_store: Option<&Arc<WorkspaceStore>>,
) -> Result<String, String> {
    if let Some(path) = get_non_empty_str(
        req,
        &[
            "repositoryPath",
            "repository_path",
            "repoPath",
            "repo_path",
            "workspacePath",
            "workspace_path",
            "path",
        ],
    ) {
        return Ok(path.to_string());
    }

    if let Some(ws_id) = get_non_empty_str(req, &["workspaceId", "workspace_id"]) {
        let root = match workspace_store {
            Some(store) => store.get_workspace_root(ws_id).await,
            None => WorkspaceStore::from_env().get_workspace_root(ws_id).await,
        };
        if let Some(root) = root {
            return Ok(root.to_string_lossy().into_owned());
        }
        return Err(format!("Workspace not found: '{ws_id}'"));
    }

    Err("Missing 'repositoryPath' parameter".to_string())
}

// ---------------------------------------------------------------------------
// Git output parsers
// ---------------------------------------------------------------------------

fn parse_ahead_behind(meta: &str) -> (i32, i32) {
    let mut ahead = 0;
    let mut behind = 0;
    for part in meta.split(',').map(str::trim) {
        if let Some(value) = part.strip_prefix("ahead ") {
            ahead = value.trim().parse().unwrap_or(0);
        } else if let Some(value) = part.strip_prefix("behind ") {
            behind = value.trim().parse().unwrap_or(0);
        }
    }
    (ahead, behind)
}

fn parse_branch_header(header: &str) -> (String, i32, i32) {
    let trimmed = header.trim();
    if let Some(rest) = trimmed
        .strip_prefix("No commits yet on ")
        .or_else(|| trimmed.strip_prefix("Initial commit on "))
    {
        let branch = rest.split("...").next().unwrap_or(rest).trim();
        let name = if branch.is_empty() { "HEAD" } else { branch };
        return (name.to_string(), 0, 0);
    }

    if trimmed.starts_with("HEAD (no branch)") {
        return ("HEAD".to_string(), 0, 0);
    }

    let mut branch_part = trimmed.split("...").next().unwrap_or(trimmed).trim();
    if let Some((name, _)) = branch_part.split_once(' ') {
        branch_part = name;
    }
    let current_branch = if branch_part.is_empty() {
        "HEAD".to_string()
    } else {
        branch_part.to_string()
    };

    let (ahead, behind) = trimmed
        .find('[')
        .and_then(|start| {
            let rest = &trimmed[start + 1..];
            rest.find(']').map(|end| parse_ahead_behind(&rest[..end]))
        })
        .unwrap_or((0, 0));

    (current_branch, ahead, behind)
}

fn parse_status_line(line: &str) -> Option<(String, String, Option<String>, Option<String>)> {
    if line.len() < 4 {
        return None;
    }
    let mut chars = line.chars();
    let index = chars.next()?;
    let worktree = chars.next()?;
    let path = line.get(3..)?.to_string();
    if path.is_empty() {
        return None;
    }

    let index_status = (index != ' ' && index != '?').then(|| index.to_string());
    let workdir_status = (worktree != ' ' && worktree != '?').then(|| worktree.to_string());
    let status = if index == '?' && worktree == '?' {
        "?".to_string()
    } else {
        [index, worktree]
            .into_iter()
            .filter(|c| *c != ' ')
            .collect::<String>()
    };

    Some((path, status, index_status, workdir_status))
}

fn parse_git_status_porcelain(output: &str) -> GitStatus {
    let mut current_branch = "HEAD".to_string();
    let mut ahead = 0;
    let mut behind = 0;
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked = Vec::new();
    let mut conflicts = Vec::new();

    let nul_delimited = output.contains('\0');
    let records: Vec<&str> = if nul_delimited {
        output.split('\0').collect()
    } else {
        output.lines().collect()
    };

    let mut idx = 0usize;
    while idx < records.len() {
        let line = records[idx];
        idx += 1;
        if line.is_empty() {
            continue;
        }

        if let Some(branch_header) = line.strip_prefix("## ") {
            let (branch, a, b) = parse_branch_header(branch_header);
            current_branch = branch;
            ahead = a;
            behind = b;
            continue;
        }

        let Some((path, status, index_status, workdir_status)) = parse_status_line(line) else {
            continue;
        };

        if status == "!!" {
            continue;
        }

        if status == "?" {
            untracked.push(path);
            continue;
        }

        let is_rename_or_copy = status.contains('R') || status.contains('C');
        if is_rename_or_copy && nul_delimited && idx < records.len() {
            idx += 1;
        }

        let mut status_chars = status.chars();
        let is_conflict = matches!(
            (status_chars.next(), status_chars.next()),
            (Some('D'), Some('D'))
                | (Some('A'), Some('U'))
                | (Some('U'), Some('D'))
                | (Some('U'), Some('A'))
                | (Some('D'), Some('U'))
                | (Some('A'), Some('A'))
                | (Some('U'), Some('U'))
        );
        if is_conflict {
            conflicts.push(path.clone());
        }

        let file = GitFileStatus {
            path,
            status,
            index_status,
            workdir_status,
        };

        if file.index_status.is_some() {
            staged.push(file.clone());
        }
        if file.workdir_status.is_some() {
            unstaged.push(file);
        }
    }

    GitStatus {
        staged,
        unstaged,
        untracked,
        conflicts,
        current_branch,
        ahead,
        behind,
    }
}

fn count_porcelain_entries(output: &str) -> usize {
    let nul_delimited = output.contains('\0');
    let records: Vec<&str> = if nul_delimited {
        output.split('\0').collect()
    } else {
        output.lines().collect()
    };

    let mut count = 0usize;
    let mut idx = 0usize;
    while idx < records.len() {
        let line = records[idx];
        idx += 1;
        if line.len() < 4 || line.starts_with("## ") {
            continue;
        }
        let mut chars = line.chars();
        let index = chars.next().unwrap_or(' ');
        let worktree = chars.next().unwrap_or(' ');
        if (index == '?' && worktree == '?') || (index == '!' && worktree == '!') {
            continue;
        }
        if (index == 'R' || index == 'C' || worktree == 'R' || worktree == 'C')
            && nul_delimited
            && idx < records.len()
        {
            idx += 1;
        }
        count += 1;
    }
    count
}

fn determine_branch_type(branch_name: &str) -> String {
    if branch_name.starts_with("feature/") || branch_name.starts_with("feat/") {
        "feature".to_string()
    } else if branch_name.starts_with("hotfix/") || branch_name.starts_with("fix/") {
        "hotfix".to_string()
    } else if branch_name.starts_with("release/") || branch_name.starts_with("rel/") {
        "release".to_string()
    } else if branch_name.starts_with("bugfix/") || branch_name.starts_with("bug/") {
        "bugfix".to_string()
    } else if branch_name.starts_with("chore/") {
        "chore".to_string()
    } else if branch_name.starts_with("docs/") {
        "docs".to_string()
    } else if branch_name.starts_with("test/") {
        "test".to_string()
    } else if ["main", "master", "develop", "development"].contains(&branch_name) {
        "main".to_string()
    } else {
        "other".to_string()
    }
}

fn parse_branches_output(output: &str) -> Vec<GitBranch> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.splitn(7, '\t');
            let current = fields.next()? == "*";
            let full_ref = fields.next()?;
            if full_ref.ends_with("/HEAD") {
                return None;
            }
            let name = fields.next()?.to_string();
            let upstream = fields
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let track = fields.next().map(str::trim).unwrap_or("");
            let (ahead, behind) = parse_ahead_behind(track);
            let last_commit = fields
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let last_commit_date = fields
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let remote = full_ref.starts_with("refs/remotes/");
            let branch_type = Some(determine_branch_type(&name));

            Some(GitBranch {
                name,
                current,
                remote,
                upstream,
                ahead,
                behind,
                last_commit,
                last_commit_date: last_commit_date.clone(),
                base_branch: None,
                child_branches: None,
                merged_branches: None,
                branch_type,
                has_conflicts: None,
                can_merge: None,
                is_stale: None,
                merge_status: None,
                stats: None,
                created_at: None,
                last_activity_at: last_commit_date,
                tags: None,
                description: None,
                linked_issues: None,
            })
        })
        .collect()
}

fn analyze_branch_relations(branches: &mut [GitBranch]) {
    const MAIN_BRANCHES: [&str; 3] = ["main", "master", "develop"];

    let available_main = branches
        .iter()
        .find(|b| !b.remote && MAIN_BRANCHES.contains(&b.name.as_str()))
        .map(|b| b.name.clone());

    if let Some(main_branch) = available_main {
        for branch in branches.iter_mut() {
            if !branch.remote && !MAIN_BRANCHES.contains(&branch.name.as_str()) {
                branch.base_branch = Some(main_branch.clone());
            }
        }
    }

    let mut child_map: HashMap<String, Vec<String>> = HashMap::new();
    for branch in branches.iter() {
        if let Some(base) = &branch.base_branch {
            child_map
                .entry(base.clone())
                .or_default()
                .push(branch.name.clone());
        }
    }

    for branch in branches.iter_mut() {
        if let Some(children) = child_map.get(&branch.name) {
            branch.child_branches = Some(children.clone());
        }
    }
}

fn parse_shortstat(raw: &str) -> (Option<i32>, Option<i32>, Option<i32>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None, None);
    }

    let mut files_changed: Option<i32> = None;
    let mut additions: Option<i32> = None;
    let mut deletions: Option<i32> = None;

    for part in trimmed.split(',').map(str::trim) {
        let count = part
            .split_whitespace()
            .next()
            .and_then(|num| num.parse::<i32>().ok());
        let Some(value) = count else {
            continue;
        };
        if part.contains("file") {
            files_changed = Some(value);
        } else if part.contains("insertion") {
            additions = Some(value);
        } else if part.contains("deletion") {
            deletions = Some(value);
        }
    }

    if files_changed.is_some() {
        (
            Some(additions.unwrap_or(0)),
            Some(deletions.unwrap_or(0)),
            files_changed,
        )
    } else {
        (additions, deletions, files_changed)
    }
}

fn parse_commits_output(output: &str, with_stat: bool) -> Vec<GitCommit> {
    output
        .split('\x1e')
        .filter_map(|raw_record| {
            let record = raw_record.trim_start_matches(['\r', '\n']);
            if record.is_empty() {
                return None;
            }
            let mut fields = record.splitn(8, '\x1f');
            let hash = fields.next()?.to_string();
            let short_hash = fields.next()?.to_string();
            let author = fields.next()?.to_string();
            let author_email = fields.next()?.to_string();
            let date = fields.next()?.to_string();
            let parents: Vec<String> = fields
                .next()
                .unwrap_or_default()
                .split_whitespace()
                .map(str::to_string)
                .collect();
            let message = fields
                .next()
                .unwrap_or_default()
                .trim_end_matches(['\r', '\n'])
                .to_string();
            let (additions, deletions, files_changed) = if with_stat {
                parse_shortstat(fields.next().unwrap_or_default())
            } else {
                (None, None, None)
            };

            Some(GitCommit {
                hash,
                short_hash,
                message,
                author,
                author_email,
                date,
                parents,
                additions,
                deletions,
                files_changed,
            })
        })
        .collect()
}

fn changed_status_from_raw(raw_status: &str) -> GitChangedFileStatus {
    match raw_status.chars().next().unwrap_or_default() {
        'A' => GitChangedFileStatus::Added,
        'M' => GitChangedFileStatus::Modified,
        'D' => GitChangedFileStatus::Deleted,
        'R' => GitChangedFileStatus::Renamed,
        'C' => GitChangedFileStatus::Copied,
        _ => GitChangedFileStatus::Unknown,
    }
}

fn parse_name_status_output(output: &str) -> Vec<GitChangedFile> {
    if output.contains('\0') {
        let mut fields = output.split('\0').filter(|field| !field.is_empty());
        let mut files = Vec::new();
        while let Some(raw_status) = fields.next() {
            let status = changed_status_from_raw(raw_status);
            let Some(first_path) = fields.next() else {
                break;
            };
            if matches!(
                status,
                GitChangedFileStatus::Renamed | GitChangedFileStatus::Copied
            ) {
                let Some(path) = fields.next() else {
                    break;
                };
                files.push(GitChangedFile {
                    path: path.to_string(),
                    old_path: Some(first_path.to_string()),
                    status,
                });
            } else {
                files.push(GitChangedFile {
                    path: first_path.to_string(),
                    old_path: None,
                    status,
                });
            }
        }
        return files;
    }

    output
        .lines()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let raw_status = parts.next()?.trim();
            if raw_status.is_empty() {
                return None;
            }
            let status = changed_status_from_raw(raw_status);
            match status {
                GitChangedFileStatus::Renamed | GitChangedFileStatus::Copied => {
                    let old_path = parts.next()?.to_string();
                    let path = parts.next()?.to_string();
                    Some(GitChangedFile {
                        path,
                        old_path: Some(old_path),
                        status,
                    })
                }
                _ => {
                    let path = parts.next()?.to_string();
                    Some(GitChangedFile {
                        path,
                        old_path: None,
                        status,
                    })
                }
            }
        })
        .collect()
}

fn parse_worktree_list(output: &str) -> Vec<GitWorktreeInfo> {
    let mut worktrees = Vec::new();
    let mut current: Option<GitWorktreeInfo> = None;

    for line in output.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(wt) = current.take() {
                worktrees.push(wt);
            }
            current = Some(GitWorktreeInfo {
                path: path.to_string(),
                branch: None,
                head: String::new(),
                is_main: false,
                is_locked: false,
                is_prunable: false,
            });
        } else if let Some(ref mut wt) = current {
            if let Some(head) = line.strip_prefix("HEAD ") {
                wt.head = head.to_string();
            } else if let Some(branch_ref) = line.strip_prefix("branch ") {
                let branch_name = branch_ref
                    .strip_prefix("refs/heads/")
                    .unwrap_or(branch_ref)
                    .to_string();
                wt.branch = Some(branch_name);
            } else if line == "bare" {
                wt.is_main = true;
            } else if line == "locked" || line.starts_with("locked ") {
                wt.is_locked = true;
            } else if line == "prunable" || line.starts_with("prunable ") {
                wt.is_prunable = true;
            }
        }
    }

    if let Some(wt) = current {
        worktrees.push(wt);
    }

    if let Some(first) = worktrees.first_mut() {
        first.is_main = true;
    }

    worktrees
}

// ---------------------------------------------------------------------------
// Graph lane allocation (mirrors `services-integrations/src/git/graph.rs`)
// ---------------------------------------------------------------------------

struct LaneAllocator {
    active_lanes: HashMap<i32, String>,
    free_positions: Vec<i32>,
    next_position: i32,
    lane_lengths: HashMap<i32, usize>,
}

impl LaneAllocator {
    fn new() -> Self {
        Self {
            active_lanes: HashMap::new(),
            free_positions: Vec::new(),
            next_position: 0,
            lane_lengths: HashMap::new(),
        }
    }

    fn allocate(&mut self, commit_hash: String) -> i32 {
        let position = if let Some(pos) = self.free_positions.pop() {
            pos
        } else {
            let pos = self.next_position;
            self.next_position += 1;
            pos
        };
        self.active_lanes.insert(position, commit_hash);
        self.lane_lengths.insert(position, 1);
        position
    }

    fn free(&mut self, position: i32) {
        self.active_lanes.remove(&position);
        self.lane_lengths.remove(&position);
        self.free_positions.push(position);
        self.free_positions.sort_unstable();
    }

    fn increment_length(&mut self, position: i32) {
        if let Some(len) = self.lane_lengths.get_mut(&position) {
            *len += 1;
        }
    }

    fn get_length(&self, position: i32) -> usize {
        self.lane_lengths.get(&position).copied().unwrap_or(0)
    }
}

fn allocate_lanes(nodes: &mut [GraphNode]) -> i32 {
    if nodes.is_empty() {
        return 0;
    }

    let mut allocator = LaneAllocator::new();
    let mut commit_lanes: HashMap<String, i32> = HashMap::new();

    for node in nodes.iter_mut() {
        let hash = node.hash.clone();

        let lane = if node.children.is_empty() {
            allocator.allocate(hash.clone())
        } else if node.children.len() == 1 {
            let child_hash = &node.children[0];
            if let Some(&child_lane) = commit_lanes.get(child_hash) {
                allocator.increment_length(child_lane);
                child_lane
            } else {
                allocator.allocate(hash.clone())
            }
        } else {
            let mut best_lane = -1;
            let mut best_length = 0;

            for child_hash in &node.children {
                if let Some(&child_lane) = commit_lanes.get(child_hash) {
                    let length = allocator.get_length(child_lane);
                    if length > best_length {
                        best_length = length;
                        best_lane = child_lane;
                    }
                }
            }

            if best_lane >= 0 {
                allocator.increment_length(best_lane);
                best_lane
            } else {
                allocator.allocate(hash.clone())
            }
        };

        node.lane = lane;
        commit_lanes.insert(hash, lane);

        for child_lane in node
            .children
            .iter()
            .filter_map(|child_hash| commit_lanes.get(child_hash).copied())
            .filter(|&child_lane| child_lane != lane)
        {
            node.forking_lanes.push(child_lane);
        }

        for parent_lane in node
            .parents
            .iter()
            .skip(1)
            .filter_map(|parent_hash| commit_lanes.get(parent_hash).copied())
            .filter(|&parent_lane| parent_lane != lane)
        {
            node.merging_lanes.push(parent_lane);
        }

        let active_lanes: Vec<i32> = allocator.active_lanes.keys().copied().collect();
        for active_lane in active_lanes {
            if active_lane != lane
                && !node.forking_lanes.contains(&active_lane)
                && !node.merging_lanes.contains(&active_lane)
            {
                node.passing_lanes.push(active_lane);
            }
        }

        if node.parents.is_empty() {
            allocator.free(lane);
        }
    }

    allocator.next_position
}

// ---------------------------------------------------------------------------
// Command implementations
// ---------------------------------------------------------------------------

async fn detect_current_branch(repo_path: &str) -> Result<String, String> {
    let sym = run_git_raw(
        repo_path,
        vec![
            "symbolic-ref".to_string(),
            "--short".to_string(),
            "HEAD".to_string(),
        ],
    )
    .await?;
    if sym.exit_code == 0 {
        let branch = sym.stdout.trim();
        if !branch.is_empty() {
            return Ok(branch.to_string());
        }
    }

    let current = run_git_raw(
        repo_path,
        vec!["branch".to_string(), "--show-current".to_string()],
    )
    .await?;
    if current.exit_code == 0 {
        let branch = current.stdout.trim();
        if !branch.is_empty() {
            return Ok(branch.to_string());
        }
        return Ok("HEAD".to_string());
    }

    Err(classify_git_error(
        repo_path,
        "Failed to determine current branch",
        &git_diagnostic(&current),
    ))
}

async fn handle_is_repository(repo_path: &str) -> Result<bool, String> {
    if matches!(Path::new(repo_path).try_exists(), Ok(false)) {
        return Ok(false);
    }

    let output = run_git_raw(
        repo_path,
        vec!["rev-parse".to_string(), "--is-inside-work-tree".to_string()],
    )
    .await?;

    if output.exit_code == 0 {
        if output.stdout.trim() == "true" {
            return Ok(true);
        }
        let bare = run_git_raw(
            repo_path,
            vec!["rev-parse".to_string(), "--is-bare-repository".to_string()],
        )
        .await?;
        return Ok(bare.exit_code == 0 && bare.stdout.trim() == "true");
    }

    Ok(is_untrusted_repository_message(&git_diagnostic(&output)))
}

async fn handle_get_repository_trust(repo_path: &str) -> Result<GitTrustReport, String> {
    if matches!(Path::new(repo_path).try_exists(), Ok(false)) {
        return Ok(GitTrustReport {
            state: GitTrustState::NotARepository,
            repository_path: normalize_trust_path(repo_path),
            detail: Some("Path does not exist".to_string()),
            manual_command: None,
        });
    }

    let output = run_git_raw(
        repo_path,
        vec!["rev-parse".to_string(), "--show-toplevel".to_string()],
    )
    .await?;

    if output.exit_code == 0 {
        let Some(top) = normalize_trust_path(&output.stdout) else {
            return Err(
                "git rev-parse --show-toplevel reported success without naming a repository"
                    .to_string(),
            );
        };
        return Ok(GitTrustReport {
            state: GitTrustState::Trusted,
            repository_path: Some(top),
            detail: None,
            manual_command: None,
        });
    }

    let diagnostic = git_diagnostic(&output);
    if is_untrusted_repository_message(&diagnostic) {
        let rejected = untrusted_repository_path_from_message(&diagnostic)
            .or_else(|| normalize_trust_path(repo_path))
            .unwrap_or_else(|| repo_path.to_string());
        let manual = manual_trust_command(&rejected);
        return Ok(GitTrustReport {
            state: GitTrustState::TrustRequired,
            repository_path: Some(rejected),
            detail: Some(diagnostic),
            manual_command: Some(manual),
        });
    }

    if is_missing_repository_message(&diagnostic) {
        return Ok(GitTrustReport {
            state: GitTrustState::NotARepository,
            repository_path: normalize_trust_path(repo_path),
            detail: Some(diagnostic),
            manual_command: None,
        });
    }

    Err(format!(
        "Failed to inspect Git repository trust: {}",
        if diagnostic.is_empty() {
            format!("git exited with code {}", output.exit_code)
        } else {
            diagnostic
        }
    ))
}

async fn handle_trust_repository(repo_path: &str) -> Result<GitTrustOutcome, String> {
    let report = handle_get_repository_trust(repo_path).await?;
    match report.state {
        GitTrustState::Trusted => {
            return Ok(GitTrustOutcome {
                state: GitTrustState::Trusted,
                repository_path: report.repository_path,
                already_trusted: true,
                added_entries: Vec::new(),
                detail: None,
                manual_command: None,
            });
        }
        GitTrustState::NotARepository => {
            return Err(report
                .detail
                .unwrap_or_else(|| format!("No Git repository at {repo_path}")));
        }
        GitTrustState::TrustRequired => {}
    }

    let rejected_path = report
        .repository_path
        .clone()
        .or_else(|| normalize_trust_path(repo_path))
        .ok_or_else(|| "Repository path cannot be empty".to_string())?;

    let existing_output = run_git_global(vec![
        "config".to_string(),
        "--global".to_string(),
        "--get-all".to_string(),
        "safe.directory".to_string(),
    ])
    .await?;
    let existing: Vec<String> = if existing_output.exit_code == 0 {
        existing_output
            .stdout
            .lines()
            .filter_map(normalize_trust_path)
            .collect()
    } else {
        Vec::new()
    };

    let mut added_entries = Vec::new();
    let mut last_report = report;
    let mut skipped_pattern = false;
    let mut attempted = false;

    for candidate in trust_candidates(&rejected_path) {
        if is_pattern_safe_directory(&candidate) {
            skipped_pattern = true;
            continue;
        }
        attempted = true;
        if !existing
            .iter()
            .any(|entry| safe_directory_entry_matches(entry, &candidate))
        {
            let add_out = run_git_global(vec![
                "config".to_string(),
                "--global".to_string(),
                "--add".to_string(),
                "safe.directory".to_string(),
                candidate.clone(),
            ])
            .await?;
            if add_out.exit_code != 0 {
                return Err(format!(
                    "Failed to trust Git repository: {}",
                    git_diagnostic(&add_out)
                ));
            }
            added_entries.push(candidate);
        }

        last_report = handle_get_repository_trust(repo_path).await?;
        if last_report.state == GitTrustState::Trusted {
            return Ok(GitTrustOutcome {
                state: GitTrustState::Trusted,
                repository_path: last_report.repository_path,
                already_trusted: false,
                added_entries,
                detail: None,
                manual_command: None,
            });
        }
    }

    let unexpressible = skipped_pattern && !attempted;
    Ok(GitTrustOutcome {
        state: last_report.state,
        repository_path: last_report.repository_path.clone(),
        already_trusted: false,
        added_entries,
        detail: if unexpressible {
            Some(format!(
                "Git reads '{rejected_path}' as a safe.directory pattern, not as a literal path"
            ))
        } else {
            last_report.detail
        },
        manual_command: last_report
            .repository_path
            .as_deref()
            .or(Some(rejected_path.as_str()))
            .map(manual_trust_command),
    })
}

async fn handle_get_repository(repo_path: &str, basic: bool) -> Result<GitRepository, String> {
    let bare_out = run_git_checked(
        repo_path,
        vec!["rev-parse".to_string(), "--is-bare-repository".to_string()],
        "Failed to get Git repository info",
    )
    .await?;
    let is_bare = bare_out.trim() == "true";
    let current_branch = detect_current_branch(repo_path).await?;

    let (has_changes, remotes) = if basic {
        (false, Vec::new())
    } else {
        let remotes_out = run_git_checked(
            repo_path,
            vec!["remote".to_string()],
            "Failed to list Git remotes",
        )
        .await?;
        let remotes: Vec<String> = remotes_out
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_string)
            .collect();

        let has_changes = if is_bare {
            false
        } else {
            let status_out = run_git_checked(
                repo_path,
                vec!["status".to_string(), "--porcelain".to_string()],
                "Failed to inspect Git repository status",
            )
            .await?;
            !status_out.trim().is_empty()
        };
        (has_changes, remotes)
    };

    let name = Path::new(repo_path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or(repo_path)
        .to_string();

    Ok(GitRepository {
        path: repo_path.to_string(),
        name,
        current_branch,
        is_bare,
        has_changes,
        remotes,
    })
}

async fn handle_get_tracked_change_count(repo_path: &str) -> Result<Option<usize>, String> {
    if matches!(Path::new(repo_path).try_exists(), Ok(false)) {
        return Ok(None);
    }

    let bare = run_git_raw(
        repo_path,
        vec!["rev-parse".to_string(), "--is-bare-repository".to_string()],
    )
    .await?;
    if bare.exit_code != 0 {
        let diag = git_diagnostic(&bare);
        if is_missing_repository_message(&diag) {
            return Ok(None);
        }
        return Err(classify_git_error(
            repo_path,
            "Failed to count tracked changes",
            &diag,
        ));
    }
    if bare.stdout.trim() == "true" {
        return Ok(None);
    }

    let output = run_git_raw(
        repo_path,
        vec![
            "status".to_string(),
            "--porcelain=v1".to_string(),
            "-uno".to_string(),
            "-z".to_string(),
        ],
    )
    .await?;
    if output.exit_code != 0 {
        let diag = git_diagnostic(&output);
        if is_missing_repository_message(&diag) {
            return Ok(None);
        }
        return Err(classify_git_error(
            repo_path,
            "Failed to count tracked changes",
            &diag,
        ));
    }

    Ok(Some(count_porcelain_entries(&output.stdout)))
}

async fn handle_get_status(repo_path: &str) -> Result<GitStatus, String> {
    let stdout = run_git_checked_with_deadline(
        repo_path,
        vec![
            "status".to_string(),
            "--porcelain=v1".to_string(),
            "--branch".to_string(),
            "-z".to_string(),
            "--untracked-files=all".to_string(),
        ],
        "Failed to get Git status",
        Some((STATUS_GIT_TIMEOUT, "Git status timed out after 10s")),
    )
    .await?;

    Ok(parse_git_status_porcelain(&stdout))
}

async fn handle_get_branches(
    repo_path: &str,
    include_remote: bool,
    enhanced: bool,
) -> Result<Vec<GitBranch>, String> {
    let mut args = vec![
        "for-each-ref".to_string(),
        "--format=%(if)%(HEAD)%(then)*%(else) %(end)%09%(refname)%09%(refname:lstrip=2)%09%(upstream:short)%09%(upstream:track,nobracket)%09%(objectname)%09%(committerdate:iso-strict)".to_string(),
        "refs/heads".to_string(),
    ];
    if include_remote {
        args.push("refs/remotes".to_string());
    }

    let stdout = run_git_checked(repo_path, args, "Failed to get Git branches").await?;
    let mut branches = parse_branches_output(&stdout);
    if enhanced {
        analyze_branch_relations(&mut branches);
    }
    Ok(branches)
}

fn non_option(value: &str) -> Result<(), String> {
    if value.is_empty() || value.trim() != value || value.starts_with('-') || value.chars().any(char::is_control) {
        return Err("Invalid Git operand (options are not accepted)".into());
    }
    Ok(())
}

async fn validate_branch(repo: &str, branch: &str) -> Result<(), String> {
    non_option(branch)?;
    if branch == "@" { return Err("Invalid Git branch name".into()); }
    run_git_checked(repo, vec!["check-ref-format".into(), format!("refs/heads/{branch}")],
        "Invalid Git branch name").await?;
    Ok(())
}

// These RPCs accept a configured remote name, not a URL, helper or path.
// A branch without a remote must not slide into Git's repository argument.
async fn network_operands(repo: &str, remote: Option<&str>, branch: Option<&str>, push: bool) -> Result<Vec<String>, String> {
    let mut args = vec!["--".to_owned()];
    if let Some(name) = remote {
        non_option(name)?;
        if name.contains([':', '\\']) || name.starts_with(['/', '.']) || name.contains("..") {
            return Err("Invalid Git remote name".into());
        }
        if !run_git_checked(repo, vec!["remote".into()], "Failed to list Git remotes").await?
            .lines().any(|configured| configured == name) {
            return Err("Unknown Git remote name".into());
        }
        args.push(name.into());
    }
    if let Some(name) = branch {
        if remote.is_none() { return Err("A Git remote name is required with a branch".into()); }
        // Preserve explicit push refspecs (including deletion), but validate
        // each ref separately. None may become a second option or remote.
        if let Some((src, dst)) = name.split_once(':').filter(|_| push) {
            if !src.is_empty() { validate_branch(repo, src).await?; }
            validate_branch(repo, dst).await?;
        } else {
            validate_branch(repo, name).await?;
        }
        args.push(name.into());
    }
    Ok(args)
}

// Resolve a single commit, not log options, a revision range, or a pathspec.
async fn resolve_commit(repo_path: &str, revision: &str) -> Result<String, String> {
    non_option(revision)?;
    let stdout = run_git_checked(
        repo_path,
        vec![
            "rev-parse".to_string(),
            "--verify".to_string(),
            "--end-of-options".to_string(),
            format!("{revision}^{{commit}}"),
        ],
        "Failed to resolve Git revision",
    )
    .await?;
    let oid = stdout.trim();
    if oid.is_empty() || !oid.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Expected a single Git commit".to_string());
    }
    Ok(oid.to_string())
}

async fn handle_get_commits(repo_path: &str, params: &Value) -> Result<Vec<GitCommit>, String> {
    let max_count = get_i64(params, &["maxCount", "max_count"]).unwrap_or(50);
    let with_stat = get_bool(params, &["stat"]).unwrap_or(false);

    let mut args = vec![
        "log".to_string(),
        format!("--max-count={}", max_count.max(0)),
        "--format=%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%ci%x1f%P%x1f%s%x1f".to_string(),
    ];
    if with_stat {
        args.push("--shortstat".to_string());
    }
    if let Some(skip) = get_i64(params, &["skip"]).filter(|value| *value > 0) {
        args.push(format!("--skip={skip}"));
    }
    if let Some(author) = get_non_empty_str(params, &["author"]) {
        args.push(format!("--author={author}"));
    }
    if let Some(grep) = get_non_empty_str(params, &["grep"]) {
        args.push(format!("--grep={grep}"));
    }
    if let Some(since) = get_non_empty_str(params, &["since"]) {
        args.push(format!("--since={since}"));
    }
    if let Some(until) = get_non_empty_str(params, &["until"]) {
        args.push(format!("--until={until}"));
    }

    if let Some(revision) = get_str(params, &["ref", "branch", "branchName", "branch_name"]) {
        if revision.trim().is_empty() {
            return Err("Revision cannot be empty".to_string());
        }
        args.push(resolve_commit(repo_path, revision).await?);
        args.push("--".to_string());
    }

    let output = run_git_raw(repo_path, args).await?;
    if output.exit_code != 0 {
        let diag = git_diagnostic(&output);
        if is_no_commits_message(&diag) {
            return Ok(Vec::new());
        }
        return Err(classify_git_error(
            repo_path,
            "Failed to get Git commits",
            &diag,
        ));
    }

    Ok(parse_commits_output(&output.stdout, with_stat))
}

async fn handle_get_diff(repo_path: &str, params: &Value) -> Result<String, String> {
    let review_safe = get_bool(params, &["reviewSafe", "review_safe"]).unwrap_or(false);
    let staged = get_bool(params, &["staged"]).unwrap_or(false);
    let stat = get_bool(params, &["stat"]).unwrap_or(false);
    let source = get_non_empty_str(params, &["source"]);
    let target = get_non_empty_str(params, &["target"]);
    let commit = get_non_empty_str(params, &["commit"]);
    if let Some(rev) = commit { non_option(rev)?; }

    for operand in [source, target].into_iter().flatten() { non_option(operand)?; }
    let mut args = if review_safe {
        vec![
            "--literal-pathspecs".to_string(),
            "--no-pager".to_string(),
            "diff".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            "--find-renames".to_string(),
        ]
    } else {
        vec!["diff".to_string()]
    };

    if staged {
        args.push("--cached".to_string());
    }

    match (source, target) {
        (Some(src), Some(tgt)) => args.push(format!("{src}..{tgt}")),
        (Some(src), None) => args.push(src.to_string()),
        (None, None) => {
            if let Some(rev) = commit {
                args.push(rev.to_string());
            }
        }
        (None, Some(_)) => {}
    }

    if stat {
        args.push("--stat".to_string());
    }

    let mut files = get_string_vec(params, &["files"]);
    if let Some(single) = get_non_empty_str(params, &["filePath", "file_path"]) {
        if !files.iter().any(|entry| entry == single) {
            files.push(single.to_string());
        }
    }
    if !files.is_empty() {
        args.push("--".to_string());
        args.extend(files);
    }

    run_git_checked(repo_path, args, "Failed to get Git diff").await
}

async fn handle_get_changed_files(
    repo_path: &str,
    params: &Value,
) -> Result<Vec<GitChangedFile>, String> {
    let review_safe = get_bool(params, &["reviewSafe", "review_safe"]).unwrap_or(false);
    let staged = get_bool(params, &["staged"]).unwrap_or(false);
    let source = get_non_empty_str(params, &["source"]);
    let target = get_non_empty_str(params, &["target"]);

    for operand in [source, target].into_iter().flatten() { non_option(operand)?; }
    let mut args = if review_safe {
        vec![
            "--literal-pathspecs".to_string(),
            "--no-pager".to_string(),
            "diff".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            "--find-renames".to_string(),
            "--name-status".to_string(),
            "-z".to_string(),
        ]
    } else {
        vec![
            "diff".to_string(),
            "--name-status".to_string(),
            "-z".to_string(),
        ]
    };

    if staged {
        args.push("--cached".to_string());
    }

    match (source, target) {
        (Some(src), Some(tgt)) => args.push(format!("{src}..{tgt}")),
        (Some(src), None) => args.push(src.to_string()),
        (None, Some(tgt)) => args.push(tgt.to_string()),
        (None, None) => {}
    }

    let stdout = run_git_checked(repo_path, args, "Failed to get changed Git files").await?;
    Ok(parse_name_status_output(&stdout))
}

async fn handle_get_graph(
    repo_path: &str,
    max_count: Option<usize>,
    branch_name: Option<String>,
) -> Result<GitGraph, String> {
    let current_branch = detect_current_branch(repo_path)
        .await
        .ok()
        .filter(|branch| branch != "HEAD");

    let head_oid = run_git_raw(
        repo_path,
        vec![
            "rev-parse".to_string(),
            "--verify".to_string(),
            "HEAD".to_string(),
        ],
    )
    .await
    .ok()
    .filter(|out| out.exit_code == 0)
    .map(|out| out.stdout.trim().to_string())
    .filter(|oid| !oid.is_empty());

    let refs_out = run_git_checked(
        repo_path,
        vec![
            "for-each-ref".to_string(),
            "--format=%(refname)%09%(refname:short)%09%(objectname)".to_string(),
            "refs/heads".to_string(),
            "refs/remotes".to_string(),
            "refs/tags".to_string(),
        ],
        "Failed to collect Git refs",
    )
    .await?;

    let mut refs_map: HashMap<String, Vec<GraphRef>> = HashMap::new();
    for line in refs_out.lines() {
        let mut fields = line.splitn(3, '\t');
        let Some(full_ref) = fields.next() else {
            continue;
        };
        let Some(short_name) = fields.next() else {
            continue;
        };
        let Some(oid) = fields.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        if full_ref.ends_with("/HEAD") {
            continue;
        }
        let ref_type = if full_ref.starts_with("refs/heads/") {
            "branch"
        } else if full_ref.starts_with("refs/remotes/") {
            "remote"
        } else if full_ref.starts_with("refs/tags/") {
            "tag"
        } else {
            continue;
        };
        let is_current =
            ref_type == "branch" && current_branch.as_deref().is_some_and(|cb| cb == short_name);
        let is_head = head_oid.as_deref() == Some(oid);

        refs_map.entry(oid.to_string()).or_default().push(GraphRef {
            name: short_name.to_string(),
            ref_type: ref_type.to_string(),
            is_current,
            is_head,
        });
    }

    let limit = max_count.unwrap_or(500).min(500);
    let mut log_args = vec![
        "log".to_string(),
        "--topo-order".to_string(),
        format!("--max-count={limit}"),
        "--format=%x1e%H%x1f%s%x1f%B%x1f%an%x1f%ae%x1f%at%x1f%P".to_string(),
    ];

    if let Some(branch) = branch_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        log_args.push(resolve_commit(repo_path, branch).await?);
    } else {
        log_args.push("--branches".to_string());
        log_args.push("--remotes".to_string());
        if head_oid.is_some() {
            log_args.push("HEAD".to_string());
        }
    }

    let log_out = run_git_raw(repo_path, log_args).await?;
    if log_out.exit_code != 0 {
        let diag = git_diagnostic(&log_out);
        if is_no_commits_message(&diag) {
            return Ok(GitGraph {
                nodes: Vec::new(),
                max_lane: 0,
                current_branch,
            });
        }
        return Err(classify_git_error(
            repo_path,
            "Failed to get Git graph",
            &diag,
        ));
    }

    struct RawGraphRow {
        hash: String,
        message: String,
        full_message: String,
        author_name: String,
        author_email: String,
        timestamp: i64,
        parents: Vec<String>,
    }

    let mut parsed_rows = Vec::new();
    let mut children_map: HashMap<String, Vec<String>> = HashMap::new();

    for raw_record in log_out.stdout.split('\x1e') {
        let record = raw_record.trim_start_matches(['\r', '\n']);
        if record.is_empty() {
            continue;
        }
        let mut fields = record.splitn(7, '\x1f');
        let Some(hash) = fields.next().map(str::to_string) else {
            continue;
        };
        let message = fields.next().unwrap_or_default().to_string();
        let full_message = fields
            .next()
            .unwrap_or_default()
            .trim_end_matches('\n')
            .to_string();
        let author_name = fields.next().unwrap_or("Unknown").to_string();
        let author_email = fields.next().unwrap_or_default().to_string();
        let timestamp = fields
            .next()
            .unwrap_or("0")
            .trim()
            .parse::<i64>()
            .unwrap_or(0);
        let parents: Vec<String> = fields
            .next()
            .unwrap_or_default()
            .split_whitespace()
            .map(str::to_string)
            .collect();

        for parent in &parents {
            children_map
                .entry(parent.clone())
                .or_default()
                .push(hash.clone());
        }

        parsed_rows.push(RawGraphRow {
            hash,
            message,
            full_message,
            author_name,
            author_email,
            timestamp,
            parents,
        });
    }

    let mut nodes: Vec<GraphNode> = parsed_rows
        .into_iter()
        .map(|row| {
            let children = children_map.get(&row.hash).cloned().unwrap_or_default();
            let refs = refs_map.get(&row.hash).cloned().unwrap_or_default();
            GraphNode {
                hash: row.hash,
                message: row.message,
                full_message: row.full_message,
                author_name: row.author_name,
                author_email: row.author_email,
                timestamp: row.timestamp,
                parents: row.parents,
                children,
                refs,
                lane: -1,
                forking_lanes: Vec::new(),
                merging_lanes: Vec::new(),
                passing_lanes: Vec::new(),
            }
        })
        .collect();

    let max_lane = allocate_lanes(&mut nodes);

    Ok(GitGraph {
        nodes,
        max_lane,
        current_branch,
    })
}

fn ensure_worktree_directory_excluded(common_git_dir: &Path) -> Result<(), String> {
    const WORKTREE_EXCLUDE_PATTERN: &str = ".worktrees/";

    use std::io::Read;
    use flint_host_paths::confined::Directory;
    let root = Directory::open(common_git_dir).map_err(|e| format!("Invalid Git metadata directory: {e}"))?;
    root.mkdir_all(Path::new("info")).map_err(|e| format!("Invalid Git info directory: {e}"))?;
    let entry = root.entry(Path::new("info/exclude")).map_err(|e| format!("Invalid Git exclude file: {e}"))?;
    let mut existing = String::new();
    match entry.read() {
        Ok(mut file) => { file.read_to_string(&mut existing).map_err(|e| format!("Failed to read Git exclude: {e}"))?; }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(format!("Failed to open Git exclude: {e}")),
    }
    if existing
        .lines()
        .any(|line| line.trim() == WORKTREE_EXCLUDE_PATTERN)
    {
        return Ok(());
    }

    let mut exclude = entry.write(true).map_err(|e| format!("Failed to open Git exclude: {e}"))?;
    if !existing.is_empty() && !existing.ends_with('\n') {
        writeln!(exclude).map_err(|err| format!("Failed to write git exclude file: {err}"))?;
    }
    writeln!(exclude, "{WORKTREE_EXCLUDE_PATTERN}")
        .map_err(|err| format!("Failed to write git exclude file: {err}"))
}

async fn handle_add_worktree(
    repo_path: &str,
    branch: &str,
    create_branch: bool,
) -> Result<GitWorktreeInfo, String> {
    // A branch is a Git reference, never a filesystem suffix.
    validate_branch(repo_path, branch).await?;
    let checked = run_git_checked(repo_path, vec!["check-ref-format".into(), "--branch".into(), branch.into()],
        "Invalid worktree branch").await?;
    if checked.trim_end() != branch { return Err("Expected a literal worktree branch name".into()); }
    let branch_ref = format!("refs/heads/{branch}");
    let existing = run_git_raw(repo_path, vec!["show-ref".into(), "--verify".into(), "--quiet".into(), branch_ref]).await?;
    match (existing.exit_code, create_branch) {
        (0, true) => return Err("Worktree branch already exists".into()),
        (1, false) => return Err("Worktree branch does not exist".into()),
        (0, false) | (1, true) => (),
        _ => return Err("Failed to validate worktree branch".into()),
    }
    let head_check = run_git_raw(
        repo_path,
        vec![
            "rev-parse".to_string(),
            "--verify".to_string(),
            "HEAD".to_string(),
        ],
    )
    .await?;
    if head_check.exit_code != 0 {
        return Err(
            "Cannot create a worktree before the repository has an initial commit".to_string(),
        );
    }

    let common_dir_out = run_git_checked(
        repo_path,
        vec!["rev-parse".to_string(), "--git-common-dir".to_string()],
        "Failed to resolve Git common directory",
    )
    .await?;
    let common_dir_raw = PathBuf::from(common_dir_out.trim());
    let common_git_dir = if common_dir_raw.is_absolute() {
        common_dir_raw
    } else {
        Path::new(repo_path).join(common_dir_raw)
    };
    let repo_dir = PathBuf::from(repo_path);
    let (worktree_path, _parent_handle) = tokio::task::spawn_blocking(move || {
        use flint_host_paths::confined::Directory;
        let repo = Directory::open(&repo_dir).map_err(|e| format!("Invalid worktree root: {e}"))?;
        repo.mkdir_all(Path::new(".worktrees")).map_err(|e| format!("Invalid worktree directory: {e}"))?;
        let parent = repo_dir.join(".worktrees");
        let handle = Directory::open(&parent).map_err(|e| format!("Invalid worktree directory: {e}"))?;
        ensure_worktree_directory_excluded(&common_git_dir)?;
        Ok::<_, String>((parent.join(format!("wt-{}", uuid::Uuid::new_v4().simple())), handle))
    }).await.map_err(|err| format!("Worktree directory task failed: {err}"))??;

    let worktree_path_str = worktree_path.to_string_lossy().into_owned();
    let args = if create_branch {
        vec![
            "worktree".to_string(),
            "add".to_string(),
            "-b".to_string(),
            branch.to_string(),
            "--".into(),
            worktree_path_str.clone(),
        ]
    } else {
        vec![
            "worktree".to_string(),
            "add".to_string(),
            "--".into(),
            worktree_path_str.clone(),
            branch.to_string(),
        ]
    };

    run_git_checked(repo_path, args, "Failed to add worktree").await?;

    let head = run_git_checked(
        &worktree_path_str,
        vec!["rev-parse".to_string(), "HEAD".to_string()],
        "Failed to inspect newly created worktree HEAD",
    )
    .await?
    .trim()
    .to_string();

    let resolved_branch = detect_current_branch(&worktree_path_str)
        .await
        .ok()
        .filter(|b| b != "HEAD")
        .or_else(|| Some(branch.to_string()));

    Ok(GitWorktreeInfo {
        path: worktree_path_str.replace('\\', "/"),
        branch: resolved_branch,
        head,
        is_main: false,
        is_locked: false,
        is_prunable: false,
    })
}

fn serialize_json<T: Serialize>(value: T, label: &str) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|err| format!("Failed to serialize {label}: {err}"))
}

// ---------------------------------------------------------------------------
// Public router registration
// ---------------------------------------------------------------------------

/// Registers all Git JSON-RPC commands matching `GitAPI.ts` and desktop `git_api.rs`.
///
/// Accepts both `{ "request": { ... } }` and flat `{ ... }` parameter envelopes,
/// resolving explicit path fields (`repositoryPath`, `repository_path`, `repoPath`,
/// `path`, `workspacePath`) or falling back to `workspaceId` lookup via the
/// disk-backed `WorkspaceStore`.
pub fn register_git_commands(router: &mut DaemonRouter) {
    register_git_commands_with_workspace_store(router, None);
}

/// Registers all Git JSON-RPC commands using an optional shared `WorkspaceStore`
/// for `workspaceId`-only requests.
pub fn register_git_commands_with_workspace_store(
    router: &mut DaemonRouter,
    workspace_store: Option<Arc<WorkspaceStore>>,
) {
    register_git_commands_with_network_timeout(router, workspace_store, NETWORK_GIT_TIMEOUT);
}

fn register_git_commands_with_network_timeout(
    router: &mut DaemonRouter,
    workspace_store: Option<Arc<WorkspaceStore>>,
    network_timeout: Duration,
) {
    {
        let store = workspace_store.clone();
        router.register("git_is_repository", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                Ok(Value::Bool(handle_is_repository(&repo_path).await?))
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_repository_trust", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let report = handle_get_repository_trust(&repo_path).await?;
                serialize_json(report, "Git trust report")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_trust_repository", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let outcome = handle_trust_repository(&repo_path).await?;
                serialize_json(outcome, "Git trust outcome")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_repository", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let repo = handle_get_repository(&repo_path, false).await?;
                serialize_json(repo, "Git repository")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_repository_basic", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let repo = handle_get_repository(&repo_path, true).await?;
                serialize_json(repo, "basic Git repository")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_resolve_revision", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let revision = get_non_empty_str(req, &["revision"])
                    .ok_or_else(|| "Revision cannot be empty".to_string())?;
                Ok(Value::String(resolve_commit(&repo_path, revision).await?))
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_tracked_change_count", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let count = handle_get_tracked_change_count(&repo_path).await?;
                serialize_json(count, "tracked change count")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_status", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let status = handle_get_status(&repo_path).await?;
                serialize_json(status, "Git status")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_branches", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let include_remote =
                    get_bool(req, &["includeRemote", "include_remote"]).unwrap_or(false);
                let branches = handle_get_branches(&repo_path, include_remote, false).await?;
                serialize_json(branches, "Git branches")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_enhanced_branches", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let include_remote =
                    get_bool(req, &["includeRemote", "include_remote"]).unwrap_or(false);
                let branches = handle_get_branches(&repo_path, include_remote, true).await?;
                serialize_json(branches, "enhanced Git branches")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_commits", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let log_params = unwrap_params(req);
                let commits = handle_get_commits(&repo_path, log_params).await?;
                serialize_json(commits, "Git commits")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_add_files", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let add_params = unwrap_params(req);
                let all = get_bool(add_params, &["all"]);
                let update = get_bool(add_params, &["update"]);
                let files = get_string_vec(add_params, &["files"]);

                let mut args = vec!["add".to_string()];
                if all.unwrap_or(false) {
                    args.push("-A".to_string());
                } else if update.unwrap_or(false) {
                    args.push("-u".to_string());
                } else {
                    if files.is_empty() {
                        return Err("No files specified to add".to_string());
                    }
                    args.push("--".to_string());
                    args.extend(files.iter().cloned());
                }

                let output = run_git_checked(&repo_path, args, "Failed to add files").await?;
                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({
                        "files": files,
                        "all": all,
                        "update": update,
                    })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git add result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_commit", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let commit_params = unwrap_params(req);
                let message = get_str(commit_params, &["message"])
                    .filter(|msg| !msg.trim().is_empty())
                    .ok_or_else(|| "Missing 'message' parameter".to_string())?
                    .to_string();
                let amend = get_bool(commit_params, &["amend"]);
                let all = get_bool(commit_params, &["all"]);
                let no_verify = get_bool(commit_params, &["noVerify", "no_verify"]);
                let signoff = get_bool(commit_params, &["signoff"]);
                let author = commit_params.get("author").and_then(|value| {
                    let name = value.get("name").and_then(Value::as_str)?;
                    let email = value.get("email").and_then(Value::as_str)?;
                    Some((name.to_string(), email.to_string()))
                });

                let mut args = vec!["commit".to_string(), "-m".to_string(), message.clone()];
                if amend.unwrap_or(false) {
                    args.push("--amend".to_string());
                }
                if all.unwrap_or(false) {
                    args.push("-a".to_string());
                }
                if no_verify.unwrap_or(false) {
                    args.push("--no-verify".to_string());
                }
                if signoff.unwrap_or(false) {
                    args.push("--signoff".to_string());
                }
                if let Some((ref name, ref email)) = author {
                    args.push("--author".to_string());
                    args.push(format!("{name} <{email}>"));
                }

                let output = run_git_checked(&repo_path, args, "Failed to commit").await?;
                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({
                        "message": message,
                        "amend": amend,
                        "all": all,
                        "noVerify": no_verify,
                        "signoff": signoff,
                        "author": commit_params.get("author").cloned(),
                    })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git commit result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_push", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let push_params = unwrap_params(req);
                let remote = get_non_empty_str(push_params, &["remote"]).map(str::to_string);
                let branch = get_non_empty_str(push_params, &["branch"]).map(str::to_string);
                let force = get_bool(push_params, &["force"]);
                let set_upstream = get_bool(push_params, &["set_upstream", "setUpstream"]);

                let mut args = vec!["push".to_string()];
                if force.unwrap_or(false) {
                    args.push("--force".to_string());
                }
                if set_upstream.unwrap_or(false) {
                    args.push("-u".to_string());
                }
                args.extend(network_operands(&repo_path, remote.as_deref(), branch.as_deref(), true).await?);

                let output = run_git_checked_with_deadline(
                    &repo_path,
                    args,
                    "Failed to push",
                    Some((network_timeout, PUSH_TIMEOUT_MESSAGE)),
                )
                .await?;

                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({
                        "remote": remote,
                        "branch": branch,
                        "force": force,
                        "set_upstream": set_upstream,
                    })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git push result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_pull", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let pull_params = unwrap_params(req);
                let remote = get_non_empty_str(pull_params, &["remote"]).map(str::to_string);
                let branch = get_non_empty_str(pull_params, &["branch"]).map(str::to_string);
                let rebase = get_bool(pull_params, &["rebase"]);

                let mut args = vec!["pull".to_string()];
                if rebase.unwrap_or(false) {
                    args.push("--rebase".to_string());
                }
                args.extend(network_operands(&repo_path, remote.as_deref(), branch.as_deref(), false).await?);

                let output = run_git_checked_with_deadline(
                    &repo_path,
                    args,
                    "Failed to pull",
                    Some((network_timeout, PULL_TIMEOUT_MESSAGE)),
                )
                .await?;

                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({
                        "remote": remote,
                        "branch": branch,
                        "rebase": rebase,
                    })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git pull result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_checkout_branch", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let branch_name = get_non_empty_str(req, &["branchName", "branch_name", "branch"])
                    .ok_or_else(|| "Missing 'branchName' parameter".to_string())?
                    .to_string();
                validate_branch(&repo_path, &branch_name).await?;

                let output = run_git_checked(
                    &repo_path,
                    vec!["checkout".to_string(), branch_name.clone(), "--".into()],
                    "Failed to checkout branch",
                )
                .await?;

                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({ "branch": branch_name })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git checkout result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_create_branch", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let branch_name = get_non_empty_str(req, &["branchName", "branch_name", "branch"])
                    .ok_or_else(|| "Missing 'branchName' parameter".to_string())?
                    .to_string();
                validate_branch(&repo_path, &branch_name).await?;
                let start_point =
                    get_non_empty_str(req, &["startPoint", "start_point"]).map(str::to_string);

                let mut args = vec!["checkout".to_string(), "-b".to_string(), branch_name.clone()];
                if let Some(ref start) = start_point {
                    args.push(resolve_commit(&repo_path, start).await?);
                }

                let output =
                    run_git_checked(&repo_path, args, "Failed to create branch").await?;

                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({
                        "branch": branch_name,
                        "start_point": start_point,
                    })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git create branch result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_delete_branch", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let branch_name = get_non_empty_str(req, &["branchName", "branch_name", "branch"])
                    .ok_or_else(|| "Missing 'branchName' parameter".to_string())?
                    .to_string();
                validate_branch(&repo_path, &branch_name).await?;
                let force = get_bool(req, &["force"]).unwrap_or(false);

                let output = run_git_checked(
                    &repo_path,
                    vec![
                        "branch".to_string(),
                        if force { "-D" } else { "-d" }.to_string(),
                        "--".into(),
                        branch_name.clone(),
                    ],
                    "Failed to delete branch",
                )
                .await?;

                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({
                        "branch": branch_name,
                        "force": force,
                    })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git delete branch result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_reset_to_commit", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let commit_hash =
                    get_non_empty_str(req, &["commitHash", "commit_hash", "commit"])
                        .ok_or_else(|| "Missing 'commitHash' parameter".to_string())?
                        .to_string();
                non_option(&commit_hash)?;
                let mode = get_non_empty_str(req, &["mode"]).unwrap_or("mixed");
                let mode_flag = match mode {
                    "soft" => "--soft",
                    "mixed" => "--mixed",
                    "hard" => "--hard",
                    _ => return Err(format!("Invalid reset mode: {mode}")),
                };

                let output = run_git_checked(
                    &repo_path,
                    vec![
                        "reset".to_string(),
                        mode_flag.to_string(),
                        commit_hash.clone(),
                    ],
                    "Failed to reset",
                )
                .await?;

                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({
                        "commit": commit_hash,
                        "mode": mode,
                    })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git reset result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_diff", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let diff_params = unwrap_params(req);
                let diff = handle_get_diff(&repo_path, diff_params).await?;
                Ok(Value::String(diff))
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_changed_files", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let changed_params = unwrap_params(req);
                let files = handle_get_changed_files(&repo_path, changed_params).await?;
                serialize_json(files, "changed Git files")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_reset_files", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let files = get_string_vec(req, &["files"]);
                if files.is_empty() {
                    return Err("No files specified to reset".to_string());
                }
                let staged = get_bool(req, &["staged"]).unwrap_or(false);

                let mut args = vec!["restore".to_string()];
                if staged {
                    args.push("--staged".to_string());
                }
                args.push("--".to_string());
                args.extend(files.iter().cloned());

                let raw = run_git_raw(&repo_path, args).await?;
                let output = if raw.exit_code == 0 {
                    raw.stdout
                } else if staged && git_diagnostic(&raw).to_lowercase().contains("could not resolve head") {
                    let mut fallback = vec!["rm".to_string(), "--cached".to_string(), "--".to_string()];
                    fallback.extend(files);
                    run_git_checked(&repo_path, fallback, "Failed to reset files").await?
                } else {
                    return Err(classify_git_error(
                        &repo_path,
                        "Failed to reset files",
                        &git_diagnostic(&raw),
                    ));
                };

                let result = GitOperationResult {
                    success: true,
                    data: None,
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git reset files result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_file_content", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let raw_file_path = get_non_empty_str(req, &["filePath", "file_path"])
                    .ok_or_else(|| "Missing 'filePath' parameter".to_string())?;
                #[cfg(windows)]
                let normalized_file = raw_file_path.replace('\\', "/");
                #[cfg(not(windows))]
                let normalized_file = raw_file_path.to_string();
                let clean_file = normalized_file
                    .strip_prefix("./")
                    .unwrap_or(&normalized_file);
                let commit_ref = get_non_empty_str(req, &["commit"]).unwrap_or("HEAD");
                non_option(commit_ref)?;
                let object_spec = format!("{commit_ref}:{clean_file}");

                let content = run_git_checked(
                    &repo_path,
                    vec!["show".to_string(), object_spec],
                    "Failed to get file content",
                )
                .await?;
                Ok(Value::String(content))
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_get_graph", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let max_count = get_i64(req, &["maxCount", "max_count"])
                    .filter(|value| *value >= 0)
                    .map(|value| value as usize);
                let branch_name =
                    get_non_empty_str(req, &["branchName", "branch_name"]).map(str::to_string);
                let graph = handle_get_graph(&repo_path, max_count, branch_name).await?;
                serialize_json(graph, "Git graph")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_cherry_pick", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let commit_hash =
                    get_non_empty_str(req, &["commitHash", "commit_hash", "commit"])
                        .ok_or_else(|| "Missing 'commitHash' parameter".to_string())?
                        .to_string();
                non_option(&commit_hash)?;
                let no_commit = get_bool(req, &["noCommit", "no_commit"]).unwrap_or(false);

                let mut args = vec!["cherry-pick".to_string()];
                if no_commit {
                    args.push("-n".to_string());
                }
                args.push(commit_hash.clone());

                let output =
                    run_git_checked(&repo_path, args, "Failed to cherry-pick").await?;
                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({
                        "commit": commit_hash,
                        "no_commit": no_commit,
                    })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git cherry-pick result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_cherry_pick_abort", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let output = run_git_checked(
                    &repo_path,
                    vec!["cherry-pick".to_string(), "--abort".to_string()],
                    "Failed to abort cherry-pick",
                )
                .await?;
                let result = GitOperationResult {
                    success: true,
                    data: None,
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git cherry-pick abort result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_cherry_pick_continue", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let output = run_git_checked(
                    &repo_path,
                    vec!["cherry-pick".to_string(), "--continue".to_string()],
                    "Failed to continue cherry-pick",
                )
                .await?;
                let result = GitOperationResult {
                    success: true,
                    data: None,
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git cherry-pick continue result")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_list_worktrees", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let stdout = run_git_checked(
                    &repo_path,
                    vec![
                        "worktree".to_string(),
                        "list".to_string(),
                        "--porcelain".to_string(),
                    ],
                    "Failed to list worktrees",
                )
                .await?;
                serialize_json(parse_worktree_list(&stdout), "Git worktrees")
            }
        });
    }

    {
        let store = workspace_store.clone();
        router.register("git_add_worktree", move |params, _events| {
            let store = store.clone();
            async move {
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let branch = get_non_empty_str(req, &["branch", "branchName", "branch_name"])
                    .ok_or_else(|| "Missing 'branch' parameter".to_string())?;
                let create_branch =
                    get_bool(req, &["createBranch", "create_branch"]).unwrap_or(false);
                let worktree = handle_add_worktree(&repo_path, branch, create_branch).await?;
                serialize_json(worktree, "Git worktree")
            }
        });
    }

    {
        let store = workspace_store;
        router.register("git_remove_worktree", move |params, _events| {
            let store = store.clone();
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let repo_path = resolve_repo_path(req, store.as_ref()).await?;
                let worktree_path =
                    get_non_empty_str(req, &["worktreePath", "worktree_path"])
                        .ok_or_else(|| "Missing 'worktreePath' parameter".to_string())?
                        .to_string();
                let force = get_bool(req, &["force"]).unwrap_or(false);

                let mut args = vec!["worktree".to_string(), "remove".to_string()];
                if force {
                    args.push("--force".to_string());
                }
                non_option(&worktree_path)?;
                args.push("--".into());
                args.push(worktree_path.clone());

                let output =
                    run_git_checked(&repo_path, args, "Failed to remove worktree").await?;
                let result = GitOperationResult {
                    success: true,
                    data: Some(serde_json::json!({
                        "worktree_path": worktree_path,
                        "force": force,
                    })),
                    error: None,
                    output: Some(output),
                    duration: Some(elapsed_ms(started)),
                };
                serialize_json(result, "git remove worktree result")
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonEventBus;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEST_DIR_SEQ: AtomicUsize = AtomicUsize::new(0);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "flint-daemon-rpc-git-{label}-{}-{seq}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp test dir");
            Self { path }
        }

        fn path_str(&self) -> String {
            self.path.to_string_lossy().into_owned()
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn run_git_test(dir: &Path, args: &[&str]) {
        let output = process_manager::create_command("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("git binary must be available for git daemon-rpc tests");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn init_temp_repo(label: &str) -> TempDirGuard {
        let dir = TempDirGuard::new(label);
        run_git_test(&dir.path, &["init"]);
        run_git_test(&dir.path, &["config", "user.name", "Flint Test"]);
        run_git_test(&dir.path, &["config", "user.email", "flint@example.com"]);
        run_git_test(&dir.path, &["config", "commit.gpgsign", "false"]);
        dir
    }

    #[tokio::test]
    async fn stalled_push_and_pull_honor_network_deadline_and_report_unknown_remote_state() {
        let repo = init_temp_repo("network-deadline");
        let mut router = DaemonRouter::new();
        register_git_commands_with_network_timeout(&mut router, None, Duration::from_millis(300));
        let events = DaemonEventBus::new(16);

        for (method, branch, operation) in [
            ("git_push", ":refs/heads/test", "Push"),
            ("git_pull", "HEAD", "Pull"),
        ] {
            // A loopback Git transport that never advertises refs. No credentials,
            // real remote, or change to the test process's environment is needed.
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let remote = format!("git://{}/repo", listener.local_addr().unwrap());
            run_git_test(&repo.path, &["config", "remote.fixture.url", &remote]);
            let response = tokio::time::timeout(
                Duration::from_secs(5),
                router.dispatch(
                    method,
                    serde_json::json!({ "request": {
                        "repositoryPath": repo.path_str(),
                        "params": { "remote": "fixture", "branch": branch }
                    } }),
                    events.clone(),
                ),
            )
            .await
            .expect("Git ignored the short network deadline");
            let error = response.error.expect("stalled remote must fail").message;
            assert!(
                error.contains(&format!("{operation} operation timed out")),
                "{error}"
            );
            assert!(error.contains("was terminated"), "{error}");
            assert!(error.contains("remote state is unknown"), "{error}");
            assert!(error.contains("do not retry automatically"), "{error}");
        }
    }

    #[tokio::test]
    async fn rejects_option_operands_before_creating_worktree_directories() {
        let repo = init_temp_repo("operand-boundary");
        for name in ["-", "--", "-fixture", "group/../invalid", "/outside", "a:b"] {
            assert!(handle_add_worktree(&repo.path_str(), name, true).await.is_err());
            assert!(!repo.path.join(".worktrees").exists());
        }
        assert!(network_operands(&repo.path_str(), Some("--"), None, false).await.is_err());
        assert!(network_operands(&repo.path_str(), None, Some("topic"), false).await.is_err());
        assert!(resolve_commit(&repo.path_str(), "--").await.is_err());
    }

    #[tokio::test]
    async fn managed_status_distinguishes_launch_failure_and_git_stderr_from_timeout() {
        let dir = TempDirGuard::new("bad-status");
        let absent = dir.path.join("missing");
        let launch_error = handle_get_status(&absent.to_string_lossy())
            .await
            .unwrap_err();
        assert!(
            launch_error.starts_with("Failed to execute git command:"),
            "{launch_error}"
        );

        let exit_error = handle_get_status(&dir.path_str()).await.unwrap_err();
        assert!(
            exit_error.starts_with("Failed to get Git status:"),
            "{exit_error}"
        );
        assert!(is_missing_repository_message(&exit_error), "{exit_error}");
    }

    #[test]
    fn parses_status_porcelain_for_unborn_ahead_behind_renames_and_conflicts() {
        let unborn = "## No commits yet on main\0?? hello.txt\0A  staged.rs\0";
        let status = parse_git_status_porcelain(unborn);
        assert_eq!(status.current_branch, "main");
        assert_eq!(status.ahead, 0);
        assert_eq!(status.behind, 0);
        assert_eq!(status.untracked, vec!["hello.txt"]);
        assert_eq!(status.staged.len(), 1);
        assert_eq!(status.staged[0].path, "staged.rs");
        assert_eq!(status.staged[0].index_status.as_deref(), Some("A"));

        let complex = concat!(
            "## feature/x...origin/feature/x [ahead 2, behind 1]\0",
            "MM both.rs\0",
            "R  new_name.rs\0",
            "old_name.rs\0",
            "UU conflict.rs\0",
            "?? untracked.txt\0",
        );
        let status = parse_git_status_porcelain(complex);
        assert_eq!(status.current_branch, "feature/x");
        assert_eq!(status.ahead, 2);
        assert_eq!(status.behind, 1);
        assert_eq!(status.untracked, vec!["untracked.txt"]);
        assert_eq!(status.conflicts, vec!["conflict.rs"]);
        assert_eq!(status.staged.len(), 3);
        assert_eq!(status.unstaged.len(), 2);
        assert!(status.staged.iter().any(|f| f.path == "new_name.rs"));
        assert!(!status.staged.iter().any(|f| f.path == "old_name.rs"));
    }

    #[test]
    fn parses_name_status_nul_and_trust_helpers() {
        let parsed = parse_name_status_output("A\0added.rs\0M\0mod.rs\0R100\0old.rs\0new.rs\0");
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].status, GitChangedFileStatus::Added);
        assert_eq!(parsed[1].status, GitChangedFileStatus::Modified);
        assert_eq!(parsed[2].status, GitChangedFileStatus::Renamed);
        assert_eq!(parsed[2].old_path.as_deref(), Some("old.rs"));
        assert_eq!(parsed[2].path, "new.rs");

        assert_eq!(
            normalize_trust_path(r"\\?\C:\work\repo\").as_deref(),
            Some("C:/work/repo")
        );
        assert_eq!(
            manual_trust_command("C:/Users/Jane Doe/repo"),
            r#"git config --global --add safe.directory "C:/Users/Jane Doe/repo""#
        );
    }

    #[tokio::test]
    async fn non_repo_detection_and_flexible_request_envelopes() {
        let non_repo = TempDirGuard::new("non-repo");
        let repo = init_temp_repo("probe-repo");
        let absent = non_repo.path.join("does-not-exist");

        let mut router = DaemonRouter::new();
        register_git_commands(&mut router);
        let events = DaemonEventBus::new(16);

        let not_repo = router
            .dispatch(
                "git_is_repository",
                serde_json::json!({ "request": { "repositoryPath": non_repo.path_str() } }),
                events.clone(),
            )
            .await;
        assert_eq!(not_repo.result, Some(Value::Bool(false)));

        let absent_resp = router
            .dispatch(
                "git_is_repository",
                serde_json::json!({ "path": absent.to_string_lossy() }),
                events.clone(),
            )
            .await;
        assert_eq!(absent_resp.result, Some(Value::Bool(false)));

        let trust_non_repo = router
            .dispatch(
                "git_get_repository_trust",
                serde_json::json!({ "request": { "repositoryPath": non_repo.path_str() } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            trust_non_repo.result.as_ref().unwrap()["state"],
            "not_a_repository"
        );

        let tracked_non_repo = router
            .dispatch(
                "git_get_tracked_change_count",
                serde_json::json!({ "request": { "repositoryPath": non_repo.path_str() } }),
                events.clone(),
            )
            .await;
        assert_eq!(tracked_non_repo.result, Some(Value::Null));

        // Verify wrapped and flat envelope aliases on a real repo.
        for payload in [
            serde_json::json!({ "request": { "repositoryPath": repo.path_str() } }),
            serde_json::json!({ "request": { "repository_path": repo.path_str() } }),
            serde_json::json!({ "repoPath": repo.path_str() }),
            serde_json::json!({ "path": repo.path_str() }),
        ] {
            let resp = router
                .dispatch("git_is_repository", payload, events.clone())
                .await;
            assert_eq!(resp.result, Some(Value::Bool(true)));
        }

        let trust_repo = router
            .dispatch(
                "git_get_repository_trust",
                serde_json::json!({ "request": { "repositoryPath": repo.path_str() } }),
                events,
            )
            .await;
        assert_eq!(trust_repo.result.as_ref().unwrap()["state"], "trusted");
    }

    #[tokio::test]
    async fn full_git_lifecycle_status_stage_commit_log_diff_content_and_reset() {
        let repo = init_temp_repo("lifecycle");
        let repo_path = repo.path_str();

        let mut router = DaemonRouter::new();
        register_git_commands(&mut router);
        let events = DaemonEventBus::new(16);

        // Fresh repo has empty commits list.
        let initial_commits = router
            .dispatch(
                "git_get_commits",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            initial_commits.result.as_ref().unwrap().as_array().unwrap().len(),
            0
        );

        // Create an untracked file and inspect status.
        fs::write(repo.path.join("hello.txt"), "line one\n").unwrap();
        let st_untracked = router
            .dispatch(
                "git_get_status",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await;
        assert!(st_untracked.error.is_none());
        let st_val = st_untracked.result.unwrap();
        assert_eq!(st_val["untracked"], serde_json::json!(["hello.txt"]));

        // Stage via git_add_files.
        let add_resp = router
            .dispatch(
                "git_add_files",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "params": { "files": ["hello.txt"] }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(add_resp.result.as_ref().unwrap()["success"], true);

        let st_staged = router
            .dispatch(
                "git_get_status",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await;
        let st_staged_val = st_staged.result.unwrap();
        assert_eq!(st_staged_val["staged"].as_array().unwrap().len(), 1);
        assert_eq!(st_staged_val["staged"][0]["path"], "hello.txt");
        assert!(st_staged_val["untracked"].as_array().unwrap().is_empty());

        // Commit via git_commit.
        let commit_resp = router
            .dispatch(
                "git_commit",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "params": { "message": "Initial commit" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(commit_resp.result.as_ref().unwrap()["success"], true);

        // Verify git_get_commits and git_resolve_revision.
        let commits_resp = router
            .dispatch(
                "git_get_commits",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "params": { "maxCount": 10, "stat": true }
                    }
                }),
                events.clone(),
            )
            .await;
        let commits = commits_resp.result.unwrap();
        let arr = commits.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["message"], "Initial commit");
        assert_eq!(arr[0]["author"], "Flint Test");
        assert_eq!(arr[0]["files_changed"], 1);
        let head_hash = arr[0]["hash"].as_str().unwrap().to_string();

        let resolved = router
            .dispatch(
                "git_resolve_revision",
                serde_json::json!({
                    "request": { "repositoryPath": repo_path, "revision": "HEAD" }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(resolved.result, Some(Value::String(head_hash)));

        // Verify git_get_repository & git_get_repository_basic.
        let repo_info = router
            .dispatch(
                "git_get_repository",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(repo_info["is_bare"], false);
        assert_eq!(repo_info["has_changes"], false);

        let repo_basic = router
            .dispatch(
                "git_get_repository_basic",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(repo_basic["current_branch"], repo_info["current_branch"]);

        // Modify tracked file -> check unstaged status, tracked change count, diff, changed files, file content.
        fs::write(repo.path.join("hello.txt"), "line one\nline two\n").unwrap();

        let tracked_count = router
            .dispatch(
                "git_get_tracked_change_count",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await;
        assert_eq!(tracked_count.result, Some(serde_json::json!(1)));

        let diff_resp = router
            .dispatch(
                "git_get_diff",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "params": { "files": ["hello.txt"], "reviewSafe": true }
                    }
                }),
                events.clone(),
            )
            .await;
        let diff_text = diff_resp.result.unwrap().as_str().unwrap().to_string();
        assert!(diff_text.contains("+line two"), "diff was:\n{diff_text}");

        let changed_resp = router
            .dispatch(
                "git_get_changed_files",
                serde_json::json!({
                    "request": { "repositoryPath": repo_path, "params": {} }
                }),
                events.clone(),
            )
            .await;
        let changed = changed_resp.result.unwrap();
        assert_eq!(changed[0]["path"], "hello.txt");
        assert_eq!(changed[0]["status"], "modified");

        // File content at HEAD still reflects original committed text.
        let file_content = router
            .dispatch(
                "git_get_file_content",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "filePath": "hello.txt",
                        "commit": "HEAD"
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            file_content.result,
            Some(Value::String("line one\n".to_string()))
        );

        // Stage, verify staged diff, unstage, then discard working tree edits.
        let stage_mod = router
            .dispatch(
                "git_add_files",
                serde_json::json!({
                    "request": { "repositoryPath": repo_path, "params": { "all": true } }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(stage_mod.result.as_ref().unwrap()["success"], true);

        let staged_diff = router
            .dispatch(
                "git_get_diff",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "params": { "staged": true }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(staged_diff
            .result
            .unwrap()
            .as_str()
            .unwrap()
            .contains("+line two"));

        let unstage = router
            .dispatch(
                "git_reset_files",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "files": ["hello.txt"],
                        "staged": true
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(unstage.result.as_ref().unwrap()["success"], true);

        let discard = router
            .dispatch(
                "git_reset_files",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "files": ["hello.txt"],
                        "staged": false
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(discard.result.as_ref().unwrap()["success"], true);

        let clean = router
            .dispatch(
                "git_get_status",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events,
            )
            .await
            .result
            .unwrap();
        assert!(clean["staged"].as_array().unwrap().is_empty());
        assert!(clean["unstaged"].as_array().unwrap().is_empty());
        assert!(clean["untracked"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn commit_history_starts_at_requested_ref_without_changing_head() {
        let repo = init_temp_repo("log-ref");
        run_git_test(&repo.path, &["checkout", "-B", "trunk"]);
        run_git_test(&repo.path, &["commit", "--allow-empty", "-m", "base"]);
        run_git_test(&repo.path, &["checkout", "-b", "topic"]);
        run_git_test(&repo.path, &["commit", "--allow-empty", "-m", "topic only"]);
        run_git_test(&repo.path, &["update-ref", "refs/remotes/origin/topic", "HEAD"]);
        run_git_test(&repo.path, &["checkout", "trunk"]);
        run_git_test(&repo.path, &["commit", "--allow-empty", "-m", "trunk only"]);
        fs::write(repo.path.join("topic"), "path with the same name").unwrap();

        let mut router = DaemonRouter::new();
        register_git_commands(&mut router);
        let events = DaemonEventBus::new(16);
        for (params, expected) in [
            (serde_json::json!({ "ref": "refs/heads/topic" }), "topic only"),
            (serde_json::json!({ "ref": "refs/remotes/origin/topic" }), "topic only"),
            (serde_json::json!({ "branch": "topic" }), "topic only"),
            (serde_json::json!({}), "trunk only"),
        ] {
            let response = router.dispatch(
                "git_get_commits",
                serde_json::json!({ "request": { "repositoryPath": repo.path_str(), "params": params } }),
                events.clone(),
            ).await;
            let rows = response.result.unwrap();
            assert_eq!(rows.as_array().unwrap().len(), 2);
            assert_eq!(rows[0]["message"], expected);
            assert_eq!(rows[1]["message"], "base");
        }
        for invalid in ["refs/heads/missing", "--all", "^HEAD", "trunk..topic", ""] {
            assert!(handle_get_commits(&repo.path_str(), &serde_json::json!({ "ref": invalid }))
                .await.is_err(), "{invalid:?} must not fall back to HEAD");
        }
    }

    #[tokio::test]
    async fn branch_create_checkout_graph_cherry_pick_delete_and_worktrees() {
        let repo = init_temp_repo("branches");
        let repo_path = repo.path_str();

        fs::write(repo.path.join("base.txt"), "base\n").unwrap();
        run_git_test(&repo.path, &["add", "base.txt"]);
        run_git_test(&repo.path, &["commit", "-m", "Base commit"]);

        let mut router = DaemonRouter::new();
        register_git_commands(&mut router);
        let events = DaemonEventBus::new(16);

        let base_branch = router
            .dispatch(
                "git_get_status",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await
            .result
            .unwrap()["current_branch"]
            .as_str()
            .unwrap()
            .to_string();

        // Create and switch to feature branch.
        let create_resp = router
            .dispatch(
                "git_create_branch",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "branchName": "feature/demo"
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(create_resp.result.as_ref().unwrap()["success"], true);

        let branches_resp = router
            .dispatch(
                "git_get_enhanced_branches",
                serde_json::json!({
                    "request": { "repositoryPath": repo_path, "includeRemote": false }
                }),
                events.clone(),
            )
            .await;
        let branches = branches_resp.result.unwrap();
        let feature = branches
            .as_array()
            .unwrap()
            .iter()
            .find(|b| b["name"] == "feature/demo")
            .expect("feature/demo branch exists");
        assert_eq!(feature["current"], true);
        assert_eq!(feature["branch_type"], "feature");

        // Commit on feature/demo and inspect git_get_graph (flat payload like GitAPI.ts).
        fs::write(repo.path.join("feat.txt"), "feature work\n").unwrap();
        run_git_test(&repo.path, &["add", "feat.txt"]);
        run_git_test(&repo.path, &["commit", "-m", "Feature commit"]);

        let graph_resp = router
            .dispatch(
                "git_get_graph",
                serde_json::json!({
                    "repositoryPath": repo_path,
                    "maxCount": 20,
                    "branchName": null
                }),
                events.clone(),
            )
            .await;
        let graph = graph_resp.result.unwrap();
        assert_eq!(graph["currentBranch"], "feature/demo");
        assert_eq!(graph["nodes"].as_array().unwrap().len(), 2);
        let feat_hash = graph["nodes"][0]["hash"].as_str().unwrap().to_string();

        // Checkout base branch and cherry-pick feature commit.
        let checkout_resp = router
            .dispatch(
                "git_checkout_branch",
                serde_json::json!({
                    "request": { "repositoryPath": repo_path, "branchName": base_branch }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(checkout_resp.result.as_ref().unwrap()["success"], true);

        let cp_resp = router
            .dispatch(
                "git_cherry_pick",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "commitHash": feat_hash,
                        "noCommit": false
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(cp_resp.result.as_ref().unwrap()["success"], true);
        assert!(repo.path.join("feat.txt").exists());

        // Delete feature branch.
        let del_resp = router
            .dispatch(
                "git_delete_branch",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "branchName": "feature/demo",
                        "force": true
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(del_resp.result.as_ref().unwrap()["success"], true);

        let remaining = router
            .dispatch(
                "git_get_branches",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(!remaining
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["name"] == "feature/demo"));

        // Worktree lifecycle: list -> add -> list -> remove.
        let wt_initial = router
            .dispatch(
                "git_list_worktrees",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(wt_initial.as_array().unwrap().len(), 1);
        assert_eq!(wt_initial[0]["isMain"], true);

        let wt_added = router
            .dispatch(
                "git_add_worktree",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "branch": "wt-branch",
                        "createBranch": true
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(wt_added.error.is_none(), "add worktree error: {:?}", wt_added.error);
        let wt_info = wt_added.result.unwrap();
        assert_eq!(wt_info["branch"], "wt-branch");
        assert_eq!(wt_info["isMain"], false);
        let wt_path = wt_info["path"].as_str().unwrap().to_string();

        let wt_after = router
            .dispatch(
                "git_list_worktrees",
                serde_json::json!({ "request": { "repositoryPath": repo_path } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(wt_after.as_array().unwrap().len(), 2);

        let wt_removed = router
            .dispatch(
                "git_remove_worktree",
                serde_json::json!({
                    "request": {
                        "repositoryPath": repo_path,
                        "worktreePath": wt_path,
                        "force": true
                    }
                }),
                events,
            )
            .await;
        assert_eq!(wt_removed.result.as_ref().unwrap()["success"], true);
    }

    #[tokio::test]
    async fn resolves_workspace_id_from_workspace_store() {
        let repo = init_temp_repo("workspace-id");
        let catalog_dir = TempDirGuard::new("ws-catalog");
        let ws_store = Arc::new(WorkspaceStore::new(catalog_dir.path.join("workspaces.json")));
        let ws = ws_store.open_path(&repo.path_str()).await.unwrap();

        let mut router = DaemonRouter::new();
        register_git_commands_with_workspace_store(&mut router, Some(ws_store));
        let events = DaemonEventBus::new(16);

        let is_repo = router
            .dispatch(
                "git_is_repository",
                serde_json::json!({ "request": { "workspaceId": ws.id } }),
                events.clone(),
            )
            .await;
        assert_eq!(is_repo.result, Some(Value::Bool(true)));

        let tracked = router
            .dispatch(
                "git_get_tracked_change_count",
                serde_json::json!({ "request": { "workspaceId": ws.id } }),
                events,
            )
            .await;
        assert_eq!(tracked.result, Some(serde_json::json!(0)));
    }
}

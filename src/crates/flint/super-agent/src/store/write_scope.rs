//! Reservations are keyed by the Git common directory, not by lead, mission,
//! checkout, or worktree ID. Scope paths are relative to the checkout root.
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use rusqlite::{Transaction, TransactionBehavior};

use super::SuperAgentStore;
use crate::types::{
    GitTreeSnapshot, WorkerMandate, WriteScopeAudit, WriteScopeViolation, WriteScopeViolationKind,
};

// Serde permits structs to deserialize from positional sequences, including
// [] for an all-default record. Execution permissions are an object on disk;
// do not turn a malformed legacy row into an unrestricted launch.
pub(super) fn execution_mandate(raw: &str) -> Result<WorkerMandate> {
    if !raw.trim_start().starts_with('{') {
        bail!("Expected a JSON object for the worker mandate");
    }
    serde_json::from_str(raw).context("invalid worker mandate")
}

#[derive(Clone, Debug)]
pub(crate) struct Repository {
    pub(crate) key: PathBuf,
    pub(crate) root: PathBuf,
    ignore_case: bool,
}

impl Repository {
    pub(crate) fn discover(workspace: &str) -> Result<Self> {
        let workspace = Path::new(workspace.trim());
        if !workspace.is_absolute() {
            bail!("Write scope requires an absolute Git workspace");
        }
        let output = flint_host_paths::create_command("git")
            .args([
                "rev-parse",
                "--is-inside-work-tree",
                "--path-format=absolute",
                "--show-toplevel",
                "--git-common-dir",
            ])
            .current_dir(workspace)
            .output()?;
        if !output.status.success() {
            bail!("Cannot resolve Git repository for {}", workspace.display());
        }
        let output = std::str::from_utf8(&output.stdout)?;
        let mut lines = output.lines();
        let inside = lines.next().context("Missing Git worktree flag")?.trim_end();
        let toplevel = lines.next().context("Missing Git toplevel directory")?;
        let common = lines.next().context("Missing Git common directory")?;
        if inside != "true" {
            bail!(
                "Write tasks require a valid Git worktree: {}",
                workspace.display()
            );
        }
        let root = Path::new(toplevel.trim_end_matches(['\r', '\n'])).canonicalize()?;
        let key = Path::new(common.trim_end_matches(['\r', '\n'])).canonicalize()?;
        // Read the common repository's policy, not a per-worktree override.
        let case = flint_host_paths::create_command("git")
            .args(["config", "--bool", "--get", "core.ignoreCase"])
            .current_dir(&key)
            .output()?;
        let ignore_case = match case.status.code() {
            Some(0) => std::str::from_utf8(&case.stdout)?.trim() == "true",
            Some(1) => cfg!(windows),
            _ => bail!("Cannot resolve Git case policy for {}", workspace.display()),
        };
        Ok(Self {
            key,
            root,
            ignore_case,
        })
    }

    pub(crate) fn scope(&self, mandate: &WorkerMandate) -> Result<WriteScope> {
        self.paths(&mandate.allowed_paths, &mandate.forbidden_paths)
    }

    pub(crate) fn paths(&self, allowed: &[String], forbidden: &[String]) -> Result<WriteScope> {
        WriteScope::new(allowed, forbidden, self.ignore_case)
    }

    #[allow(dead_code)]
    pub(crate) fn ignore_case(&self) -> bool {
        self.ignore_case
    }

    #[allow(dead_code)]
    pub(crate) fn capture_snapshot(workspace: &Path) -> Result<GitTreeSnapshot> {
        capture_git_tree_snapshot(workspace)
    }

    #[allow(dead_code)]
    pub(crate) fn diff_changed_paths_since(
        workspace: &Path,
        baseline: Option<&GitTreeSnapshot>,
    ) -> Result<Vec<String>> {
        diff_changed_paths_since(workspace, baseline)
    }
}

const GIT_EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

fn resolve_repo_root(workspace: &Path) -> Result<PathBuf> {
    let output = flint_host_paths::create_command("git")
        .args(["rev-parse", "--path-format=absolute", "--show-toplevel"])
        .current_dir(workspace)
        .output()
        .with_context(|| format!("Failed to resolve git toplevel in {}", workspace.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            "git rev-parse --show-toplevel failed in {}: {}",
            workspace.display(),
            stderr.trim()
        );
    }
    let raw = std::str::from_utf8(&output.stdout)
        .context("Non-UTF8 git toplevel path")?
        .trim_end_matches(['\r', '\n']);
    let path = Path::new(raw);
    Ok(path.canonicalize().unwrap_or_else(|_| path.to_path_buf()))
}

/// Resolves `HEAD` to a commit OID, returning `Ok(None)` ONLY for a genuine
/// unborn (empty) repository whose symbolic `HEAD` points to a branch ref that
/// does not yet exist. Any Git execution error, detached broken `HEAD`, or
/// corrupt ref returns `Err` so audits fail closed (P1-07).
fn read_git_head(repo_root: &Path) -> Result<Option<String>> {
    let output = flint_host_paths::create_command("git")
        .args(["rev-parse", "--verify", "HEAD^{commit}"])
        .current_dir(repo_root)
        .output()
        .with_context(|| format!("Failed to invoke git rev-parse HEAD in {}", repo_root.display()))?;
    if output.status.success() {
        let head = std::str::from_utf8(&output.stdout)
            .context("Non-UTF8 git HEAD commit OID")?
            .trim();
        if head.is_empty() {
            bail!("git rev-parse HEAD returned empty OID in {}", repo_root.display());
        }
        return Ok(Some(head.to_owned()));
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    // Distinguish genuine unborn repository from corrupt/missing/detached HEAD.
    let symref_out = flint_host_paths::create_command("git")
        .args(["symbolic-ref", "--quiet", "HEAD"])
        .current_dir(repo_root)
        .output()
        .with_context(|| format!("Failed to check git symbolic-ref HEAD in {}", repo_root.display()))?;
    if symref_out.status.success() {
        let symref = std::str::from_utf8(&symref_out.stdout)
            .context("Non-UTF8 git symbolic-ref HEAD")?
            .trim();
        if symref.starts_with("refs/heads/") {
            let show_ref = flint_host_paths::create_command("git")
                .args(["show-ref", "--verify", "--quiet", symref])
                .current_dir(repo_root)
                .output()
                .with_context(|| format!("Failed to check git show-ref for {symref}"))?;
            // show-ref exits 1 strictly when the ref does not exist yet (unborn branch).
            if show_ref.status.code() == Some(1) {
                return Ok(None);
            }
        }
    }
    bail!(
        "git rev-parse --verify HEAD failed in {}: {}",
        repo_root.display(),
        stderr.trim()
    )
}

fn file_fingerprint(repo_root: &Path, rel_path: &str) -> String {
    let full = repo_root.join(rel_path);
    let Ok(meta) = std::fs::symlink_metadata(&full) else {
        return "deleted".to_owned();
    };
    if meta.file_type().is_symlink() {
        let target = std::fs::read_link(&full)
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        return format!(
            "symlink:{}",
            flint_memory2::text::sha256_hex(target.as_bytes())
        );
    }
    if meta.is_dir() {
        return "dir".to_owned();
    }
    const MAX_HASH_BYTES: u64 = 4 * 1024 * 1024;
    if meta.len() <= MAX_HASH_BYTES {
        if let Ok(bytes) = std::fs::read(&full) {
            return flint_memory2::text::sha256_hex(&bytes);
        }
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("large:{}:{mtime}", meta.len())
}

fn parse_porcelain_dirty_entries(repo_root: &Path) -> Result<BTreeMap<String, String>> {
    let output = flint_host_paths::create_command("git")
        .args(["status", "--porcelain=v1", "-z", "-uall"])
        .current_dir(repo_root)
        .output()
        .with_context(|| format!("Failed to run git status in {}", repo_root.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            "git status failed in {}: {}",
            repo_root.display(),
            stderr.trim()
        );
    }
    let mut dirty = BTreeMap::new();
    let mut iter = output.stdout.split(|b| *b == 0);
    while let Some(entry) = iter.next() {
        if entry.is_empty() {
            continue;
        }
        if entry.len() < 4 {
            bail!("Malformed git status entry in {}", repo_root.display());
        }
        let xy = std::str::from_utf8(&entry[..2])
            .with_context(|| "Non-UTF8 status code in git status output")?;
        // Preserve raw Git -z path verbatim so Unix filenames containing literal `\`
        // keep their exact identity and fingerprint (P1-07).
        let path_raw = std::str::from_utf8(&entry[3..])
            .with_context(|| "Non-UTF8 path in git status output")?;
        let path = path_raw.trim_end_matches('/').to_owned();
        if !path.is_empty() {
            let fp = file_fingerprint(repo_root, &path);
            dirty.insert(path, format!("{xy}:{fp}"));
        }
        let bytes = xy.as_bytes();
        if bytes[0] == b'R' || bytes[0] == b'C' || bytes[1] == b'R' || bytes[1] == b'C' {
            if let Some(old_entry) = iter.next() {
                if !old_entry.is_empty() {
                    let old_path = std::str::from_utf8(old_entry)
                        .with_context(|| "Non-UTF8 rename source in git status output")?
                        .trim_end_matches('/')
                        .to_owned();
                    if !old_path.is_empty() {
                        let fp = file_fingerprint(repo_root, &old_path);
                        dirty.insert(old_path, format!("{xy}:from:{fp}"));
                    }
                }
            }
        }
    }
    Ok(dirty)
}

fn read_committed_paths_since(
    repo_root: &Path,
    baseline_head: Option<&str>,
    current_head: Option<&str>,
) -> Result<Vec<String>> {
    let cur = match (baseline_head, current_head) {
        (Some(base), None) => {
            bail!(
                "Cannot diff committed changes in {}: HEAD disappeared after baseline {base}",
                repo_root.display()
            );
        }
        (None, None) => return Ok(Vec::new()),
        (_, Some(cur)) => cur,
    };
    let range = match baseline_head {
        Some(base) if base != cur => format!("{base}..{cur}"),
        None => format!("{GIT_EMPTY_TREE_OID}..{cur}"),
        Some(_) => return Ok(Vec::new()),
    };
    let output = flint_host_paths::create_command("git")
        .args(["diff", "--no-renames", "--name-only", "-z", &range])
        .current_dir(repo_root)
        .output()
        .with_context(|| format!("Failed to run git diff {range} in {}", repo_root.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!(
            "git diff {range} failed in {}: {}",
            repo_root.display(),
            stderr.trim()
        );
    }
    let mut paths = Vec::new();
    for entry in output.stdout.split(|b| *b == 0) {
        if entry.is_empty() {
            continue;
        }
        // Preserve raw Git -z path verbatim without rewriting literal backslashes (P1-07).
        let raw = std::str::from_utf8(entry)
            .with_context(|| format!("Non-UTF8 path in git diff {range} output"))?
            .trim_end_matches('/')
            .to_owned();
        if !raw.is_empty() {
            paths.push(raw);
        }
    }
    Ok(paths)
}

/// Captures HEAD and every currently dirty path (with content fingerprint) from
/// the Git repository root so post-run write-scope audits never blame pre-existing
/// untouched dirty files or mis-join repo-relative paths from a subdirectory.
pub fn capture_git_tree_snapshot(workspace: &Path) -> Result<GitTreeSnapshot> {
    let repo_root = resolve_repo_root(workspace)?;
    let head = read_git_head(&repo_root)?;
    let dirty_paths = parse_porcelain_dirty_entries(&repo_root)?;
    Ok(GitTreeSnapshot { head, dirty_paths })
}

/// Returns all repo-relative paths added, modified, deleted, renamed, or committed
/// since `baseline`, excluding dirty files whose status and content fingerprint
/// were already identical when `baseline` was captured.
pub fn diff_changed_paths_since(
    workspace: &Path,
    baseline: Option<&GitTreeSnapshot>,
) -> Result<Vec<String>> {
    let repo_root = resolve_repo_root(workspace)?;
    let current = capture_git_tree_snapshot(&repo_root)?;
    let mut changed = BTreeSet::new();

    if let Some(base) = baseline {
        for (path, state) in &current.dirty_paths {
            if base.dirty_paths.get(path) != Some(state) {
                changed.insert(path.clone());
            }
        }
        // Files that were dirty in the baseline and are no longer dirty were
        // reverted, staged+committed, or deleted during the run.
        for path in base.dirty_paths.keys() {
            if !current.dirty_paths.contains_key(path) {
                changed.insert(path.clone());
            }
        }
        for path in
            read_committed_paths_since(&repo_root, base.head.as_deref(), current.head.as_deref())?
        {
            changed.insert(path);
        }
    } else {
        for path in current.dirty_paths.into_keys() {
            changed.insert(path);
        }
        if let Some(cur) = current.head.as_deref() {
            for path in read_committed_paths_since(&repo_root, None, Some(cur))? {
                changed.insert(path);
            }
        }
    }

    Ok(changed.into_iter().collect())
}

/// Audits all Git changes in `workspace` since `baseline` against `mandate`.
/// Read-only mandates reject any changed path; write mandates enforce forbidden
/// precedence over allowed paths.
pub fn audit_workspace_changes(
    workspace: &Path,
    mandate: &WorkerMandate,
    baseline: Option<&GitTreeSnapshot>,
) -> Result<WriteScopeAudit> {
    let workspace_str = workspace
        .to_str()
        .ok_or_else(|| anyhow!("Workspace path is not valid UTF-8: {}", workspace.display()))?;
    let repo = Repository::discover(workspace_str)?;
    let changed_paths = diff_changed_paths_since(&repo.root, baseline)?;
    let baseline_head = baseline.and_then(|b| b.head.clone());

    if mandate.readonly {
        let violations = changed_paths
            .iter()
            .map(|path| WriteScopeViolation {
                path: path.clone(),
                kind: WriteScopeViolationKind::HitForbiddenPath,
                rule: Some("readonly".to_owned()),
            })
            .collect::<Vec<_>>();
        return Ok(WriteScopeAudit {
            passed: violations.is_empty(),
            changed_paths,
            violations,
            baseline_head,
        });
    }

    let scope = repo.scope(mandate)?;
    let mut audit = scope.audit_changed_paths(&changed_paths, repo.ignore_case)?;
    audit.baseline_head = baseline_head;
    Ok(audit)
}

/// Audits a pinned commit range (`baseline.head..source_oid`) plus any uncommitted
/// changes in `workspace`, verifying that the checkout's current HEAD matches
/// `source_oid` both before and after auditing so an approval can never bind a
/// different commit than the one that was audited.
pub fn audit_workspace_changes_at_oid(
    workspace: &Path,
    mandate: &WorkerMandate,
    baseline: Option<&GitTreeSnapshot>,
    source_oid: &str,
) -> Result<WriteScopeAudit> {
    let pinned = source_oid.trim();
    if pinned.is_empty() {
        bail!("Pinned source_oid must not be empty");
    }
    let workspace_str = workspace
        .to_str()
        .ok_or_else(|| anyhow!("Workspace path is not valid UTF-8: {}", workspace.display()))?;
    let repo = Repository::discover(workspace_str)?;
    let head_before = read_git_head(&repo.root)?;
    if head_before.as_deref() != Some(pinned) {
        bail!(
            "Checkout HEAD ({head_before:?}) does not match pinned source_oid ({pinned}) before audit"
        );
    }
    let dirty = parse_porcelain_dirty_entries(&repo.root)?;
    let mut changed = BTreeSet::new();
    if let Some(base) = baseline {
        for (path, state) in &dirty {
            if base.dirty_paths.get(path) != Some(state) {
                changed.insert(path.clone());
            }
        }
        for path in base.dirty_paths.keys() {
            if !dirty.contains_key(path) {
                changed.insert(path.clone());
            }
        }
    } else {
        for path in dirty.into_keys() {
            changed.insert(path);
        }
    }
    for path in read_committed_paths_since(
        &repo.root,
        baseline.and_then(|b| b.head.as_deref()),
        Some(pinned),
    )? {
        changed.insert(path);
    }
    let head_after = read_git_head(&repo.root)?;
    if head_after.as_deref() != Some(pinned) {
        bail!(
            "Checkout HEAD moved from {pinned} to {head_after:?} during write-scope audit"
        );
    }
    let changed_paths: Vec<String> = changed.into_iter().collect();
    let baseline_head = baseline.and_then(|b| b.head.clone());

    if mandate.readonly {
        let violations = changed_paths
            .iter()
            .map(|path| WriteScopeViolation {
                path: path.clone(),
                kind: WriteScopeViolationKind::HitForbiddenPath,
                rule: Some("readonly".to_owned()),
            })
            .collect::<Vec<_>>();
        return Ok(WriteScopeAudit {
            passed: violations.is_empty(),
            changed_paths,
            violations,
            baseline_head,
        });
    }

    let scope = repo.scope(mandate)?;
    let mut audit = scope.audit_changed_paths(&changed_paths, repo.ignore_case)?;
    audit.baseline_head = baseline_head;
    Ok(audit)
}

// "." denotes the whole tree. Paths need not exist yet; do not use filesystem
// canonicalize on a file to be created. A terminal /** is a subtree declaration,
// not a general glob. Never silently reinterpret an escape as a different file.
fn normalized(raw: &str, ignore_case: bool) -> Result<String> {
    let path = raw.trim().replace('\\', "/");
    if path.is_empty()
        || path.starts_with('/')
        || path.contains('\0')
        || path.as_bytes().get(1) == Some(&b':')
    {
        bail!("Expected a repository-relative write path, got {raw:?}");
    }
    let mut parts = Vec::new();
    let mut components = path
        .split('/')
        .filter(|c| !c.is_empty() && *c != ".")
        .peekable();
    while let Some(component) = components.next() {
        match component {
            ".." => {
                if parts.pop().is_none() {
                    bail!("Write path escapes the repository: {raw:?}");
                }
            }
            "**" if components.peek().is_none() => {}
            p if p.contains(['*', '?', '[', ']']) => {
                bail!("Unsupported write scope pattern: {raw:?}")
            }
            p => parts.push(p),
        }
    }
    let path = if parts.is_empty() {
        ".".to_owned()
    } else {
        parts.join("/")
    };
    Ok(if ignore_case {
        path.to_lowercase()
    } else {
        path
    })
}

fn covers(parent: &str, child: &str) -> bool {
    parent == "."
        || child == parent
        || child
            .strip_prefix(parent)
            .is_some_and(|rest| rest.starts_with('/'))
}

// Real Git paths may legitimately contain `[id]`, `?`, `*`, `\`, or leading spaces.
// Keep rule parsing strict while keeping raw Git -z paths verbatim (P1-07).
fn normalized_git_path(raw: &str, ignore_case: bool) -> Result<String> {
    if raw.is_empty()
        || raw.starts_with('/')
        || raw.contains('\0')
        || raw.as_bytes().get(1) == Some(&b':')
    {
        bail!("Expected a repository-relative Git path, got {raw:?}");
    }
    let mut parts = Vec::new();
    for component in raw.split('/').filter(|c| !c.is_empty() && *c != ".") {
        if component == ".." {
            if parts.pop().is_none() {
                bail!("Git path escapes the repository: {raw:?}");
            }
        } else {
            parts.push(component);
        }
    }
    let path = if parts.is_empty() {
        ".".to_owned()
    } else {
        parts.join("/")
    };
    Ok(if ignore_case {
        path.to_lowercase()
    } else {
        path
    })
}

#[derive(Debug, Default)]
pub(crate) struct WriteScope {
    allowed: Vec<String>,
    forbidden: Vec<String>,
}

impl WriteScope {
    pub(crate) fn validate_paths(allowed: &[String], forbidden: &[String]) -> Result<Self> {
        Self::new(allowed, forbidden, false)
    }

    fn new(allowed: &[String], forbidden: &[String], ignore_case: bool) -> Result<Self> {
        let paths = |raw: &[String]| -> Result<Vec<String>> {
            let mut paths = raw
                .iter()
                .map(|p| normalized(p, ignore_case))
                .collect::<Result<Vec<_>>>()?;
            paths.sort();
            paths.dedup();
            Ok(paths)
        };
        let scope = Self {
            allowed: paths(allowed)?,
            forbidden: paths(forbidden)?,
        };
        if scope.roots().all(|p| scope.denies(p)) {
            bail!("Forbidden paths exclude the entire declared write scope");
        }
        Ok(scope)
    }

    #[allow(dead_code)]
    pub(crate) fn allows(&self, repo_relative_path: &str, ignore_case: bool) -> Result<bool> {
        let path = normalized(repo_relative_path, ignore_case)?;
        let forbidden = self.forbidden.iter().any(|rule| {
            let rule_norm = if ignore_case {
                rule.to_lowercase()
            } else {
                rule.clone()
            };
            covers(&rule_norm, &path)
        });
        if forbidden {
            return Ok(false);
        }
        if self.allowed.is_empty() {
            return Ok(true);
        }
        Ok(self.allowed.iter().any(|rule| {
            let rule_norm = if ignore_case {
                rule.to_lowercase()
            } else {
                rule.clone()
            };
            covers(&rule_norm, &path)
        }))
    }

    pub(crate) fn audit_changed_paths(
        &self,
        paths: &[String],
        ignore_case: bool,
    ) -> Result<WriteScopeAudit> {
        let mut changed_paths: Vec<String> = paths
            .iter()
            .filter(|p| !p.is_empty())
            .cloned()
            .collect();
        changed_paths.sort();
        changed_paths.dedup();

        let mut violations = Vec::new();
        for raw_path in &changed_paths {
            let norm = match normalized_git_path(raw_path, ignore_case) {
                Ok(n) => n,
                Err(err) => {
                    violations.push(WriteScopeViolation {
                        path: raw_path.clone(),
                        kind: WriteScopeViolationKind::OutOfAllowedScope,
                        rule: Some(format!("invalid_path: {err}")),
                    });
                    continue;
                }
            };
            if let Some(hit_rule) = self.forbidden.iter().find(|rule| {
                let rule_norm = if ignore_case {
                    rule.to_lowercase()
                } else {
                    (*rule).clone()
                };
                covers(&rule_norm, &norm)
            }) {
                violations.push(WriteScopeViolation {
                    path: raw_path.clone(),
                    kind: WriteScopeViolationKind::HitForbiddenPath,
                    rule: Some(hit_rule.clone()),
                });
                continue;
            }
            if !self.allowed.is_empty()
                && !self.allowed.iter().any(|rule| {
                    let rule_norm = if ignore_case {
                        rule.to_lowercase()
                    } else {
                        (*rule).clone()
                    };
                    covers(&rule_norm, &norm)
                })
            {
                violations.push(WriteScopeViolation {
                    path: raw_path.clone(),
                    kind: WriteScopeViolationKind::OutOfAllowedScope,
                    rule: Some(self.allowed.join(", ")),
                });
            }
        }

        Ok(WriteScopeAudit {
            passed: violations.is_empty(),
            changed_paths,
            violations,
            baseline_head: None,
        })
    }

    fn roots(&self) -> impl Iterator<Item = &str> {
        self.allowed
            .iter()
            .map(String::as_str)
            .chain(self.allowed.is_empty().then_some("."))
    }

    fn denies(&self, path: &str) -> bool {
        self.forbidden.iter().any(|p| covers(p, path))
    }

    pub(crate) fn intersections<'a>(&'a self, other: &'a Self) -> impl Iterator<Item = &'a str> {
        // An empty allow list means unrestricted, including against another
        // unrestricted writer. Read-only runs never enter the reservation set.
        self.roots().flat_map(move |a| {
            other.roots().filter_map(move |b| {
                let overlap = if covers(a, b) {
                    b
                } else if covers(b, a) {
                    a
                } else {
                    return None;
                };
                (!self.denies(overlap) && !other.denies(overlap)).then_some(overlap)
            })
        })
    }
}

// Use the same snapshot predicates for diagnostics and the authoritative
// claim transaction. A logically cancelled/settled worker can still own a
// physical runtime; an unready dependent cannot compete for a reservation.
pub(super) const ACTIVE_LEASE: &str =
    "(w.runtime_live = 1 OR w.status IN ('starting', 'running', 'waiting'))";
pub(super) const READY_TO_CLAIM: &str = "w.status = 'queued' AND w.superseded_by IS NULL
                   AND m.manual_blocked = 0
                   AND m.status NOT IN ('completed', 'failed', 'cancelled')
                   AND NOT EXISTS (
                     SELECT 1 FROM json_each(m.depends_on_json) mdep
                     LEFT JOIN missions up ON up.id = mdep.value
                     WHERE up.id IS NULL OR up.status != 'completed'
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM json_each(w.depends_on_json) d
                     LEFT JOIN worker_runs p ON p.id = d.value AND p.mission_id = w.mission_id
                     WHERE p.id IS NULL OR p.superseded_by IS NOT NULL OR p.status NOT IN ('merged', 'completed')
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM worker_runs p WHERE p.superseded_by = w.id AND p.runtime_live = 1
                   )";

#[derive(Clone)]
pub(crate) struct WriteOwner {
    pub(crate) id: String,
    pub(crate) lead_assistant_id: String,
    pub(crate) item_id: Option<String>,
}

pub(crate) struct WriteConflict {
    pub(crate) workers: [WriteOwner; 2],
    pub(crate) repository: PathBuf,
    pub(crate) path: String,
}

impl SuperAgentStore {
    /// Read one SQLite snapshot; no Git IO or pairwise comparison under the lock.
    pub(crate) fn write_conflicts(&self) -> Result<HashMap<String, WriteConflict>> {
        let rows = {
            let db = self.connect()?;
            let mut stmt = db.prepare(&format!(
                "SELECT w.id, w.lead_assistant_id, w.item_id, m.workspace_path, w.mandate_json
                 FROM worker_runs w JOIN missions m ON m.id = w.mission_id
                 WHERE w.uses_worktree = 1 AND ({ACTIVE_LEASE} OR ({READY_TO_CLAIM}))
                 ORDER BY w.id"
            ))?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    WriteOwner {
                        id: r.get(0)?,
                        lead_assistant_id: r.get(1)?,
                        item_id: r.get(2)?,
                    },
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let mut checkouts = HashMap::new();
        let mut by_repo: HashMap<PathBuf, Vec<(WriteOwner, WriteScope)>> = HashMap::new();
        for (owner, workspace, raw) in rows {
            let Some(workspace) = workspace else { continue };
            let repo = checkouts.entry(workspace.clone()).or_insert_with(|| {
                Repository::discover(&workspace)
                    .inspect_err(|e| {
                        log::warn!("Cannot inspect write scope in {workspace:?}: {e:#}")
                    })
                    .ok()
            });
            let Some(repo) = repo else { continue };
            match execution_mandate(&raw).and_then(|m| repo.scope(&m)) {
                Ok(scope) => by_repo
                    .entry(repo.key.clone())
                    .or_default()
                    .push((owner, scope)),
                Err(err) => log::warn!("Cannot inspect write scope for {}: {err:#}", owner.id),
            }
        }

        let mut conflicts = HashMap::new();
        for (repository, candidates) in by_repo {
            for (i, (a, scope)) in candidates.iter().enumerate() {
                for (b, peer) in &candidates[i + 1..] {
                    for path in scope.intersections(peer) {
                        let key = format!("scope:{}+{}:{path}", a.id, b.id);
                        conflicts.entry(key).or_insert_with(|| WriteConflict {
                            workers: [a.clone(), b.clone()],
                            repository: repository.clone(),
                            path: path.to_owned(),
                        });
                    }
                }
            }
        }
        Ok(conflicts)
    }
}

#[derive(Default)]
pub(super) struct Repositories(HashMap<String, Option<Repository>>);

impl Repositories {
    fn get(&self, workspace: Option<&str>) -> Result<&Repository> {
        workspace
            .and_then(|p| self.0.get(p))
            .and_then(Option::as_ref)
            .ok_or_else(|| anyhow!("Write scope requires a resolvable Git workspace"))
    }
}

/// Discover each distinct checkout outside SQLite's write lock. Re-read the
/// relevant workspaces under BEGIN IMMEDIATE: another connection may have
/// enqueued/claimed a worker in a linked checkout while Git was being queried.
pub(super) fn with_claim_transaction<T>(
    store: &SuperAgentStore,
    claim: impl FnOnce(Transaction<'_>, &Repositories) -> Result<T>,
) -> Result<T> {
    let mut repos = Repositories::default();
    loop {
        let mut db = store.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let missing = {
            let mut stmt = tx.prepare(&format!(
                "SELECT DISTINCT m.workspace_path FROM worker_runs w JOIN missions m ON m.id = w.mission_id
                 WHERE w.uses_worktree = 1 AND m.workspace_path IS NOT NULL
                 AND ({ACTIVE_LEASE} OR ({READY_TO_CLAIM}))"
            ))?;
            let paths = stmt.query_map([], |row| row.get::<_, String>(0))?;
            paths
                .collect::<rusqlite::Result<Vec<_>>>()?
                .into_iter()
                .filter(|p| !repos.0.contains_key(p))
                .collect::<Vec<_>>()
        };
        if missing.is_empty() {
            return claim(tx, &repos);
        }
        drop(tx);
        drop(db);
        for workspace in missing {
            let repo = Repository::discover(&workspace)
                .map_err(|error| {
                    log::warn!("Cannot preflight worker workspace {workspace:?}: {error:#}");
                })
                .ok();
            repos.0.insert(workspace, repo);
        }
    }
}

#[derive(Default)]
pub(super) struct Reservations {
    by_repo: HashMap<PathBuf, Vec<(String, WriteScope)>>,
    blocked_repos: HashSet<PathBuf>,
    unknown_owner: bool,
    pub(super) count: usize,
}

impl Reservations {
    pub(super) fn load(tx: &Transaction<'_>, repos: &Repositories) -> Result<Self> {
        let mut reserved = Self::default();
        let mut stmt = tx.prepare(&format!(
            "SELECT w.id, m.workspace_path, w.mandate_json FROM worker_runs w JOIN missions m ON m.id = w.mission_id
             WHERE w.uses_worktree = 1 AND {ACTIVE_LEASE}"
        ))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            reserved.count += 1;
            let workspace: Option<String> = row.get(1)?;
            let Ok(repo) = repos.get(workspace.as_deref()) else {
                // A live writer with unknown identity could be a linked checkout.
                reserved.unknown_owner = true;
                continue;
            };
            let raw: String = row.get(2)?;
            match execution_mandate(&raw).and_then(|m| repo.scope(&m)) {
                Ok(scope) => reserved
                    .by_repo
                    .entry(repo.key.clone())
                    .or_default()
                    .push((row.get(0)?, scope)),
                Err(err) => {
                    log::warn!(
                        "Invalid scope on active write worker {}: {err:#}",
                        row.get::<_, String>(0)?
                    );
                    reserved.blocked_repos.insert(repo.key.clone());
                }
            }
        }
        Ok(reserved)
    }

    pub(super) fn try_claim(
        &mut self,
        worker_id: &str,
        repos: &Repositories,
        workspace: Option<&str>,
        mandate: &WorkerMandate,
    ) -> Result<bool> {
        let repo = repos.get(workspace)?;
        let scope = repo.scope(mandate)?;
        if self.unknown_owner || self.blocked_repos.contains(&repo.key) {
            return Ok(false);
        }
        let owners = self.by_repo.entry(repo.key.clone()).or_default();
        for (owner_id, peer) in owners.iter() {
            if let Some(path) = scope.intersections(peer).next() {
                log::debug!("Deferring worker {worker_id}: worker {owner_id} owns overlapping path {path:?} in {:?}", repo.key);
                return Ok(false);
            }
        }
        owners.push((worker_id.to_owned(), scope));
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claim_scope_uses_one_repository_case_policy_for_allow_deny_and_overlap() {
        let checkout = tempfile::tempdir().unwrap();
        let git = |args: &[&str]| {
            assert!(flint_host_paths::create_command("git")
                .args(args)
                .current_dir(checkout.path())
                .status()
                .unwrap()
                .success());
        };
        git(&["init", "--quiet"]);
        for insensitive in [false, true] {
            git(&[
                "config",
                "core.ignoreCase",
                if insensitive { "true" } else { "false" },
            ]);
            let repo = Repository::discover(checkout.path().to_str().unwrap()).unwrap();
            let owner = repo
                .paths(&["Src/./Tree/**".into()], &["src/tree/PRIVATE".into()])
                .unwrap();
            let peer = repo
                .paths(&[r"src\unused\..\TREE\file".into()], &[])
                .unwrap();
            assert_eq!(owner.intersections(&peer).next().is_some(), insensitive);
            let denied = repo.paths(&["Src/Tree/private/file".into()], &[]).unwrap();
            assert_eq!(owner.intersections(&denied).next().is_some(), !insensitive);
            let sibling = repo.paths(&["Src/Trees/file".into()], &[]).unwrap();
            assert!(owner.intersections(&sibling).next().is_none());
        }
    }

    #[test]
    fn claim_scope_rejects_escapes_ambiguous_patterns_and_entirely_denied_roots() {
        for invalid in [
            "../src",
            "src/../../escape",
            "/root",
            r"C:\abs",
            r"\host\share",
            "src/*/file",
        ] {
            assert!(
                WriteScope::new(&[invalid.into()], &[], false).is_err(),
                "{invalid}"
            );
            assert!(
                WriteScope::new(&[], &[invalid.into()], false).is_err(),
                "{invalid}"
            );
        }
        assert!(WriteScope::new(&["src/file".into()], &["src".into()], false).is_err());
        let all = WriteScope::new(&[], &[], false).unwrap();
        assert_eq!(all.intersections(&all).collect::<Vec<_>>(), ["."]);
    }
}

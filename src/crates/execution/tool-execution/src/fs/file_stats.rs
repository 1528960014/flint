//! Read-only directory and file inventory statistics over `WorkspaceFileSystem`.
//!
//! Aggregates counts, byte totals, and top-N largest files without opening
//! regular file bodies. Works identically for local and remote workspaces.

use std::cmp::Ordering;
use std::collections::{BinaryHeap, VecDeque};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use globset::{GlobBuilder, GlobMatcher};
use openbitfun_runtime_ports::{WorkspaceFileSystem, WorkspacePathKind};
use serde::Serialize;

use crate::fs::listing::WalkPolicy;
use crate::search::workspace_ignore::WorkspaceIgnoreRules;

pub const DEFAULT_SCAN_LIMIT: u64 = 250_000;
pub const DEFAULT_DEADLINE: Duration = Duration::from_secs(5);
pub const MAX_TOP_N: usize = 100;
const MAX_IGNORE_BYTES: usize = 1024 * 1024;
const MAX_DEPTH_CAP: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileStatsIncompleteReason {
    Deadline,
    ScanLimit,
    UnreadableSubtree,
    CountOverflow,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileStatsCoverage {
    pub complete: bool,
    pub reasons: Vec<FileStatsIncompleteReason>,
    pub scanned_entries: u64,
    pub failed_entries: u64,
}

impl FileStatsCoverage {
    fn new() -> Self {
        Self {
            complete: true,
            reasons: Vec::new(),
            scanned_entries: 0,
            failed_entries: 0,
        }
    }

    fn mark_incomplete(&mut self, reason: FileStatsIncompleteReason, failed: bool) {
        self.complete = false;
        if !self.reasons.contains(&reason) {
            self.reasons.push(reason);
        }
        if failed {
            self.failed_entries += 1;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileStatsEntry {
    pub name: String,
    pub path: String,
    pub size_bytes: Option<u64>,
    pub mtime_unix_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileStatsReport {
    pub file_count: u64,
    pub directory_count: u64,
    pub symlink_count: u64,
    pub other_count: u64,
    pub known_size_files: u64,
    pub total_size_bytes: Option<String>,
    pub omitted_files: Option<u64>,
    pub top_files: Vec<FileStatsEntry>,
    pub ranking_complete: bool,
    pub coverage: FileStatsCoverage,
}

#[derive(Debug, Clone)]
pub struct FileStatsOptions<'a> {
    pub policy: WalkPolicy,
    pub glob: Option<&'a str>,
    pub top_n: usize,
    pub scan_limit: u64,
    pub deadline: Duration,
}

impl Default for FileStatsOptions<'_> {
    fn default() -> Self {
        Self {
            policy: WalkPolicy {
                hidden: true,
                no_ignore: false,
                max_depth: None,
            },
            glob: None,
            top_n: 20,
            scan_limit: DEFAULT_SCAN_LIMIT,
            deadline: DEFAULT_DEADLINE,
        }
    }
}

#[derive(Clone)]
struct ScopedIgnore {
    depth: usize,
    rules: WorkspaceIgnoreRules,
}

struct PendingDirectory {
    path: String,
    components: Vec<String>,
    ignores: Vec<ScopedIgnore>,
}

#[derive(Clone, Eq, PartialEq)]
struct RankedFile(FileStatsEntry);

impl Ord for RankedFile {
    fn cmp(&self, other: &Self) -> Ordering {
        // Max-heap keeps the *worst* (smallest size, or lexicographically largest path)
        // on top so we can evict it when a better file arrives.
        other
            .0
            .size_bytes
            .cmp(&self.0.size_bytes)
            .then_with(|| self.0.path.cmp(&other.0.path))
    }
}

impl PartialOrd for RankedFile {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

struct TopFiles {
    heap: BinaryHeap<RankedFile>,
    limit: usize,
}

impl TopFiles {
    fn new(limit: usize) -> Self {
        Self {
            heap: BinaryHeap::with_capacity(limit),
            limit,
        }
    }

    fn could_rank(&self, size: Option<u64>) -> bool {
        self.limit != 0
            && (self.heap.len() < self.limit
                || self.heap.peek().is_some_and(|worst| worst.0.size_bytes <= size))
    }

    fn push(&mut self, entry: FileStatsEntry) {
        if self.limit == 0 {
            return;
        }
        let item = RankedFile(entry);
        if self.heap.len() < self.limit {
            self.heap.push(item);
        } else if let Some(mut worst) = self.heap.peek_mut() {
            if item < *worst {
                *worst = item;
            }
        }
    }

    fn finish(self) -> Vec<FileStatsEntry> {
        self.heap
            .into_sorted_vec()
            .into_iter()
            .map(|item| item.0)
            .collect()
    }
}

fn compile_glob(pattern: &str) -> Result<GlobMatcher, String> {
    if pattern.is_empty() || pattern.len() > 4096 || pattern.contains('\0') {
        return Err("glob pattern must contain 1-4096 bytes and no NUL".to_string());
    }
    GlobBuilder::new(pattern)
        .literal_separator(true)
        .build()
        .map(|glob| glob.compile_matcher())
        .map_err(|error| format!("Invalid glob pattern: {error}"))
}

fn ignored(components: &[String], is_dir: bool, rules: &[ScopedIgnore]) -> bool {
    let mut is_ignored = false;
    for scope in rules {
        if let Some(decision) = scope
            .rules
            .matched(&components[scope.depth..].join("/"), is_dir)
        {
            is_ignored = decision;
        }
    }
    is_ignored
}

fn system_time_to_unix_ms(time: SystemTime) -> Option<i64> {
    let ms = match time.duration_since(UNIX_EPOCH) {
        Ok(value) => i128::try_from(value.as_millis()).ok()?,
        Err(error) => -i128::try_from(error.duration().as_millis()).ok()?,
    };
    i64::try_from(ms).ok()
}

/// Collect workspace directory & file statistics without opening regular file bodies.
pub async fn collect_workspace_file_stats(
    fs: &dyn WorkspaceFileSystem,
    root: &str,
    options: FileStatsOptions<'_>,
) -> Result<FileStatsReport, String> {
    if options.top_n > MAX_TOP_N {
        return Err(format!("top_n must be at most {MAX_TOP_N}"));
    }
    let max_depth = options.policy.max_depth.unwrap_or(MAX_DEPTH_CAP);
    if max_depth > MAX_DEPTH_CAP {
        return Err(format!("max_depth must be at most {MAX_DEPTH_CAP}"));
    }
    let matcher = options.glob.map(compile_glob).transpose()?;
    let started = Instant::now();

    let kind = fs
        .path_kind_no_follow(root)
        .await
        .map_err(|error| error.to_string())?;
    let Some(root_kind) = kind else {
        return Err(format!("Path does not exist: {root}"));
    };

    let mut coverage = FileStatsCoverage::new();
    let mut top = TopFiles::new(options.top_n);
    let (mut files, mut dirs, mut links, mut other, mut known) = (0u64, 0u64, 0u64, 0u64, 0u64);
    let mut total_bytes: u128 = 0;

    if root_kind != WorkspacePathKind::Directory {
        coverage.scanned_entries = 1;
        match root_kind {
            WorkspacePathKind::File => {
                files = 1;
            }
            WorkspacePathKind::Symlink => {
                links = 1;
            }
            WorkspacePathKind::Other => {
                other = 1;
            }
            WorkspacePathKind::Directory => unreachable!(),
        }
        let top_files = top.finish();
        let ranking_complete = coverage.complete && known == files;
        return Ok(FileStatsReport {
            file_count: files,
            directory_count: dirs,
            symlink_count: links,
            other_count: other,
            known_size_files: known,
            total_size_bytes: ranking_complete.then(|| total_bytes.to_string()),
            omitted_files: ranking_complete.then(|| files.saturating_sub(top_files.len() as u64)),
            top_files,
            ranking_complete,
            coverage,
        });
    }

    if max_depth == 0 {
        return Ok(FileStatsReport {
            file_count: 0,
            directory_count: 0,
            symlink_count: 0,
            other_count: 0,
            known_size_files: 0,
            total_size_bytes: Some("0".to_string()),
            omitted_files: Some(0),
            top_files: Vec::new(),
            ranking_complete: true,
            coverage,
        });
    }

    let mut pending = VecDeque::from([PendingDirectory {
        path: root.to_string(),
        components: Vec::new(),
        ignores: Vec::new(),
    }]);

    'walk: while let Some(mut directory) = pending.pop_front() {
        if started.elapsed() >= options.deadline {
            coverage.mark_incomplete(FileStatsIncompleteReason::Deadline, false);
            break;
        }
        let entries = match fs.read_dir(&directory.path).await {
            Ok(entries) => entries,
            Err(error) => {
                if directory.components.is_empty() {
                    return Err(format!("Failed to list directory {}: {error}", directory.path));
                }
                coverage.mark_incomplete(FileStatsIncompleteReason::UnreadableSubtree, true);
                continue;
            }
        };

        if !options.policy.no_ignore {
            for ignore_name in [".gitignore", ".ignore"] {
                if let Some(ignore_entry) = entries
                    .iter()
                    .find(|entry| entry.name == ignore_name && !entry.is_dir && !entry.is_symlink)
                {
                    match fs
                        .read_file_text_bounded(&ignore_entry.path, MAX_IGNORE_BYTES)
                        .await
                    {
                        Ok(Some(text)) => match WorkspaceIgnoreRules::parse(&text) {
                            Ok(rules) => directory.ignores.push(ScopedIgnore {
                                depth: directory.components.len(),
                                rules,
                            }),
                            Err(_) => {
                                coverage.mark_incomplete(
                                    FileStatsIncompleteReason::UnreadableSubtree,
                                    true,
                                );
                            }
                        },
                        Ok(None) | Err(_) => {
                            coverage
                                .mark_incomplete(FileStatsIncompleteReason::UnreadableSubtree, true);
                        }
                    }
                }
            }
        }

        let next_depth = directory.components.len() + 1;
        for entry in entries {
            if started.elapsed() >= options.deadline {
                coverage.mark_incomplete(FileStatsIncompleteReason::Deadline, false);
                break 'walk;
            }
            if coverage.scanned_entries >= options.scan_limit {
                coverage.mark_incomplete(FileStatsIncompleteReason::ScanLimit, false);
                break 'walk;
            }
            coverage.scanned_entries += 1;

            if !options.policy.hidden && entry.name.starts_with('.') {
                continue;
            }

            let mut components = directory.components.clone();
            components.push(entry.name.clone());
            let rel_posix = components.join("/");

            if !options.policy.no_ignore && ignored(&components, entry.is_dir, &directory.ignores) {
                continue;
            }

            if entry.is_symlink {
                links += 1;
                continue;
            }

            if entry.is_dir {
                dirs += 1;
                if next_depth < max_depth {
                    pending.push_back(PendingDirectory {
                        path: entry.path,
                        components,
                        ignores: directory.ignores.clone(),
                    });
                } else if options.policy.max_depth.is_none() {
                    coverage.mark_incomplete(FileStatsIncompleteReason::ScanLimit, false);
                }
                continue;
            }

            if matcher
                .as_ref()
                .is_some_and(|glob| !glob.is_match(rel_posix.as_str()))
            {
                continue;
            }

            files += 1;
            if let Some(size) = entry.size {
                if let Some(updated) = total_bytes.checked_add(u128::from(size)) {
                    total_bytes = updated;
                    known += 1;
                } else {
                    coverage.mark_incomplete(FileStatsIncompleteReason::CountOverflow, true);
                }
            }
            if top.could_rank(entry.size) {
                top.push(FileStatsEntry {
                    name: entry.name,
                    path: rel_posix,
                    size_bytes: entry.size,
                    mtime_unix_ms: entry.modified.and_then(system_time_to_unix_ms),
                });
            }
        }
    }

    let top_files = top.finish();
    let ranking_complete = coverage.complete && known == files;
    Ok(FileStatsReport {
        file_count: files,
        directory_count: dirs,
        symlink_count: links,
        other_count: other,
        known_size_files: known,
        total_size_bytes: ranking_complete.then(|| total_bytes.to_string()),
        omitted_files: ranking_complete.then(|| files.saturating_sub(top_files.len() as u64)),
        top_files,
        ranking_complete,
        coverage,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use openbitfun_runtime_ports::WorkspaceDirEntry;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct MockFs {
        root: String,
        dirs: HashMap<String, Vec<WorkspaceDirEntry>>,
        files: HashMap<String, String>,
        body_opens: AtomicUsize,
    }

    #[async_trait]
    impl WorkspaceFileSystem for MockFs {
        async fn read_file(&self, _path: &str) -> anyhow::Result<Vec<u8>> {
            self.body_opens.fetch_add(1, Ordering::SeqCst);
            panic!("FileStats must not open regular file bodies")
        }

        async fn read_file_text(&self, path: &str) -> anyhow::Result<String> {
            self.files
                .get(path)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("missing ignore file: {path}"))
        }

        async fn write_file(&self, _path: &str, _contents: &[u8]) -> anyhow::Result<()> {
            panic!("FileStats is read-only")
        }

        async fn exists(&self, _path: &str) -> anyhow::Result<bool> {
            Ok(true)
        }

        async fn is_file(&self, _path: &str) -> anyhow::Result<bool> {
            Ok(false)
        }

        async fn is_dir(&self, _path: &str) -> anyhow::Result<bool> {
            Ok(true)
        }

        async fn path_kind_no_follow(
            &self,
            path: &str,
        ) -> anyhow::Result<Option<WorkspacePathKind>> {
            if path == self.root || self.dirs.contains_key(path) {
                Ok(Some(WorkspacePathKind::Directory))
            } else {
                Ok(None)
            }
        }

        async fn read_dir(&self, path: &str) -> anyhow::Result<Vec<WorkspaceDirEntry>> {
            Ok(self.dirs.get(path).cloned().unwrap_or_default())
        }
    }

    fn file_entry(root: &str, rel: &str, size: u64) -> WorkspaceDirEntry {
        WorkspaceDirEntry {
            name: rel.rsplit('/').next().unwrap().to_string(),
            path: format!("{root}/{rel}"),
            is_dir: false,
            is_symlink: false,
            modified: Some(UNIX_EPOCH + Duration::from_secs(100)),
            size: Some(size),
        }
    }

    fn dir_entry(root: &str, rel: &str) -> WorkspaceDirEntry {
        WorkspaceDirEntry {
            name: rel.rsplit('/').next().unwrap().to_string(),
            path: format!("{root}/{rel}"),
            is_dir: true,
            is_symlink: false,
            modified: Some(UNIX_EPOCH + Duration::from_secs(100)),
            size: None,
        }
    }

    #[tokio::test]
    async fn counts_hidden_files_ranks_top_n_and_respects_walk_policy() {
        let root = "/workspace";
        let mut dirs = HashMap::new();
        dirs.insert(
            root.to_string(),
            vec![
                file_entry(root, ".gitignore", 20),
                file_entry(root, ".env", 50),
                dir_entry(root, ".github"),
                dir_entry(root, "src"),
                dir_entry(root, "target"),
            ],
        );
        dirs.insert(
            format!("{root}/.github"),
            vec![file_entry(root, ".github/ci.yml", 600)],
        );
        dirs.insert(
            format!("{root}/src"),
            vec![
                file_entry(root, "src/main.rs", 300),
                file_entry(root, "src/lib.rs", 300),
            ],
        );
        dirs.insert(
            format!("{root}/target"),
            vec![file_entry(root, "target/blob.bin", 900)],
        );
        let fs = MockFs {
            root: root.to_string(),
            dirs,
            files: HashMap::from([(format!("{root}/.gitignore"), "target/\n".to_string())]),
            body_opens: AtomicUsize::new(0),
        };

        // Default policy: hidden = true, no_ignore = false (includes .github, .env, .gitignore; skips target/)
        let default_report =
            collect_workspace_file_stats(&fs, root, FileStatsOptions::default())
                .await
                .unwrap();
        assert_eq!(default_report.file_count, 5);
        assert_eq!(default_report.directory_count, 2);
        assert!(default_report.ranking_complete);
        assert_eq!(default_report.total_size_bytes.as_deref(), Some("1270"));
        assert_eq!(
            default_report
                .top_files
                .iter()
                .map(|e| (e.path.as_str(), e.size_bytes.unwrap()))
                .collect::<Vec<_>>(),
            vec![
                (".github/ci.yml", 600),
                ("src/lib.rs", 300),
                ("src/main.rs", 300),
                (".env", 50),
                (".gitignore", 20),
            ]
        );
        assert_eq!(fs.body_opens.load(Ordering::SeqCst), 0);

        // Hidden = false skips .github, .env, .gitignore
        let no_hidden = collect_workspace_file_stats(
            &fs,
            root,
            FileStatsOptions {
                policy: WalkPolicy {
                    hidden: false,
                    no_ignore: false,
                    max_depth: None,
                },
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(no_hidden.file_count, 2);
        assert_eq!(no_hidden.directory_count, 1);

        // no_ignore = true includes target/blob.bin
        let all_files = collect_workspace_file_stats(
            &fs,
            root,
            FileStatsOptions {
                policy: WalkPolicy {
                    hidden: true,
                    no_ignore: true,
                    max_depth: None,
                },
                top_n: 2,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(all_files.file_count, 6);
        assert_eq!(all_files.omitted_files, Some(4));
        assert_eq!(all_files.top_files[0].path, "target/blob.bin");
        assert_eq!(all_files.top_files[1].path, ".github/ci.yml");
    }
}

//! Local filesystem mutation, metadata, tree, and search JSON-RPC command pack.
//!
//! Matches the exact wire contracts of `WorkspaceAPI.ts`, `tauri-commands.ts`,
//! `desktop::api::commands`, `desktop::api::path_target`, and
//! `desktop::api::clipboard_file_api` using only Rust `std`, `serde`,
//! `serde_json`, and `tokio`.

use crate::config::unwrap_request;
use crate::DaemonRouter;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

static ATOMIC_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

const DEFAULT_TREE_MAX_DEPTH: usize = 8;
const HARD_MAX_TREE_DEPTH: usize = 50;
const MAX_TREE_NODES: usize = 20_000;

const DEFAULT_FILENAME_SEARCH_RESULTS: usize = 512;
const DEFAULT_CONTENT_SEARCH_RESULTS: usize = 1_000;
const HARD_MAX_SEARCH_RESULTS: usize = 2_000;

const MAX_CONTENT_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES: usize = 8 * 1024;
const MAX_MATCHED_LINE_CHARS: usize = 500;
const MAX_PREVIEW_CHARS: usize = 250;
const MAX_PREVIEW_BEFORE_CHARS: usize = 26;
const MAX_REGEX_STEPS: usize = 50_000;

const TREE_SKIPPED_NAMES: &[&str] = &[".git", ".svn", ".hg", ".DS_Store", "Thumbs.db"];

const SEARCH_SKIPPED_DIRS: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "target",
    ".turbo",
    ".vite",
];

const BINARY_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "bmp", "ico", "webp", "avif", "tiff", "pdf", "zip", "tar", "gz",
    "tgz", "bz2", "xz", "7z", "rar", "exe", "dll", "so", "dylib", "bin", "wasm", "o", "obj", "a",
    "lib", "rlib", "class", "jar", "pyc", "pyo", "mp3", "mp4", "mov", "avi", "mkv", "wav", "flac",
    "ogg", "ttf", "otf", "woff", "woff2", "eot", "sqlite", "sqlite3", "db", "lockb", "dmg", "pkg",
    "deb", "rpm",
];

type ActiveSearches = Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>;

/// Wire-compatible `FileMetadata` DTO matching `WorkspaceAPI.ts` and
/// `desktop::api::path_target::LocalFileMetadata`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMetadataDto {
    pub path: String,
    pub modified: u64,
    pub size: u64,
    pub is_file: bool,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub is_remote: bool,
}

/// Wire-compatible recursive `ExplorerNodeDto` matching `tauri-commands.ts`,
/// `workspace.rs`, and `desktop::api::commands::file_tree_node_to_json`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTreeNodeDto {
    pub path: String,
    pub name: String,
    pub is_directory: bool,
    pub size: Option<u64>,
    pub extension: Option<String>,
    pub last_modified: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<FileTreeNodeDto>>,
}

/// Wire-compatible `FileSearchResult` DTO matching `tauri-commands.ts` and
/// `desktop::api::commands::serialize_search_result`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchResultDto {
    pub path: String,
    pub name: String,
    pub is_directory: bool,
    pub match_type: &'static str,
    pub line_number: Option<usize>,
    pub matched_content: Option<String>,
    pub preview_before: Option<String>,
    pub preview_inside: Option<String>,
    pub preview_after: Option<String>,
}

/// Wire-compatible `FileSearchResponse` DTO matching `tauri-commands.ts` and
/// `desktop::api::commands::SearchCommandResponse`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchResponseDto {
    pub results: Vec<FileSearchResultDto>,
    pub limit: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PasteFilesResponseDto {
    success_count: usize,
    directory_count: usize,
    failed_files: Vec<PasteFailedFileDto>,
}

#[derive(Debug, Clone, Serialize)]
struct PasteFailedFileDto {
    path: String,
    error: String,
}

struct SearchOptions {
    pattern: String,
    case_sensitive: bool,
    use_regex: bool,
    whole_word: bool,
    include_directories: bool,
    limit: usize,
    cancel_flag: Option<Arc<AtomicBool>>,
}

struct SearchOutcome {
    results: Vec<FileSearchResultDto>,
    truncated: bool,
}

struct SearchCancelGuard {
    registry: ActiveSearches,
    search_id: Option<String>,
}

impl Drop for SearchCancelGuard {
    fn drop(&mut self) {
        let Some(search_id) = self.search_id.as_deref() else {
            return;
        };
        if let Ok(mut guard) = self.registry.lock() {
            guard.remove(search_id);
        }
    }
}

fn register_active_search(
    registry: &ActiveSearches,
    search_id: Option<String>,
) -> (Option<Arc<AtomicBool>>, SearchCancelGuard) {
    let cleaned = search_id.filter(|id| !id.trim().is_empty());
    let flag = cleaned.as_ref().map(|id| {
        let cancel = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = registry.lock() {
            if let Some(prev) = guard.insert(id.clone(), Arc::clone(&cancel)) {
                prev.store(true, Ordering::Relaxed);
            }
        }
        cancel
    });
    (
        flag,
        SearchCancelGuard {
            registry: Arc::clone(registry),
            search_id: cleaned,
        },
    )
}

fn cancel_active_search(registry: &ActiveSearches, search_id: &str) {
    if let Ok(mut guard) = registry.lock() {
        if let Some(flag) = guard.remove(search_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
}

fn is_cancelled(flag: &Option<Arc<AtomicBool>>) -> bool {
    flag.as_ref()
        .is_some_and(|atomic| atomic.load(Ordering::Relaxed))
}

fn get_str<'a>(req: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(value) = req.get(*key).and_then(Value::as_str) {
            return Some(value);
        }
    }
    None
}

fn get_non_empty_str<'a>(req: &'a Value, keys: &[&str]) -> Option<&'a str> {
    get_str(req, keys).map(str::trim).filter(|s| !s.is_empty())
}

fn get_bool(req: &Value, keys: &[&str], default: bool) -> bool {
    for key in keys {
        if let Some(value) = req.get(*key).and_then(Value::as_bool) {
            return value;
        }
    }
    default
}

fn get_usize(req: &Value, keys: &[&str]) -> Option<usize> {
    for key in keys {
        if let Some(value) = req.get(*key).and_then(Value::as_u64) {
            return usize::try_from(value).ok();
        }
    }
    None
}

fn resolve_search_limit(requested: Option<usize>, fallback: usize) -> usize {
    requested
        .unwrap_or(fallback)
        .clamp(1, HARD_MAX_SEARCH_RESULTS)
}

/// Strips Windows extended-length verbatim prefix (`\\?\`) for clean JSON paths.
fn strip_windows_verbatim_prefix(path: PathBuf) -> String {
    let raw = path.to_string_lossy().into_owned();
    #[cfg(target_os = "windows")]
    {
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    raw
}

fn lookup_workspace_root_from_catalog(workspace_id: &str) -> Option<PathBuf> {
    let catalog_path = crate::workspace::resolve_workspaces_path();
    let content = fs::read_to_string(catalog_path).ok()?;
    let json: Value = serde_json::from_str(&content).ok()?;
    let root = json
        .get("workspaces")?
        .get(workspace_id)?
        .get("rootPath")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(PathBuf::from(root))
}

fn resolve_operand_path(
    raw_path: &str,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
) -> Result<PathBuf, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Path must not be empty".to_string());
    }
    let candidate = PathBuf::from(trimmed);
    if candidate.is_absolute() {
        return Ok(candidate);
    }
    if let Some(ws_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(PathBuf::from(ws_path).join(candidate));
    }
    if let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(root) = lookup_workspace_root_from_catalog(ws_id) {
            return Ok(root.join(candidate));
        }
    }
    Ok(candidate)
}

fn resolve_request_path(
    req: &Value,
    path_keys: &[&str],
    missing_label: &str,
) -> Result<(String, PathBuf), String> {
    let raw_path = get_non_empty_str(req, path_keys)
        .ok_or_else(|| format!("Missing '{missing_label}' parameter"))?;
    let workspace_id = get_non_empty_str(req, &["workspaceId", "workspace_id"]);
    let workspace_path = get_non_empty_str(req, &["workspacePath", "workspace_path"]);
    let resolved = resolve_operand_path(raw_path, workspace_id, workspace_path)?;
    Ok((raw_path.to_string(), resolved))
}

fn resolve_search_root(req: &Value) -> Result<PathBuf, String> {
    if let Some(root) = get_non_empty_str(
        req,
        &[
            "rootPath",
            "root_path",
            "workspacePath",
            "workspace_path",
            "path",
        ],
    ) {
        return Ok(PathBuf::from(root));
    }
    if let Some(ws_id) = get_non_empty_str(req, &["workspaceId", "workspace_id"]) {
        if let Some(root) = lookup_workspace_root_from_catalog(ws_id) {
            return Ok(root);
        }
        return Err(format!("Workspace not found: '{ws_id}'"));
    }
    Err("Missing 'rootPath' parameter".to_string())
}

fn ensure_parent_dir(path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent).map_err(|err| {
            format!("Failed to create parent directory '{}': {err}", parent.display())
        })?;
    }
    Ok(())
}

/// Atomically writes exact bytes to `path` via a unique sibling temp file + rename.
fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if path.is_dir() {
        return Err(format!(
            "Path is a directory, not a file: '{}'",
            path.display()
        ));
    }

    let parent = path
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|err| format!("Failed to create directory '{}': {err}", parent.display()))?;

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("file");
    let seq = ATOMIC_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(".{file_name}.tmp.{}.{seq}", std::process::id());
    let tmp_path = parent.join(tmp_name);

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to write temporary file '{}': {err}",
            tmp_path.display()
        ));
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to atomically replace '{}': {err}",
            path.display()
        ));
    }

    Ok(())
}

fn is_symlink_metadata(link_metadata: &fs::Metadata) -> bool {
    if link_metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        link_metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn stat_file_metadata_sync(
    requested_path: &str,
    resolved_path: &Path,
) -> Result<FileMetadataDto, String> {
    let link_metadata = fs::symlink_metadata(resolved_path).map_err(|err| {
        format!(
            "Failed to inspect file '{}': {err}",
            resolved_path.display()
        )
    })?;
    let metadata = fs::metadata(resolved_path)
        .map_err(|err| format!("Failed to stat file '{}': {err}", resolved_path.display()))?;

    let modified = metadata
        .modified()
        .unwrap_or(UNIX_EPOCH)
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    Ok(FileMetadataDto {
        path: requested_path.to_string(),
        modified,
        size: metadata.len(),
        is_file: metadata.is_file(),
        is_dir: metadata.is_dir(),
        is_symlink: is_symlink_metadata(&link_metadata),
        is_remote: false,
    })
}

fn sort_tree_nodes(nodes: &mut [FileTreeNodeDto]) {
    nodes.sort_by(|a, b| {
        b.is_directory
            .cmp(&a.is_directory)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
}

fn metadata_unix_secs(metadata: &fs::Metadata) -> Option<u64> {
    metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
}

fn build_tree_children_sync(
    dir_path: &Path,
    depth: usize,
    max_depth: usize,
    visited_nodes: &mut usize,
) -> Result<Vec<FileTreeNodeDto>, String> {
    let entries = fs::read_dir(dir_path)
        .map_err(|err| format!("Failed to read directory '{}': {err}", dir_path.display()))?;

    let mut nodes = Vec::new();
    for entry in entries {
        if *visited_nodes >= MAX_TREE_NODES {
            break;
        }
        let Ok(entry) = entry else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        if TREE_SKIPPED_NAMES.contains(&name.as_str()) {
            continue;
        }

        let entry_path = entry.path();
        let link_meta = fs::symlink_metadata(&entry_path).ok();
        let is_symlink = link_meta.as_ref().is_some_and(is_symlink_metadata);
        let meta = fs::metadata(&entry_path).ok();
        let is_directory = meta
            .as_ref()
            .map(fs::Metadata::is_dir)
            .unwrap_or_else(|| matches!(entry.file_type(), Ok(ft) if ft.is_dir()));

        let size = if is_directory {
            None
        } else {
            meta.as_ref().map(fs::Metadata::len)
        };
        let extension = if is_directory {
            None
        } else {
            entry_path
                .extension()
                .and_then(|ext| ext.to_str())
                .map(str::to_string)
        };
        let last_modified = meta.as_ref().and_then(metadata_unix_secs);

        *visited_nodes += 1;

        let children = if is_directory && !is_symlink && depth < max_depth {
            build_tree_children_sync(&entry_path, depth + 1, max_depth, visited_nodes).ok()
        } else {
            None
        };

        nodes.push(FileTreeNodeDto {
            path: strip_windows_verbatim_prefix(entry_path),
            name,
            is_directory,
            size,
            extension,
            last_modified,
            children,
        });
    }

    sort_tree_nodes(&mut nodes);
    Ok(nodes)
}

fn build_file_tree_sync(
    root_path: &Path,
    max_depth: usize,
) -> Result<Vec<FileTreeNodeDto>, String> {
    if !root_path.exists() {
        return Err(format!(
            "Directory does not exist: '{}'",
            root_path.display()
        ));
    }
    if !root_path.is_dir() {
        return Err(format!(
            "Path is not a directory: '{}'",
            root_path.display()
        ));
    }

    let root_meta = fs::metadata(root_path).ok();
    let display_path = strip_windows_verbatim_prefix(root_path.to_path_buf());
    let root_name = root_path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or(&display_path)
        .to_string();

    let mut visited_nodes = 0usize;
    let children = if max_depth == 0 {
        Vec::new()
    } else {
        build_tree_children_sync(root_path, 1, max_depth, &mut visited_nodes)?
    };

    Ok(vec![FileTreeNodeDto {
        path: display_path,
        name: root_name,
        is_directory: true,
        size: None,
        extension: None,
        last_modified: root_meta.as_ref().and_then(metadata_unix_secs),
        children: Some(children),
    }])
}

fn ensure_not_copying_into_self(src_path: &Path, dst_path: &Path) -> Result<(), String> {
    let canonical_source = fs::canonicalize(src_path).map_err(|err| {
        format!(
            "Failed to resolve source directory '{}': {err}",
            src_path.display()
        )
    })?;
    let dst_parent = dst_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let canonical_parent = fs::canonicalize(dst_parent).map_err(|err| {
        format!(
            "Failed to resolve destination directory '{}': {err}",
            dst_parent.display()
        )
    })?;
    let resolved_dst = if dst_path.exists() {
        fs::canonicalize(dst_path).map_err(|err| {
            format!(
                "Failed to resolve destination '{}': {err}",
                dst_path.display()
            )
        })?
    } else {
        canonical_parent.join(
            dst_path
                .file_name()
                .ok_or_else(|| "Destination path has no file name".to_string())?,
        )
    };

    if resolved_dst == canonical_source || resolved_dst.starts_with(&canonical_source) {
        return Err("Cannot copy a directory into itself".to_string());
    }
    Ok(())
}

fn copy_directory_recursive(source: &Path, target: &Path) -> Result<(), String> {
    fs::create_dir_all(target)
        .map_err(|err| format!("Failed to create directory '{}': {err}", target.display()))?;

    let entries = fs::read_dir(source)
        .map_err(|err| format!("Failed to read directory '{}': {err}", source.display()))?;
    for entry in entries {
        let entry =
            entry.map_err(|err| format!("Failed to read directory entry: {err}"))?;
        let src_entry = entry.path();
        let dst_entry = target.join(entry.file_name());
        let meta = fs::symlink_metadata(&src_entry).map_err(|err| {
            format!("Failed to inspect '{}': {err}", src_entry.display())
        })?;
        if meta.is_dir() {
            copy_directory_recursive(&src_entry, &dst_entry)?;
        } else {
            fs::copy(&src_entry, &dst_entry).map_err(|err| {
                format!(
                    "Failed to copy '{}' to '{}': {err}",
                    src_entry.display(),
                    dst_entry.display()
                )
            })?;
        }
    }
    Ok(())
}

fn copy_path_sync(src_path: &Path, dst_path: &Path) -> Result<(), String> {
    let src_meta = fs::metadata(src_path)
        .map_err(|err| format!("Failed to inspect source '{}': {err}", src_path.display()))?;
    ensure_parent_dir(dst_path)?;

    if src_meta.is_dir() {
        ensure_not_copying_into_self(src_path, dst_path)?;
        copy_directory_recursive(src_path, dst_path)?;
    } else {
        fs::copy(src_path, dst_path).map_err(|err| {
            format!(
                "Failed to copy '{}' to '{}': {err}",
                src_path.display(),
                dst_path.display()
            )
        })?;
    }
    Ok(())
}

fn generate_unique_path(path: &Path) -> PathBuf {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let extension = path.extension().and_then(|s| s.to_str());

    let mut counter = 1usize;
    loop {
        let candidate_name = match extension {
            Some(ext) => format!("{stem} ({counter}).{ext}"),
            None => format!("{stem} ({counter})"),
        };
        let candidate = parent.join(candidate_name);
        if !candidate.exists() {
            return candidate;
        }
        counter += 1;
    }
}

fn paste_files_sync(
    source_paths: Vec<PathBuf>,
    target_dir: &Path,
    is_cut: bool,
) -> Result<PasteFilesResponseDto, String> {
    if !target_dir.exists() {
        return Err(format!(
            "Target directory does not exist: '{}'",
            target_dir.display()
        ));
    }
    if !target_dir.is_dir() {
        return Err(format!(
            "Target path is not a directory: '{}'",
            target_dir.display()
        ));
    }

    let mut success_count = 0usize;
    let mut directory_count = 0usize;
    let mut failed_files = Vec::new();

    for source in source_paths {
        let source_display = strip_windows_verbatim_prefix(source.clone());
        if !source.exists() {
            failed_files.push(PasteFailedFileDto {
                path: source_display,
                error: "Source file does not exist".to_string(),
            });
            continue;
        }
        let Some(file_name) = source.file_name() else {
            failed_files.push(PasteFailedFileDto {
                path: source_display,
                error: "Failed to determine file name".to_string(),
            });
            continue;
        };

        let raw_target = target_dir.join(file_name);
        let final_target = if raw_target.exists() {
            generate_unique_path(&raw_target)
        } else {
            raw_target
        };

        let is_dir = source.is_dir();
        let op_result = if is_dir {
            ensure_not_copying_into_self(&source, &final_target)
                .and_then(|()| copy_directory_recursive(&source, &final_target))
        } else {
            fs::copy(&source, &final_target)
                .map(|_| ())
                .map_err(|err| err.to_string())
        };

        match op_result {
            Ok(()) => {
                success_count += 1;
                if is_dir {
                    directory_count += 1;
                }
                if is_cut {
                    let _ = if is_dir {
                        fs::remove_dir_all(&source)
                    } else {
                        fs::remove_file(&source)
                    };
                }
            }
            Err(err) => {
                failed_files.push(PasteFailedFileDto {
                    path: source_display,
                    error: err,
                });
            }
        }
    }

    Ok(PasteFilesResponseDto {
        success_count,
        directory_count,
        failed_files,
    })
}

// ---------------------------------------------------------------------------
// Pattern matching & preview generation (zero external regex dependency)
// ---------------------------------------------------------------------------

fn is_word_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_'
}

fn has_word_boundaries(text: &str, start: usize, end: usize) -> bool {
    let left_ok = !text[..start].chars().next_back().is_some_and(is_word_char);
    let right_ok = !text[end..].chars().next().is_some_and(is_word_char);
    left_ok && right_ok
}

enum SearchMatcher {
    Literal {
        pattern: String,
        lower_chars: Vec<char>,
        ascii_lower: Option<String>,
        case_sensitive: bool,
        whole_word: bool,
    },
    Regex {
        branches: Vec<RegexBranch>,
        case_sensitive: bool,
        whole_word: bool,
    },
}

struct RegexBranch {
    anchor_start: bool,
    anchor_end: bool,
    tokens: Vec<RegexToken>,
}

struct RegexToken {
    atom: RegexAtom,
    quantifier: RegexQuantifier,
}

#[derive(Clone, Copy)]
enum RegexQuantifier {
    Once,
    ZeroOrMore,
    OneOrMore,
    Optional,
}

enum RegexAtom {
    Any,
    Literal(char),
    Digit,
    Word,
    Whitespace,
    WordBoundary,
    CharClass {
        negated: bool,
        chars: Vec<char>,
        ranges: Vec<(char, char)>,
    },
}

impl RegexAtom {
    fn matches_char(&self, ch: char, case_sensitive: bool) -> bool {
        match self {
            Self::Any => ch != '\n' && ch != '\r',
            Self::Literal(expected) => chars_match(ch, *expected, case_sensitive),
            Self::Digit => ch.is_ascii_digit(),
            Self::Word => is_word_char(ch),
            Self::Whitespace => ch.is_whitespace(),
            Self::WordBoundary => false,
            Self::CharClass {
                negated,
                chars,
                ranges,
            } => {
                let matched = chars.iter().any(|c| chars_match(ch, *c, case_sensitive))
                    || ranges.iter().any(|(lo, hi)| {
                        if case_sensitive {
                            ch >= *lo && ch <= *hi
                        } else {
                            let c = ch.to_ascii_lowercase();
                            c >= lo.to_ascii_lowercase() && c <= hi.to_ascii_lowercase()
                        }
                    });
                if *negated { !matched } else { matched }
            }
        }
    }
}

fn chars_match(a: char, b: char, case_sensitive: bool) -> bool {
    if case_sensitive {
        a == b
    } else if a.is_ascii() && b.is_ascii() {
        a.eq_ignore_ascii_case(&b)
    } else {
        a.to_lowercase().eq(b.to_lowercase())
    }
}

fn split_regex_branches(pattern: &str) -> Vec<String> {
    let mut branches = Vec::new();
    let mut current = String::new();
    let mut escaped = false;
    let mut in_class = false;

    for ch in pattern.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        match ch {
            '\\' => {
                current.push(ch);
                escaped = true;
            }
            '[' => {
                in_class = true;
                current.push(ch);
            }
            ']' if in_class => {
                in_class = false;
                current.push(ch);
            }
            '|' if !in_class => {
                branches.push(std::mem::take(&mut current));
            }
            _ => current.push(ch),
        }
    }
    branches.push(current);
    branches
}

fn parse_regex_branch(raw: &str) -> Result<RegexBranch, String> {
    let chars: Vec<char> = raw.chars().collect();
    let mut idx = 0usize;
    let mut anchor_start = false;
    let mut anchor_end = false;

    if chars.first() == Some(&'^') {
        anchor_start = true;
        idx += 1;
    }

    let mut end_limit = chars.len();
    if end_limit > idx && chars[end_limit - 1] == '$' {
        // Count trailing backslashes before `$` to see if it is escaped.
        let mut bs = 0usize;
        let mut check = end_limit - 1;
        while check > idx && chars[check - 1] == '\\' {
            bs += 1;
            check -= 1;
        }
        if bs % 2 == 0 {
            anchor_end = true;
            end_limit -= 1;
        }
    }

    let mut tokens = Vec::new();
    while idx < end_limit {
        let ch = chars[idx];
        let atom = match ch {
            '.' => {
                idx += 1;
                RegexAtom::Any
            }
            '\\' => {
                idx += 1;
                if idx >= end_limit {
                    return Err("Trailing backslash in regex pattern".to_string());
                }
                let esc = chars[idx];
                idx += 1;
                match esc {
                    'd' => RegexAtom::Digit,
                    'w' => RegexAtom::Word,
                    's' => RegexAtom::Whitespace,
                    'b' => RegexAtom::WordBoundary,
                    'n' => RegexAtom::Literal('\n'),
                    'r' => RegexAtom::Literal('\r'),
                    't' => RegexAtom::Literal('\t'),
                    other => RegexAtom::Literal(other),
                }
            }
            '[' => {
                idx += 1;
                let mut negated = false;
                if idx < end_limit && chars[idx] == '^' {
                    negated = true;
                    idx += 1;
                }
                let mut class_chars = Vec::new();
                let mut ranges = Vec::new();
                let mut closed = false;
                while idx < end_limit {
                    if chars[idx] == ']' && (!class_chars.is_empty() || !ranges.is_empty()) {
                        idx += 1;
                        closed = true;
                        break;
                    }
                    let c = if chars[idx] == '\\' && idx + 1 < end_limit {
                        idx += 1;
                        let escaped_c = chars[idx];
                        idx += 1;
                        escaped_c
                    } else {
                        let normal_c = chars[idx];
                        idx += 1;
                        normal_c
                    };
                    if idx + 1 < end_limit && chars[idx] == '-' && chars[idx + 1] != ']' {
                        idx += 1; // consume '-'
                        let hi = if chars[idx] == '\\' && idx + 1 < end_limit {
                            idx += 1;
                            let escaped_hi = chars[idx];
                            idx += 1;
                            escaped_hi
                        } else {
                            let normal_hi = chars[idx];
                            idx += 1;
                            normal_hi
                        };
                        ranges.push((c, hi));
                    } else {
                        class_chars.push(c);
                    }
                }
                if !closed {
                    return Err("Unclosed character class '[' in regex pattern".to_string());
                }
                RegexAtom::CharClass {
                    negated,
                    chars: class_chars,
                    ranges,
                }
            }
            '*' | '+' | '?' => {
                return Err(format!("Dangling quantifier '{ch}' in regex pattern"));
            }
            other => {
                idx += 1;
                RegexAtom::Literal(other)
            }
        };

        let quantifier = if idx < end_limit && !matches!(atom, RegexAtom::WordBoundary) {
            match chars[idx] {
                '*' => {
                    idx += 1;
                    RegexQuantifier::ZeroOrMore
                }
                '+' => {
                    idx += 1;
                    RegexQuantifier::OneOrMore
                }
                '?' => {
                    idx += 1;
                    RegexQuantifier::Optional
                }
                _ => RegexQuantifier::Once,
            }
        } else {
            RegexQuantifier::Once
        };

        tokens.push(RegexToken { atom, quantifier });
    }

    Ok(RegexBranch {
        anchor_start,
        anchor_end,
        tokens,
    })
}

fn is_word_boundary_at(chars: &[char], pos: usize) -> bool {
    let left_is_word = pos > 0 && is_word_char(chars[pos - 1]);
    let right_is_word = pos < chars.len() && is_word_char(chars[pos]);
    left_is_word != right_is_word
}

impl RegexBranch {
    fn match_tokens(
        &self,
        t_idx: usize,
        chars: &[char],
        c_idx: usize,
        case_sensitive: bool,
        steps: &mut usize,
    ) -> Option<usize> {
        if *steps >= MAX_REGEX_STEPS {
            return None;
        }
        *steps += 1;

        if t_idx == self.tokens.len() {
            if !self.anchor_end || c_idx == chars.len() {
                return Some(c_idx);
            }
            return None;
        }

        let token = &self.tokens[t_idx];
        if matches!(token.atom, RegexAtom::WordBoundary) {
            if is_word_boundary_at(chars, c_idx) {
                return self.match_tokens(t_idx + 1, chars, c_idx, case_sensitive, steps);
            }
            return None;
        }

        match token.quantifier {
            RegexQuantifier::Once => {
                if c_idx < chars.len() && token.atom.matches_char(chars[c_idx], case_sensitive) {
                    self.match_tokens(t_idx + 1, chars, c_idx + 1, case_sensitive, steps)
                } else {
                    None
                }
            }
            RegexQuantifier::Optional => {
                if c_idx < chars.len() && token.atom.matches_char(chars[c_idx], case_sensitive) {
                    if let Some(end) =
                        self.match_tokens(t_idx + 1, chars, c_idx + 1, case_sensitive, steps)
                    {
                        return Some(end);
                    }
                }
                self.match_tokens(t_idx + 1, chars, c_idx, case_sensitive, steps)
            }
            RegexQuantifier::ZeroOrMore | RegexQuantifier::OneOrMore => {
                let min_count = usize::from(matches!(token.quantifier, RegexQuantifier::OneOrMore));
                let mut max_end = c_idx;
                while max_end < chars.len()
                    && token.atom.matches_char(chars[max_end], case_sensitive)
                {
                    max_end += 1;
                }
                if max_end - c_idx < min_count {
                    return None;
                }
                for try_pos in (c_idx + min_count..=max_end).rev() {
                    if let Some(end) =
                        self.match_tokens(t_idx + 1, chars, try_pos, case_sensitive, steps)
                    {
                        return Some(end);
                    }
                    if *steps >= MAX_REGEX_STEPS {
                        return None;
                    }
                }
                None
            }
        }
    }
}

impl SearchMatcher {
    fn compile(
        pattern: &str,
        case_sensitive: bool,
        use_regex: bool,
        whole_word: bool,
    ) -> Result<Self, String> {
        if use_regex {
            let raw_branches = split_regex_branches(pattern);
            let mut branches = Vec::with_capacity(raw_branches.len());
            for raw in raw_branches {
                branches.push(parse_regex_branch(&raw)?);
            }
            Ok(Self::Regex {
                branches,
                case_sensitive,
                whole_word,
            })
        } else {
            let ascii_lower = if !case_sensitive && pattern.is_ascii() {
                Some(pattern.to_ascii_lowercase())
            } else {
                None
            };
            let lower_chars = if !case_sensitive {
                pattern.chars().flat_map(char::to_lowercase).collect()
            } else {
                Vec::new()
            };
            Ok(Self::Literal {
                pattern: pattern.to_string(),
                lower_chars,
                ascii_lower,
                case_sensitive,
                whole_word,
            })
        }
    }

    /// Returns `(byte_start, byte_end)` of the first match in `haystack`.
    fn find(&self, haystack: &str) -> Option<(usize, usize)> {
        match self {
            Self::Literal {
                pattern,
                lower_chars,
                ascii_lower,
                case_sensitive,
                whole_word,
            } => {
                if pattern.is_empty() {
                    return None;
                }
                if *case_sensitive {
                    let mut offset = 0usize;
                    while let Some(pos) = haystack[offset..].find(pattern.as_str()) {
                        let start = offset + pos;
                        let end = start + pattern.len();
                        if !*whole_word || has_word_boundaries(haystack, start, end) {
                            return Some((start, end));
                        }
                        let step = haystack[start..].chars().next().map_or(1, char::len_utf8);
                        offset = start + step;
                    }
                    return None;
                }

                // Fast path: both haystack and pattern are ASCII -> byte offsets stay 1-to-1.
                if let Some(needle) = ascii_lower.as_deref() {
                    if haystack.is_ascii() {
                        let lower_haystack = haystack.to_ascii_lowercase();
                        let mut offset = 0usize;
                        while let Some(pos) = lower_haystack[offset..].find(needle) {
                            let start = offset + pos;
                            let end = start + needle.len();
                            if !*whole_word || has_word_boundaries(haystack, start, end) {
                                return Some((start, end));
                            }
                            offset = start + 1;
                        }
                        return None;
                    }
                }

                // General Unicode case-insensitive match preserving exact original byte slices.
                let hay_indices: Vec<(usize, char)> = haystack.char_indices().collect();
                if lower_chars.is_empty() {
                    return None;
                }
                for start_char_idx in 0..hay_indices.len() {
                    let mut matched_len = 0usize;
                    let mut hay_cursor = start_char_idx;
                    let mut ok = true;

                    while matched_len < lower_chars.len() {
                        if hay_cursor >= hay_indices.len() {
                            ok = false;
                            break;
                        }
                        let (_, ch) = hay_indices[hay_cursor];
                        for lc in ch.to_lowercase() {
                            if matched_len >= lower_chars.len() || lower_chars[matched_len] != lc {
                                ok = false;
                                break;
                            }
                            matched_len += 1;
                        }
                        if !ok {
                            break;
                        }
                        hay_cursor += 1;
                    }

                    if ok && matched_len == lower_chars.len() {
                        let byte_start = hay_indices[start_char_idx].0;
                        let byte_end = if hay_cursor < hay_indices.len() {
                            hay_indices[hay_cursor].0
                        } else {
                            haystack.len()
                        };
                        if !*whole_word || has_word_boundaries(haystack, byte_start, byte_end) {
                            return Some((byte_start, byte_end));
                        }
                    }
                }
                None
            }
            Self::Regex {
                branches,
                case_sensitive,
                whole_word,
            } => {
                let char_positions: Vec<(usize, char)> = haystack.char_indices().collect();
                let chars: Vec<char> = char_positions.iter().map(|(_, c)| *c).collect();
                let mut steps = 0usize;

                for branch in branches {
                    let max_start = if branch.anchor_start { 0 } else { chars.len() };
                    for start_idx in 0..=max_start {
                        if let Some(end_idx) =
                            branch.match_tokens(0, &chars, start_idx, *case_sensitive, &mut steps)
                        {
                            let byte_start = char_positions
                                .get(start_idx)
                                .map_or(haystack.len(), |(b, _)| *b);
                            let byte_end = char_positions
                                .get(end_idx)
                                .map_or(haystack.len(), |(b, _)| *b);
                            if !*whole_word || has_word_boundaries(haystack, byte_start, byte_end) {
                                return Some((byte_start, byte_end));
                            }
                        }
                        if steps >= MAX_REGEX_STEPS {
                            break;
                        }
                    }
                }
                None
            }
        }
    }
}

fn take_first_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut end_index = text.len();
    for (count, (byte_index, _)) in text.char_indices().enumerate() {
        if count == max_chars {
            end_index = byte_index;
            break;
        }
    }
    text[..end_index].to_string()
}

fn left_truncate_with_ellipsis(text: &str, max_chars: usize) -> String {
    let total_chars = text.chars().count();
    if total_chars <= max_chars {
        return text.to_string();
    }
    if max_chars <= 3 {
        return ".".repeat(max_chars);
    }
    let keep = max_chars - 3;
    let skip = total_chars - keep;
    let start_byte = text
        .char_indices()
        .nth(skip)
        .map_or(text.len(), |(idx, _)| idx);
    format!("...{}", &text[start_byte..])
}

fn build_line_preview(line: &str, start: usize, end: usize) -> (String, String, String) {
    let before = left_truncate_with_ellipsis(&line[..start], MAX_PREVIEW_BEFORE_CHARS);
    let mut remaining = MAX_PREVIEW_CHARS.saturating_sub(before.chars().count());
    let matched_slice = &line[start..end];
    let mut inside = take_first_chars(matched_slice, remaining);
    remaining = remaining.saturating_sub(inside.chars().count());
    let after = take_first_chars(&line[end..], remaining);
    if inside.is_empty() && !matched_slice.is_empty() {
        inside = take_first_chars(matched_slice, MAX_PREVIEW_CHARS);
    }
    (before, inside, after)
}

fn is_skipped_search_dir(name: &str) -> bool {
    SEARCH_SKIPPED_DIRS.contains(&name)
}

fn is_binary_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            let lower = ext.to_ascii_lowercase();
            BINARY_EXTENSIONS.contains(&lower.as_str())
        })
}

fn read_searchable_text_file(path: &Path) -> Option<String> {
    if is_binary_extension(path) {
        return None;
    }
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_CONTENT_SEARCH_FILE_BYTES
    {
        return None;
    }

    let mut file = File::open(path).ok()?;
    let probe_len = (metadata.len() as usize).min(BINARY_PROBE_BYTES);
    let mut buf = vec![0u8; probe_len];
    let n = file.read(&mut buf).ok()?;
    buf.truncate(n);
    if buf.contains(&0) {
        return None;
    }

    if (n as u64) < metadata.len() {
        let remaining_cap = MAX_CONTENT_SEARCH_FILE_BYTES.saturating_sub(n as u64);
        let mut rest = Vec::with_capacity((metadata.len() as usize).saturating_sub(n));
        file.take(remaining_cap + 1).read_to_end(&mut rest).ok()?;
        if (rest.len() as u64) > remaining_cap || rest.contains(&0) {
            return None;
        }
        buf.extend_from_slice(&rest);
    }

    String::from_utf8(buf).ok()
}

fn validate_search_root(root: &Path) -> Result<(), String> {
    if !root.exists() {
        return Err(format!(
            "Search root does not exist: '{}'",
            root.display()
        ));
    }
    if !root.is_dir() {
        return Err(format!(
            "Search root is not a directory: '{}'",
            root.display()
        ));
    }
    Ok(())
}

fn sorted_dir_entries(dir: &Path) -> Vec<(String, PathBuf)> {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut items: Vec<(String, PathBuf)> = read_dir
        .filter_map(Result::ok)
        .map(|entry| {
            (
                entry.file_name().to_string_lossy().into_owned(),
                entry.path(),
            )
        })
        .collect();
    items.sort_by(|a, b| {
        a.0.to_ascii_lowercase()
            .cmp(&b.0.to_ascii_lowercase())
            .then_with(|| a.0.cmp(&b.0))
    });
    items
}

fn search_filenames_sync(root: &Path, options: &SearchOptions) -> Result<SearchOutcome, String> {
    validate_search_root(root)?;
    if options.pattern.is_empty() {
        return Ok(SearchOutcome {
            results: Vec::new(),
            truncated: false,
        });
    }

    let matcher = SearchMatcher::compile(
        &options.pattern,
        options.case_sensitive,
        options.use_regex,
        options.whole_word,
    )?;

    let mut results = Vec::new();
    let mut truncated = false;
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        if is_cancelled(&options.cancel_flag) {
            break;
        }
        let entries = sorted_dir_entries(&dir);
        let mut subdirs = Vec::new();

        for (name, entry_path) in entries {
            if is_cancelled(&options.cancel_flag) {
                break;
            }
            let Ok(link_meta) = fs::symlink_metadata(&entry_path) else {
                continue;
            };
            let is_symlink = is_symlink_metadata(&link_meta);
            let is_dir = if is_symlink {
                matches!(fs::metadata(&entry_path), Ok(m) if m.is_dir())
            } else {
                link_meta.is_dir()
            };

            if is_dir && is_skipped_search_dir(&name) {
                continue;
            }

            let should_check = !is_dir || options.include_directories;
            if should_check {
                let matched = if !options.use_regex && options.pattern.contains('/') {
                    let rel = entry_path
                        .strip_prefix(root)
                        .ok()
                        .map(|p| p.to_string_lossy().replace('\\', "/"))
                        .unwrap_or_else(|| name.clone());
                    matcher.find(&rel).is_some()
                } else {
                    matcher.find(&name).is_some()
                };
                if matched {
                    if results.len() >= options.limit {
                        truncated = true;
                        break;
                    }
                    results.push(FileSearchResultDto {
                        path: strip_windows_verbatim_prefix(entry_path.clone()),
                        name: name.clone(),
                        is_directory: is_dir,
                        match_type: "fileName",
                        line_number: None,
                        matched_content: None,
                        preview_before: None,
                        preview_inside: None,
                        preview_after: None,
                    });
                }
            }

            if is_dir && !is_symlink {
                subdirs.push(entry_path);
            }
        }

        if truncated {
            break;
        }
        // Push in reverse so pop() visits subdirectories in alphabetical order.
        for subdir in subdirs.into_iter().rev() {
            stack.push(subdir);
        }
    }

    Ok(SearchOutcome { results, truncated })
}

fn search_file_contents_sync(root: &Path, options: &SearchOptions) -> Result<SearchOutcome, String> {
    validate_search_root(root)?;
    if options.pattern.is_empty() {
        return Ok(SearchOutcome {
            results: Vec::new(),
            truncated: false,
        });
    }

    let matcher = SearchMatcher::compile(
        &options.pattern,
        options.case_sensitive,
        options.use_regex,
        options.whole_word,
    )?;

    let mut results = Vec::new();
    let mut truncated = false;
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        if is_cancelled(&options.cancel_flag) || truncated {
            break;
        }
        let entries = sorted_dir_entries(&dir);
        let mut subdirs = Vec::new();

        for (name, entry_path) in entries {
            if is_cancelled(&options.cancel_flag) || truncated {
                break;
            }
            let Ok(link_meta) = fs::symlink_metadata(&entry_path) else {
                continue;
            };
            let is_symlink = is_symlink_metadata(&link_meta);
            let is_dir = if is_symlink {
                matches!(fs::metadata(&entry_path), Ok(m) if m.is_dir())
            } else {
                link_meta.is_dir()
            };

            if is_dir {
                if !is_skipped_search_dir(&name) && !is_symlink {
                    subdirs.push(entry_path);
                }
                continue;
            }

            let Some(text) = read_searchable_text_file(&entry_path) else {
                continue;
            };

            let display_path = strip_windows_verbatim_prefix(entry_path);
            for (line_idx, raw_line) in text.lines().enumerate() {
                if is_cancelled(&options.cancel_flag) {
                    break;
                }
                let line = raw_line.trim_end_matches('\r');
                if let Some((start, end)) = matcher.find(line) {
                    if results.len() >= options.limit {
                        truncated = true;
                        break;
                    }
                    let (before, inside, after) = build_line_preview(line, start, end);
                    results.push(FileSearchResultDto {
                        path: display_path.clone(),
                        name: name.clone(),
                        is_directory: false,
                        match_type: "content",
                        line_number: Some(line_idx + 1),
                        matched_content: Some(take_first_chars(line, MAX_MATCHED_LINE_CHARS)),
                        preview_before: Some(before),
                        preview_inside: Some(inside),
                        preview_after: Some(after),
                    });
                }
            }
        }

        if truncated {
            break;
        }
        for subdir in subdirs.into_iter().rev() {
            stack.push(subdir);
        }
    }

    Ok(SearchOutcome { results, truncated })
}

// ---------------------------------------------------------------------------
// Command registration
// ---------------------------------------------------------------------------

/// Registers local filesystem mutation, metadata, tree, and search JSON-RPC
/// commands on `router`:
/// - Mutation: `write_file_content`, `create_file`, `create_directory`,
///   `delete_file`, `delete_directory`, `rename_file`, `copy_file`,
///   `export_local_file_to_path`, `paste_files`
/// - Metadata & Tree: `get_file_metadata`, `check_file_exists`,
///   `get_file_tree`, `explorer_get_file_tree`
/// - Search: `search_files`, `search_filenames`, `search_files_by_name`,
///   `search_file_contents`, `search_files_content`, `cancel_search`
pub fn register_filesystem_commands(router: &mut DaemonRouter) {
    register_filesystem_commands_with_infra_ext(router, None);
}

pub fn register_filesystem_commands_with_infra_ext(
    router: &mut DaemonRouter,
    infra_ext_store: Option<Arc<crate::infra_ext::InfraExtStore>>,
) {
    let active_searches: ActiveSearches = Arc::new(Mutex::new(HashMap::new()));

    // --- File write & mutation ---

    router.register("write_file_content", |params, _events| async move {
        let req = unwrap_request(&params);
        let (_raw, resolved) =
            resolve_request_path(req, &["filePath", "file_path", "path"], "filePath")?;
        let content = get_str(req, &["content"])
            .ok_or_else(|| "Missing 'content' parameter".to_string())?
            .to_string();

        tokio::task::spawn_blocking(move || atomic_write_bytes(&resolved, content.as_bytes()))
            .await
            .map_err(|err| format!("Write file task failed: {err}"))??;
        Ok(Value::Null)
    });

    router.register("create_file", |params, _events| async move {
        let req = unwrap_request(&params);
        let (_raw, resolved) =
            resolve_request_path(req, &["path", "filePath", "file_path"], "path")?;
        let content = get_str(req, &["content"]).unwrap_or("").to_string();
        let overwrite = get_bool(req, &["overwrite"], false);

        tokio::task::spawn_blocking(move || {
            if resolved.is_dir() {
                return Err(format!(
                    "Path already exists and is a directory: '{}'",
                    resolved.display()
                ));
            }
            if overwrite {
                return atomic_write_bytes(&resolved, content.as_bytes());
            }
            if resolved.exists() {
                return Err(format!("File already exists: '{}'", resolved.display()));
            }
            ensure_parent_dir(&resolved)?;
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&resolved)
                .map_err(|err| format!("Failed to create file '{}': {err}", resolved.display()))?;
            if !content.is_empty() {
                file.write_all(content.as_bytes()).map_err(|err| {
                    format!("Failed to write initial content to '{}': {err}", resolved.display())
                })?;
            }
            file.sync_all()
                .map_err(|err| format!("Failed to sync file '{}': {err}", resolved.display()))?;
            Ok(())
        })
        .await
        .map_err(|err| format!("Create file task failed: {err}"))??;
        Ok(Value::Null)
    });

    router.register("create_directory", |params, _events| async move {
        let req = unwrap_request(&params);
        let (_raw, resolved) = resolve_request_path(req, &["path", "dirPath", "dir_path"], "path")?;

        tokio::task::spawn_blocking(move || {
            if resolved.exists() && !resolved.is_dir() {
                return Err(format!(
                    "Path already exists and is not a directory: '{}'",
                    resolved.display()
                ));
            }
            fs::create_dir_all(&resolved).map_err(|err| {
                format!("Failed to create directory '{}': {err}", resolved.display())
            })
        })
        .await
        .map_err(|err| format!("Create directory task failed: {err}"))??;
        Ok(Value::Null)
    });

    router.register("delete_file", |params, _events| async move {
        let req = unwrap_request(&params);
        let (_raw, resolved) =
            resolve_request_path(req, &["path", "filePath", "file_path"], "path")?;

        tokio::task::spawn_blocking(move || {
            let meta = fs::symlink_metadata(&resolved).map_err(|err| {
                if err.kind() == std::io::ErrorKind::NotFound {
                    format!("File does not exist: '{}'", resolved.display())
                } else {
                    format!("Failed to inspect file '{}': {err}", resolved.display())
                }
            })?;
            if meta.is_dir() {
                return Err(format!(
                    "Path is a directory; use delete_directory: '{}'",
                    resolved.display()
                ));
            }
            fs::remove_file(&resolved)
                .map_err(|err| format!("Failed to delete file '{}': {err}", resolved.display()))
        })
        .await
        .map_err(|err| format!("Delete file task failed: {err}"))??;
        Ok(Value::Null)
    });

    router.register("delete_directory", |params, _events| async move {
        let req = unwrap_request(&params);
        let (_raw, resolved) = resolve_request_path(req, &["path", "dirPath", "dir_path"], "path")?;
        let recursive = get_bool(req, &["recursive"], false);

        tokio::task::spawn_blocking(move || {
            if !resolved.exists() {
                return Err(format!(
                    "Directory does not exist: '{}'",
                    resolved.display()
                ));
            }
            if !resolved.is_dir() {
                return Err(format!(
                    "Path is not a directory: '{}'",
                    resolved.display()
                ));
            }
            if recursive {
                fs::remove_dir_all(&resolved)
            } else {
                fs::remove_dir(&resolved)
            }
            .map_err(|err| format!("Failed to delete directory '{}': {err}", resolved.display()))
        })
        .await
        .map_err(|err| format!("Delete directory task failed: {err}"))??;
        Ok(Value::Null)
    });

    router.register("rename_file", |params, _events| async move {
        let req = unwrap_request(&params);
        let (_old_raw, old_path) = resolve_request_path(
            req,
            &["oldPath", "old_path", "from", "sourcePath", "source_path"],
            "oldPath",
        )?;
        let (_new_raw, new_path) = resolve_request_path(
            req,
            &[
                "newPath",
                "new_path",
                "to",
                "destinationPath",
                "destination_path",
            ],
            "newPath",
        )?;

        tokio::task::spawn_blocking(move || {
            if fs::symlink_metadata(&old_path).is_err() {
                return Err(format!(
                    "Source path does not exist: '{}'",
                    old_path.display()
                ));
            }
            ensure_parent_dir(&new_path)?;
            fs::rename(&old_path, &new_path).map_err(|err| {
                format!(
                    "Failed to rename '{}' to '{}': {err}",
                    old_path.display(),
                    new_path.display()
                )
            })
        })
        .await
        .map_err(|err| format!("Rename file task failed: {err}"))??;
        Ok(Value::Null)
    });

    for cmd in ["copy_file", "export_local_file_to_path"] {
        router.register(cmd, |params, _events| async move {
            let req = unwrap_request(&params);
            let (_src_raw, src_path) = resolve_request_path(
                req,
                &["sourcePath", "source_path", "from", "src"],
                "sourcePath",
            )?;
            let (_dst_raw, dst_path) = resolve_request_path(
                req,
                &[
                    "destinationPath",
                    "destination_path",
                    "destPath",
                    "dest_path",
                    "targetPath",
                    "target_path",
                    "to",
                    "dst",
                ],
                "destinationPath",
            )?;

            tokio::task::spawn_blocking(move || copy_path_sync(&src_path, &dst_path))
                .await
                .map_err(|err| format!("Copy file task failed: {err}"))??;
            Ok(Value::Null)
        });
    }

    router.register("paste_files", |params, _events| async move {
        let req = unwrap_request(&params);
        let workspace_id = get_non_empty_str(req, &["workspaceId", "workspace_id"]);
        let workspace_path = get_non_empty_str(req, &["workspacePath", "workspace_path"]);
        let raw_sources = req
            .get("sourcePaths")
            .or_else(|| req.get("source_paths"))
            .and_then(Value::as_array)
            .ok_or_else(|| "Missing 'sourcePaths' array parameter".to_string())?;
        let mut source_paths = Vec::with_capacity(raw_sources.len());
        for item in raw_sources {
            let s = item
                .as_str()
                .ok_or_else(|| "All entries in 'sourcePaths' must be strings".to_string())?;
            source_paths.push(resolve_operand_path(s, workspace_id, workspace_path)?);
        }
        let (_raw_target, target_dir) = resolve_request_path(
            req,
            &["targetDirectory", "target_directory"],
            "targetDirectory",
        )?;
        let is_cut = get_bool(req, &["isCut", "is_cut"], false);

        let response =
            tokio::task::spawn_blocking(move || paste_files_sync(source_paths, &target_dir, is_cut))
                .await
                .map_err(|err| format!("Paste files task failed: {err}"))??;
        serde_json::to_value(response)
            .map_err(|err| format!("Failed to serialize paste response: {err}"))
    });

    // --- File metadata, existence & tree ---

    router.register("get_file_metadata", |params, _events| async move {
        let req = unwrap_request(&params);
        let (raw_path, resolved) =
            resolve_request_path(req, &["path", "filePath", "file_path"], "path")?;

        let metadata =
            tokio::task::spawn_blocking(move || stat_file_metadata_sync(&raw_path, &resolved))
                .await
                .map_err(|err| format!("File metadata task failed: {err}"))??;
        serde_json::to_value(metadata)
            .map_err(|err| format!("Failed to serialize file metadata: {err}"))
    });

    router.register("check_file_exists", |params, _events| async move {
        let req = unwrap_request(&params);
        let (_raw, resolved) =
            resolve_request_path(req, &["path", "filePath", "file_path"], "path")?;

        let exists = tokio::task::spawn_blocking(move || resolved.exists())
            .await
            .map_err(|err| format!("Check file exists task failed: {err}"))?;
        Ok(Value::Bool(exists))
    });

    for cmd in ["get_file_tree", "explorer_get_file_tree"] {
        router.register(cmd, |params, _events| async move {
            let req = unwrap_request(&params);
            let root = match resolve_request_path(req, &["path"], "path") {
                Ok((_raw, resolved)) => resolved,
                Err(_) => resolve_search_root(req)?,
            };
            let max_depth = get_usize(req, &["maxDepth", "max_depth"])
                .unwrap_or(DEFAULT_TREE_MAX_DEPTH)
                .min(HARD_MAX_TREE_DEPTH);

            let tree =
                tokio::task::spawn_blocking(move || build_file_tree_sync(&root, max_depth))
                    .await
                    .map_err(|err| format!("Build file tree task failed: {err}"))??;
            serde_json::to_value(tree)
                .map_err(|err| format!("Failed to serialize file tree: {err}"))
        });
    }

    // --- Search ---

    for cmd in ["search_filenames", "search_files_by_name"] {
        let registry = Arc::clone(&active_searches);
        router.register(cmd, move |params, _events| {
            let registry = Arc::clone(&registry);
            async move {
                let req = unwrap_request(&params);
                let root = resolve_search_root(req)?;
                let pattern = get_str(req, &["pattern", "query"])
                    .ok_or_else(|| "Missing 'pattern' parameter".to_string())?
                    .to_string();
                let limit = resolve_search_limit(
                    get_usize(req, &["maxResults", "max_results", "limit"]),
                    DEFAULT_FILENAME_SEARCH_RESULTS,
                );
                let search_id =
                    get_non_empty_str(req, &["searchId", "search_id"]).map(str::to_string);
                let (cancel_flag, _guard) = register_active_search(&registry, search_id);
                let options = SearchOptions {
                    pattern,
                    case_sensitive: get_bool(req, &["caseSensitive", "case_sensitive"], false),
                    use_regex: get_bool(req, &["useRegex", "use_regex"], false),
                    whole_word: get_bool(req, &["wholeWord", "whole_word"], false),
                    include_directories: get_bool(
                        req,
                        &["includeDirectories", "include_directories"],
                        true,
                    ),
                    limit,
                    cancel_flag,
                };

                let outcome =
                    tokio::task::spawn_blocking(move || search_filenames_sync(&root, &options))
                        .await
                        .map_err(|err| format!("Filename search task failed: {err}"))??;

                serde_json::to_value(FileSearchResponseDto {
                    results: outcome.results,
                    limit,
                    truncated: outcome.truncated,
                })
                .map_err(|err| format!("Failed to serialize filename search results: {err}"))
            }
        });
    }

    for cmd in ["search_file_contents", "search_files_content"] {
        let registry = Arc::clone(&active_searches);
        router.register(cmd, move |params, _events| {
            let registry = Arc::clone(&registry);
            async move {
                let req = unwrap_request(&params);
                let root = resolve_search_root(req)?;
                let pattern = get_str(req, &["pattern", "query"])
                    .ok_or_else(|| "Missing 'pattern' parameter".to_string())?
                    .to_string();
                let limit = resolve_search_limit(
                    get_usize(req, &["maxResults", "max_results", "limit"]),
                    DEFAULT_CONTENT_SEARCH_RESULTS,
                );
                let search_id =
                    get_non_empty_str(req, &["searchId", "search_id"]).map(str::to_string);
                let (cancel_flag, _guard) = register_active_search(&registry, search_id);
                let options = SearchOptions {
                    pattern,
                    case_sensitive: get_bool(req, &["caseSensitive", "case_sensitive"], false),
                    use_regex: get_bool(req, &["useRegex", "use_regex"], false),
                    whole_word: get_bool(req, &["wholeWord", "whole_word"], false),
                    include_directories: false,
                    limit,
                    cancel_flag,
                };

                let outcome =
                    tokio::task::spawn_blocking(move || search_file_contents_sync(&root, &options))
                        .await
                        .map_err(|err| format!("Content search task failed: {err}"))??;

                serde_json::to_value(FileSearchResponseDto {
                    results: outcome.results,
                    limit,
                    truncated: outcome.truncated,
                })
                .map_err(|err| format!("Failed to serialize content search results: {err}"))
            }
        });
    }

    {
        let registry = Arc::clone(&active_searches);
        router.register("search_files", move |params, _events| {
            let registry = Arc::clone(&registry);
            async move {
                let req = unwrap_request(&params);
                let root = resolve_search_root(req)?;
                let pattern = get_str(req, &["pattern", "query"])
                    .ok_or_else(|| "Missing 'pattern' parameter".to_string())?
                    .to_string();
                let search_content = get_bool(req, &["searchContent", "search_content"], true);
                let case_sensitive = get_bool(req, &["caseSensitive", "case_sensitive"], false);
                let use_regex = get_bool(req, &["useRegex", "use_regex"], false);
                let whole_word = get_bool(req, &["wholeWord", "whole_word"], false);
                let include_directories =
                    get_bool(req, &["includeDirectories", "include_directories"], true);
                let limit = resolve_search_limit(
                    get_usize(req, &["maxResults", "max_results", "limit"]),
                    if search_content {
                        DEFAULT_CONTENT_SEARCH_RESULTS
                    } else {
                        DEFAULT_FILENAME_SEARCH_RESULTS
                    },
                );
                let search_id =
                    get_non_empty_str(req, &["searchId", "search_id"]).map(str::to_string);
                let (cancel_flag, _guard) = register_active_search(&registry, search_id);

                let results = tokio::task::spawn_blocking(move || -> Result<Vec<FileSearchResultDto>, String> {
                    let filename_opts = SearchOptions {
                        pattern: pattern.clone(),
                        case_sensitive,
                        use_regex,
                        whole_word,
                        include_directories,
                        limit,
                        cancel_flag: cancel_flag.clone(),
                    };
                    let mut combined = search_filenames_sync(&root, &filename_opts)?.results;
                    if search_content && combined.len() < limit && !is_cancelled(&cancel_flag) {
                        let remaining = limit - combined.len();
                        let content_opts = SearchOptions {
                            pattern,
                            case_sensitive,
                            use_regex,
                            whole_word,
                            include_directories: false,
                            limit: remaining,
                            cancel_flag,
                        };
                        let mut content_matches =
                            search_file_contents_sync(&root, &content_opts)?.results;
                        combined.append(&mut content_matches);
                    }
                    Ok(combined)
                })
                .await
                .map_err(|err| format!("File search task failed: {err}"))??;

                serde_json::to_value(results)
                    .map_err(|err| format!("Failed to serialize search results: {err}"))
            }
        });
    }

    {
        let registry = Arc::clone(&active_searches);
        let infra_ext = infra_ext_store.clone();
        router.register("cancel_search", move |params, _events| {
            let registry = Arc::clone(&registry);
            let infra_ext = infra_ext.clone();
            async move {
                let req = unwrap_request(&params);
                if let Some(search_id) = get_non_empty_str(req, &["searchId", "search_id"]) {
                    cancel_active_search(&registry, search_id);
                    if let Some(store) = &infra_ext {
                        let _ = store.cancel_search_stream(search_id).await;
                    }
                }
                Ok(Value::Null)
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonEventBus;
    use std::sync::atomic::AtomicUsize;

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "flint-daemon-rpc-fs-{label}-{}-{seq}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp test directory");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn setup_router() -> (DaemonRouter, DaemonEventBus) {
        let mut router = DaemonRouter::new();
        register_filesystem_commands(&mut router);
        let events = DaemonEventBus::new(16);
        (router, events)
    }

    #[tokio::test]
    async fn write_create_rename_copy_paste_and_delete_roundtrip() {
        let temp = TempDirGuard::new("mutations");
        let root = temp.path();
        let (router, events) = setup_router();

        // 1. write_file_content auto-creates nested parent dirs and writes exact bytes.
        let nested_file = root.join("nested").join("deep").join("hello.txt");
        let write_resp = router
            .dispatch(
                "write_file_content",
                serde_json::json!({
                    "request": {
                        "workspacePath": root.to_string_lossy(),
                        "filePath": nested_file.to_string_lossy(),
                        "content": "line-1\nline-2"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(write_resp.error.is_none(), "error: {:?}", write_resp.error);
        assert_eq!(write_resp.result, Some(Value::Null));
        assert_eq!(fs::read_to_string(&nested_file).unwrap(), "line-1\nline-2");

        // Overwriting via flat params replaces content atomically.
        let overwrite_resp = router
            .dispatch(
                "write_file_content",
                serde_json::json!({
                    "file_path": nested_file.to_string_lossy(),
                    "content": "updated-content"
                }),
                events.clone(),
            )
            .await;
        assert!(overwrite_resp.error.is_none());
        assert_eq!(
            fs::read_to_string(&nested_file).unwrap(),
            "updated-content"
        );

        // 2. create_file creates a new empty file and rejects duplicates.
        let created_file = root.join("sub").join("empty.rs");
        let create_resp = router
            .dispatch(
                "create_file",
                serde_json::json!({ "request": { "path": created_file.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(create_resp.error.is_none());
        assert!(created_file.is_file());
        assert_eq!(fs::read_to_string(&created_file).unwrap(), "");

        let dup_resp = router
            .dispatch(
                "create_file",
                serde_json::json!({ "request": { "path": created_file.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(dup_resp.error.is_some());

        // 3. create_directory creates nested directories.
        let new_dir = root.join("alpha").join("beta");
        let mkdir_resp = router
            .dispatch(
                "create_directory",
                serde_json::json!({ "request": { "path": new_dir.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(mkdir_resp.error.is_none());
        assert!(new_dir.is_dir());

        // 4. rename_file moves file to a new directory (auto-creating parent).
        let renamed_file = root.join("moved").join("renamed.txt");
        let rename_resp = router
            .dispatch(
                "rename_file",
                serde_json::json!({
                    "request": {
                        "oldPath": nested_file.to_string_lossy(),
                        "newPath": renamed_file.to_string_lossy()
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(rename_resp.error.is_none());
        assert!(!nested_file.exists());
        assert_eq!(
            fs::read_to_string(&renamed_file).unwrap(),
            "updated-content"
        );

        // 5. copy_file & export_local_file_to_path copy files and directories.
        let copied_file = root.join("copied").join("clone.txt");
        let copy_resp = router
            .dispatch(
                "copy_file",
                serde_json::json!({
                    "request": {
                        "sourcePath": renamed_file.to_string_lossy(),
                        "destinationPath": copied_file.to_string_lossy()
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(copy_resp.error.is_none());
        assert_eq!(fs::read_to_string(&copied_file).unwrap(), "updated-content");

        // Self-copy directory guard returns error.
        let self_copy = router
            .dispatch(
                "export_local_file_to_path",
                serde_json::json!({
                    "request": {
                        "sourcePath": root.join("alpha").to_string_lossy(),
                        "destinationPath": root.join("alpha").join("beta").join("loop").to_string_lossy()
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(self_copy.error.is_some());

        // 6. paste_files copies and auto-renames collisions.
        let paste_target = root.join("pasted");
        fs::create_dir_all(&paste_target).unwrap();
        let paste_1 = router
            .dispatch(
                "paste_files",
                serde_json::json!({
                    "request": {
                        "sourcePaths": [copied_file.to_string_lossy()],
                        "targetDirectory": paste_target.to_string_lossy(),
                        "isCut": false
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(paste_1.result.as_ref().unwrap()["successCount"], 1);
        assert!(paste_target.join("clone.txt").is_file());

        let paste_2 = router
            .dispatch(
                "paste_files",
                serde_json::json!({
                    "request": {
                        "sourcePaths": [copied_file.to_string_lossy()],
                        "targetDirectory": paste_target.to_string_lossy(),
                        "isCut": true
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(paste_2.result.as_ref().unwrap()["successCount"], 1);
        assert!(paste_target.join("clone (1).txt").is_file());
        assert!(!copied_file.exists());

        // 7. delete_file deletes a file and refuses directories.
        let del_dir_as_file = router
            .dispatch(
                "delete_file",
                serde_json::json!({ "request": { "path": paste_target.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(del_dir_as_file.error.is_some());

        let del_file = router
            .dispatch(
                "delete_file",
                serde_json::json!({ "request": { "path": renamed_file.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(del_file.error.is_none());
        assert!(!renamed_file.exists());

        // 8. delete_directory non-recursive fails on non-empty dir; recursive succeeds.
        let del_non_empty = router
            .dispatch(
                "delete_directory",
                serde_json::json!({
                    "request": { "path": paste_target.to_string_lossy(), "recursive": false }
                }),
                events.clone(),
            )
            .await;
        assert!(del_non_empty.error.is_some());

        let del_recursive = router
            .dispatch(
                "delete_directory",
                serde_json::json!({
                    "request": { "path": paste_target.to_string_lossy(), "recursive": true }
                }),
                events,
            )
            .await;
        assert!(del_recursive.error.is_none());
        assert!(!paste_target.exists());
    }

    #[tokio::test]
    async fn metadata_exists_and_file_tree_match_frontend_contracts() {
        let temp = TempDirGuard::new("meta-tree");
        let root = temp.path();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git").join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::create_dir_all(root.join("src").join("nested")).unwrap();
        fs::write(root.join("README.md"), "# Flint\n").unwrap();
        fs::write(root.join("src").join("lib.rs"), "pub fn ok() {}\n").unwrap();
        fs::write(root.join("src").join("nested").join("deep.txt"), "deep").unwrap();

        let (router, events) = setup_router();

        // check_file_exists
        let exists_yes = router
            .dispatch(
                "check_file_exists",
                serde_json::json!({
                    "request": {
                        "workspacePath": root.to_string_lossy(),
                        "path": "README.md"
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(exists_yes.result, Some(Value::Bool(true)));

        let exists_no = router
            .dispatch(
                "check_file_exists",
                serde_json::json!({ "path": root.join("missing.md").to_string_lossy() }),
                events.clone(),
            )
            .await;
        assert_eq!(exists_no.result, Some(Value::Bool(false)));

        // get_file_metadata
        let readme_path = root.join("README.md");
        let meta_resp = router
            .dispatch(
                "get_file_metadata",
                serde_json::json!({ "request": { "path": readme_path.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(meta_resp.error.is_none());
        let meta = meta_resp.result.unwrap();
        assert_eq!(meta["isFile"], true);
        assert_eq!(meta["isDir"], false);
        assert_eq!(meta["isSymlink"], false);
        assert_eq!(meta["isRemote"], false);
        assert_eq!(meta["size"], 8);
        assert!(meta["modified"].as_u64().unwrap() > 0);

        // Missing file metadata returns error.
        let missing_meta = router
            .dispatch(
                "get_file_metadata",
                serde_json::json!({ "path": root.join("nope.txt").to_string_lossy() }),
                events.clone(),
            )
            .await;
        assert!(missing_meta.error.is_some());

        // get_file_tree returns [rootNode] with dirs first, skips .git, respects maxDepth.
        let tree_resp = router
            .dispatch(
                "get_file_tree",
                serde_json::json!({
                    "request": { "path": root.to_string_lossy(), "maxDepth": 2 }
                }),
                events.clone(),
            )
            .await;
        assert!(tree_resp.error.is_none());
        let arr = tree_resp.result.unwrap();
        let roots = arr.as_array().unwrap();
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0]["isDirectory"], true);
        let root_children = roots[0]["children"].as_array().unwrap();
        // .git is skipped; `src` comes before `README.md`.
        assert_eq!(root_children.len(), 2);
        assert_eq!(root_children[0]["name"], "src");
        assert_eq!(root_children[0]["isDirectory"], true);
        assert_eq!(root_children[1]["name"], "README.md");
        assert_eq!(root_children[1]["extension"], "md");

        let src_children = root_children[0]["children"].as_array().unwrap();
        assert_eq!(src_children[0]["name"], "nested");
        // Depth 2 caps nested directory's children.
        assert!(src_children[0].get("children").is_none());
        assert_eq!(src_children[1]["name"], "lib.rs");

        // explorer_get_file_tree alias works identically.
        let alias_resp = router
            .dispatch(
                "explorer_get_file_tree",
                serde_json::json!({ "path": root.to_string_lossy(), "max_depth": 1 }),
                events,
            )
            .await;
        assert!(alias_resp.error.is_none());
        let alias_root = &alias_resp.result.unwrap()[0];
        assert!(alias_root["children"][0].get("children").is_none());
    }

    #[tokio::test]
    async fn search_filenames_content_combined_caps_and_exclusions() {
        let temp = TempDirGuard::new("search");
        let root = temp.path();

        // Ignored directories must never be searched.
        for ignored in [".git", "node_modules", "target", ".turbo", ".vite"] {
            fs::create_dir_all(root.join(ignored)).unwrap();
            fs::write(
                root.join(ignored).join("NeedleIgnored.txt"),
                "NeedleToken inside ignored dir\n",
            )
            .unwrap();
        }

        // Binary & oversized files must be skipped safely during content search.
        fs::write(root.join("binary.bin"), b"\x00\x01NeedleToken\x00").unwrap();
        fs::write(root.join("raw_nul.txt"), b"hello\x00NeedleToken").unwrap();
        {
            let big = File::create(root.join("oversized.txt")).unwrap();
            big.set_len(MAX_CONTENT_SEARCH_FILE_BYTES + 1024).unwrap();
        }

        // Real project files.
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(
            root.join("src").join("NeedleService.rs"),
            "fn alpha() {}\nlet x = NeedleToken;\nlet y = needletoken_extra;\nlet z = \"你好 NeedleToken 世界\";\n",
        )
        .unwrap();
        fs::write(
            root.join("src").join("other.rs"),
            "const NEEDLETOKEN: &str = \"NeedleToken\";\n",
        )
        .unwrap();

        let (router, events) = setup_router();

        // 1. Filename search (case-insensitive) skips ignored dirs.
        let name_resp = router
            .dispatch(
                "search_filenames",
                serde_json::json!({
                    "request": {
                        "rootPath": root.to_string_lossy(),
                        "pattern": "needle",
                        "caseSensitive": false
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(name_resp.error.is_none());
        let name_val = name_resp.result.unwrap();
        let name_results = name_val["results"].as_array().unwrap();
        assert_eq!(name_results.len(), 1);
        assert_eq!(name_results[0]["name"], "NeedleService.rs");
        assert_eq!(name_results[0]["matchType"], "fileName");
        assert_eq!(name_val["truncated"], false);

        // Alias `search_files_by_name` with caseSensitive=true.
        let name_case_miss = router
            .dispatch(
                "search_files_by_name",
                serde_json::json!({
                    "root_path": root.to_string_lossy(),
                    "pattern": "needle",
                    "case_sensitive": true
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            name_case_miss.result.unwrap()["results"]
                .as_array()
                .unwrap()
                .len(),
            0
        );

        // 2. Content search respects caseSensitive, wholeWord, skips binary/oversized/ignored dirs.
        let content_resp = router
            .dispatch(
                "search_file_contents",
                serde_json::json!({
                    "request": {
                        "rootPath": root.to_string_lossy(),
                        "pattern": "NeedleToken",
                        "caseSensitive": true,
                        "wholeWord": true
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(content_resp.error.is_none());
        let content_val = content_resp.result.unwrap();
        let content_results = content_val["results"].as_array().unwrap();
        // Matches line 2 & line 4 in NeedleService.rs, and line 1 in other.rs.
        assert_eq!(content_results.len(), 3);
        assert_eq!(content_results[0]["matchType"], "content");
        assert_eq!(content_results[0]["lineNumber"], 2);
        assert_eq!(content_results[0]["previewInside"], "NeedleToken");
        assert_eq!(content_results[1]["lineNumber"], 4);
        assert_eq!(content_results[1]["previewInside"], "NeedleToken");

        // 3. Result cap sets `truncated: true`.
        let capped_resp = router
            .dispatch(
                "search_files_content",
                serde_json::json!({
                    "request": {
                        "rootPath": root.to_string_lossy(),
                        "pattern": "needletoken",
                        "caseSensitive": false,
                        "maxResults": 2
                    }
                }),
                events.clone(),
            )
            .await;
        let capped_val = capped_resp.result.unwrap();
        assert_eq!(capped_val["results"].as_array().unwrap().len(), 2);
        assert_eq!(capped_val["limit"], 2);
        assert_eq!(capped_val["truncated"], true);

        // 4. Regex content search supports anchors, alternation, and character classes.
        let regex_resp = router
            .dispatch(
                "search_file_contents",
                serde_json::json!({
                    "request": {
                        "rootPath": root.to_string_lossy(),
                        "pattern": "^const [A-Z]+:",
                        "caseSensitive": true,
                        "useRegex": true
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(regex_resp.error.is_none());
        let regex_results = regex_resp.result.unwrap()["results"]
            .as_array()
            .unwrap()
            .clone();
        assert_eq!(regex_results.len(), 1);
        assert_eq!(regex_results[0]["name"], "other.rs");
        assert_eq!(regex_results[0]["previewInside"], "const NEEDLETOKEN:");

        // 5. Combined `search_files` returns flat array (filename + content matches).
        let combined_resp = router
            .dispatch(
                "search_files",
                serde_json::json!({
                    "request": {
                        "rootPath": root.to_string_lossy(),
                        "pattern": "Needle",
                        "searchContent": true,
                        "caseSensitive": false
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(combined_resp.error.is_none());
        let combined = combined_resp.result.unwrap();
        let combined_arr = combined.as_array().unwrap();
        assert!(combined_arr.iter().any(|r| r["matchType"] == "fileName"));
        assert!(combined_arr.iter().any(|r| r["matchType"] == "content"));

        // 6. cancel_search succeeds cleanly even for unknown IDs.
        let cancel_resp = router
            .dispatch(
                "cancel_search",
                serde_json::json!({ "request": { "searchId": "search-123" } }),
                events.clone(),
            )
            .await;
        assert_eq!(cancel_resp.result, Some(Value::Null));

        // 7. Invalid root returns descriptive error.
        let missing_root = router
            .dispatch(
                "search_filenames",
                serde_json::json!({
                    "request": {
                        "rootPath": root.join("does-not-exist").to_string_lossy(),
                        "pattern": "x"
                    }
                }),
                events,
            )
            .await;
        assert!(missing_root.error.is_some());
    }
}

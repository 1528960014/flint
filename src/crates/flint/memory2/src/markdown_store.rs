//! Markdown-backed memory store.
//!
//! Markdown is the only source of truth for Memory 2.0. Every entry is a single
//! fact line with an invisible JSON trailer:
//!
//! ```text
//! - 2026-11-29 — The user prefers dark themes. <!-- flint:{"id":"…"} -->
//! ```
//!
//! The trailer is always the final suffix of the line, so `rfind` can locate it
//! even when the user's own text contains a similar marker. Files are written
//! with a same-directory temporary file and a replacing rename, retried for the
//! Windows sharing-violation cases the repository's atomic writers also handle.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};

use log::{debug, warn};
use serde::{Deserialize, Serialize};

use crate::error::{MemoryError, MemoryResult};
use crate::text::{
    derive_title, escape_inline, normalize_whitespace, scope_key, short_hash, slugify,
    truncate_bytes, truncate_chars, unescape_inline,
};
use crate::types::{
    now_rfc3339, parse_rfc3339, MemoryDurability, MemoryEntry, MemoryEntryPatch,
    MemoryRememberRequest, MemoryRoots, MemoryScope, MEMORY_ENTRY_TEXT_MAX_CHARS,
    MEMORY_ENTRY_TITLE_MAX_CHARS, MEMORY_IGNORE_FILE_NAME, MEMORY_IMPORT_LEDGER_FILE_NAME,
    MEMORY_INDEX_FILE_NAME, MEMORY_SCHEMA_VERSION, MEMORY_TOPICS_DIR_NAME,
};

const FACT_MARKER: &str = "<!-- flint:";
const FACT_SUFFIX: &str = " -->";
const WRITE_RETRY_ATTEMPTS: usize = 6;
const EXTERNAL_BULLET_MAX_CHARS: usize = 400;
const IMPORTED_SOURCE_AGENTS: &str = "AGENTS.md";
const IMPORTED_SOURCE_SOUL: &str = "SOUL.md";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct FactMeta {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    durability: String,
    #[serde(default)]
    pinned: bool,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    superseded_by: Option<String>,
    /// Forward half of an explicit replacement; older readers ignore this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    supersedes: Option<String>,
    #[serde(default)]
    superseded_at: Option<String>,
}

impl FactMeta {
    fn from_entry(entry: &MemoryEntry) -> Self {
        Self {
            id: entry.id.clone(),
            title: entry.title.clone(),
            durability: entry.durability.as_str().to_string(),
            pinned: entry.pinned,
            tags: entry.tags.clone(),
            source: entry.source.clone(),
            created_at: entry.created_at.clone(),
            updated_at: entry.updated_at.clone(),
            superseded_by: entry.superseded_by.clone(),
            supersedes: None,
            superseded_at: entry.superseded_at.clone(),
        }
    }

    fn into_entry(self, scope: MemoryScope, text: String) -> MemoryEntry {
        let durability =
            MemoryDurability::parse(&self.durability).unwrap_or(MemoryDurability::Episodic);
        let title = if self.title.trim().is_empty() {
            derive_title(&text)
        } else {
            self.title.trim().to_string()
        };
        MemoryEntry {
            id: self.id,
            scope,
            title,
            text,
            durability,
            pinned: self.pinned,
            tags: self.tags,
            source: self.source,
            created_at: self.created_at,
            updated_at: self.updated_at,
            superseded_by: self.superseded_by,
            superseded_at: self.superseded_at,
        }
    }
}

/// One parsed entry plus the file that owns it.
#[derive(Debug, Clone)]
pub struct LocatedEntry {
    pub entry: MemoryEntry,
    pub file: PathBuf,
    pub relative_path: String,
    pub topic: Option<String>,
    /// Hash of the concrete root that owns this entry.
    pub scope_key: String,
    /// Set for entries imported from a read-only team/persona file.
    pub imported_from: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct MemoryScan {
    pub entries: Vec<LocatedEntry>,
    /// Every configured root, including roots with no entries, so index
    /// reconciliation can delete rows for a root whose directory is now empty.
    pub scope_keys: Vec<(MemoryScope, String)>,
}

impl MemoryScan {
    pub fn active(&self) -> impl Iterator<Item = &LocatedEntry> {
        self.entries
            .iter()
            .filter(|entry| !entry.entry.is_superseded())
    }

    pub fn for_scope(&self, scope: MemoryScope) -> impl Iterator<Item = &LocatedEntry> {
        self.entries
            .iter()
            .filter(move |entry| entry.entry.scope == scope)
    }

    pub fn find(&self, id: &str) -> Option<&LocatedEntry> {
        self.entries.iter().find(|entry| entry.entry.id == id)
    }
}

/// Immutable parsed bodies, shared by startup summary, FTS and durable indexing.
/// Each concrete scope is cached independently (two sessions share their global root).
#[derive(Debug, Clone, Default)]
pub(crate) struct SourceFile {
    pub version: String,
    pub entries: Vec<LocatedEntry>,
    pub(crate) replacements: Vec<(String, String, String)>,
}

#[derive(Debug)]
pub(crate) struct ScopeFiles {
    pub scope: MemoryScope,
    pub key: String,
    pub files: BTreeMap<String, Arc<SourceFile>>,
}

#[derive(Clone)]
pub(crate) struct MarkdownSnapshot(pub Vec<Arc<ScopeFiles>>);

impl MarkdownSnapshot {
    pub(crate) fn entries(&self) -> impl Iterator<Item = &LocatedEntry> {
        self.0
            .iter()
            .flat_map(|root| root.files.values())
            .flat_map(|file| &file.entries)
    }

    pub(crate) fn scope_keys(&self) -> Vec<(MemoryScope, String)> {
        self.0
            .iter()
            .map(|root| (root.scope, root.key.clone()))
            .collect()
    }

    pub(crate) fn same_version(&self, other: &Self) -> bool {
        self.0.len() == other.0.len() && self.0.iter().zip(&other.0).all(|(a, b)| Arc::ptr_eq(a, b))
    }

    fn to_scan(&self, roots: &MemoryRoots) -> MemoryScan {
        MemoryScan {
            // Public locations retain the spelling of the calling view (not,
            // for example, Windows' extended-length canonicalization prefix).
            entries: self
                .entries()
                .cloned()
                .map(|mut row| {
                    if let Some(root) = roots.root_for(row.entry.scope) {
                        if let Some(name) = row.file.file_name() {
                            row.file = if row.topic.is_some() {
                                root.join(MEMORY_TOPICS_DIR_NAME).join(name)
                            } else {
                                root.join(name)
                            };
                        }
                    }
                    row
                })
                .collect(),
            scope_keys: self.scope_keys(),
        }
    }
}

struct CachedScope {
    raw: BTreeMap<String, Arc<SourceFile>>,
    view: Arc<ScopeFiles>,
}
type ScopeCache = Arc<Mutex<Option<CachedScope>>>;
static SCANS: LazyLock<Mutex<VecDeque<((MemoryScope, String), ScopeCache)>>> =
    LazyLock::new(Mutex::default);

fn scope_cache(scope: MemoryScope, key: &str) -> ScopeCache {
    let mut cache = SCANS.lock().unwrap_or_else(|e| e.into_inner());
    let slot = cache
        .iter()
        .position(|((s, k), _)| *s == scope && k == key)
        .and_then(|i| cache.remove(i))
        .unwrap_or_else(|| ((scope, key.to_owned()), Arc::default()));
    let state = slot.1.clone();
    cache.push_back(slot);
    if cache.len() > 64 {
        cache.pop_front();
    }
    state
}

// A replacement can have the same size and mtime. Include file identity/change
// time where available, without opening the Markdown body to check a cache hit.
fn file_version(path: &Path) -> MemoryResult<Option<String>> {
    let meta = match fs::metadata(path) {
        Ok(m) if m.is_file() => m,
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(MemoryError::io("stat memory file", path, e)),
    };
    let mtime = meta
        .modified()
        .map_err(|e| MemoryError::io("stat memory mtime", path, e))?;
    let ns = match mtime.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_nanos() as i128,
        Err(e) => -(e.duration().as_nanos() as i128),
    };
    let version = format!("{}:{ns}", meta.len());
    #[cfg(unix)]
    let version = {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{version}:{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.ctime(),
            meta.ctime_nsec()
        )
    };
    #[cfg(windows)]
    let version = {
        use std::os::windows::fs::MetadataExt;
        format!("{version}:{}", meta.creation_time())
    };
    Ok(Some(version))
}

fn snapshot_root(scope: MemoryScope, root: &Path) -> MemoryResult<Arc<ScopeFiles>> {
    // A cached writable location must not depend on an alias which could later
    // be repointed at a different workspace.
    let canonical = fs::canonicalize(root).unwrap_or_else(|_| root.to_owned());
    let root = canonical.as_path();
    let key = scope_key(root);
    let cache = scope_cache(scope, &key);
    let mut previous = cache.lock().unwrap_or_else(|e| e.into_inner());
    let topics = root.join(MEMORY_TOPICS_DIR_NAME);
    let mut paths = vec![root.join(MEMORY_INDEX_FILE_NAME)];
    match fs::read_dir(&topics) {
        Ok(dir) => {
            for item in dir {
                let path = item
                    .map_err(|e| MemoryError::io("read topic directory", &topics, e))?
                    .path();
                if path.extension().is_some_and(|ext| ext == "md") {
                    paths.push(path);
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(MemoryError::io("read topic directory", &topics, e)),
    }
    let mut files = BTreeMap::new();
    let mut dirty = false;
    for path in paths {
        let Some(version) = file_version(&path)? else {
            continue;
        };
        let relative = relative_path(root, &path);
        let cached = previous.as_ref().and_then(|s| s.raw.get(&relative));
        let file = if let Some(file) = cached.filter(|f| f.version == version) {
            file.clone()
        } else {
            dirty = true;
            let Some(parsed) = parse_file(&path, scope, root)? else {
                continue;
            };
            // Do not publish bodies under a stamp from before an atomic replacement.
            if file_version(&path)?.as_ref() != Some(&version) {
                return Err(MemoryError::Unavailable(
                    "memory file changed during scan; retry".into(),
                ));
            }
            let topic = (path.parent() == Some(topics.as_path())).then(|| {
                path.file_stem()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned()
            });
            let entries = parsed
                .entries
                .into_iter()
                .map(|(_, entry)| LocatedEntry {
                    imported_from: entry.source.clone().filter(|s| is_imported_source(s)),
                    entry,
                    file: path.clone(),
                    relative_path: relative.clone(),
                    topic: topic.clone(),
                    scope_key: key.clone(),
                })
                .collect();
            Arc::new(SourceFile {
                version,
                entries,
                replacements: parsed.replacements,
            })
        };
        if files.insert(relative, file).is_some() {
            return Err(MemoryError::Unavailable(
                "ambiguous memory topic filenames".into(),
            ));
        }
    }
    if let Some(s) = previous
        .as_ref()
        .filter(|s| !dirty && s.raw.len() == files.len())
    {
        return Ok(s.view.clone());
    }
    // Usually the old line has its back link. If a crash separates the two
    // atomic file writes, the new line alone is proof that the old rule retired.
    // Derive from *raw* files so deleting/rolling back a partial write is reversible.
    let mut effective = files.clone();
    let links: BTreeMap<_, _> = files
        .values()
        .flat_map(|f| &f.replacements)
        .map(|(old, new, at)| (old.as_str(), (new, at)))
        .collect();
    if !links.is_empty() {
        for file in effective.values_mut() {
            if !file
                .entries
                .iter()
                .any(|r| !r.entry.is_superseded() && links.contains_key(r.entry.id.as_str()))
            {
                continue;
            }
            let file = Arc::make_mut(file);
            for row in &mut file.entries {
                if !row.entry.is_superseded() {
                    if let Some((new, at)) = links.get(row.entry.id.as_str()) {
                        row.entry.superseded_by = Some((*new).clone());
                        row.entry.superseded_at = Some((*at).clone());
                        file.version
                            .push_str(&crate::text::sha256_hex(&serde_json::to_vec(&(
                                &row.entry.id,
                                new,
                                at,
                            ))?));
                    }
                }
            }
        }
    }
    let snapshot = Arc::new(ScopeFiles {
        scope,
        key,
        files: effective,
    });
    *previous = Some(CachedScope {
        raw: files,
        view: snapshot.clone(),
    });
    Ok(snapshot)
}

#[derive(Debug, Clone, Default)]
pub struct ImportOutcome {
    pub imported: usize,
    pub skipped: usize,
    pub source: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct ImportLedger {
    #[serde(default)]
    forgotten: Vec<String>,
}

#[derive(Debug, Clone)]
struct ParsedFile {
    lines: Vec<String>,
    entries: Vec<(usize, MemoryEntry)>,
    replacements: Vec<(String, String, String)>,
}

#[derive(Debug, Clone)]
pub struct MarkdownStore {
    roots: MemoryRoots,
    // A transaction view keeps the OS lock alive across nested store calls
    // (and across snapshot commands during consolidation/rollback).
    write_lock: Option<(MemoryScope, std::sync::Arc<fs::File>)>,
}

impl MarkdownStore {
    pub fn new(roots: MemoryRoots) -> Self {
        Self {
            roots,
            write_lock: None,
        }
    }

    pub(crate) fn lock_scope(&self, scope: MemoryScope) -> MemoryResult<Self> {
        if let Some((held, _)) = &self.write_lock {
            if *held == scope {
                return Ok(self.clone());
            }
            return Err(MemoryError::Other(
                "nested memory write across scopes".into(),
            ));
        }
        let root = self.roots.root_for(scope).ok_or_else(|| {
            MemoryError::Unavailable(format!("{} scope is not configured", scope.as_str()))
        })?;
        // Lock a stable sibling, never the Markdown inode being replaced. Do
        // not unlink it on unlock: a waiting process may already have it open.
        let dir = root.join(crate::types::MEMORY_HIDDEN_DIR_NAME);
        create_dir(&dir)?;
        let path = dir.join("markdown.lock");
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|e| MemoryError::io("open write lock", &path, e))?;
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            match fs2::FileExt::try_lock_exclusive(&file) {
                Ok(()) => break,
                Err(e) if e.raw_os_error() == fs2::lock_contended_error().raw_os_error() => {
                    if std::time::Instant::now() >= deadline {
                        return Err(MemoryError::io(
                            "acquire write lock",
                            &path,
                            std::io::Error::new(
                                std::io::ErrorKind::TimedOut,
                                "another memory writer is still active; retry the operation",
                            ),
                        ));
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                Err(e) => return Err(MemoryError::io("acquire write lock", &path, e)),
            }
        }
        Ok(Self {
            roots: self.roots.clone(),
            write_lock: Some((scope, std::sync::Arc::new(file))),
        })
    }

    fn find_for_write(&self, id: &str) -> MemoryResult<Option<(Self, LocatedEntry)>> {
        let Some(initial) = self.find(id)? else {
            return Ok(None);
        };
        let scope = initial.entry.scope;
        let locked = self.lock_scope(scope)?;
        // Only the scope from the initial lookup is authoritative. Read the
        // actual fact again *after* acquiring its scope's lock.
        let entry = locked.scan(&[scope])?.find(id).cloned();
        Ok(entry.map(|entry| (locked, entry)))
    }

    fn find_for_write_in_scope(
        &self,
        scope: MemoryScope,
        id: &str,
    ) -> MemoryResult<Option<(Self, LocatedEntry)>> {
        if self.roots.root_for(scope).is_none() {
            return Ok(None);
        }
        let locked = self.lock_scope(scope)?;
        let entry = locked.scan(&[scope])?.find(id).cloned();
        Ok(entry.map(|entry| (locked, entry)))
    }

    pub fn roots(&self) -> &MemoryRoots {
        &self.roots
    }

    /// Create the directory layout and seed `.gitignore` for a scope. The
    /// `MEMORY.md` file is created lazily so an untouched scope stays empty.
    pub fn ensure_layout(&self, scope: MemoryScope) -> MemoryResult<()> {
        let Some(root) = self.roots.root_for(scope) else {
            return Ok(());
        };
        create_dir(root)?;
        create_dir(&root.join(MEMORY_TOPICS_DIR_NAME))?;
        if scope.supports_snapshots() {
            let ignore_path = root.join(MEMORY_IGNORE_FILE_NAME);
            if !ignore_path.exists() {
                let contents = format!(
                    "# Flint Memory 2.0 derived state\n{hidden}/\nsessions/\nmemory-credentials.*\n{MEMORY_LEDGER_PLACEHOLDER}\n*.tmp\n*.sqlite3\n*.sqlite3-*\n{MEMORY_CONFIG_PLACEHOLDER}\n",
                    hidden = crate::types::MEMORY_HIDDEN_DIR_NAME,
                    MEMORY_LEDGER_PLACEHOLDER = crate::types::MEMORY_IMPORT_LEDGER_FILE_NAME,
                    MEMORY_CONFIG_PLACEHOLDER = crate::types::MEMORY_CONFIG_FILE_NAME,
                );
                write_text_atomic(&ignore_path, &contents)?;
            }
        }
        Ok(())
    }

    pub fn ensure_all_layouts(&self) -> MemoryResult<()> {
        for scope in self.roots.configured_scopes() {
            // Session and room memory directories are created lazily on first `remember`
            // so read-only prompt injection does not accumulate empty dirs.
            if matches!(scope, MemoryScope::Session | MemoryScope::Room) {
                continue;
            }
            self.ensure_layout(scope)?;
        }
        Ok(())
    }

    pub(crate) fn snapshot(&self, scopes: &[MemoryScope]) -> MemoryResult<MarkdownSnapshot> {
        scopes
            .iter()
            .filter_map(|scope| self.roots.root_for(*scope).map(|root| (*scope, root)))
            .map(|(scope, root)| snapshot_root(scope, root))
            .collect::<MemoryResult<_>>()
            .map(MarkdownSnapshot)
    }

    pub fn scan(&self, scopes: &[MemoryScope]) -> MemoryResult<MemoryScan> {
        Ok(self.snapshot(scopes)?.to_scan(&self.roots))
    }

    pub fn scan_all(&self) -> MemoryResult<MemoryScan> {
        self.scan(&self.roots.configured_scopes())
    }

    pub fn find(&self, id: &str) -> MemoryResult<Option<LocatedEntry>> {
        Ok(self.scan_all()?.find(id).cloned())
    }

    /// Append an explicit entry. This is the silent `memory_remember` path: it
    /// writes Markdown only and never emits a chat-visible event.
    pub fn remember(&self, request: &MemoryRememberRequest) -> MemoryResult<MemoryEntry> {
        if let Some(supersedes) = request.supersedes.as_deref() {
            if !supersedes.trim().is_empty() {
                return self.supersede(supersedes, request);
            }
        }
        let scope = request.scope.unwrap_or(MemoryScope::Global);
        let locked = self.lock_scope(scope)?;
        let entry = build_entry(scope, request)?;
        locked.ensure_layout(scope)?;
        let (file, topic) = self.target_file(scope, topic_for_entry(request, &entry).as_deref())?;
        locked.append_entry(&file, scope, topic.as_deref(), &entry)?;
        debug!(
            "memory: remembered entry id={} scope={} file={}",
            entry.id,
            scope.as_str(),
            file.display()
        );
        Ok(entry)
    }

    /// Scope-bound supersede: locates and updates `old_id` strictly inside `scope`
    /// under that scope's lock so same-ID entries in other scopes can never be touched.
    pub fn supersede_in_scope(
        &self,
        scope: MemoryScope,
        old_id: &str,
        request: &MemoryRememberRequest,
    ) -> MemoryResult<MemoryEntry> {
        let Some((locked, old)) = self.find_for_write_in_scope(scope, old_id)? else {
            return Err(MemoryError::PolicyDenied(format!(
                "cannot supersede memory entry {old_id} outside {} scope",
                scope.as_str()
            )));
        };
        if old.entry.is_superseded() {
            return Err(MemoryError::Superseded {
                id: old.entry.id.clone(),
                superseded_by: old
                    .entry
                    .superseded_by
                    .clone()
                    .unwrap_or_else(|| "another entry".to_string()),
            });
        }
        let mut replacement_request = request.clone();
        replacement_request.scope = Some(scope);
        if replacement_request.topic.is_none() {
            replacement_request.topic = old.topic.clone();
        }
        let new_entry = build_entry(scope, &replacement_request)?;
        locked.ensure_layout(scope)?;
        let (new_file, new_topic) = self.target_file(
            scope,
            topic_for_entry(&replacement_request, &new_entry).as_deref(),
        )?;
        locked.append_entries(
            &new_file,
            scope,
            new_topic.as_deref(),
            std::slice::from_ref(&new_entry),
            Some(old_id),
        )?;
        let mut superseded = old.entry.clone();
        superseded.superseded_by = Some(new_entry.id.clone());
        superseded.superseded_at = Some(now_rfc3339());
        superseded.updated_at = now_rfc3339();
        locked.rewrite_entry(&old.file, &superseded)?;
        Ok(new_entry)
    }

    /// Scope-bound update: atomically verifies and updates `id` strictly inside `scope`.
    pub fn update_in_scope(
        &self,
        scope: MemoryScope,
        id: &str,
        patch: &MemoryEntryPatch,
    ) -> MemoryResult<MemoryEntry> {
        let Some((locked, located)) = self.find_for_write_in_scope(scope, id)? else {
            return Err(MemoryError::PolicyDenied(format!(
                "updating memory entry {id} outside {} scope is blocked",
                scope.as_str()
            )));
        };
        if patch.is_empty() {
            return Ok(located.entry);
        }
        if located.entry.is_superseded() {
            return Err(MemoryError::Superseded {
                id: located.entry.id.clone(),
                superseded_by: located
                    .entry
                    .superseded_by
                    .clone()
                    .unwrap_or_else(|| "another entry".to_string()),
            });
        }
        if let Some(origin) = located.imported_from.clone() {
            return Err(MemoryError::ReadOnlySource {
                id: located.entry.id.clone(),
                origin,
            });
        }
        let mut updated = located.entry.clone();
        if let Some(text) = patch.text.as_deref() {
            let normalized = normalize_entry_text(text)?;
            updated.text = normalized;
        }
        if let Some(title) = patch.title.as_deref() {
            let trimmed = normalize_whitespace(title);
            updated.title = if trimmed.is_empty() {
                derive_title(&updated.text)
            } else {
                truncate_chars(&trimmed, MEMORY_ENTRY_TITLE_MAX_CHARS, "…")
            };
        } else if patch.text.is_some() {
            updated.title = derive_title(&updated.text);
        }
        if let Some(durability) = patch.durability {
            updated.durability = durability;
        }
        if let Some(pinned) = patch.pinned {
            updated.pinned = pinned;
        }
        updated.updated_at = now_rfc3339();
        locked.rewrite_entry(&located.file, &updated)?;
        Ok(updated)
    }

    /// Scope-bound forget: atomically locates and removes `id` strictly inside `scope`.
    pub fn forget_in_scope(&self, scope: MemoryScope, id: &str) -> MemoryResult<bool> {
        let Some((_locked, located)) = self.find_for_write_in_scope(scope, id)? else {
            return Err(MemoryError::PolicyDenied(format!(
                "forgetting memory entry {id} outside {} scope is blocked",
                scope.as_str()
            )));
        };
        let Some(root) = self.roots.root_for(scope) else {
            return Ok(false);
        };
        let mut parsed = match parse_file(&located.file, scope, root)? {
            Some(parsed) => parsed,
            None => return Ok(false),
        };
        let Some(line_index) = find_fact_line(&parsed.lines, &located.entry.id) else {
            return Ok(false);
        };
        parsed.lines.remove(line_index);
        let content = join_lines(&parsed.lines);
        write_text_atomic(&located.file, &content)?;
        debug!(
            "memory: forgot scoped id={} scope={} file={}",
            id,
            scope.as_str(),
            located.file.display()
        );
        Ok(true)
    }

    /// Write the new fact first and then mark the old one superseded. A crash
    /// between writes cannot resurrect the old rule: the replacement carries
    /// its predecessor id. Keep the back link for older readers and history.
    pub fn supersede(
        &self,
        old_id: &str,
        request: &MemoryRememberRequest,
    ) -> MemoryResult<MemoryEntry> {
        let Some((locked, old)) = self.find_for_write(old_id)? else {
            return Err(MemoryError::NotFound(old_id.to_string()));
        };
        if old.entry.is_superseded() {
            return Err(MemoryError::Superseded {
                id: old.entry.id.clone(),
                superseded_by: old
                    .entry
                    .superseded_by
                    .clone()
                    .unwrap_or_else(|| "another entry".to_string()),
            });
        }
        let mut replacement_request = request.clone();
        replacement_request.scope = Some(old.entry.scope);
        if replacement_request.topic.is_none() {
            replacement_request.topic = old.topic.clone();
        }
        let new_entry = build_entry(old.entry.scope, &replacement_request)?;

        // The old root exists, but a user may have removed its topics directory.
        // Recreate the layout before targeting a topic file.
        locked.ensure_layout(old.entry.scope)?;
        let (new_file, new_topic) = self.target_file(
            old.entry.scope,
            topic_for_entry(&replacement_request, &new_entry).as_deref(),
        )?;
        locked.append_entries(
            &new_file,
            old.entry.scope,
            new_topic.as_deref(),
            std::slice::from_ref(&new_entry),
            Some(old_id),
        )?;

        let mut superseded = old.entry.clone();
        superseded.superseded_by = Some(new_entry.id.clone());
        superseded.superseded_at = Some(now_rfc3339());
        superseded.updated_at = now_rfc3339();
        locked.rewrite_entry(&old.file, &superseded)?;
        debug!(
            "memory: superseded id={} with id={}",
            old.entry.id, new_entry.id
        );
        Ok(new_entry)
    }

    pub fn update(&self, id: &str, patch: &MemoryEntryPatch) -> MemoryResult<MemoryEntry> {
        if patch.is_empty() {
            return self
                .find(id)?
                .map(|located| located.entry)
                .ok_or_else(|| MemoryError::NotFound(id.to_string()));
        }
        let Some((locked, located)) = self.find_for_write(id)? else {
            return Err(MemoryError::NotFound(id.to_string()));
        };
        if located.entry.is_superseded() {
            return Err(MemoryError::Superseded {
                id: located.entry.id.clone(),
                superseded_by: located
                    .entry
                    .superseded_by
                    .clone()
                    .unwrap_or_else(|| "another entry".to_string()),
            });
        }
        if let Some(origin) = located.imported_from.clone() {
            return Err(MemoryError::ReadOnlySource {
                id: located.entry.id.clone(),
                origin,
            });
        }

        let mut updated = located.entry.clone();
        if let Some(text) = patch.text.as_deref() {
            let normalized = normalize_entry_text(text)?;
            updated.text = normalized;
        }
        if let Some(title) = patch.title.as_deref() {
            let trimmed = normalize_whitespace(title);
            updated.title = if trimmed.is_empty() {
                derive_title(&updated.text)
            } else {
                truncate_chars(&trimmed, MEMORY_ENTRY_TITLE_MAX_CHARS, "…")
            };
        } else if patch.text.is_some() {
            updated.title = derive_title(&updated.text);
        }
        if let Some(durability) = patch.durability {
            updated.durability = durability;
        }
        if let Some(pinned) = patch.pinned {
            updated.pinned = pinned;
        }
        updated.updated_at = now_rfc3339();
        locked.rewrite_entry(&located.file, &updated)?;
        Ok(updated)
    }

    /// Mark an entry superseded without adding a replacement fact. Used by
    /// consolidation when two entries describe the same thing and the keeper is
    /// already on disk.
    pub fn mark_superseded(&self, id: &str, superseded_by: &str) -> MemoryResult<MemoryEntry> {
        let Some((locked, located)) = self.find_for_write(id)? else {
            return Err(MemoryError::NotFound(id.to_string()));
        };
        if located.entry.is_superseded() {
            return Ok(located.entry);
        }
        if located.entry.id == superseded_by {
            return Ok(located.entry);
        }
        let mut updated = located.entry.clone();
        updated.superseded_by = Some(superseded_by.to_string());
        updated.superseded_at = Some(now_rfc3339());
        updated.updated_at = now_rfc3339();
        locked.rewrite_entry(&located.file, &updated)?;
        Ok(updated)
    }

    /// Forget an entry by removing its fact line. Returns `false` when the id is
    /// already absent so callers stay idempotent.
    pub fn forget(&self, id: &str) -> MemoryResult<bool> {
        let Some((locked, located)) = self.find_for_write(id)? else {
            return Ok(false);
        };
        if matches!(
            located.imported_from.as_deref(),
            Some(IMPORTED_SOURCE_AGENTS) | Some(IMPORTED_SOURCE_SOUL)
        ) {
            locked.record_forgotten_import(located.entry.scope, &located.entry.id)?;
        }
        let Some(root) = self.roots.root_for(located.entry.scope) else {
            return Ok(false);
        };
        let mut parsed = match parse_file(&located.file, located.entry.scope, root)? {
            Some(parsed) => parsed,
            None => return Ok(false),
        };
        let Some(line_index) = find_fact_line(&parsed.lines, &located.entry.id) else {
            return Ok(false);
        };
        parsed.lines.remove(line_index);
        let content = join_lines(&parsed.lines);
        write_text_atomic(&located.file, &content)?;
        debug!("memory: forgot id={} file={}", id, located.file.display());
        Ok(true)
    }

    /// Progressive-disclosure summary kept under `budget` bytes. Evergreen and
    /// pinned entries win the budget; episodic observations only fill remaining
    /// room.
    pub fn summary(&self, budget: usize) -> MemoryResult<String> {
        self.summary_with_ids(budget).map(|(summary, _)| summary)
    }

    /// Return exactly the IDs rendered within the summary budget. Titles are
    /// neither unique nor stable, and truncated entries must remain recallable.
    pub fn summary_with_ids(&self, budget: usize) -> MemoryResult<(String, Vec<String>)> {
        Self::render_summary(&self.snapshot(&self.roots.configured_scopes())?, budget)
    }

    pub(crate) fn render_summary(
        snapshot: &MarkdownSnapshot,
        budget: usize,
    ) -> MemoryResult<(String, Vec<String>)> {
        Self::render_summary_with_policy(
            snapshot,
            budget,
            &crate::types::MemoryAccessPolicy::Unrestricted,
        )
    }

    pub(crate) fn render_summary_with_policy(
        snapshot: &MarkdownSnapshot,
        budget: usize,
        policy: &crate::types::MemoryAccessPolicy,
    ) -> MemoryResult<(String, Vec<String>)> {
        let mut active: Vec<&LocatedEntry> = snapshot
            .entries()
            .filter(|located| {
                located.entry.scope.is_summary_visible()
                    && !located.entry.is_superseded()
                    && policy.allows_entry_read(&located.entry)
            })
            .collect();
        active.sort_by(|left, right| {
            right
                .entry
                .pinned
                .cmp(&left.entry.pinned)
                .then_with(|| {
                    durability_rank(left.entry.durability)
                        .cmp(&durability_rank(right.entry.durability))
                })
                .then_with(|| right.entry.updated_at.cmp(&left.entry.updated_at))
                .then_with(|| left.entry.id.cmp(&right.entry.id))
        });
        let evergreen = active
            .iter()
            .filter(|located| located.entry.durability == MemoryDurability::Evergreen)
            .count();
        let mut rendered = format!(
            "# Memory ({entries} entries, {evergreen} evergreen)\n",
            entries = active.len()
        );
        let mut included = Vec::new();
        for located in &active {
            let entry = &located.entry;
            let snippet = truncate_chars(&normalize_whitespace(&entry.text), 120, "…");
            let line = format!(
                "- [{}] {}{}: {}\n",
                entry.scope.label(),
                if entry.pinned { "★ " } else { "" },
                entry.title,
                snippet
            );
            if rendered.len() + line.len() > budget {
                break;
            }
            rendered.push_str(&line);
            included.push(entry.id.clone());
        }
        if included.len() < active.len() {
            let remaining = active.len() - included.len();
            let trailer = format!("- … {remaining} more entries\n");
            if rendered.len() + trailer.len() <= budget {
                rendered.push_str(&trailer);
            }
        }
        Ok((truncate_bytes(&rendered, budget, "…"), included))
    }

    /// Import bullets from the project `AGENTS.md` or assistant `SOUL.md` into
    /// private memory. Import is one-way: the engine never writes team files.
    /// Forgotten imports are remembered in `imports.json` so they cannot
    /// resurrect on the next consolidation.
    pub fn import_external_rules(&self, scope: MemoryScope) -> MemoryResult<ImportOutcome> {
        let (source_path, source_name, topic) = match scope {
            MemoryScope::Project => (
                self.roots.project_agents_file(),
                IMPORTED_SOURCE_AGENTS,
                "repo-rules",
            ),
            MemoryScope::Assistant => (
                self.roots.assistant_soul_file(),
                IMPORTED_SOURCE_SOUL,
                "assistant-soul",
            ),
            _ => return Ok(ImportOutcome::default()),
        };
        let Some(source_path) = source_path else {
            return Ok(ImportOutcome::default());
        };
        if !source_path.is_file() {
            return Ok(ImportOutcome::default());
        }
        let content = fs::read_to_string(&source_path)
            .map_err(|error| MemoryError::io("read external memory source", &source_path, error))?;
        let bullets = extract_bullets(&content);
        if bullets.is_empty() {
            return Ok(ImportOutcome::default());
        }

        let locked = self.lock_scope(scope)?;
        locked.ensure_layout(scope)?;
        let Some(root) = locked.roots.root_for(scope) else {
            return Ok(ImportOutcome::default());
        };
        let ledger = read_import_ledger(root)?;
        let existing: HashSet<String> = self
            .scan(&[scope])?
            .entries
            .into_iter()
            .map(|located| located.entry.id)
            .collect();
        // Imported ids are deterministic across restarts, so the owning root is
        // part of the hash: two workspaces importing the same bullet must not
        // share an id in the app-wide index.
        let root_key = scope_key(root);

        let mut pending = Vec::new();
        let mut pending_ids: HashSet<String> = HashSet::new();
        let mut skipped = 0usize;
        for bullet in bullets {
            let id = format!(
                "ext_{}",
                short_hash(
                    &format!("{}|{}|{}|{}", scope.as_str(), root_key, source_name, bullet),
                    16
                )
            );
            if !pending_ids.insert(id.clone())
                || existing.contains(&id)
                || ledger.forgotten.iter().any(|forgotten| forgotten == &id)
            {
                skipped += 1;
                continue;
            }
            let now = now_rfc3339();
            pending.push(MemoryEntry {
                id,
                scope,
                title: derive_title(&bullet),
                text: bullet,
                durability: MemoryDurability::Evergreen,
                pinned: false,
                tags: vec!["imported".to_string()],
                source: Some(source_name.to_string()),
                created_at: now.clone(),
                updated_at: now,
                superseded_by: None,
                superseded_at: None,
            });
        }
        if pending.is_empty() {
            return Ok(ImportOutcome {
                imported: 0,
                skipped,
                source: Some(source_name.to_string()),
            });
        }

        let file = root
            .join(MEMORY_TOPICS_DIR_NAME)
            .join(format!("{topic}.md"));
        self.append_entries(&file, scope, Some(topic), &pending, None)?;
        Ok(ImportOutcome {
            imported: pending.len(),
            skipped,
            source: Some(source_name.to_string()),
        })
    }

    fn target_file(
        &self,
        scope: MemoryScope,
        topic: Option<&str>,
    ) -> MemoryResult<(PathBuf, Option<String>)> {
        let root = self.roots.root_for(scope).ok_or_else(|| {
            MemoryError::Unavailable(format!("memory scope {} is not configured", scope.as_str()))
        })?;
        match topic.map(str::trim).filter(|value| !value.is_empty()) {
            Some(topic) => {
                let slug = slugify(topic);
                Ok((
                    root.join(MEMORY_TOPICS_DIR_NAME).join(format!("{slug}.md")),
                    Some(slug),
                ))
            }
            None => Ok((root.join(MEMORY_INDEX_FILE_NAME), None)),
        }
    }

    fn append_entry(
        &self,
        file: &Path,
        scope: MemoryScope,
        topic: Option<&str>,
        entry: &MemoryEntry,
    ) -> MemoryResult<()> {
        self.append_entries(file, scope, topic, std::slice::from_ref(entry), None)
    }

    fn append_entries(
        &self,
        file: &Path,
        scope: MemoryScope,
        topic: Option<&str>,
        entries: &[MemoryEntry],
        supersedes: Option<&str>,
    ) -> MemoryResult<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let existing = read_optional_text(file)?
            .filter(|text| !text.trim().is_empty())
            .unwrap_or_else(|| build_new_file(scope, topic));
        let mut content = existing;
        if !content.ends_with('\n') {
            content.push('\n');
        }
        if !content.ends_with("\n\n") {
            content.push('\n');
        }
        for entry in entries {
            content.push_str(&render_replacement(entry, supersedes));
            content.push('\n');
        }
        write_text_atomic(file, &content)
    }

    /// Replace one fact line, located by entry id rather than a cached line
    /// number so concurrent manual edits cannot corrupt a different entry.
    fn rewrite_entry(&self, file: &Path, entry: &MemoryEntry) -> MemoryResult<()> {
        let content = read_optional_text(file)?
            .ok_or_else(|| MemoryError::NotFound(format!("memory file {}", file.display())))?;
        let mut lines: Vec<String> = content.split('\n').map(|line| line.to_string()).collect();
        let Some(line_index) = find_fact_line(&lines, &entry.id) else {
            return Err(MemoryError::NotFound(entry.id.clone()));
        };
        let supersedes = parse_fact_line(&lines[line_index], entry.scope).and_then(|(_, old)| old);
        lines[line_index] = render_replacement(entry, supersedes.as_deref());
        let updated = join_lines(&lines);
        write_text_atomic(file, &updated)
    }

    fn record_forgotten_import(&self, scope: MemoryScope, id: &str) -> MemoryResult<()> {
        let Some(root) = self.roots.root_for(scope) else {
            return Ok(());
        };
        let mut ledger = read_import_ledger(root)?;
        if !ledger.forgotten.iter().any(|value| value == id) {
            ledger.forgotten.push(id.to_string());
            ledger.forgotten.sort();
            let path = root.join(MEMORY_IMPORT_LEDGER_FILE_NAME);
            let encoded = serde_json::to_string_pretty(&ledger)?;
            write_text_atomic(&path, &format!("{encoded}\n"))?;
        }
        Ok(())
    }
}

fn build_entry(scope: MemoryScope, request: &MemoryRememberRequest) -> MemoryResult<MemoryEntry> {
    let text = normalize_entry_text(&request.text)?;
    let now = now_rfc3339();
    let title = match request.title.as_deref() {
        Some(title) if !title.trim().is_empty() => truncate_chars(
            &normalize_whitespace(title),
            MEMORY_ENTRY_TITLE_MAX_CHARS,
            "…",
        ),
        _ => derive_title(&text),
    };
    let mut tags: Vec<String> = request
        .tags
        .iter()
        .map(|tag| normalize_whitespace(tag).to_lowercase())
        .filter(|tag| !tag.is_empty())
        .collect();
    tags.sort();
    tags.dedup();
    Ok(MemoryEntry {
        id: format!("mem_{}", uuid::Uuid::new_v4().simple()),
        scope,
        title,
        text,
        durability: request.durability.unwrap_or(MemoryDurability::Evergreen),
        pinned: request.pinned,
        tags,
        source: request
            .source
            .as_deref()
            .map(normalize_whitespace)
            .filter(|value| !value.is_empty()),
        created_at: now.clone(),
        updated_at: now,
        superseded_by: None,
        superseded_at: None,
    })
}

// An explicit topic wins; otherwise keep observations out of the rule summary file.
// Prefer a meaningful tag over plumbing tags. Untagged observations share a monthly
// journal rather than generating a new topic per fact (or one ever-growing file).
fn topic_for_entry(request: &MemoryRememberRequest, entry: &MemoryEntry) -> Option<String> {
    request
        .topic
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            (entry.durability == MemoryDurability::Episodic).then(|| {
                entry
                    .tags
                    .iter()
                    .find(|tag| tag.as_str() != "auto-digest")
                    .cloned()
                    .unwrap_or_else(|| format!("episodic-{}", &entry.created_at[..7]))
            })
        })
}

fn normalize_entry_text(text: &str) -> MemoryResult<String> {
    let normalized = normalize_whitespace(text);
    let length = normalized.chars().count();
    if length == 0 {
        return Err(MemoryError::InvalidEntry(
            "memory text must not be empty".to_string(),
        ));
    }
    if length > MEMORY_ENTRY_TEXT_MAX_CHARS {
        return Err(MemoryError::InvalidEntry(format!(
            "memory text exceeds the {MEMORY_ENTRY_TEXT_MAX_CHARS} character limit"
        )));
    }
    Ok(normalized)
}

fn durability_rank(durability: MemoryDurability) -> u8 {
    match durability {
        MemoryDurability::Evergreen => 0,
        MemoryDurability::Episodic => 1,
    }
}

/// Canonical fact line. `created_at` supplies the human-readable date prefix;
/// the JSON trailer stays invisible when rendered.
pub fn render_fact_line(entry: &MemoryEntry) -> String {
    render_replacement(entry, None)
}

fn render_replacement(entry: &MemoryEntry, supersedes: Option<&str>) -> String {
    let mut meta = FactMeta::from_entry(entry);
    meta.supersedes = supersedes.map(str::to_owned);
    let json = serde_json::to_string(&meta)
        .unwrap_or_else(|_| "{}".to_string())
        // A metadata value containing the marker would make `rfind` select it
        // instead of the real trailer start. `\u003c` decodes back to `<`.
        .replace(FACT_MARKER, "\\u003c!-- flint:");
    let date = parse_rfc3339(&entry.created_at)
        .map(|value| value.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "0000-00-00".to_string());
    format!(
        "- {date} — {text} {marker}{json}{suffix}",
        text = escape_inline(&entry.text),
        marker = FACT_MARKER,
        suffix = FACT_SUFFIX
    )
}

fn parse_fact_line(line: &str, scope: MemoryScope) -> Option<(MemoryEntry, Option<String>)> {
    let marker_index = line.rfind(FACT_MARKER)?;
    let after_marker = line[marker_index + FACT_MARKER.len()..].trim_end();
    let json = after_marker.strip_suffix(FACT_SUFFIX)?.trim();
    let mut meta: FactMeta = serde_json::from_str(json).ok()?;
    let supersedes = meta.supersedes.take();
    if meta.id.trim().is_empty() {
        return None;
    }
    let before = line[..marker_index].trim_end();
    let before = before
        .strip_prefix("- ")
        .or_else(|| before.strip_prefix("* "))
        .unwrap_or(before);
    let text = unescape_inline(strip_date_prefix(before).trim());
    if text.is_empty() {
        return None;
    }
    let mut entry = meta.into_entry(scope, text);
    if entry.created_at.trim().is_empty() {
        entry.created_at = now_rfc3339();
    }
    if entry.updated_at.trim().is_empty() {
        entry.updated_at = entry.created_at.clone();
    }
    Some((entry, supersedes))
}

fn strip_date_prefix(value: &str) -> &str {
    let Some((date, rest)) = value.split_once(" — ") else {
        return value;
    };
    let looks_like_date = date.len() == 10
        && date.as_bytes().get(4) == Some(&b'-')
        && date.as_bytes().get(7) == Some(&b'-')
        && date
            .chars()
            .filter(|character| character.is_ascii_digit())
            .count()
            == 8;
    if looks_like_date {
        rest
    } else {
        value
    }
}

fn is_imported_source(source: &str) -> bool {
    source == IMPORTED_SOURCE_AGENTS || source == IMPORTED_SOURCE_SOUL
}

fn parse_file(path: &Path, scope: MemoryScope, root: &Path) -> MemoryResult<Option<ParsedFile>> {
    let Some(content) = read_optional_text(path)? else {
        return Ok(None);
    };
    let lines: Vec<String> = content.split('\n').map(|line| line.to_string()).collect();
    if let Some(header_scope) = parse_header(lines.as_slice()).0 {
        if header_scope != scope {
            warn!(
                "memory: file {} declares scope {} but lives in the {} scope; using directory scope",
                relative_path(root, path),
                header_scope.as_str(),
                scope.as_str()
            );
        }
    }
    let mut entries = Vec::new();
    let mut replacements = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if !line.contains(FACT_MARKER) {
            continue;
        }
        match parse_fact_line(line, scope) {
            Some((entry, old)) => {
                if let Some(old) = old.filter(|id| !id.is_empty() && id != &entry.id) {
                    replacements.push((old, entry.id.clone(), entry.created_at.clone()));
                }
                entries.push((index, entry));
            }
            None => warn!(
                "memory: skipped malformed fact line {} in {}",
                index + 1,
                relative_path(root, path)
            ),
        }
    }
    Ok(Some(ParsedFile {
        lines,
        entries,
        replacements,
    }))
}

/// Returns the declared scope and the index of the first body line.
fn parse_header(lines: &[String]) -> (Option<MemoryScope>, usize) {
    if lines.first().map(|line| line.trim()) != Some("---") {
        return (None, 0);
    }
    let mut scope = None;
    for (index, line) in lines.iter().enumerate().skip(1).take(40) {
        let trimmed = line.trim();
        if trimmed == "---" {
            return (scope, index + 1);
        }
        if let Some(value) = trimmed.strip_prefix("scope:") {
            scope = MemoryScope::parse(value);
        }
    }
    (scope, 0)
}

fn build_new_file(scope: MemoryScope, topic: Option<&str>) -> String {
    let kind = if topic.is_some() { "topic" } else { "index" };
    let mut header = format!(
        "---\nflint_memory_schema: {MEMORY_SCHEMA_VERSION}\nscope: {scope}\nkind: {kind}\n",
        scope = scope.as_str(),
    );
    if let Some(topic) = topic {
        header.push_str(&format!("topic: {topic}\n"));
    }
    header.push_str(&format!("updated_at: {}\n---\n", now_rfc3339()));
    let title = match topic {
        Some(topic) => format!("\n# Topic: {topic}\n"),
        None => format!("\n# {} memory\n", scope.label()),
    };
    format!("{header}{title}\n")
}

fn join_lines(lines: &[String]) -> String {
    let mut joined = lines.join("\n");
    if !joined.ends_with('\n') {
        joined.push('\n');
    }
    joined
}

fn find_fact_line(lines: &[String], id: &str) -> Option<usize> {
    lines.iter().position(|line| {
        line.contains(FACT_MARKER)
            && line
                .rfind(FACT_MARKER)
                .and_then(|marker_index| {
                    line[marker_index + FACT_MARKER.len()..]
                        .trim_end()
                        .strip_suffix(FACT_SUFFIX)
                })
                .and_then(|json| serde_json::from_str::<FactMeta>(json.trim()).ok())
                .map(|meta| meta.id == id)
                .unwrap_or(false)
    })
}

fn extract_bullets(content: &str) -> Vec<String> {
    let mut bullets = Vec::new();
    let mut in_fence = false;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        let Some(rest) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
        else {
            continue;
        };
        let bullet = normalize_whitespace(rest);
        if bullet.chars().count() < 8 {
            continue;
        }
        if bullet.starts_with("[ ]") || bullet.starts_with("[x]") || bullet.starts_with("[X]") {
            continue;
        }
        bullets.push(truncate_chars(&bullet, EXTERNAL_BULLET_MAX_CHARS, "…"));
    }
    bullets
}

fn read_import_ledger(root: &Path) -> MemoryResult<ImportLedger> {
    let path = root.join(MEMORY_IMPORT_LEDGER_FILE_NAME);
    let Some(content) = read_optional_text(&path)? else {
        return Ok(ImportLedger::default());
    };
    match serde_json::from_str::<ImportLedger>(&content) {
        Ok(ledger) => Ok(ledger),
        Err(error) => {
            // Resetting this ledger would resurrect facts the user explicitly
            // forgot, and would overwrite the damaged file with a shorter one.
            // Report it and leave the file untouched.
            warn!(
                "memory: unreadable import ledger {}: {}",
                path.display(),
                error
            );
            Err(MemoryError::Other(format!(
                "memory import ledger {} is not valid JSON: {error}",
                path.display()
            )))
        }
    }
}

fn relative_path(root: &Path, file: &Path) -> String {
    file.strip_prefix(root)
        .unwrap_or(file)
        .to_string_lossy()
        .replace('\\', "/")
}

#[cfg(test)]
static BODY_READS: LazyLock<Mutex<BTreeMap<PathBuf, Arc<std::sync::atomic::AtomicUsize>>>> =
    LazyLock::new(Mutex::default);
#[cfg(test)]
pub(crate) fn watch_body(path: &Path) -> Arc<std::sync::atomic::AtomicUsize> {
    let counter = Arc::default();
    BODY_READS
        .lock()
        .unwrap()
        .insert(path.canonicalize().unwrap(), Arc::clone(&counter));
    counter
}

fn read_optional_text(path: &Path) -> MemoryResult<Option<String>> {
    match fs::read_to_string(path) {
        Ok(content) => {
            #[cfg(test)]
            if let Some(count) = BODY_READS.lock().unwrap().get(path) {
                count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            Ok(Some(content))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(MemoryError::io("read", path, error)),
    }
}

fn create_dir(path: &Path) -> MemoryResult<()> {
    fs::create_dir_all(path).map_err(|error| MemoryError::io("create directory", path, error))
}

/// Atomic replacement: write a sibling temp file, fsync it, then rename over the
/// target. Retried for transient Windows sharing violations.
pub fn write_text_atomic(path: &Path, content: &str) -> MemoryResult<()> {
    let parent = path.parent().ok_or_else(|| {
        MemoryError::InvalidEntry(format!("path has no parent: {}", path.display()))
    })?;
    create_dir(parent)?;
    // Concurrent writers in one process can see the same clock tick on Windows.
    // Reserve each sibling exclusively; a failed reservation never owns cleanup.
    let mut last_error = None;
    for attempt in 0..WRITE_RETRY_ATTEMPTS {
        let temp_path = parent.join(format!(".memory-{}.tmp", uuid::Uuid::new_v4().simple()));
        match write_and_rename(&temp_path, path, content) {
            Ok(()) => return Ok(()),
            Err(error) if is_retryable_write_error(&error) => {
                last_error = Some(error);
                thread::sleep(retry_delay(attempt));
            }
            Err(error) => return Err(MemoryError::io("write", path, error)),
        }
    }
    Err(MemoryError::io(
        "write",
        path,
        last_error.unwrap_or_else(|| std::io::Error::other("atomic write failed")),
    ))
}

fn write_and_rename(temp_path: &Path, target: &Path, content: &str) -> std::io::Result<()> {
    let mut file = fs::File::create_new(temp_path)?;
    let result = (move || {
        file.write_all(content.as_bytes())?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        fs::rename(temp_path, target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp_path);
    }
    result
}

fn is_retryable_write_error(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::PermissionDenied
            | std::io::ErrorKind::WouldBlock
            | std::io::ErrorKind::Interrupted
            | std::io::ErrorKind::TimedOut
            | std::io::ErrorKind::AlreadyExists
            | std::io::ErrorKind::Other
    )
}

fn retry_delay(attempt: usize) -> Duration {
    Duration::from_millis(20 * (1u64 << attempt.min(5)))
}

#[cfg(test)]
mod cross_process_tests {
    use super::*;

    #[test]
    fn atomic_writer_does_not_truncate_or_remove_another_writers_sibling() {
        let dir = tempfile::tempdir().unwrap();
        let sibling = dir.path().join(".occupied.tmp");
        let target = dir.path().join("assistant.md");
        fs::write(&sibling, "in progress").unwrap();
        fs::write(&target, "published").unwrap();
        let error = write_and_rename(&sibling, &target, "contender").unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&sibling).unwrap(), "in progress");
        assert_eq!(fs::read_to_string(&target).unwrap(), "published");

        let owned = dir.path().join(".owned.tmp");
        assert!(write_and_rename(&owned, dir.path(), "cannot replace a directory").is_err());
        assert!(!owned.exists());
    }

    #[test]
    fn concurrent_hosts_preserve_both_writes() {
        const ROOT: &str = "FLINT_MEMORY2_TEST_WRITER_ROOT";
        const WRITER: &str = "FLINT_MEMORY2_TEST_WRITER_ID";
        if let Some(root) = std::env::var_os(ROOT) {
            let root = PathBuf::from(root);
            let id = std::env::var(WRITER).unwrap();
            let store = MarkdownStore::new(MemoryRoots::new(&root));
            fs::write(root.join(format!("ready-{id}")), []).unwrap();
            store
                .remember(&MemoryRememberRequest {
                    text: id,
                    topic: Some("shared".into()),
                    ..Default::default()
                })
                .unwrap();
            return;
        }

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let store = MarkdownStore::new(MemoryRoots::new(root));
        let held = store.lock_scope(MemoryScope::Global).unwrap();
        let mut writers = ["first writer", "second writer"].map(|id| {
            flint_host_paths::create_command(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "markdown_store::cross_process_tests::concurrent_hosts_preserve_both_writes",
                ])
                .env(ROOT, root)
                .env(WRITER, id)
                .spawn()
                .unwrap()
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        while !["ready-first writer", "ready-second writer"]
            .iter()
            .all(|p| root.join(p).exists())
        {
            assert!(
                std::time::Instant::now() < deadline,
                "writer failed to start"
            );
            thread::sleep(Duration::from_millis(10));
        }
        // Neither independent host may publish a fact while the lock is held.
        thread::sleep(Duration::from_millis(100));
        assert!(store.scan_all().unwrap().entries.is_empty());
        drop(held);
        for writer in &mut writers {
            assert!(writer.wait().unwrap().success());
        }
        let mut facts: Vec<_> = store
            .scan_all()
            .unwrap()
            .entries
            .into_iter()
            .map(|located| located.entry.text)
            .collect();
        facts.sort();
        assert_eq!(facts, ["first writer", "second writer"]);
    }
}

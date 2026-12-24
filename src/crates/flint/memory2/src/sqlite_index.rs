//! Derived SQLite index for Memory 2.0.
//!
//! The index is disposable: Markdown owns every fact, so any read failure or
//! schema change is repaired by rebuilding from the store. Two retrieval
//! signals live here:
//!
//! * FTS5 (trigram tokenizer) for keyword and CJK substring search with BM25
//!   ranking. When SQLite rejects the trigram tokenizer, the index degrades to
//!   SQL `LIKE` and reports the degradation instead of failing.
//! * A content-addressed embedding table keyed by `(entry_id, model)`. Rows
//!   store the hash of the entry text they were produced from, so unchanged
//!   entries are never re-embedded after a restart or a model change.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use log::{debug, warn};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};

use crate::error::{MemoryError, MemoryResult};
use crate::hybrid_search::{Ranked, SemanticCandidate};
use crate::markdown_store::{MarkdownSnapshot, MemoryScan, ScopeFiles, SourceFile};
use crate::text::{cosine_similarity, query_terms, sha256_hex, tokenize_query_terms};
use crate::types::{now_rfc3339, LastConsolidation, MemoryDurability, MemoryEntry, MemoryScope};

/// Version 2 adds `entries.scope_key`, which isolates rows that share a scope
/// name but belong to different workspaces or sessions.
/// Version 3 records the source file for incremental reconciliation.
pub const INDEX_SCHEMA_VERSION: i64 = 3;
const FTS_WEIGHT_TITLE: f64 = 8.0;
const FTS_WEIGHT_TEXT: f64 = 4.0;
const FTS_WEIGHT_TAGS: f64 = 3.0;
const TAG_SEPARATOR: char = '\u{1f}';
const EMBEDDING_META_KEY: &str = "embedding_fingerprint";
const LAST_CONSOLIDATION_META_KEY: &str = "last_consolidation";

const ENTRY_COLUMNS: &str = "e.id, e.scope, e.title, e.text, e.durability, e.pinned, e.tags, \
e.source, e.created_at, e.updated_at, e.superseded_by, e.superseded_at";

// Only stored classifications are priors; do not guess policy from prose.
const HARD_RULE: &str =
    "(e.pinned OR e.durability='evergreen' OR e.source IN ('AGENTS.md','SOUL.md')
    OR instr(char(31)||e.tags||char(31),char(31)||'rule'||char(31))>0
    OR instr(char(31)||e.tags||char(31),char(31)||'rules'||char(31))>0)";

/// Shared scope/history/tier constraints for all retrieval lanes.
#[derive(Clone, Copy)]
pub(crate) struct Selection<'a> {
    pub query: &'a str,
    pub keys: &'a [(MemoryScope, String)],
    pub history: bool,
    pub durability: Option<MemoryDurability>,
    pub limit: usize,
}

pub(crate) struct QueryVector {
    pub model: String,
    pub fingerprint: String,
    pub vector: Vec<f32>,
}

#[derive(Debug, Clone)]
pub struct KeywordHit {
    pub entry: MemoryEntry,
    pub score: f32,
    pub rank: usize,
}

#[derive(Debug, Clone)]
pub struct StoredVector {
    pub vector: Vec<f32>,
    pub content_hash: String,
}

#[derive(Debug, Clone, Default)]
pub struct IndexStats {
    pub entries: usize,
    pub embedded: usize,
    pub fts_enabled: bool,
    pub path: PathBuf,
}

pub struct SqliteIndex {
    conn: Connection,
    fts_enabled: bool,
    path: PathBuf,
}

impl SqliteIndex {
    pub fn open(path: &Path) -> MemoryResult<Self> {
        let conn = if path == Path::new(":memory:") {
            Connection::open_in_memory()?
        } else {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|error| MemoryError::io("create index directory", parent, error))?;
            }
            Connection::open(path)?
        };
        conn.busy_timeout(std::time::Duration::from_millis(5_000))?;
        let mut index = Self {
            conn,
            fts_enabled: false,
            path: path.to_path_buf(),
        };
        index.initialize()?;
        Ok(index)
    }

    /// No CREATE, migrations, WAL mode changes or writer connection on lookup.
    pub(crate) fn read_only(path: &Path) -> MemoryResult<Option<Self>> {
        match std::fs::metadata(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(MemoryError::io("stat memory index", path, e)),
            Ok(_) => {}
        }
        let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        conn.busy_timeout(std::time::Duration::ZERO)?;
        conn.execute_batch("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN DEFERRED;")?;
        let fts_enabled = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='entries_fts')",
            [],
            |r| r.get(0),
        )?;
        Ok(Some(Self {
            conn,
            fts_enabled,
            path: path.to_path_buf(),
        }))
    }

    /// Compare manifests within the same WAL read transaction used for ranking.
    /// Legacy or incomplete indexes fall back to the authoritative RAM snapshot.
    pub(crate) fn covers(&self, snapshot: &MarkdownSnapshot) -> MemoryResult<bool> {
        let mut stmt = self
            .conn
            .prepare("SELECT path,version FROM indexed_files WHERE scope=? AND scope_key=?")?;
        for root in &snapshot.0 {
            let mut rows = stmt.query(params![root.scope.as_str(), root.key])?;
            let mut count = 0;
            while let Some(row) = rows.next()? {
                let path: String = row.get(0)?;
                let version: String = row.get(1)?;
                if !root.files.get(&path).is_some_and(|f| f.version == version) {
                    return Ok(false);
                }
                count += 1;
            }
            if count != root.files.len() || self.conn.query_row("SELECT EXISTS(SELECT 1 FROM entries WHERE scope=? AND scope_key=? AND file_path='')",
                params![root.scope.as_str(),root.key],|r|r.get::<_,bool>(0))? { return Ok(false); }
        }
        Ok(true)
    }

    fn initialize(&mut self) -> MemoryResult<()> {
        self.conn.execute_batch(
            "PRAGMA temp_store = MEMORY;
             PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS meta (
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS entries (
                 id TEXT PRIMARY KEY,
                 scope TEXT NOT NULL,
                 scope_key TEXT NOT NULL,
                 file_path TEXT NOT NULL DEFAULT '',
                 title TEXT NOT NULL,
                 text TEXT NOT NULL,
                 durability TEXT NOT NULL,
                 pinned INTEGER NOT NULL DEFAULT 0,
                 tags TEXT NOT NULL DEFAULT '',
                 source TEXT,
                 created_at TEXT NOT NULL,
                 updated_at TEXT NOT NULL,
                 superseded_by TEXT,
                 superseded_at TEXT,
                 content_hash TEXT NOT NULL,
                 indexed_at TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS entries_scope_idx ON entries(scope);
             CREATE INDEX IF NOT EXISTS entries_updated_idx ON entries(updated_at);
             CREATE INDEX IF NOT EXISTS entries_updated_id_idx ON entries(updated_at DESC, id DESC);
             CREATE TABLE IF NOT EXISTS indexed_files (
                 scope TEXT NOT NULL, scope_key TEXT NOT NULL, path TEXT NOT NULL,
                 version TEXT NOT NULL, PRIMARY KEY(scope, scope_key, path)
             );
             CREATE TABLE IF NOT EXISTS embeddings (
                 entry_id TEXT NOT NULL,
                 model TEXT NOT NULL,
                 content_hash TEXT NOT NULL,
                 dimensions INTEGER NOT NULL,
                 vector BLOB NOT NULL,
                 updated_at TEXT NOT NULL,
                 PRIMARY KEY (entry_id, model)
             );
             CREATE TABLE IF NOT EXISTS entry_access (
                 entry_id TEXT PRIMARY KEY,
                 last_accessed_at TEXT NOT NULL,
                 access_count INTEGER NOT NULL DEFAULT 0
             );",
        )?;
        self.ensure_scope_key_column()?;
        if !self.table_has_column("file_path")? {
            if let Err(error) = self
                .conn
                .execute_batch("ALTER TABLE entries ADD COLUMN file_path TEXT NOT NULL DEFAULT '';")
            {
                if !self.table_has_column("file_path")? {
                    return Err(error.into());
                }
            }
        }
        self.conn.execute_batch(
            // Other installed versions may still write the v2 columns or rebuild
            // a root. Never let their row changes leave a v3 manifest looking fresh.
            "CREATE INDEX IF NOT EXISTS entries_file_idx ON entries(scope, scope_key, file_path);
             CREATE TRIGGER IF NOT EXISTS entries_file_ad AFTER DELETE ON entries BEGIN
                UPDATE indexed_files SET version='' WHERE scope=OLD.scope AND scope_key=OLD.scope_key AND path=OLD.file_path AND version<>'';
             END;
             CREATE TRIGGER IF NOT EXISTS entries_file_au AFTER UPDATE ON entries BEGIN
                UPDATE indexed_files SET version='' WHERE scope=OLD.scope AND scope_key=OLD.scope_key AND path=OLD.file_path AND version<>'';
             END;",
        )?;

        let fts_sql = "CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
                 title, text, tags,
                 content='entries', content_rowid='rowid',
                 tokenize='trigram'
             );";
        self.fts_enabled = match self.conn.execute_batch(fts_sql) {
            Ok(()) => true,
            Err(error) => {
                warn!(
                    "memory: FTS5 trigram index unavailable, falling back to LIKE search: {error}"
                );
                false
            }
        };

        if self.fts_enabled {
            self.conn.execute_batch(
                "CREATE TRIGGER IF NOT EXISTS entries_fts_ai AFTER INSERT ON entries BEGIN
                     INSERT INTO entries_fts(rowid, title, text, tags)
                     VALUES (new.rowid, new.title, new.text, new.tags);
                 END;
                 CREATE TRIGGER IF NOT EXISTS entries_fts_ad AFTER DELETE ON entries BEGIN
                     INSERT INTO entries_fts(entries_fts, rowid, title, text, tags)
                     VALUES ('delete', old.rowid, old.title, old.text, old.tags);
                 END;
                 CREATE TRIGGER IF NOT EXISTS entries_fts_au AFTER UPDATE ON entries BEGIN
                     INSERT INTO entries_fts(entries_fts, rowid, title, text, tags)
                     VALUES ('delete', old.rowid, old.title, old.text, old.tags);
                     INSERT INTO entries_fts(rowid, title, text, tags)
                     VALUES (new.rowid, new.title, new.text, new.tags);
                 END;",
            )?;
            let built = self
                .get_meta("fts_built_version")?
                .and_then(|value| value.parse::<i64>().ok())
                .unwrap_or(0);
            if built < INDEX_SCHEMA_VERSION {
                self.conn
                    .execute_batch("INSERT INTO entries_fts(entries_fts) VALUES('rebuild');")?;
                self.set_meta("fts_built_version", &INDEX_SCHEMA_VERSION.to_string())?;
            }
        }

        self.set_meta("schema_version", &INDEX_SCHEMA_VERSION.to_string())?;
        Ok(())
    }

    /// Upgrade a version-1 index in place. Rows written before root scoping
    /// cannot be attributed to a workspace, so they are dropped; Markdown is
    /// still the source of truth and repopulates them on the next sync.
    fn ensure_scope_key_column(&mut self) -> MemoryResult<()> {
        if !self.table_has_column("scope_key")? {
            // Another process may migrate the shared index at the same moment.
            // Re-check before surfacing the duplicate-column error.
            if let Err(error) = self
                .conn
                .execute_batch("ALTER TABLE entries ADD COLUMN scope_key TEXT NOT NULL DEFAULT '';")
            {
                if !self.table_has_column("scope_key")? {
                    return Err(error.into());
                }
            }
        }
        // Unattributed rows are leftovers from the version-1 schema. Delete them
        // on every open so a crash between `ALTER TABLE` and the cleanup cannot
        // leave rows that no root predicate can ever match or reconcile.
        self.conn
            .execute_batch("DELETE FROM entries WHERE scope_key = '';")?;
        self.conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS entries_scope_key_idx ON entries(scope, scope_key);",
        )?;
        Ok(())
    }

    fn table_has_column(&self, column: &str) -> MemoryResult<bool> {
        let mut statement = self.conn.prepare("PRAGMA table_info(entries)")?;
        let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
        for row in rows {
            if row? == column {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn fts_enabled(&self) -> bool {
        self.fts_enabled
    }

    /// Reconcile the index with the Markdown scan. Returns the number of entries
    /// whose row (and therefore embeddable text) changed.
    pub fn sync(&mut self, scan: &MemoryScan) -> MemoryResult<usize> {
        self.sync_snapshot(&Self::unstamped(scan))
    }

    fn unstamped(scan: &MemoryScan) -> MarkdownSnapshot {
        // Compatibility API for callers supplying an owned scan without filesystem stamps.
        let mut roots = Vec::new();
        for (scope, key) in &scan.scope_keys {
            let mut groups: BTreeMap<String, Vec<_>> = BTreeMap::new();
            for row in scan
                .entries
                .iter()
                .filter(|r| r.entry.scope == *scope && r.scope_key == *key)
            {
                groups
                    .entry(row.relative_path.clone())
                    .or_default()
                    .push(row.clone());
            }
            let files = groups
                .into_iter()
                .map(|(path, entries)| {
                    (
                        path,
                        Arc::new(SourceFile {
                            entries,
                            ..Default::default()
                        }),
                    )
                })
                .collect();
            roots.push(Arc::new(ScopeFiles {
                scope: *scope,
                key: key.clone(),
                files,
            }));
        }
        MarkdownSnapshot(roots)
    }

    /// Reconcile only changed, newly discovered or removed files in the supplied roots.
    /// Stamps and row ownership commit together, including on first use of a v2 index.
    pub(crate) fn sync_snapshot(&mut self, snapshot: &MarkdownSnapshot) -> MemoryResult<usize> {
        self.reconcile(snapshot, false)
    }

    pub(crate) fn rebuild_snapshot(&mut self, snapshot: &MarkdownSnapshot) -> MemoryResult<usize> {
        self.reconcile(snapshot, true)
    }

    fn reconcile(&mut self, snapshot: &MarkdownSnapshot, repair: bool) -> MemoryResult<usize> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let now = now_rfc3339();
        let mut changed = 0;
        let mut removed = HashSet::new();
        let mut stamps = Vec::new();
        {
            let mut versions = tx
                .prepare("SELECT path, version FROM indexed_files WHERE scope=? AND scope_key=?")?;
            let mut ids =
                tx.prepare("SELECT id FROM entries WHERE scope=? AND scope_key=? AND file_path=?")?;
            let mut delete = tx.prepare(
                "DELETE FROM entries WHERE id=? AND scope=? AND scope_key=? AND file_path=?",
            )?;
            let mut put = tx.prepare(
                "INSERT INTO entries (id, scope, scope_key, file_path, title, text, durability, pinned,
                     tags, source, created_at, updated_at, superseded_by, superseded_at, content_hash, indexed_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)
                 ON CONFLICT(id) DO UPDATE SET scope=excluded.scope, scope_key=excluded.scope_key,
                     file_path=excluded.file_path, title=excluded.title, text=excluded.text,
                     durability=excluded.durability, pinned=excluded.pinned, tags=excluded.tags,
                     source=excluded.source, created_at=excluded.created_at, updated_at=excluded.updated_at,
                     superseded_by=excluded.superseded_by, superseded_at=excluded.superseded_at,
                     content_hash=excluded.content_hash, indexed_at=excluded.indexed_at
                 WHERE ?17 OR entries.content_hash <> excluded.content_hash OR entries.scope_key <> excluded.scope_key
                    OR entries.file_path <> excluded.file_path OR entries.scope <> excluded.scope"
            )?;
            for root in &snapshot.0 {
                let scope = root.scope.as_str();
                let mut old: BTreeMap<String, String> = versions
                    .query_map(params![scope, root.key], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                // Empty path: unattributed rows from a previous build. Adopt surviving
                // rows by id before deleting any remaining legacy rows.
                let legacy: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM entries WHERE scope=? AND scope_key=? AND file_path='')",
                    params![scope,root.key],|r| r.get(0))?;
                if repair {
                    // A broken/missing manifest is itself repairable; do not leave
                    // rows for a vanished file just because its stamp is missing.
                    let mut paths=tx.prepare("SELECT DISTINCT file_path FROM entries WHERE scope=? AND scope_key=? AND file_path<>''")?;
                    for path in
                        paths.query_map(params![scope, root.key], |r| r.get::<_, String>(0))?
                    {
                        old.entry(path?).or_default();
                    }
                }
                let mut obsolete = Vec::new();
                for (path, file) in &root.files {
                    if old.remove(path).as_ref() == Some(&file.version)
                        && !file.version.is_empty()
                        && !repair
                        && !legacy
                    {
                        continue;
                    }
                    let mut stale: HashSet<String> = ids
                        .query_map(params![scope, root.key, path], |r| r.get(0))?
                        .collect::<rusqlite::Result<_>>()?;
                    for located in &file.entries {
                        let e = &located.entry;
                        stale.remove(&e.id);
                        changed += put.execute(params![
                            e.id,
                            scope,
                            root.key,
                            path,
                            e.title,
                            e.text,
                            e.durability.as_str(),
                            e.pinned,
                            join_tags(&e.tags),
                            e.source,
                            e.created_at,
                            e.updated_at,
                            e.superseded_by,
                            e.superseded_at,
                            entry_content_hash(e)?,
                            now,
                            repair
                        ])?;
                    }
                    obsolete.extend(stale.into_iter().map(|id| (path.clone(), id)));
                    stamps.push((scope, &root.key, path, &file.version));
                }
                for path in old.keys().map(String::as_str).chain(std::iter::once("")) {
                    for id in
                        ids.query_map(params![scope, root.key, path], |r| r.get::<_, String>(0))?
                    {
                        obsolete.push((path.to_owned(), id?));
                    }
                    if !path.is_empty() {
                        tx.execute(
                            "DELETE FROM indexed_files WHERE scope=? AND scope_key=? AND path=?",
                            params![scope, root.key, path],
                        )?;
                    }
                }
                for (path, id) in obsolete {
                    changed += delete.execute(params![id, scope, root.key, path])?;
                    removed.insert(id);
                }
            }
        }
        // Row triggers invalidate old owners. Publish the new file stamps only
        // after every row move/delete, in this same transaction.
        {
            let mut stamp=tx.prepare("INSERT OR REPLACE INTO indexed_files(scope,scope_key,path,version) VALUES(?,?,?,?)")?;
            for (scope, key, path, version) in stamps {
                stamp.execute(params![scope, key, path, version])?;
            }
        }
        // Moves retain vectors and access history; forget cleans only affected ids.
        for id in removed {
            tx.execute("DELETE FROM embeddings WHERE entry_id=?1 AND NOT EXISTS (SELECT 1 FROM entries WHERE id=?1)", [&id])?;
            tx.execute("DELETE FROM entry_access WHERE entry_id=?1 AND NOT EXISTS (SELECT 1 FROM entries WHERE id=?1)", [&id])?;
        }
        if repair && self.fts_enabled {
            tx.execute_batch("INSERT INTO entries_fts(entries_fts) VALUES('rebuild');")?;
        }
        tx.commit()?;
        if changed > 0 {
            debug!("memory: index sync updated {changed} entries");
        }
        Ok(changed)
    }

    pub fn rebuild(&mut self, scan: &MemoryScan) -> MemoryResult<usize> {
        self.rebuild_snapshot(&Self::unstamped(scan))
    }

    pub fn entry(&self, id: &str) -> MemoryResult<Option<MemoryEntry>> {
        let sql = format!("SELECT {ENTRY_COLUMNS} FROM entries e WHERE e.id = ?1");
        self.conn
            .query_row(&sql, params![id], row_to_entry)
            .optional()
            .map_err(MemoryError::from)
    }

    pub fn entries_by_ids(&self, ids: &[String]) -> MemoryResult<Vec<MemoryEntry>> {
        let mut entries = Vec::new();
        for chunk in ids.chunks(400) {
            if chunk.is_empty() {
                continue;
            }
            let placeholders = std::iter::repeat("?")
                .take(chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql =
                format!("SELECT {ENTRY_COLUMNS} FROM entries e WHERE e.id IN ({placeholders})");
            let mut statement = self.conn.prepare(&sql)?;
            let rows = statement.query_map(params_from_iter(chunk.iter()), row_to_entry)?;
            for row in rows {
                entries.push(row?);
            }
        }
        Ok(entries)
    }

    /// Keyword retrieval. Uses FTS5 BM25 when every whitespace term is at least
    /// three characters (the trigram minimum); otherwise it falls back to
    /// `LIKE` so short CJK terms still match.
    pub fn search_keyword(
        &self,
        query: &str,
        scope_keys: &[(MemoryScope, String)],
        include_superseded: bool,
        durability: Option<MemoryDurability>,
        limit: usize,
    ) -> MemoryResult<Vec<KeywordHit>> {
        self.keyword_lane(
            query,
            scope_keys,
            include_superseded,
            durability,
            limit,
            "1",
        )
    }

    pub(crate) fn keyword_pools(
        &self,
        selection: Selection<'_>,
    ) -> MemoryResult<Ranked<KeywordHit>> {
        let Selection {
            query,
            keys: scope_keys,
            history,
            durability,
            limit,
        } = selection;
        let general = self.search_keyword(query, scope_keys, history, durability, limit)?;
        let mut rules =
            self.keyword_lane(query, scope_keys, history, durability, limit, HARD_RULE)?;
        let mut context = self.keyword_lane(
            query,
            scope_keys,
            history,
            durability,
            limit,
            "e.scope IN ('project','assistant')",
        )?;
        // A topic slug is useful query evidence even if none of its facts repeat it.
        let (topic, mut values) = topic_predicate(query);
        let sql = format!(
            "SELECT {ENTRY_COLUMNS},coalesce({HARD_RULE},0) AS hard FROM entries e WHERE {topic} AND {}
            ORDER BY hard DESC, e.pinned DESC, e.updated_at DESC, e.id LIMIT ?",
            entry_predicate(scope_keys, history, durability)
        );
        values.extend(entry_params(scope_keys, durability));
        values.push((limit as i64).into());
        let mut stmt = self.conn.prepare(&sql)?;
        let mut seen: HashSet<_> = context.iter().map(|h| h.entry.id.clone()).collect();
        let mut seen_rules: HashSet<_> = rules.iter().map(|h| h.entry.id.clone()).collect();
        for (i, row) in stmt
            .query_map(params_from_iter(values), |r| {
                Ok((
                    row_to_entry(r)?,
                    r.get::<_, bool>(ENTRY_COLUMNS_COLUMN_COUNT - 1)?,
                ))
            })?
            .enumerate()
        {
            let (entry, hard) = row?;
            if hard && seen_rules.insert(entry.id.clone()) {
                rules.push(KeywordHit {
                    entry: entry.clone(),
                    score: 1.,
                    rank: i + 1,
                });
            }
            if seen.insert(entry.id.clone()) {
                context.push(KeywordHit {
                    entry,
                    score: 1.,
                    rank: i + 1,
                });
            }
        }
        Ok(Ranked {
            general,
            rules,
            context,
        })
    }

    fn keyword_lane(
        &self,
        query: &str,
        scope_keys: &[(MemoryScope, String)],
        include_superseded: bool,
        durability: Option<MemoryDurability>,
        limit: usize,
        facet: &str,
    ) -> MemoryResult<Vec<KeywordHit>> {
        let terms = query_terms(query);
        if terms.is_empty() || scope_keys.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let filter_sql = format!(
            "{} AND {facet}",
            entry_predicate(scope_keys, include_superseded, durability)
        );

        let use_fts = self.fts_enabled && terms.iter().all(|term| term.chars().count() >= 3);
        let mut entries: Vec<(MemoryEntry, f32)> = if use_fts {
            self.run_fts_query(&terms, " AND ", &filter_sql, scope_keys, durability, limit)?
        } else {
            self.run_like_query(&terms, " AND ", &filter_sql, scope_keys, durability, limit)?
        };

        // Relax multi-term queries from strict AND to scored OR when AND finds
        // nothing, so natural-language or multi-keyword queries still recall
        // partial matches without cloud embeddings.
        if entries.is_empty() && terms.len() > 1 {
            entries =
                self.run_like_query(&terms, " OR ", &filter_sql, scope_keys, durability, limit)?;
        }

        // For unspaced CJK phrases or compound queries where exact substring
        // matching found nothing, fall back to tokenized CJK bigrams / Latin
        // words via scored OR.
        if entries.is_empty() {
            let mut tokens: Vec<String> = tokenize_query_terms(query)
                .into_iter()
                .filter(|token| token.chars().count() >= 2)
                .collect();
            tokens.truncate(24);
            if !tokens.is_empty() && tokens != terms {
                entries = self.run_like_query(
                    &tokens,
                    " OR ",
                    &filter_sql,
                    scope_keys,
                    durability,
                    limit,
                )?;
            }
        }

        Ok(entries
            .into_iter()
            .enumerate()
            .map(|(rank, (entry, score))| KeywordHit {
                entry,
                score,
                rank: rank + 1,
            })
            .collect())
    }

    fn run_fts_query(
        &self,
        terms: &[String],
        combinator: &str,
        filter_sql: &str,
        scope_keys: &[(MemoryScope, String)],
        durability: Option<MemoryDurability>,
        limit: usize,
    ) -> MemoryResult<Vec<(MemoryEntry, f32)>> {
        let match_expression = terms
            .iter()
            .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(combinator);
        let sql = format!(
            "SELECT {ENTRY_COLUMNS}, bm25(entries_fts, {FTS_WEIGHT_TITLE}, {FTS_WEIGHT_TEXT}, {FTS_WEIGHT_TAGS}) AS rank
             FROM entries e
             JOIN entries_fts ON entries_fts.rowid = e.rowid
             WHERE entries_fts MATCH ? AND {filter_sql}
             ORDER BY rank ASC, e.pinned DESC, e.id ASC
             LIMIT ?"
        );
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        values.push(rusqlite::types::Value::Text(match_expression));
        push_scope_values(&mut values, scope_keys);
        if let Some(durability) = durability {
            values.push(rusqlite::types::Value::Text(
                durability.as_str().to_string(),
            ));
        }
        values.push(rusqlite::types::Value::Integer(limit as i64));
        let mut statement = self.conn.prepare(&sql)?;
        let rows = statement.query_map(params_from_iter(values.iter()), |row| {
            let entry = row_to_entry(row)?;
            let rank: f64 = row.get(ENTRY_COLUMNS_COLUMN_COUNT - 1)?;
            Ok((entry, rank))
        })?;
        let mut entries = Vec::new();
        for row in rows {
            let (entry, rank) = row?;
            // bm25 returns negative values; more negative means better.
            entries.push((entry, (-rank) as f32));
        }
        Ok(entries)
    }

    fn run_like_query(
        &self,
        terms: &[String],
        combinator: &str,
        filter_sql: &str,
        scope_keys: &[(MemoryScope, String)],
        durability: Option<MemoryDurability>,
        limit: usize,
    ) -> MemoryResult<Vec<(MemoryEntry, f32)>> {
        // Score before LIMIT, including short/CJK and relaxed OR queries.
        // Reuse numbered parameters in WHERE and ORDER BY so a broad match
        // does not materialize every matching Markdown body in Rust.
        let mut conditions = Vec::new();
        let mut scores = Vec::new();
        for i in 1..=terms.len() {
            let matches = ["e.title", "e.text", "e.tags"]
                .map(|field| format!(r"{field} LIKE ?{i} ESCAPE '\'"));
            conditions.push(format!("({})", matches.join(" OR ")));
            scores.push(format!(
                "(3.0*({})+({})+0.5*({}))",
                matches[0], matches[1], matches[2]
            ));
        }
        let sql = format!(
            "SELECT {ENTRY_COLUMNS}, ({})/{} AS relevance FROM entries e
            WHERE ({}) AND {filter_sql}
            ORDER BY relevance DESC,e.pinned DESC,e.updated_at DESC,e.id LIMIT ?",
            scores.join("+"),
            terms.len() * 3,
            conditions.join(combinator)
        );
        let mut values: Vec<rusqlite::types::Value> = terms
            .iter()
            .map(|term| format!("%{}%", escape_like(term)).into())
            .collect();
        values.extend(entry_params(scope_keys, durability));
        values.push((limit as i64).into());
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(values), |r| {
            Ok((
                row_to_entry(r)?,
                r.get::<_, f32>(ENTRY_COLUMNS_COLUMN_COUNT - 1)?,
            ))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Active (or all) entries in the given scopes, most recently updated first.
    /// Listing API only; semantic retrieval must score vectors before limiting.
    pub fn candidates_in_scopes(
        &self,
        scope_keys: &[(MemoryScope, String)],
        include_superseded: bool,
        durability: Option<MemoryDurability>,
        limit: usize,
    ) -> MemoryResult<Vec<MemoryEntry>> {
        if scope_keys.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut filters = vec![scope_predicate("e", scope_keys)];
        if !include_superseded {
            filters.push("e.superseded_by IS NULL AND e.superseded_at IS NULL".to_string());
        }
        if durability.is_some() {
            filters.push("e.durability = ?".to_string());
        }
        let sql = format!(
            "SELECT {ENTRY_COLUMNS} FROM entries e
             WHERE {}
             ORDER BY e.updated_at DESC
             LIMIT ?",
            filters.join(" AND ")
        );
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        push_scope_values(&mut values, scope_keys);
        if let Some(durability) = durability {
            values.push(rusqlite::types::Value::Text(
                durability.as_str().to_string(),
            ));
        }
        values.push(rusqlite::types::Value::Integer(limit as i64));
        let mut statement = self.conn.prepare(&sql)?;
        let rows = statement.query_map(params_from_iter(values.iter()), row_to_entry)?;
        let mut entries = Vec::new();
        for row in rows {
            entries.push(row?);
        }
        Ok(entries)
    }

    /// Stream *every* scoped vector of the selected model on a separate read-only
    /// connection. Check the authoritative RAM snapshot as well as the disk row:
    /// an external Markdown edit may not have reached the derived index yet.
    pub(crate) fn exact_semantic(
        &self,
        disk: &Self,
        selection: Selection<'_>,
        embedding: &QueryVector,
        keyword: &Ranked<KeywordHit>,
    ) -> MemoryResult<(Ranked<SemanticCandidate>, HashMap<String, Vec<f32>>)> {
        let Selection {
            query,
            keys,
            history,
            durability,
            limit,
        } = selection;
        let (topic, mut values) = topic_predicate(query);
        let facets =
            format!("coalesce({HARD_RULE},0), (e.scope IN ('project','assistant') OR {topic})");
        let filter = entry_predicate(keys, history, durability);

        // Common case: the manifest matched inside the vector reader's WAL
        // transaction. One streaming JOIN suffices. On a stale/legacy index
        // authorize each vector against the RAM revision by root, id and hash.
        let same_revision = std::ptr::eq(self, disk);
        let owners = if same_revision {
            None
        } else {
            values.extend(entry_params(keys, durability));
            let sql = format!(
                "SELECT e.id,e.scope_key,e.content_hash,{facets} FROM entries e WHERE {filter}"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let rows = stmt.query_map(params_from_iter(values.drain(..)), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, bool>(3)?,
                        r.get::<_, bool>(4)?,
                    ),
                ))
            })?;
            Some(rows.collect::<rusqlite::Result<HashMap<_, _>>>()?)
        };
        let kw_ids: HashSet<_> = keyword.iter().map(|h| h.entry.id.as_str()).collect();
        let mut vectors = HashMap::new();
        let mut ranked = Ranked::<VectorMatch>::default();
        let (classes, predicate) = if same_revision {
            (facets, filter)
        } else {
            ("0,0".into(), scope_predicate("e", keys))
        };
        let sql = format!(
            "SELECT e.id,e.scope_key,m.content_hash,m.vector,{classes}
            FROM embeddings m JOIN entries e ON e.id=m.entry_id AND e.content_hash=m.content_hash
            WHERE m.model=? AND m.dimensions=? AND length(m.vector)=4*m.dimensions
              AND (SELECT value FROM meta WHERE key='embedding_fingerprint')=? AND {predicate}"
        );
        values.extend([
            embedding.model.clone().into(),
            (embedding.vector.len() as i64).into(),
            embedding.fingerprint.clone().into(),
        ]);
        values.extend(entry_params(
            keys,
            if same_revision { durability } else { None },
        ));
        let mut stmt = disk.conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(values))?;
        while let Some(row) = rows.next()? {
            let id = row.get_ref(0)?.as_str().map_err(rusqlite::Error::from)?;
            let (rule, context) = if let Some(owners) = &owners {
                let Some((key, hash, rule, context)) = owners.get(id) else {
                    continue;
                };
                if row.get_ref(1)?.as_str().map_err(rusqlite::Error::from)? != key
                    || row.get_ref(2)?.as_str().map_err(rusqlite::Error::from)? != hash
                {
                    continue;
                }
                (*rule, *context)
            } else {
                (row.get::<_, bool>(4)?, row.get::<_, bool>(5)?)
            };
            let v = decode_vector(row.get_ref(3)?.as_blob().map_err(rusqlite::Error::from)?);
            if !v.iter().all(|f| f.is_finite()) {
                continue;
            }
            let sim = cosine_similarity(&embedding.vector, &v);
            if kw_ids.contains(id) {
                vectors.insert(id.to_owned(), v.clone());
            }
            if !sim.is_finite() || sim < 0.15 {
                continue;
            }
            let hit = VectorMatch {
                id: id.to_owned(),
                sim,
                vector: Arc::new(v),
            };
            if rule {
                retain_best(&mut ranked.rules, hit.clone(), limit);
            }
            if context {
                retain_best(&mut ranked.context, hit.clone(), limit);
            }
            retain_best(&mut ranked.general, hit, limit);
        }
        let ids = ranked
            .iter()
            .map(|v| v.id.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let entries: HashMap<_, _> = self
            .entries_by_ids(&ids)?
            .into_iter()
            .map(|e| (e.id.clone(), e))
            .collect();
        let mut finish = |mut lane: Vec<VectorMatch>| {
            lane.sort_unstable_by(vector_order);
            lane.into_iter()
                .take(limit)
                .enumerate()
                .map(|(index, hit)| {
                    vectors
                        .entry(hit.id.clone())
                        .or_insert_with(|| (*hit.vector).clone());
                    SemanticCandidate {
                        entry: entries[&hit.id].clone(),
                        similarity: hit.sim,
                        rank: index + 1,
                    }
                })
                .collect()
        };
        Ok((
            Ranked {
                general: finish(ranked.general),
                rules: finish(ranked.rules),
                context: finish(ranked.context),
            },
            vectors,
        ))
    }

    /// Active entries that have no vector for `model`, or whose text changed
    /// since the stored vector was produced.
    pub fn need_embeddings(
        &self,
        model: &str,
        scope_keys: &[(MemoryScope, String)],
        limit: usize,
    ) -> MemoryResult<Vec<MemoryEntry>> {
        self.pending_embeddings(model, scope_keys, limit, None)
    }

    pub(crate) fn pending_embeddings(
        &self,
        model: &str,
        scope_keys: &[(MemoryScope, String)],
        limit: usize,
        before: Option<(&str, &str)>,
    ) -> MemoryResult<Vec<MemoryEntry>> {
        if scope_keys.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        // Strict total order newest-first: `(e.updated_at DESC, e.id DESC)` so
        // freshly written/updated memories always embed ahead of older backlog,
        // and keyset pagination never skips or repeats entries with equal
        // timestamps.
        let cursor = if before.is_some() {
            " AND (e.updated_at < ? OR (e.updated_at = ? AND e.id < ?))"
        } else {
            ""
        };
        let sql = format!(
            "SELECT {ENTRY_COLUMNS}
             FROM entries e
             LEFT JOIN embeddings m ON m.entry_id = e.id AND m.model = ?
             WHERE e.superseded_by IS NULL AND e.superseded_at IS NULL
               AND {}
               AND (m.entry_id IS NULL OR m.content_hash <> e.content_hash) {cursor}
             ORDER BY e.updated_at DESC, e.id DESC
             LIMIT ?",
            scope_predicate("e", scope_keys)
        );
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        values.push(rusqlite::types::Value::Text(model.to_string()));
        push_scope_values(&mut values, scope_keys);
        if let Some((updated_at, id)) = before {
            values.push(updated_at.to_owned().into());
            values.push(updated_at.to_owned().into());
            values.push(id.to_owned().into());
        }
        values.push(rusqlite::types::Value::Integer(limit as i64));
        let mut statement = self.conn.prepare(&sql)?;
        let rows = statement.query_map(params_from_iter(values.iter()), row_to_entry)?;
        let mut entries = Vec::new();
        for row in rows {
            entries.push(row?);
        }
        Ok(entries)
    }

    pub fn store_embeddings(
        &mut self,
        model: &str,
        embeddings: &[(String, String, Vec<f32>)],
    ) -> MemoryResult<()> {
        self.store_embeddings_for(model, None, embeddings)
            .map(|_| ())
    }

    // Do not publish an old endpoint's in-flight response after a model switch.
    // Returns `Ok(None)` if the fingerprint changed mid-flight, or `Ok(Some(n))`
    // with the exact number of vector rows inserted/updated.
    pub(crate) fn store_embeddings_for(
        &mut self,
        model: &str,
        fingerprint: Option<&str>,
        embeddings: &[(String, String, Vec<f32>)],
    ) -> MemoryResult<Option<usize>> {
        if embeddings.is_empty() {
            return Ok(Some(0));
        }
        let now = now_rfc3339();
        let transaction = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if let Some(fp) = fingerprint {
            let current: Option<String> = transaction
                .query_row(
                    "SELECT value FROM meta WHERE key=?",
                    [EMBEDDING_META_KEY],
                    |r| r.get(0),
                )
                .optional()?;
            if current.as_deref() != Some(fp) {
                return Ok(None);
            }
        }
        let mut stored_rows = 0usize;
        {
            let mut statement = transaction.prepare(
                "INSERT INTO embeddings (entry_id, model, content_hash, dimensions, vector, updated_at)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS
                    (SELECT 1 FROM entries WHERE id=?1 AND content_hash=?3 AND superseded_by IS NULL AND superseded_at IS NULL)
                 ON CONFLICT(entry_id, model) DO UPDATE SET
                     content_hash = excluded.content_hash,
                     dimensions = excluded.dimensions,
                     vector = excluded.vector,
                     updated_at = excluded.updated_at",
            )?;
            for (entry_id, content_hash, vector) in embeddings {
                stored_rows += statement.execute(params![
                    entry_id,
                    model,
                    content_hash,
                    vector.len() as i64,
                    encode_vector(vector),
                    now,
                ])?;
            }
        }
        transaction.commit()?;
        Ok(Some(stored_rows))
    }

    pub fn load_vectors(
        &self,
        model: &str,
        ids: Option<&[String]>,
    ) -> MemoryResult<HashMap<String, StoredVector>> {
        let mut vectors = HashMap::new();
        let mut load = |sql: &str, values: Vec<rusqlite::types::Value>| -> MemoryResult<()> {
            let mut statement = self.conn.prepare(sql)?;
            let rows = statement.query_map(params_from_iter(values.iter()), |row| {
                let entry_id: String = row.get(0)?;
                let content_hash: String = row.get(1)?;
                let blob: Vec<u8> = row.get(2)?;
                Ok((entry_id, content_hash, blob))
            })?;
            for row in rows {
                let (entry_id, content_hash, blob) = row?;
                vectors.insert(
                    entry_id,
                    StoredVector {
                        vector: decode_vector(&blob),
                        content_hash,
                    },
                );
            }
            Ok(())
        };

        match ids {
            Some(ids) => {
                for chunk in ids.chunks(400) {
                    if chunk.is_empty() {
                        continue;
                    }
                    let placeholders = std::iter::repeat("?")
                        .take(chunk.len())
                        .collect::<Vec<_>>()
                        .join(",");
                    let sql = format!(
                        "SELECT entry_id, content_hash, vector FROM embeddings
                         WHERE model = ? AND entry_id IN ({placeholders})"
                    );
                    let mut values: Vec<rusqlite::types::Value> = Vec::new();
                    values.push(rusqlite::types::Value::Text(model.to_string()));
                    for id in chunk {
                        values.push(rusqlite::types::Value::Text(id.clone()));
                    }
                    load(&sql, values)?;
                }
            }
            None => {
                load(
                    "SELECT entry_id, content_hash, vector FROM embeddings WHERE model = ?",
                    vec![rusqlite::types::Value::Text(model.to_string())],
                )?;
            }
        }
        Ok(vectors)
    }

    /// Fingerprint transition is atomic to readers and to other backfill workers.
    pub(crate) fn prepare_embeddings(&mut self, fingerprint: &str) -> MemoryResult<()> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let old: Option<String> = tx
            .query_row(
                "SELECT value FROM meta WHERE key=?",
                [EMBEDDING_META_KEY],
                |r| r.get(0),
            )
            .optional()?;
        if old.as_deref() != Some(fingerprint) {
            tx.execute("DELETE FROM embeddings", [])?;
            tx.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                params![EMBEDDING_META_KEY, fingerprint],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Drop every stored vector. Called when the embedding fingerprint changes
    /// so vectors from an old model or endpoint can never rank.
    pub fn clear_embeddings(&mut self) -> MemoryResult<()> {
        self.conn.execute("DELETE FROM embeddings", [])?;
        Ok(())
    }

    pub fn embedding_fingerprint(&self) -> MemoryResult<Option<String>> {
        self.get_meta(EMBEDDING_META_KEY)
    }

    pub fn set_embedding_fingerprint(&self, fingerprint: Option<&str>) -> MemoryResult<()> {
        match fingerprint {
            Some(value) => self.set_meta(EMBEDDING_META_KEY, value),
            None => {
                self.conn.execute(
                    "DELETE FROM meta WHERE key = ?1",
                    params![EMBEDDING_META_KEY],
                )?;
                Ok(())
            }
        }
    }

    pub fn touch(&self, ids: &[String]) -> MemoryResult<()> {
        if ids.is_empty() {
            return Ok(());
        }
        let now = now_rfc3339();
        let mut statement = self.conn.prepare(
            "INSERT INTO entry_access (entry_id, last_accessed_at, access_count)
             VALUES (?1, ?2, 1)
             ON CONFLICT(entry_id) DO UPDATE SET
                 last_accessed_at = excluded.last_accessed_at,
                 access_count = entry_access.access_count + 1",
        )?;
        for id in ids {
            statement.execute(params![id, now])?;
        }
        Ok(())
    }

    pub(crate) fn flush_access(&mut self, counts: &[(String, u64, String)]) -> MemoryResult<()> {
        if counts.is_empty() {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        {
            let mut put = tx.prepare("INSERT INTO entry_access(entry_id,last_accessed_at,access_count)
                SELECT ?1,?2,?3 WHERE EXISTS (SELECT 1 FROM entries WHERE id=?1)
                ON CONFLICT(entry_id) DO UPDATE SET last_accessed_at=max(entry_access.last_accessed_at,excluded.last_accessed_at),
                access_count=entry_access.access_count+excluded.access_count")?;
            for (id, n, at) in counts {
                put.execute(params![id, at, n])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn stats(&self, model: Option<&str>) -> MemoryResult<IndexStats> {
        let entries: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM entries", [], |row| row.get(0))?;
        let embedded: i64 = match model {
            Some(model) => self.conn.query_row(
                "SELECT COUNT(*) FROM embeddings WHERE model = ?1",
                params![model],
                |row| row.get(0),
            )?,
            None => self
                .conn
                .query_row("SELECT COUNT(*) FROM embeddings", [], |row| row.get(0))?,
        };
        Ok(IndexStats {
            entries: entries as usize,
            embedded: embedded as usize,
            fts_enabled: self.fts_enabled,
            path: self.path.clone(),
        })
    }

    pub fn last_consolidation(&self) -> MemoryResult<Option<LastConsolidation>> {
        let Some(raw) = self.get_meta(LAST_CONSOLIDATION_META_KEY)? else {
            return Ok(None);
        };
        match serde_json::from_str::<LastConsolidation>(&raw) {
            Ok(value) => Ok(Some(value)),
            Err(error) => {
                warn!("memory: ignoring unreadable last consolidation record: {error}");
                Ok(None)
            }
        }
    }

    pub fn set_last_consolidation(&self, value: Option<&LastConsolidation>) -> MemoryResult<()> {
        match value {
            Some(value) => {
                let encoded = serde_json::to_string(value)?;
                self.set_meta(LAST_CONSOLIDATION_META_KEY, &encoded)
            }
            None => {
                self.conn.execute(
                    "DELETE FROM meta WHERE key = ?1",
                    params![LAST_CONSOLIDATION_META_KEY],
                )?;
                Ok(())
            }
        }
    }

    pub fn get_meta(&self, key: &str) -> MemoryResult<Option<String>> {
        self.conn
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                params![key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(MemoryError::from)
    }

    pub fn set_meta(&self, key: &str, value: &str) -> MemoryResult<()> {
        self.conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }
}

#[derive(Clone)]
struct VectorMatch {
    id: String,
    sim: f32,
    vector: Arc<Vec<f32>>,
}

fn vector_order(a: &VectorMatch, b: &VectorMatch) -> std::cmp::Ordering {
    b.sim.total_cmp(&a.sim).then_with(|| a.id.cmp(&b.id))
}

// Bounded buffers, but never a pre-scoring LIMIT on input vectors.
fn retain_best(lane: &mut Vec<VectorMatch>, hit: VectorMatch, limit: usize) {
    lane.push(hit);
    if lane.len() >= 2 * limit {
        lane.sort_unstable_by(vector_order);
        lane.truncate(limit);
    }
}

fn entry_predicate(
    keys: &[(MemoryScope, String)],
    history: bool,
    durability: Option<MemoryDurability>,
) -> String {
    let mut sql = scope_predicate("e", keys);
    if !history {
        sql.push_str(" AND e.superseded_by IS NULL AND e.superseded_at IS NULL");
    }
    if durability.is_some() {
        sql.push_str(" AND e.durability=?");
    }
    sql
}

fn entry_params(
    keys: &[(MemoryScope, String)],
    durability: Option<MemoryDurability>,
) -> Vec<rusqlite::types::Value> {
    let mut values = Vec::new();
    push_scope_values(&mut values, keys);
    if let Some(d) = durability {
        values.push(d.as_str().to_string().into());
    }
    values
}

/// Bind whole slug components; both SQL fragments and scopes remain engine-owned.
fn topic_predicate(query: &str) -> (String, Vec<rusqlite::types::Value>) {
    let values: Vec<_> = query_terms(query)
        .into_iter()
        .take(16)
        .map(|term| format!("-{}-", crate::text::slugify(&term)).into())
        .collect();
    let piece = "instr('-'||substr(e.file_path,8,length(e.file_path)-10)||'-',?)>0";
    let sql = if values.is_empty() {
        "0".into()
    } else {
        format!(
            "(e.file_path LIKE 'topics/%.md' AND ({}))",
            vec![piece; values.len()].join(" OR ")
        )
    };
    (sql, values)
}

/// SQL predicate matching each `(scope, root)` pair. A bare scope name is not
/// enough: the index is shared by every workspace and session in the process.
fn scope_predicate(alias: &str, scope_keys: &[(MemoryScope, String)]) -> String {
    let parts = scope_keys
        .iter()
        .map(|_| format!("({alias}.scope = ? AND {alias}.scope_key = ?)"))
        .collect::<Vec<_>>();
    format!("({})", parts.join(" OR "))
}

fn push_scope_values(
    values: &mut Vec<rusqlite::types::Value>,
    scope_keys: &[(MemoryScope, String)],
) {
    for (scope, key) in scope_keys {
        values.push(rusqlite::types::Value::Text(scope.as_str().to_string()));
        values.push(rusqlite::types::Value::Text(key.clone()));
    }
}

fn row_to_entry(row: &Row<'_>) -> rusqlite::Result<MemoryEntry> {
    let scope_raw: String = row.get(1)?;
    let durability_raw: String = row.get(4)?;
    let pinned: i64 = row.get(5)?;
    let tags_raw: String = row.get(6)?;
    Ok(MemoryEntry {
        id: row.get(0)?,
        scope: MemoryScope::parse(&scope_raw).unwrap_or(MemoryScope::Global),
        title: row.get(2)?,
        text: row.get(3)?,
        durability: MemoryDurability::parse(&durability_raw).unwrap_or(MemoryDurability::Episodic),
        pinned: pinned != 0,
        tags: split_tags(&tags_raw),
        source: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        superseded_by: row.get(10)?,
        superseded_at: row.get(11)?,
    })
}

const ENTRY_COLUMNS_COLUMN_COUNT: usize = 13;

fn join_tags(tags: &[String]) -> String {
    tags.join(&TAG_SEPARATOR.to_string())
}

fn split_tags(raw: &str) -> Vec<String> {
    if raw.is_empty() {
        Vec::new()
    } else {
        raw.split(TAG_SEPARATOR)
            .filter(|tag| !tag.is_empty())
            .map(|tag| tag.to_string())
            .collect()
    }
}

pub fn entry_content_hash(entry: &MemoryEntry) -> MemoryResult<String> {
    let encoded = serde_json::to_vec(entry)?;
    Ok(sha256_hex(&encoded))
}

fn escape_like(term: &str) -> String {
    let mut escaped = String::with_capacity(term.len());
    for character in term.chars() {
        match character {
            '\\' | '%' | '_' => {
                escaped.push('\\');
                escaped.push(character);
            }
            _ => escaped.push(character),
        }
    }
    escaped
}

pub fn encode_vector(vector: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(vector.len() * 4);
    for value in vector {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes
}

pub fn decode_vector(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

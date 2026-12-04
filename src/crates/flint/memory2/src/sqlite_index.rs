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

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use log::{debug, warn};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};

use crate::error::{MemoryError, MemoryResult};
use crate::markdown_store::MemoryScan;
use crate::text::{query_terms, sha256_hex, tokenize_query_terms};
use crate::types::{
    now_rfc3339, LastConsolidation, MemoryDurability, MemoryEntry, MemoryScope,
};

/// Version 2 adds `entries.scope_key`, which isolates rows that share a scope
/// name but belong to different workspaces or sessions.
pub const INDEX_SCHEMA_VERSION: i64 = 2;
const FTS_WEIGHT_TITLE: f64 = 8.0;
const FTS_WEIGHT_TEXT: f64 = 4.0;
const FTS_WEIGHT_TAGS: f64 = 3.0;
const TAG_SEPARATOR: char = '\u{1f}';
const EMBEDDING_META_KEY: &str = "embedding_fingerprint";
const LAST_CONSOLIDATION_META_KEY: &str = "last_consolidation";

const ENTRY_COLUMNS: &str = "e.id, e.scope, e.title, e.text, e.durability, e.pinned, e.tags, \
e.source, e.created_at, e.updated_at, e.superseded_by, e.superseded_at";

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
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| MemoryError::io("create index directory", parent, error))?;
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_millis(5_000))?;
        let mut index = Self {
            conn,
            fts_enabled: false,
            path: path.to_path_buf(),
        };
        index.initialize()?;
        Ok(index)
    }

    fn initialize(&mut self) -> MemoryResult<()> {
        self.conn.execute_batch(
            "PRAGMA journal_mode = WAL;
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
        let allowed: HashSet<(String, String)> = scan
            .scope_keys
            .iter()
            .map(|(scope, key)| (scope.as_str().to_string(), key.clone()))
            .collect();
        let mut existing: HashMap<String, (String, String, String)> = HashMap::new();
        {
            let mut statement = self
                .conn
                .prepare("SELECT id, content_hash, scope, scope_key FROM entries")?;
            let rows = statement.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ),
                ))
            })?;
            for row in rows {
                let (id, values) = row?;
                existing.insert(id, values);
            }
        }

        let mut changed = 0usize;
        let now = now_rfc3339();
        let transaction = self.conn.transaction()?;
        {
            let mut seen: HashSet<String> = HashSet::with_capacity(scan.entries.len());
            let mut upsert = transaction.prepare(
                "INSERT INTO entries (
                     id, scope, scope_key, title, text, durability, pinned, tags, source,
                     created_at, updated_at, superseded_by, superseded_at,
                     content_hash, indexed_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
                 ON CONFLICT(id) DO UPDATE SET
                     scope = excluded.scope,
                     scope_key = excluded.scope_key,
                     title = excluded.title,
                     text = excluded.text,
                     durability = excluded.durability,
                     pinned = excluded.pinned,
                     tags = excluded.tags,
                     source = excluded.source,
                     created_at = excluded.created_at,
                     updated_at = excluded.updated_at,
                     superseded_by = excluded.superseded_by,
                     superseded_at = excluded.superseded_at,
                     content_hash = excluded.content_hash,
                     indexed_at = excluded.indexed_at",
            )?;
            for located in &scan.entries {
                let entry = &located.entry;
                let hash = entry_content_hash(entry)?;
                seen.insert(entry.id.clone());
                let unchanged = existing
                    .get(&entry.id)
                    .is_some_and(|(stored_hash, scope, key)| {
                        stored_hash == &hash
                            && scope.as_str() == entry.scope.as_str()
                            && key == &located.scope_key
                    });
                if unchanged {
                    continue;
                }
                upsert.execute(params![
                    entry.id,
                    entry.scope.as_str(),
                    located.scope_key,
                    entry.title,
                    entry.text,
                    entry.durability.as_str(),
                    entry.pinned as i64,
                    join_tags(&entry.tags),
                    entry.source,
                    entry.created_at,
                    entry.updated_at,
                    entry.superseded_by,
                    entry.superseded_at,
                    hash,
                    now,
                ])?;
                changed += 1;
            }
            for (id, (_, scope, key)) in &existing {
                if !seen.contains(id) && allowed.contains(&(scope.clone(), key.clone())) {
                    transaction.execute("DELETE FROM entries WHERE id = ?1", params![id])?;
                    changed += 1;
                }
            }
            transaction.execute(
                "DELETE FROM embeddings WHERE entry_id NOT IN (SELECT id FROM entries)",
                [],
            )?;
            transaction.execute(
                "DELETE FROM entry_access WHERE entry_id NOT IN (SELECT id FROM entries)",
                [],
            )?;
        }
        transaction.commit()?;
        if changed > 0 {
            debug!("memory: index sync updated {} entries", changed);
        }
        Ok(changed)
    }

    pub fn rebuild(&mut self, scan: &MemoryScan) -> MemoryResult<usize> {
        // Rebuild means repair, not just reconcile: a row whose stored column
        // values drifted while its content_hash stayed the same would otherwise
        // survive `sync`. Clear only this scan's roots so other workspaces and
        // sessions keep their rows.
        let transaction = self.conn.transaction()?;
        {
            let mut delete =
                transaction.prepare("DELETE FROM entries WHERE scope = ?1 AND scope_key = ?2")?;
            for (scope, key) in &scan.scope_keys {
                delete.execute(params![scope.as_str(), key])?;
            }
        }
        transaction.commit()?;
        let changed = self.sync(scan)?;
        if self.fts_enabled {
            self.conn
                .execute_batch("INSERT INTO entries_fts(entries_fts) VALUES('rebuild');")?;
        }
        Ok(changed)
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
        let terms = query_terms(query);
        if terms.is_empty() || scope_keys.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut filters = vec![scope_predicate("e", scope_keys)];
        if !include_superseded {
            filters.push("e.superseded_by IS NULL AND e.superseded_at IS NULL".to_string());
        }
        if durability.is_some() {
            filters.push("e.durability = ?".to_string());
        }
        let filter_sql = filters.join(" AND ");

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
             ORDER BY rank ASC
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
        let mut conditions = String::new();
        for index in 0..terms.len() {
            if index > 0 {
                conditions.push_str(combinator);
            }
            conditions.push_str(
                "(e.title LIKE ? ESCAPE '\\' OR e.text LIKE ? ESCAPE '\\' OR e.tags LIKE ? ESCAPE '\\')",
            );
        }
        let sql = format!(
            "SELECT {ENTRY_COLUMNS} FROM entries e
             WHERE ({conditions}) AND {filter_sql}
             ORDER BY e.updated_at DESC
             LIMIT ?"
        );
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        for term in terms {
            let pattern = rusqlite::types::Value::Text(format!("%{}%", escape_like(term)));
            for _ in 0..3 {
                values.push(pattern.clone());
            }
        }
        push_scope_values(&mut values, scope_keys);
        if let Some(durability) = durability {
            values.push(rusqlite::types::Value::Text(
                durability.as_str().to_string(),
            ));
        }
        values.push(rusqlite::types::Value::Integer(
            (limit.saturating_mul(4).max(limit)) as i64,
        ));
        let mut statement = self.conn.prepare(&sql)?;
        let rows = statement.query_map(params_from_iter(values.iter()), row_to_entry)?;
        let mut entries = Vec::new();
        for row in rows {
            let entry = row?;
            let score = like_score(&entry, terms);
            entries.push((entry, score));
        }
        entries.sort_by(|left, right| {
            right
                .1
                .partial_cmp(&left.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| right.0.updated_at.cmp(&left.0.updated_at))
        });
        entries.truncate(limit);
        Ok(entries)
    }

    /// Active (or all) entries in the given scopes, most recently updated first.
    /// Used as the semantic candidate pool.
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

    /// Active entries that have no vector for `model`, or whose text changed
    /// since the stored vector was produced.
    pub fn need_embeddings(
        &self,
        model: &str,
        scope_keys: &[(MemoryScope, String)],
        limit: usize,
    ) -> MemoryResult<Vec<MemoryEntry>> {
        if scope_keys.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let sql = format!(
            "SELECT {ENTRY_COLUMNS}
             FROM entries e
             LEFT JOIN embeddings m ON m.entry_id = e.id AND m.model = ?
             WHERE e.superseded_by IS NULL AND e.superseded_at IS NULL
               AND {}
               AND (m.entry_id IS NULL OR m.content_hash <> e.content_hash)
             ORDER BY e.updated_at DESC
             LIMIT ?",
            scope_predicate("e", scope_keys)
        );
        let mut values: Vec<rusqlite::types::Value> = Vec::new();
        values.push(rusqlite::types::Value::Text(model.to_string()));
        push_scope_values(&mut values, scope_keys);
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
        if embeddings.is_empty() {
            return Ok(());
        }
        let now = now_rfc3339();
        let transaction = self.conn.transaction()?;
        {
            let mut statement = transaction.prepare(
                "INSERT INTO embeddings (entry_id, model, content_hash, dimensions, vector, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(entry_id, model) DO UPDATE SET
                     content_hash = excluded.content_hash,
                     dimensions = excluded.dimensions,
                     vector = excluded.vector,
                     updated_at = excluded.updated_at",
            )?;
            for (entry_id, content_hash, vector) in embeddings {
                statement.execute(params![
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
        Ok(())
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

fn like_score(entry: &MemoryEntry, terms: &[String]) -> f32 {
    if terms.is_empty() {
        return 0.0;
    }
    let title = entry.title.to_lowercase();
    let text = entry.text.to_lowercase();
    let tags = entry.tags.join(" ").to_lowercase();
    let mut score = 0.0f32;
    for term in terms {
        let needle = term.to_lowercase();
        if title.contains(&needle) {
            score += 3.0;
        }
        if text.contains(&needle) {
            score += 1.0;
        }
        if tags.contains(&needle) {
            score += 0.5;
        }
    }
    score / (terms.len() as f32 * 3.0)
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

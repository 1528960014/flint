//! Per-Spark SQLite runtime.
//!
//! Each Spark owns `<sparks_dir>/<spark_id>/spark.db`. Connections are pooled by
//! Spark id and initialized with WAL, foreign keys, a busy timeout, and
//! `trusted_schema=OFF`. SQL must be parameterized: literals, comments, stacked
//! statements, `ATTACH`/`DETACH`, `PRAGMA`, extension loading, file functions,
//! and raw transaction control are rejected before reaching SQLite. DDL and DML
//! both go through the same policy, so a Spark cannot smuggle a second statement
//! through an otherwise harmless query.

use super::types::validate_spark_id;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
#[derive(Debug, Clone, Copy)]
pub struct SparkDbLimits {
    pub max_rows: usize,
    pub max_columns: usize,
    pub max_value_bytes: usize,
    pub max_total_bytes: usize,
    pub busy_timeout_ms: u64,
}

impl Default for SparkDbLimits {
    fn default() -> Self {
        Self {
            max_rows: 1000,
            max_columns: 64,
            max_value_bytes: 256 * 1024,
            max_total_bytes: 4 * 1024 * 1024,
            busy_timeout_ms: 5000,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "camelCase")]
pub enum SparkSqlValue {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    /// Hex-encoded bytes; avoids a base64 dependency in intentionally
    /// parameterized Spark IPC.
    Blob(String),
}

impl SparkSqlValue {
    fn to_sql(&self, max_value_bytes: usize) -> Result<Value, SparkDbError> {
        match self {
            Self::Null => Ok(Value::Null),
            Self::Integer(value) => Ok(Value::Integer(*value)),
            Self::Real(value) => Ok(Value::Real(*value)),
            Self::Text(value) => {
                if value.len() > max_value_bytes {
                    return Err(SparkDbError::ValueTooLarge {
                        limit: max_value_bytes,
                    });
                }
                Ok(Value::Text(value.clone()))
            }
            Self::Blob(value) => {
                if value.len() > max_value_bytes.saturating_mul(2).saturating_add(1) {
                    return Err(SparkDbError::ValueTooLarge {
                        limit: max_value_bytes,
                    });
                }
                let bytes = hex::decode(value).map_err(|_| SparkDbError::InvalidBlobHex)?;
                if bytes.len() > max_value_bytes {
                    return Err(SparkDbError::ValueTooLarge {
                        limit: max_value_bytes,
                    });
                }
                Ok(Value::Blob(bytes))
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkQueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<SparkSqlValue>>,
    pub truncated: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum SparkDbError {
    #[error("invalid spark id: {0}")]
    InvalidSparkId(String),

    #[error("spark database io failed for {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },

    #[error("spark sqlite failed: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("spark database integrity check failed: {0}")]
    Integrity(String),

    #[error("legacy Spark database migration failed: {0}")]
    Migration(String),

    #[error("spark sql policy rejected the statement: {0}")]
    SqlPolicy(String),

    #[error("spark sql value exceeds {limit} bytes")]
    ValueTooLarge { limit: usize },

    #[error("spark sql blob is not valid hex")]
    InvalidBlobHex,

    #[error("spark query returned {count} columns, limit is {limit}")]
    TooManyColumns { count: usize, limit: usize },

    #[error("spark database lock is poisoned")]
    LockPoisoned,

    #[error("spark database path is not a directory: {0}")]
    InvalidPath(String),
}

const DEFAULT_MAX_OPEN_CONNECTIONS: usize = 32;

// Both first-open/migration and use are serialized by this Spark's slot.
// The registry mutex is never held while waiting on a slot or touching disk.
type ConnectionSlot = Arc<Mutex<Option<Connection>>>;

struct PooledSlot {
    slot: ConnectionSlot,
    last_used: u64,
}

pub struct SparkDbManager {
    root: PathBuf,
    limits: SparkDbLimits,
    max_open_connections: usize,
    access_seq: AtomicU64,
    connections: Mutex<HashMap<String, PooledSlot>>,
}

impl SparkDbManager {
    pub fn new(sparks_dir: PathBuf) -> Self {
        Self::with_limits(sparks_dir, SparkDbLimits::default())
    }

    pub fn with_limits(sparks_dir: PathBuf, limits: SparkDbLimits) -> Self {
        Self {
            root: sparks_dir,
            limits,
            max_open_connections: DEFAULT_MAX_OPEN_CONNECTIONS,
            access_seq: AtomicU64::new(0),
            connections: Mutex::new(HashMap::new()),
        }
    }

    /// Configures the upper bound on simultaneously cached idle SQLite connections
    /// (minimum 1). Least-recently-used idle connections are closed cleanly when
    /// opening additional Sparks exceeds this cap.
    pub fn with_max_open_connections(mut self, max_open_connections: usize) -> Self {
        self.max_open_connections = max_open_connections.max(1);
        self
    }

    pub fn open_connection_count(&self) -> usize {
        self.connections
            .lock()
            .map(|slots| slots.len())
            .unwrap_or(0)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn limits(&self) -> SparkDbLimits {
        self.limits
    }

    pub fn database_path(&self, spark_id: &str) -> Result<PathBuf, SparkDbError> {
        if !validate_spark_id(spark_id) {
            return Err(SparkDbError::InvalidSparkId(spark_id.to_string()));
        }
        Ok(self.root.join(spark_id).join("spark.db"))
    }

    /// Open (or return) the Spark database and apply connection PRAGMAs.
    pub fn open(&self, spark_id: &str) -> Result<(), SparkDbError> {
        self.with_connection(spark_id, |_| Ok(()))
    }

    pub fn execute(
        &self,
        spark_id: &str,
        sql: &str,
        params: &[SparkSqlValue],
    ) -> Result<usize, SparkDbError> {
        validate_sql(sql)?;
        let values = self.convert_params(params)?;
        self.with_connection(spark_id, |connection| {
            Ok(connection.execute(sql, rusqlite::params_from_iter(values.iter()))?)
        })
    }

    pub fn query(
        &self,
        spark_id: &str,
        sql: &str,
        params: &[SparkSqlValue],
    ) -> Result<SparkQueryResult, SparkDbError> {
        validate_sql(sql)?;
        let values = self.convert_params(params)?;
        self.with_connection(spark_id, |connection| {
            query_on_connection(connection, sql, &values, self.limits)
        })
    }

    /// Run a closure inside `BEGIN IMMEDIATE`/`COMMIT`. A closure error rolls the
    /// transaction back and is returned unchanged.
    ///
    /// The closure holds this Spark's connection mutex. Use
    /// [`SparkTransaction::execute`] / [`SparkTransaction::query`] inside it;
    /// re-entering the manager for the same Spark (including close) deadlocks.
    pub fn transaction<T>(
        &self,
        spark_id: &str,
        run: impl FnOnce(&SparkTransaction<'_, '_>) -> Result<T, SparkDbError>,
    ) -> Result<T, SparkDbError> {
        self.with_connection(spark_id, |connection| {
            let transaction =
                connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let result = run(&SparkTransaction {
                transaction: &transaction,
                limits: self.limits,
            })?;
            transaction.commit()?;
            Ok(result)
        })
    }

    pub fn close(&self, spark_id: &str) -> Result<(), SparkDbError> {
        let slot = self
            .connections
            .lock()
            .map_err(|_| SparkDbError::LockPoisoned)?
            .get(spark_id)
            .map(|entry| Arc::clone(&entry.slot));
        if let Some(slot) = slot {
            // Closing can also recover a connection poisoned by a panicking transaction.
            let mut current = slot.lock().unwrap_or_else(|e| e.into_inner());
            *current = None;
            slot.clear_poison();
            self.retire_empty_slot(spark_id, &slot)?;
        }
        Ok(())
    }

    pub fn close_all(&self) -> Result<(), SparkDbError> {
        let ids: Vec<_> = self
            .connections
            .lock()
            .map_err(|_| SparkDbError::LockPoisoned)?
            .keys()
            .cloned()
            .collect();
        for id in ids {
            self.close(&id)?;
        }
        Ok(())
    }

    /// Installed Spark ids that currently have a database file.
    pub fn list(&self) -> Result<Vec<String>, SparkDbError> {
        let entries = match fs::read_dir(&self.root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(source) => {
                return Err(SparkDbError::Io {
                    path: self.root.display().to_string(),
                    source,
                })
            }
        };
        let mut ids = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|source| SparkDbError::Io {
                path: self.root.display().to_string(),
                source,
            })?;
            let path = entry.path();
            let Ok(directory_metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            if !directory_metadata.is_dir() || directory_metadata.file_type().is_symlink() {
                continue;
            }
            let Ok(database_metadata) = fs::symlink_metadata(path.join("spark.db")) else {
                continue;
            };
            if !database_metadata.is_file() || database_metadata.file_type().is_symlink() {
                continue;
            }
            let Some(name) = entry.file_name().to_str().map(ToOwned::to_owned) else {
                continue;
            };
            if validate_spark_id(&name) {
                ids.push(name);
            }
        }
        ids.sort();
        Ok(ids)
    }

    fn with_connection<T>(
        &self,
        spark_id: &str,
        run: impl FnOnce(&mut Connection) -> Result<T, SparkDbError>,
    ) -> Result<T, SparkDbError> {
        if !validate_spark_id(spark_id) {
            return Err(SparkDbError::InvalidSparkId(spark_id.to_string()));
        }
        let seq = self.access_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let (slot, evict_candidates) = {
            let mut slots = self
                .connections
                .lock()
                .map_err(|_| SparkDbError::LockPoisoned)?;
            let slot = if let Some(existing) = slots.get_mut(spark_id) {
                existing.last_used = seq;
                Arc::clone(&existing.slot)
            } else {
                let fresh = Arc::new(Mutex::new(None));
                slots.insert(
                    spark_id.to_owned(),
                    PooledSlot {
                        slot: Arc::clone(&fresh),
                        last_used: seq,
                    },
                );
                fresh
            };
            let evict_candidates = if slots.len() > self.max_open_connections {
                let mut candidates: Vec<(u64, String, ConnectionSlot)> = slots
                    .iter()
                    .filter(|(id, entry)| {
                        id.as_str() != spark_id && Arc::strong_count(&entry.slot) == 1
                    })
                    .map(|(id, entry)| (entry.last_used, id.clone(), Arc::clone(&entry.slot)))
                    .collect();
                candidates.sort_by_key(|(last_used, _, _)| *last_used);
                let excess = slots.len().saturating_sub(self.max_open_connections);
                candidates.truncate(excess);
                candidates
            } else {
                Vec::new()
            };
            (slot, evict_candidates)
        };
        for (_, victim_id, victim_slot) in evict_candidates {
            // Never block the caller on a busy victim: only evict idle slots.
            if let Ok(mut guard) = victim_slot.try_lock() {
                *guard = None;
                let _ = self.retire_empty_slot(&victim_id, &victim_slot);
            }
        }
        let mut current = slot.lock().map_err(|_| SparkDbError::LockPoisoned)?;
        let connection = match current.as_mut() {
            Some(connection) => connection,
            None => match self.open_connection(spark_id) {
                Ok(connection) => current.insert(connection),
                Err(error) => {
                    self.retire_empty_slot(spark_id, &slot)?;
                    return Err(error);
                }
            },
        };
        run(connection)
    }

    // Caller holds the empty slot. A waiter that already cloned it must not
    // race a second gate for the same id after a close or failed open.
    fn retire_empty_slot(&self, spark_id: &str, slot: &ConnectionSlot) -> Result<(), SparkDbError> {
        let mut slots = self
            .connections
            .lock()
            .map_err(|_| SparkDbError::LockPoisoned)?;
        if slots
            .get(spark_id)
            .is_some_and(|entry| Arc::ptr_eq(&entry.slot, slot))
            && Arc::strong_count(slot) == 2
        {
            slots.remove(spark_id);
        }
        Ok(())
    }

    fn open_connection(&self, spark_id: &str) -> Result<Connection, SparkDbError> {
        let path = self.database_path(spark_id)?;
        let parent = path
            .parent()
            .ok_or_else(|| SparkDbError::InvalidPath(path.display().to_string()))?;
        fs::create_dir_all(&self.root).map_err(|source| SparkDbError::Io {
            path: self.root.display().to_string(),
            source,
        })?;
        match fs::symlink_metadata(parent) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(SparkDbError::InvalidPath(format!(
                    "spark database directory is a symlink: {}",
                    parent.display()
                )))
            }
            Ok(metadata) if !metadata.is_dir() => {
                return Err(SparkDbError::InvalidPath(parent.display().to_string()))
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(parent).map_err(|source| SparkDbError::Io {
                    path: parent.display().to_string(),
                    source,
                })?;
            }
            Err(source) => {
                return Err(SparkDbError::Io {
                    path: parent.display().to_string(),
                    source,
                })
            }
        }
        let canonical_root = self
            .root
            .canonicalize()
            .map_err(|source| SparkDbError::Io {
                path: self.root.display().to_string(),
                source,
            })?;
        let canonical_parent = parent.canonicalize().map_err(|source| SparkDbError::Io {
            path: parent.display().to_string(),
            source,
        })?;
        if !canonical_parent.starts_with(&canonical_root) {
            return Err(SparkDbError::InvalidPath(format!(
                "spark database directory escapes the sparks root: {}",
                canonical_parent.display()
            )));
        }
        let existing = regular_file(&path)?;
        if existing.as_ref().is_some_and(|m| m.len() == 0) {
            // SQLite otherwise interprets a truncated zero-byte file as a new DB.
            return Err(SparkDbError::Integrity(format!(
                "empty file: {}",
                path.display()
            )));
        }
        let legacy = read_legacy_database(parent)?;
        let mut flags = OpenFlags::default();
        if existing.is_some() {
            flags.remove(OpenFlags::SQLITE_OPEN_CREATE);
        }
        let mut connection = Connection::open_with_flags(&path, flags)?;
        connection.busy_timeout(Duration::from_millis(self.limits.busy_timeout_ms))?;
        connection.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;")?;
        if existing.is_some() {
            let check: String = connection.query_row("PRAGMA quick_check(1)", [], |r| r.get(0))?;
            if check != "ok" {
                return Err(SparkDbError::Integrity(check));
            }
        }
        connection.execute_batch("PRAGMA journal_mode=WAL;")?;
        if let Some((bytes, legacy)) = legacy {
            migrate_legacy_database(&mut connection, &bytes, legacy)?;
        }
        connection.execute_batch("PRAGMA synchronous=NORMAL;")?;
        Ok(connection)
    }

    fn convert_params(&self, params: &[SparkSqlValue]) -> Result<Vec<Value>, SparkDbError> {
        params
            .iter()
            .map(|value| value.to_sql(self.limits.max_value_bytes))
            .collect()
    }
}

// JSON on disk used named objects. Serde structs also accept positional arrays
// by default (e.g. [ {} ] for an empty DB); do not treat those as migration input.
struct LegacyObject<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for LegacyObject<T> {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use serde::de::{value::MapAccessDeserializer, MapAccess, Visitor};
        struct Object<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for Object<T> {
            type Value = LegacyObject<T>;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a legacy JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, a: A) -> Result<Self::Value, A::Error> {
                T::deserialize(MapAccessDeserializer::new(a)).map(LegacyObject)
            }
        }
        d.deserialize_map(Object(std::marker::PhantomData))
    }
}

// Electron's legacy JSON retained column names and tagged values, but not SQL
// types or constraints. No-affinity columns preserve the stored SQLite types.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyDatabase {
    #[serde(deserialize_with = "unique_legacy_tables")]
    tables: BTreeMap<String, LegacyTable>,
}

// Serde's ordinary map decoder keeps the last duplicate key. A damaged file
// with two definitions for the same table must not silently lose the first one.
fn unique_legacy_tables<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<BTreeMap<String, LegacyTable>, D::Error> {
    use serde::de::{Error, MapAccess, Visitor};
    struct Tables;
    impl<'de> Visitor<'de> for Tables {
        type Value = BTreeMap<String, LegacyTable>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a map of unique legacy Spark tables")
        }
        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut tables = BTreeMap::new();
            while let Some((name, LegacyObject(table))) = map.next_entry()? {
                if tables.insert(name, table).is_some() {
                    return Err(A::Error::custom("duplicate legacy table name"));
                }
            }
            Ok(tables)
        }
    }
    d.deserialize_map(Tables)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyTable {
    columns: Vec<String>,
    rows: Vec<Vec<LegacyCell>>,
}

struct LegacyCell(Value);

impl<'de> Deserialize<'de> for LegacyCell {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let LegacyObject(value) = LegacyObject::<SparkSqlValue>::deserialize(d)?;
        // IPC size limits must not truncate a historical value during migration.
        value
            .to_sql(usize::MAX)
            .map(Self)
            .map_err(serde::de::Error::custom)
    }
}

const LEGACY_FILE: &str = "spark_db.json";
// The spark.db prefix keeps the backup out of runtime bundles and snapshots.
const LEGACY_BACKUP: &str = "spark.db.legacy-json.bak";

fn io_error(path: &Path, source: io::Error) -> SparkDbError {
    SparkDbError::Io {
        path: path.display().to_string(),
        source,
    }
}

fn regular_file(path: &Path) -> Result<Option<fs::Metadata>, SparkDbError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(meta)),
        Ok(_) => Err(SparkDbError::InvalidPath(path.display().to_string())),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(io_error(path, err)),
    }
}

fn read_legacy_database(dir: &Path) -> Result<Option<(Vec<u8>, LegacyDatabase)>, SparkDbError> {
    let path = dir.join(LEGACY_FILE);
    if regular_file(&path)?.is_none() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|err| io_error(&path, err))?;
    let LegacyObject(db): LegacyObject<LegacyDatabase> = serde_json::from_slice(&bytes)
        .map_err(|err| SparkDbError::Migration(format!("{}: {err}", path.display())))?;
    for (name, table) in &db.tables {
        if name.is_empty()
            || name.contains('\0')
            || table.columns.is_empty()
            || table
                .columns
                .iter()
                .any(|c| c.is_empty() || c.contains('\0'))
            || table.rows.iter().any(|r| r.len() != table.columns.len())
        {
            return Err(SparkDbError::Migration(format!(
                "invalid legacy table {name:?}"
            )));
        }
    }
    backup_legacy_json(dir, &bytes)?;
    Ok(Some((bytes, db)))
}

fn backup_legacy_json(dir: &Path, bytes: &[u8]) -> Result<(), SparkDbError> {
    let backup = dir.join(LEGACY_BACKUP);
    if regular_file(&backup)?.is_none() {
        // Publish only a fully synced copy, without clobbering another opener's backup.
        let tmp = dir.join(format!("spark.db.legacy-{}.tmp", uuid::Uuid::new_v4()));
        let mut file = fs::File::create_new(&tmp).map_err(|err| io_error(&tmp, err))?;
        let result = (|| {
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            match fs::hard_link(&tmp, &backup) {
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(()),
                result => result,
            }
        })();
        let _ = fs::remove_file(&tmp);
        result.map_err(|err| io_error(&backup, err))?;
    }
    if regular_file(&backup)?.is_none()
        || fs::read(&backup).map_err(|e| io_error(&backup, e))? != bytes
    {
        return Err(SparkDbError::Migration(format!(
            "{} does not match {LEGACY_FILE}; neither file was replaced",
            backup.display()
        )));
    }
    Ok(())
}

fn quoted_identifier(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn migrate_legacy_database(
    connection: &mut Connection,
    bytes: &[u8],
    legacy: LegacyDatabase,
) -> Result<(), SparkDbError> {
    let digest = hex::encode(Sha256::digest(bytes));
    let tx = connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS __flint_legacy_json_v1 (
        id INTEGER PRIMARY KEY CHECK (id = 1), sha256 TEXT NOT NULL
    )",
    )?;
    let previous: Option<String> = tx
        .query_row(
            "SELECT sha256 FROM __flint_legacy_json_v1 WHERE id = 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(previous) = previous {
        if previous != digest {
            return Err(SparkDbError::Migration(
                "legacy database changed after import".into(),
            ));
        }
        return Ok(());
    }
    for (name, table) in legacy.tables {
        let name = quoted_identifier(&name);
        let columns: Vec<_> = table.columns.iter().map(|c| quoted_identifier(c)).collect();
        // Never silently merge with / replace an existing SQLite table.
        tx.execute(&format!("CREATE TABLE {name} ({})", columns.join(", ")), [])?;
        let bindings = vec!["?"; columns.len()].join(", ");
        let mut insert = tx.prepare(&format!(
            "INSERT INTO {name} VALUES ({bindings}) RETURNING *"
        ))?;
        for row in &table.rows {
            let values = row.iter().map(|cell| &cell.0);
            let matches = insert.query_row(rusqlite::params_from_iter(values), |stored| {
                for (i, LegacyCell(expected)) in row.iter().enumerate() {
                    if stored.get_ref(i)? != ValueRef::from(expected) {
                        return Ok(false);
                    }
                }
                Ok(true)
            })?;
            if !matches {
                return Err(SparkDbError::Migration(format!(
                    "value mismatch for {name}"
                )));
            }
        }
        let rows: usize =
            tx.query_row(&format!("SELECT count(*) FROM {name}"), [], |r| r.get(0))?;
        if rows != table.rows.len() {
            return Err(SparkDbError::Migration(format!(
                "row count mismatch for {name}"
            )));
        }
    }
    // A crash cannot commit rows without the receipt, or the receipt without rows.
    tx.execute(
        "INSERT INTO __flint_legacy_json_v1 VALUES (1, ?)",
        [&digest],
    )?;
    tx.commit()?;
    Ok(())
}

pub struct SparkTransaction<'a, 'conn> {
    transaction: &'a rusqlite::Transaction<'conn>,
    limits: SparkDbLimits,
}

impl SparkTransaction<'_, '_> {
    pub fn execute(&self, sql: &str, params: &[SparkSqlValue]) -> Result<usize, SparkDbError> {
        validate_sql(sql)?;
        let values = params
            .iter()
            .map(|value| value.to_sql(self.limits.max_value_bytes))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(self
            .transaction
            .execute(sql, rusqlite::params_from_iter(values.iter()))?)
    }

    pub fn query(
        &self,
        sql: &str,
        params: &[SparkSqlValue],
    ) -> Result<SparkQueryResult, SparkDbError> {
        validate_sql(sql)?;
        let values = params
            .iter()
            .map(|value| value.to_sql(self.limits.max_value_bytes))
            .collect::<Result<Vec<_>, _>>()?;
        query_on_connection(self.transaction, sql, &values, self.limits)
    }
}

fn query_on_connection(
    connection: &Connection,
    sql: &str,
    values: &[Value],
    limits: SparkDbLimits,
) -> Result<SparkQueryResult, SparkDbError> {
    let mut statement = connection.prepare(sql)?;
    if !statement.readonly() {
        return Err(SparkDbError::SqlPolicy(
            "query must be read-only".to_string(),
        ));
    }
    let column_count = statement.column_count();
    if column_count > limits.max_columns {
        return Err(SparkDbError::TooManyColumns {
            count: column_count,
            limit: limits.max_columns,
        });
    }
    let columns: Vec<String> = (0..column_count)
        .map(|index| {
            statement
                .column_name(index)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|_| format!("column_{index}"))
        })
        .collect();
    let mut rows = statement.query(rusqlite::params_from_iter(values.iter()))?;
    let mut output = Vec::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;
    'rows: while let Some(row) = rows.next()? {
        if output.len() >= limits.max_rows {
            truncated = true;
            break;
        }
        let mut output_row = Vec::with_capacity(column_count);
        for index in 0..column_count {
            let (value, bytes) = convert_value(row.get_ref(index)?)?;
            if bytes > limits.max_value_bytes {
                return Err(SparkDbError::ValueTooLarge {
                    limit: limits.max_value_bytes,
                });
            }
            total_bytes = total_bytes.saturating_add(bytes);
            if total_bytes > limits.max_total_bytes {
                truncated = true;
                break 'rows;
            }
            output_row.push(value);
        }
        output.push(output_row);
    }
    Ok(SparkQueryResult {
        columns,
        rows: output,
        truncated,
    })
}

fn convert_value(value: ValueRef<'_>) -> Result<(SparkSqlValue, usize), SparkDbError> {
    match value {
        ValueRef::Null => Ok((SparkSqlValue::Null, 0)),
        ValueRef::Integer(value) => Ok((SparkSqlValue::Integer(value), 8)),
        ValueRef::Real(value) => Ok((SparkSqlValue::Real(value), 8)),
        ValueRef::Text(bytes) => {
            let text = String::from_utf8_lossy(bytes).into_owned();
            let size = text.len();
            Ok((SparkSqlValue::Text(text), size))
        }
        ValueRef::Blob(bytes) => {
            let size = bytes.len();
            Ok((SparkSqlValue::Blob(hex::encode(bytes)), size))
        }
    }
}

fn validate_sql(sql: &str) -> Result<(), SparkDbError> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err(SparkDbError::SqlPolicy("empty statement".to_string()));
    }
    if trimmed.contains(';') {
        return Err(SparkDbError::SqlPolicy(
            "stacked statements are not allowed".to_string(),
        ));
    }
    if trimmed.contains('\'') {
        return Err(SparkDbError::SqlPolicy(
            "SQL literals are not allowed; use parameters".to_string(),
        ));
    }
    if trimmed.contains("--") || trimmed.contains("/*") || trimmed.contains("*/") {
        return Err(SparkDbError::SqlPolicy(
            "SQL comments are not allowed".to_string(),
        ));
    }
    let upper = trimmed.to_ascii_uppercase();
    let tokens: Vec<&str> = upper
        .split(|character: char| !(character.is_ascii_alphanumeric() || character == '_'))
        .filter(|token| !token.is_empty())
        .collect();
    for keyword in [
        "ATTACH",
        "DETACH",
        "PRAGMA",
        "__FLINT_LEGACY_JSON_V1",
        "LOAD_EXTENSION",
        "READFILE",
        "WRITEFILE",
        "BEGIN",
        "COMMIT",
        "ROLLBACK",
        "SAVEPOINT",
        "RELEASE",
    ] {
        if tokens.contains(&keyword) {
            return Err(SparkDbError::SqlPolicy(format!(
                "keyword {keyword} is not allowed"
            )));
        }
    }
    if tokens.windows(2).any(|window| window == ["VACUUM", "INTO"]) {
        return Err(SparkDbError::SqlPolicy(
            "keyword VACUUM INTO is not allowed".to_string(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod legacy_tests {
    use super::*;
    use tempfile::tempdir;

    const ID: &str = "ledger";
    const LEGACY: &str = r#"{"tables":{"items":{"columns":["id","title","data","amount","note"],"rows":[[{"type":"integer","value":1},{"type":"text","value":"茶"},{"type":"blob","value":"00ff"},{"type":"real","value":1.5},{"type":"null"}]]}}}"#;

    #[test]
    fn legacy_backup_verified_and_imported_once_alongside_existing_sqlite() {
        let root = tempdir().unwrap();
        let dir = root.path().join(ID);
        let open = || SparkDbManager::new(root.path().into());
        open()
            .execute(ID, "CREATE TABLE existing (x)", &[])
            .unwrap();
        fs::write(dir.join(LEGACY_FILE), LEGACY).unwrap();

        let db = open();
        assert_eq!(
            db.query(ID, "SELECT * FROM items", &[]).unwrap().rows,
            [vec![
                SparkSqlValue::Integer(1),
                SparkSqlValue::Text("茶".into()),
                SparkSqlValue::Blob("00ff".into()),
                SparkSqlValue::Real(1.5),
                SparkSqlValue::Null,
            ]]
        );
        assert_eq!(
            fs::read(dir.join(LEGACY_BACKUP)).unwrap(),
            LEGACY.as_bytes()
        );
        db.execute(
            ID,
            "UPDATE items SET title = ?",
            &[SparkSqlValue::Text("new".into())],
        )
        .unwrap();
        drop(db);
        let db = open();
        assert_eq!(
            db.query(ID, "SELECT title FROM items", &[]).unwrap().rows,
            [vec![SparkSqlValue::Text("new".into())]]
        );
        assert!(db.query(ID, "SELECT * FROM existing", &[]).is_ok());
        assert_eq!(fs::read(dir.join(LEGACY_FILE)).unwrap(), LEGACY.as_bytes());
        assert!(db.query(ID, "DELETE FROM items", &[]).is_err());
    }

    #[test]
    fn concurrent_first_open_migrates_once_and_keeps_every_insert() {
        let root = tempdir().unwrap();
        let dir = root.path().join(ID);
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(LEGACY_FILE), LEGACY).unwrap();
        let db = SparkDbManager::new(root.path().into());
        let start = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            for id in 2..10 {
                let (db, start) = (&db, &start);
                scope.spawn(move || {
                    start.wait();
                    db.execute(
                        ID,
                        "INSERT INTO items (id) VALUES (?)",
                        &[SparkSqlValue::Integer(id)],
                    )
                    .unwrap();
                });
            }
        });
        db.close(ID).unwrap();
        let expected: Vec<_> = (1..10).map(|id| vec![SparkSqlValue::Integer(id)]).collect();
        assert_eq!(
            db.query(ID, "SELECT id FROM items ORDER BY id", &[])
                .unwrap()
                .rows,
            expected
        );
    }

    #[test]
    fn blocked_migration_does_not_block_another_sparks_first_open() {
        let root = tempdir().unwrap();
        let dir = root.path().join(ID);
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(LEGACY_FILE), LEGACY).unwrap();
        let blocker = Connection::open(dir.join("spark.db")).unwrap();
        blocker
            .execute_batch("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE")
            .unwrap();
        let db = SparkDbManager::with_limits(
            root.path().into(),
            SparkDbLimits {
                busy_timeout_ms: 30000,
                ..SparkDbLimits::default()
            },
        );
        std::thread::scope(|scope| {
            let opening = scope.spawn(|| db.open(ID));
            // Backup publication happens inside first-open before the SQLite
            // migration transaction tries to acquire our write lock.
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while !dir.join(LEGACY_BACKUP).exists() {
                assert!(
                    std::time::Instant::now() < deadline,
                    "migration never reached backup"
                );
                std::thread::sleep(Duration::from_millis(5));
            }
            let (done, ready) = std::sync::mpsc::channel();
            let db = &db;
            scope.spawn(move || done.send(db.open("other")).unwrap());
            let other = ready.recv_timeout(Duration::from_secs(10));
            blocker.execute_batch("ROLLBACK").unwrap();
            other
                .expect("unrelated first-open waited on migration")
                .unwrap();
            opening.join().unwrap().unwrap();
        });
    }

    #[test]
    fn malformed_legacy_or_non_file_never_becomes_an_empty_database() {
        let root = tempdir().unwrap();
        let dir = root.path().join(ID);
        fs::create_dir(&dir).unwrap();
        let legacy = dir.join(LEGACY_FILE);
        let db = SparkDbManager::new(root.path().into());
        for bad in [
            "",
            "{",
            "null",
            "{}",
            "[{}]",
            r#"{"tables":{"t":[["v"],[]]}}"#,
            r#"{"tables":{"t":{"columns":["v"],"rows":[[{"type":"blob","value":"bad"}]]}}}"#,
            r#"{"version":2,"tables":{}}"#,
            r#"{"tables":{"t":{"columns":["v"],"rows":[]},"t":{"columns":["w"],"rows":[]}}}"#,
            r#"{"tables":{"t":{"columns":["v"],"rows":[[]]}}}"#,
        ] {
            fs::write(&legacy, bad).unwrap();
            assert!(db.execute(ID, "CREATE TABLE x (y)", &[]).is_err());
            assert_eq!(fs::read(&legacy).unwrap(), bad.as_bytes());
            assert!(!dir.join("spark.db").exists());
        }
        fs::remove_file(&legacy).unwrap();
        fs::create_dir(&legacy).unwrap();
        assert!(db.open(ID).is_err());
        assert!(legacy.is_dir() && !dir.join("spark.db").exists());
    }

    #[cfg(windows)]
    #[test]
    fn unreadable_legacy_is_not_not_found() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = tempdir().unwrap();
        let dir = root.path().join(ID);
        fs::create_dir(&dir).unwrap();
        let legacy = dir.join(LEGACY_FILE);
        fs::write(&legacy, LEGACY).unwrap();
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&legacy)
            .unwrap();
        assert!(SparkDbManager::new(root.path().into()).open(ID).is_err());
        assert!(!dir.join("spark.db").exists());
        drop(locked);
        assert_eq!(fs::read(&legacy).unwrap(), LEGACY.as_bytes());
    }

    #[test]
    fn corrupted_sqlite_and_conflicting_backup_are_preserved() {
        let root = tempdir().unwrap();
        let dir = root.path().join(ID);
        fs::create_dir(&dir).unwrap();
        let db = SparkDbManager::new(root.path().into());
        for bad in ["not a database", ""] {
            fs::write(dir.join("spark.db"), bad).unwrap();
            assert!(db.execute(ID, "CREATE TABLE x (y)", &[]).is_err());
            assert_eq!(fs::read(dir.join("spark.db")).unwrap(), bad.as_bytes());
        }
        fs::remove_file(dir.join("spark.db")).unwrap();
        fs::write(dir.join(LEGACY_FILE), LEGACY).unwrap();
        fs::write(dir.join(LEGACY_BACKUP), "prior backup").unwrap();
        assert!(db.open(ID).is_err());
        assert_eq!(fs::read(dir.join(LEGACY_BACKUP)).unwrap(), b"prior backup");
        assert_eq!(fs::read(dir.join(LEGACY_FILE)).unwrap(), LEGACY.as_bytes());
        assert!(!dir.join("spark.db").exists());
    }

    #[test]
    fn table_conflict_rolls_back_even_preceding_tables() {
        let root = tempdir().unwrap();
        let dir = root.path().join(ID);
        let db = SparkDbManager::new(root.path().into());
        db.execute(ID, "CREATE TABLE z (v)", &[]).unwrap();
        db.execute(ID, "INSERT INTO z VALUES (?)", &[SparkSqlValue::Integer(7)])
            .unwrap();
        db.close(ID).unwrap();
        let legacy =
            r#"{"tables":{"a":{"columns":["v"],"rows":[]},"z":{"columns":["v"],"rows":[]}}}"#;
        fs::write(dir.join(LEGACY_FILE), legacy).unwrap();
        assert!(db.open(ID).is_err());
        assert_eq!(
            fs::read(dir.join(LEGACY_BACKUP)).unwrap(),
            legacy.as_bytes()
        );
        let sql = Connection::open(dir.join("spark.db")).unwrap();
        assert_eq!(
            sql.query_row("SELECT v FROM z", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            7
        );
        assert_eq!(
            sql.query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name IN ('a','__flint_legacy_json_v1')",
                [],
                |r| r.get::<_, usize>(0)
            )
            .unwrap(),
            0
        );
    }

    #[test]
    fn lru_connection_pool_evicts_oldest_idle_spark_and_reopens_transparently() {
        let root = tempdir().unwrap();
        let db = SparkDbManager::new(root.path().into()).with_max_open_connections(2);
        for spark_id in ["spark-a", "spark-b", "spark-c"] {
            db.execute(
                spark_id,
                "CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)",
                &[],
            )
            .unwrap();
            db.execute(
                spark_id,
                "INSERT INTO kv (k, v) VALUES (?, ?)",
                &[
                    SparkSqlValue::Text("owner".into()),
                    SparkSqlValue::Text(spark_id.into()),
                ],
            )
            .unwrap();
        }
        assert_eq!(
            db.open_connection_count(),
            2,
            "idle SQLite connection pool must stay within max_open_connections"
        );

        // Re-opening the evicted spark transparently restores its persisted state
        // while keeping the pool bounded at 2.
        let rows = db
            .query("spark-a", "SELECT v FROM kv WHERE k = ?", &[SparkSqlValue::Text("owner".into())])
            .unwrap()
            .rows;
        assert_eq!(rows, vec![vec![SparkSqlValue::Text("spark-a".into())]]);
        assert_eq!(db.open_connection_count(), 2);
    }
}

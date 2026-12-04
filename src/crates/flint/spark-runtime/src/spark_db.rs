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
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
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

pub struct SparkDbManager {
    root: PathBuf,
    limits: SparkDbLimits,
    connections: Mutex<HashMap<String, Arc<Mutex<Connection>>>>,
}

impl SparkDbManager {
    pub fn new(sparks_dir: PathBuf) -> Self {
        Self::with_limits(sparks_dir, SparkDbLimits::default())
    }

    pub fn with_limits(sparks_dir: PathBuf, limits: SparkDbLimits) -> Self {
        Self {
            root: sparks_dir,
            limits,
            connections: Mutex::new(HashMap::new()),
        }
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
        if !validate_spark_id(spark_id) {
            return Err(SparkDbError::InvalidSparkId(spark_id.to_string()));
        }
        let mut connections = self
            .connections
            .lock()
            .map_err(|_| SparkDbError::LockPoisoned)?;
        if connections.contains_key(spark_id) {
            return Ok(());
        }
        let connection = Arc::new(Mutex::new(self.open_connection(spark_id)?));
        connections.insert(spark_id.to_string(), connection);
        Ok(())
    }

    pub fn execute(
        &self,
        spark_id: &str,
        sql: &str,
        params: &[SparkSqlValue],
    ) -> Result<usize, SparkDbError> {
        validate_sql(sql)?;
        let values = self.convert_params(params)?;
        let connection = self.connection(spark_id)?;
        let guard = connection.lock().map_err(|_| SparkDbError::LockPoisoned)?;
        let changed = guard.execute(sql, rusqlite::params_from_iter(values.iter()))?;
        Ok(changed)
    }

    pub fn query(
        &self,
        spark_id: &str,
        sql: &str,
        params: &[SparkSqlValue],
    ) -> Result<SparkQueryResult, SparkDbError> {
        validate_sql(sql)?;
        let values = self.convert_params(params)?;
        let connection = self.connection(spark_id)?;
        let guard = connection.lock().map_err(|_| SparkDbError::LockPoisoned)?;
        query_on_connection(&guard, sql, &values, self.limits)
    }

    /// Run a closure inside `BEGIN IMMEDIATE`/`COMMIT`. A closure error rolls the
    /// transaction back and is returned unchanged.
    ///
    /// The closure holds this Spark's connection mutex. Use
    /// [`SparkTransaction::execute`] / [`SparkTransaction::query`] inside it;
    /// calling back into this manager's `execute` or `query` for the same Spark
    /// deadlocks.
    pub fn transaction<T>(
        &self,
        spark_id: &str,
        run: impl FnOnce(&SparkTransaction<'_, '_>) -> Result<T, SparkDbError>,
    ) -> Result<T, SparkDbError> {
        let connection = self.connection(spark_id)?;
        let mut guard = connection.lock().map_err(|_| SparkDbError::LockPoisoned)?;
        let transaction =
            guard.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let result = {
            let wrapper = SparkTransaction {
                transaction: &transaction,
                limits: self.limits,
            };
            run(&wrapper)
        };
        match result {
            Ok(value) => {
                transaction.commit()?;
                Ok(value)
            }
            Err(error) => {
                let _ = transaction.rollback();
                Err(error)
            }
        }
    }

    pub fn close(&self, spark_id: &str) -> Result<(), SparkDbError> {
        let mut connections = self
            .connections
            .lock()
            .map_err(|_| SparkDbError::LockPoisoned)?;
        connections.remove(spark_id);
        Ok(())
    }

    pub fn close_all(&self) -> Result<(), SparkDbError> {
        let mut connections = self
            .connections
            .lock()
            .map_err(|_| SparkDbError::LockPoisoned)?;
        connections.clear();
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

    fn connection(&self, spark_id: &str) -> Result<Arc<Mutex<Connection>>, SparkDbError> {
        if !validate_spark_id(spark_id) {
            return Err(SparkDbError::InvalidSparkId(spark_id.to_string()));
        }
        let mut connections = self
            .connections
            .lock()
            .map_err(|_| SparkDbError::LockPoisoned)?;
        if let Some(connection) = connections.get(spark_id) {
            return Ok(Arc::clone(connection));
        }
        let connection = Arc::new(Mutex::new(self.open_connection(spark_id)?));
        connections.insert(spark_id.to_string(), Arc::clone(&connection));
        Ok(connection)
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
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                return Err(SparkDbError::InvalidPath(path.display().to_string()))
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(SparkDbError::Io {
                    path: path.display().to_string(),
                    source,
                })
            }
        }
        let connection = Connection::open(&path)?;
        connection.busy_timeout(Duration::from_millis(self.limits.busy_timeout_ms))?;
        connection.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA foreign_keys=ON;
             PRAGMA trusted_schema=OFF;",
        )?;
        Ok(connection)
    }

    fn convert_params(&self, params: &[SparkSqlValue]) -> Result<Vec<Value>, SparkDbError> {
        params
            .iter()
            .map(|value| value.to_sql(self.limits.max_value_bytes))
            .collect()
    }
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

//! Source micro-version snapshots for a Spark.
//!
//! Snapshots cover source files only. `spark.db`, credentials, caches, and
//! user-data directories are excluded so rollback can never resurrect or
//! overwrite personal data. Content-addressed blobs deduplicate revisions; the
//! index stores at most 50 versions. Rollback first captures a safety snapshot
//! of the current source, then restores the target and removes files that did
//! not exist in it.

use super::types::{is_safe_spark_relative_path, is_user_data_path, validate_spark_id};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const SNAPSHOT_SCHEMA_VERSION: u32 = 1;
pub const MAX_SNAPSHOT_VERSIONS: usize = 50;

#[derive(Debug, Clone)]
pub struct SparkSnapshotLimits {
    pub max_files: usize,
    pub max_file_bytes: u64,
    pub max_total_bytes: u64,
}

impl Default for SparkSnapshotLimits {
    fn default() -> Self {
        Self {
            max_files: 2048,
            max_file_bytes: 8 * 1024 * 1024,
            max_total_bytes: 32 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSnapshotFile {
    pub path: String,
    pub sha256: String,
    pub bytes: u64,
    pub mode: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSnapshotVersion {
    pub version_id: String,
    pub spark_id: String,
    pub revision: u32,
    pub reason: String,
    pub content_hash: String,
    pub created_at_ms: u64,
    pub files: Vec<SparkSnapshotFile>,
    #[serde(default)]
    pub omitted: Vec<String>,
    pub total_bytes: u64,
}

impl SparkSnapshotVersion {
    pub fn summary(&self) -> SparkSnapshotSummary {
        SparkSnapshotSummary {
            version_id: self.version_id.clone(),
            spark_id: self.spark_id.clone(),
            revision: self.revision,
            reason: self.reason.clone(),
            content_hash: self.content_hash.clone(),
            created_at_ms: self.created_at_ms,
            file_count: self.files.len(),
            total_bytes: self.total_bytes,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSnapshotSummary {
    pub version_id: String,
    pub spark_id: String,
    pub revision: u32,
    pub reason: String,
    pub content_hash: String,
    pub created_at_ms: u64,
    pub file_count: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSnapshotIndex {
    pub schema_version: u32,
    pub spark_id: String,
    #[serde(default)]
    pub versions: Vec<SparkSnapshotVersion>,
}

impl SparkSnapshotIndex {
    fn empty(spark_id: &str) -> Self {
        Self {
            schema_version: SNAPSHOT_SCHEMA_VERSION,
            spark_id: spark_id.to_string(),
            versions: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkRollbackResult {
    pub spark_id: String,
    pub target_version_id: String,
    pub safety_version_id: String,
    pub restored_files: Vec<String>,
    pub removed_files: Vec<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum SparkSnapshotError {
    #[error("invalid spark id: {0}")]
    InvalidSparkId(String),

    #[error("spark snapshot io failed for {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },

    #[error("spark snapshot json failed: {0}")]
    Json(#[from] serde_json::Error),

    #[error("spark snapshot version {version_id} was not found")]
    NotFound { version_id: String },

    #[error("spark source path is unsafe: {0}")]
    InvalidPath(String),

    #[error("spark snapshot is corrupt at {path}: {reason}")]
    Corrupt { path: String, reason: String },

    #[error("spark snapshot schema {found} is newer than {supported}")]
    UnsupportedSchema { found: u32, supported: u32 },

    #[error("spark source exceeds the {limit}-byte snapshot limit")]
    SizeLimit { limit: u64 },

    #[error("spark source exceeds the {limit}-file snapshot limit")]
    TooManyFiles { limit: usize },

    #[error("spark snapshot lock is poisoned")]
    LockPoisoned,
}

pub struct SparkSnapshotStore {
    root: PathBuf,
    limits: SparkSnapshotLimits,
    lock: Mutex<()>,
}

impl SparkSnapshotStore {
    pub fn new(sparks_dir: PathBuf) -> Self {
        Self::with_limits(sparks_dir, SparkSnapshotLimits::default())
    }

    pub fn with_limits(sparks_dir: PathBuf, limits: SparkSnapshotLimits) -> Self {
        Self {
            root: sparks_dir,
            limits,
            lock: Mutex::new(()),
        }
    }

    pub fn list(&self, spark_id: &str) -> Result<Vec<SparkSnapshotSummary>, SparkSnapshotError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| SparkSnapshotError::LockPoisoned)?;
        let index = self.read_index(spark_id)?;
        Ok(index
            .versions
            .iter()
            .rev()
            .map(SparkSnapshotVersion::summary)
            .collect())
    }

    pub fn latest(
        &self,
        spark_id: &str,
    ) -> Result<Option<SparkSnapshotVersion>, SparkSnapshotError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| SparkSnapshotError::LockPoisoned)?;
        Ok(self.read_index(spark_id)?.versions.last().cloned())
    }

    pub fn capture(
        &self,
        spark_id: &str,
        source_dir: &Path,
        reason: &str,
    ) -> Result<SparkSnapshotVersion, SparkSnapshotError> {
        if !validate_spark_id(spark_id) {
            return Err(SparkSnapshotError::InvalidSparkId(spark_id.to_string()));
        }
        if !source_dir.is_dir() {
            return Err(SparkSnapshotError::InvalidPath(
                source_dir.display().to_string(),
            ));
        }
        if fs::symlink_metadata(source_dir)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(SparkSnapshotError::InvalidPath(
                source_dir.display().to_string(),
            ));
        }
        let source_dir = self.spark_source_dir(spark_id, source_dir)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| SparkSnapshotError::LockPoisoned)?;
        let mut omitted = Vec::new();
        let collected = collect_source(&source_dir, &source_dir, &self.limits, &mut omitted)?;

        let mut index = self.read_index(spark_id)?;
        let content_hash = content_hash(&collected);
        if let Some(latest) = index.versions.last() {
            if latest.content_hash == content_hash {
                return Ok(latest.clone());
            }
        }
        let revision = index
            .versions
            .last()
            .map(|version| version.revision.saturating_add(1))
            .unwrap_or(1);
        let version_id = format!("v{revision:04}-{}", &content_hash[..8]);
        let spark_dir = self.spark_dir(spark_id)?;
        let blobs_dir = spark_dir.join("snapshot-blobs");
        ensure_real_directory(&blobs_dir)?;
        for file in &collected {
            let blob_path = blobs_dir.join(&file.sha256);
            match fs::symlink_metadata(&blob_path) {
                Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
                    continue
                }
                Ok(_) => {
                    return Err(SparkSnapshotError::InvalidPath(format!(
                        "snapshot blob is not a regular file: {}",
                        blob_path.display()
                    )))
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(source) => {
                    return Err(SparkSnapshotError::Io {
                        path: blob_path.display().to_string(),
                        source,
                    })
                }
            }
            write_atomic(&blob_path, &file.bytes)?;
        }
        let total_bytes = collected.iter().map(|file| file.bytes.len() as u64).sum();
        let version = SparkSnapshotVersion {
            version_id,
            spark_id: spark_id.to_string(),
            revision,
            reason: reason.to_string(),
            content_hash,
            created_at_ms: super::types::now_ms(),
            files: collected
                .into_iter()
                .map(|file| SparkSnapshotFile {
                    path: file.path,
                    sha256: file.sha256,
                    bytes: file.bytes.len() as u64,
                    mode: file.mode,
                })
                .collect(),
            omitted,
            total_bytes,
        };
        index.versions.push(version.clone());
        if index.versions.len() > MAX_SNAPSHOT_VERSIONS {
            let excess = index.versions.len() - MAX_SNAPSHOT_VERSIONS;
            index.versions.drain(0..excess);
        }
        self.write_index(&index)?;
        Ok(version)
    }

    pub fn rollback(
        &self,
        spark_id: &str,
        version_id: &str,
        source_dir: &Path,
    ) -> Result<SparkRollbackResult, SparkSnapshotError> {
        if !validate_spark_id(spark_id) {
            return Err(SparkSnapshotError::InvalidSparkId(spark_id.to_string()));
        }
        if !source_dir.is_dir() {
            return Err(SparkSnapshotError::InvalidPath(
                source_dir.display().to_string(),
            ));
        }
        if fs::symlink_metadata(source_dir)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(SparkSnapshotError::InvalidPath(
                source_dir.display().to_string(),
            ));
        }
        let source_dir = self.spark_source_dir(spark_id, source_dir)?;
        let target = {
            let _guard = self
                .lock
                .lock()
                .map_err(|_| SparkSnapshotError::LockPoisoned)?;
            let index = self.read_index(spark_id)?;
            index
                .versions
                .iter()
                .find(|version| version.version_id == version_id)
                .cloned()
                .ok_or_else(|| SparkSnapshotError::NotFound {
                    version_id: version_id.to_string(),
                })?
        };
        // Capture before taking the index lock; `capture` owns the lock. The
        // target is cloned first because the safety capture may evict the
        // oldest entry when the history cap is full; that clone and its blobs
        // remain complete, so the restore can still proceed.
        let safety = self.capture(spark_id, &source_dir, "pre-rollback")?;

        let _guard = self
            .lock
            .lock()
            .map_err(|_| SparkSnapshotError::LockPoisoned)?;
        let mut omitted = Vec::new();
        let current = collect_source(&source_dir, &source_dir, &self.limits, &mut omitted)?;
        let current_paths: BTreeSet<String> =
            current.iter().map(|file| file.path.clone()).collect();
        let target_paths: BTreeSet<String> =
            target.files.iter().map(|file| file.path.clone()).collect();
        if target.files.len() > self.limits.max_files {
            return Err(SparkSnapshotError::TooManyFiles {
                limit: self.limits.max_files,
            });
        }
        let target_bytes = target.files.iter().try_fold(0u64, |total, file| {
            total
                .checked_add(file.bytes)
                .ok_or(SparkSnapshotError::SizeLimit {
                    limit: self.limits.max_total_bytes,
                })
        })?;
        if target_bytes > self.limits.max_total_bytes {
            return Err(SparkSnapshotError::SizeLimit {
                limit: self.limits.max_total_bytes,
            });
        }
        let blobs_dir = self.spark_dir(spark_id)?.join("snapshot-blobs");
        require_real_directory(&blobs_dir)?;

        // Verify every target blob before deleting anything. A missing or
        // corrupt blob must not leave a partially removed workspace.
        let mut payloads = Vec::with_capacity(target.files.len());
        for file in &target.files {
            if is_user_data_path(&file.path) {
                return Err(SparkSnapshotError::InvalidPath(format!(
                    "snapshot cannot restore user data: {}",
                    file.path
                )));
            }
            if file.mode & 0o170000 != 0o100000 {
                return Err(SparkSnapshotError::InvalidPath(format!(
                    "snapshot file mode is not a regular file: {}",
                    file.path
                )));
            }
            if file.sha256.len() != 64
                || !file
                    .sha256
                    .chars()
                    .all(|character| character.is_ascii_hexdigit())
            {
                return Err(SparkSnapshotError::Corrupt {
                    path: file.path.clone(),
                    reason: "snapshot blob digest is not a SHA-256 hex string".to_string(),
                });
            }
            checked_join(&source_dir, &file.path)?;
            let mut ancestor = source_dir.to_path_buf();
            let mut relative = String::new();
            let components: Vec<&str> = file.path.split('/').collect();
            for component in components.iter().take(components.len().saturating_sub(1)) {
                if !relative.is_empty() {
                    relative.push('/');
                }
                relative.push_str(component);
                ancestor.push(component);
                match fs::symlink_metadata(&ancestor) {
                    Ok(metadata) if metadata.file_type().is_symlink() => {
                        return Err(SparkSnapshotError::Corrupt {
                            path: file.path.clone(),
                            reason: format!(
                                "snapshot parent path {relative} is a symlink; refusing to write through it"
                            ),
                        })
                    }
                    Ok(metadata) if !metadata.is_dir() => {
                        if !current_paths.contains(&relative) {
                            return Err(SparkSnapshotError::Corrupt {
                                path: file.path.clone(),
                                reason: format!(
                                    "snapshot parent path {relative} is not a recorded source file"
                                ),
                            });
                        }
                    }
                    Ok(_) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                    Err(source) => {
                        return Err(SparkSnapshotError::Io {
                            path: ancestor.display().to_string(),
                            source,
                        })
                    }
                }
            }
            let blob_path = blobs_dir.join(&file.sha256);
            let blob_metadata = match fs::symlink_metadata(&blob_path) {
                Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
                    metadata
                }
                Ok(_) => {
                    return Err(SparkSnapshotError::Corrupt {
                        path: blob_path.display().to_string(),
                        reason: "snapshot blob is not a regular file".to_string(),
                    })
                }
                Err(source) => {
                    return Err(SparkSnapshotError::Io {
                        path: blob_path.display().to_string(),
                        source,
                    })
                }
            };
            if blob_metadata.len() != file.bytes || blob_metadata.len() > self.limits.max_file_bytes
            {
                return Err(SparkSnapshotError::Corrupt {
                    path: blob_path.display().to_string(),
                    reason: "blob size does not match the snapshot record".to_string(),
                });
            }
            let bytes = fs::read(&blob_path).map_err(|source| SparkSnapshotError::Io {
                path: blob_path.display().to_string(),
                source,
            })?;
            if bytes.len() as u64 != file.bytes || sha256_hex(&bytes) != file.sha256 {
                return Err(SparkSnapshotError::Corrupt {
                    path: blob_path.display().to_string(),
                    reason: "blob content does not match its digest".to_string(),
                });
            }
            payloads.push((file.path.clone(), bytes, file.mode));
        }

        // A tampered index must not make one target path both a file and a
        // parent directory, or install two case variants on a case-insensitive
        // filesystem. Validate before deleting or writing anything.
        let mut seen_targets = BTreeSet::new();
        let target_lower: BTreeSet<String> = target_paths
            .iter()
            .map(|path| path.to_lowercase())
            .collect();
        for file in &target.files {
            if !seen_targets.insert(file.path.to_lowercase()) {
                return Err(SparkSnapshotError::Corrupt {
                    path: file.path.clone(),
                    reason: "snapshot contains duplicate paths".to_string(),
                });
            }
            let mut prefix = String::new();
            let mut components = file.path.split('/').peekable();
            while let Some(component) = components.next() {
                if components.peek().is_none() {
                    break;
                }
                if !prefix.is_empty() {
                    prefix.push('/');
                }
                prefix.push_str(component);
                if target_lower.contains(&prefix.to_lowercase()) {
                    return Err(SparkSnapshotError::Corrupt {
                        path: file.path.clone(),
                        reason: "snapshot path is also a parent directory".to_string(),
                    });
                }
            }
        }

        // A target file may replace a current directory. Every file under
        // that directory must be a source file scheduled for removal;
        // otherwise the rollback would delete user data or leave a non-empty
        // directory behind after already removing other files.
        for file in &target.files {
            let full = checked_join(&source_dir, &file.path)?;
            let is_directory = fs::symlink_metadata(&full)
                .map(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
                .unwrap_or(false);
            if !is_directory {
                continue;
            }
            let mut nested = BTreeSet::new();
            collect_nested_entries(&source_dir, &full, &mut nested)?;
            for nested_path in nested {
                if !current_paths.contains(&nested_path)
                    || target_lower.contains(&nested_path.to_lowercase())
                {
                    return Err(SparkSnapshotError::Corrupt {
                        path: nested_path,
                        reason: "rollback target directory contains an unrecorded path".to_string(),
                    });
                }
            }
        }

        let removal_paths: Vec<&String> = current_paths.difference(&target_paths).collect();
        // A normal file can acquire a symlinked ancestor after collection. Check
        // every removal ancestor before mutating anything, then re-check right
        // before each unlink so a swapped parent cannot redirect the removal
        // outside the Spark source tree.
        for path in &removal_paths {
            verify_removal_ancestors(&source_dir, path.as_str())?;
        }

        let mut removed_files = Vec::new();
        for path in removal_paths {
            let full = checked_join(&source_dir, path)?;
            verify_removal_ancestors(&source_dir, path.as_str())?;
            match fs::remove_file(&full) {
                Ok(()) => {
                    prune_empty_parents(&source_dir, &full);
                    removed_files.push(path.clone());
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(source) => {
                    return Err(SparkSnapshotError::Io {
                        path: full.display().to_string(),
                        source,
                    })
                }
            }
        }

        let mut restored_files = Vec::new();
        for (path, bytes, mode) in payloads {
            write_source_file(&source_dir, &path, &bytes, mode)?;
            restored_files.push(path);
        }

        Ok(SparkRollbackResult {
            spark_id: spark_id.to_string(),
            target_version_id: target.version_id,
            safety_version_id: safety.version_id,
            restored_files,
            removed_files,
        })
    }

    fn spark_dir(&self, spark_id: &str) -> Result<PathBuf, SparkSnapshotError> {
        if !validate_spark_id(spark_id) {
            return Err(SparkSnapshotError::InvalidSparkId(spark_id.to_string()));
        }
        let path = self.root.join(spark_id);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                return Err(SparkSnapshotError::InvalidPath(format!(
                    "spark directory is not a regular directory: {}",
                    path.display()
                )))
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(SparkSnapshotError::Io {
                    path: path.display().to_string(),
                    source,
                })
            }
        }
        Ok(path)
    }

    fn spark_source_dir(
        &self,
        spark_id: &str,
        source_dir: &Path,
    ) -> Result<PathBuf, SparkSnapshotError> {
        let spark_dir = self.spark_dir(spark_id)?;
        let canonical_spark =
            spark_dir
                .canonicalize()
                .map_err(|source| SparkSnapshotError::Io {
                    path: spark_dir.display().to_string(),
                    source,
                })?;
        let canonical_source =
            source_dir
                .canonicalize()
                .map_err(|source| SparkSnapshotError::Io {
                    path: source_dir.display().to_string(),
                    source,
                })?;
        if canonical_source != canonical_spark {
            return Err(SparkSnapshotError::InvalidPath(format!(
                "spark source directory must be the spark root: {}",
                source_dir.display()
            )));
        }
        Ok(canonical_source)
    }

    fn index_path(&self, spark_id: &str) -> Result<PathBuf, SparkSnapshotError> {
        Ok(self
            .spark_dir(spark_id)?
            .join("snapshots")
            .join("index.json"))
    }

    fn read_index(&self, spark_id: &str) -> Result<SparkSnapshotIndex, SparkSnapshotError> {
        let path = self.index_path(spark_id)?;
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(SparkSnapshotIndex::empty(spark_id))
            }
            Err(source) => {
                return Err(SparkSnapshotError::Io {
                    path: path.display().to_string(),
                    source,
                })
            }
        };
        match serde_json::from_str::<SparkSnapshotIndex>(&text) {
            Ok(index) => {
                if index.schema_version > SNAPSHOT_SCHEMA_VERSION {
                    return Err(SparkSnapshotError::UnsupportedSchema {
                        found: index.schema_version,
                        supported: SNAPSHOT_SCHEMA_VERSION,
                    });
                }
                if index.spark_id != spark_id {
                    return Err(SparkSnapshotError::Corrupt {
                        path: path.display().to_string(),
                        reason: format!(
                            "snapshot index belongs to spark {} instead of {spark_id}",
                            index.spark_id
                        ),
                    });
                }
                if let Some(version) = index
                    .versions
                    .iter()
                    .find(|version| version.spark_id != spark_id)
                {
                    return Err(SparkSnapshotError::Corrupt {
                        path: path.display().to_string(),
                        reason: format!(
                            "snapshot {} belongs to spark {}",
                            version.version_id, version.spark_id
                        ),
                    });
                }
                Ok(index)
            }
            Err(source) => {
                let corrupt = path.with_file_name(format!(
                    "index.corrupt-{}-{}.json",
                    super::types::now_ms(),
                    uuid::Uuid::new_v4()
                ));
                fs::rename(&path, &corrupt).map_err(|rename_source| {
                    SparkSnapshotError::Corrupt {
                        path: path.display().to_string(),
                        reason: format!(
                            "index is unreadable ({source}) and could not be quarantined ({rename_source})"
                        ),
                    }
                })?;
                Ok(SparkSnapshotIndex::empty(spark_id))
            }
        }
    }

    fn write_index(&self, index: &SparkSnapshotIndex) -> Result<(), SparkSnapshotError> {
        let path = self.index_path(&index.spark_id)?;
        let parent = path
            .parent()
            .ok_or_else(|| SparkSnapshotError::InvalidPath(path.display().to_string()))?;
        fs::create_dir_all(parent).map_err(|source| SparkSnapshotError::Io {
            path: parent.display().to_string(),
            source,
        })?;
        ensure_real_directory(parent)?;
        let bytes = serde_json::to_vec_pretty(index)?;
        write_atomic(&path, &bytes)
    }
}

struct CollectedFile {
    path: String,
    sha256: String,
    bytes: Vec<u8>,
    mode: u32,
}

fn collect_source(
    root: &Path,
    directory: &Path,
    limits: &SparkSnapshotLimits,
    omitted: &mut Vec<String>,
) -> Result<Vec<CollectedFile>, SparkSnapshotError> {
    let mut files = Vec::new();
    let mut total_bytes = 0u64;
    collect_directory(
        root,
        directory,
        limits,
        omitted,
        &mut files,
        &mut total_bytes,
    )?;
    files.sort_by(|left, right| left.path.cmp(&right.path));
    Ok(files)
}

fn collect_directory(
    root: &Path,
    directory: &Path,
    limits: &SparkSnapshotLimits,
    omitted: &mut Vec<String>,
    files: &mut Vec<CollectedFile>,
    total_bytes: &mut u64,
) -> Result<(), SparkSnapshotError> {
    let entries = fs::read_dir(directory).map_err(|source| SparkSnapshotError::Io {
        path: directory.display().to_string(),
        source,
    })?;
    let mut entries: Vec<_> = entries
        .collect::<Result<Vec<_>, std::io::Error>>()
        .map_err(|source| SparkSnapshotError::Io {
            path: directory.display().to_string(),
            source,
        })?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        let relative_path = match path.strip_prefix(root) {
            Ok(relative) => relative,
            Err(_) => continue,
        };
        let Some(relative) = relative_path.to_str() else {
            omitted.push(relative_path.to_string_lossy().replace('\\', "/"));
            continue;
        };
        let relative = relative.replace('\\', "/");
        if relative.is_empty() || is_user_data_path(&relative) {
            continue;
        }
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(source) => {
                return Err(SparkSnapshotError::Io {
                    path: path.display().to_string(),
                    source,
                })
            }
        };
        if metadata.file_type().is_symlink() {
            omitted.push(relative);
            continue;
        }
        if metadata.is_dir() {
            collect_directory(root, &path, limits, omitted, files, total_bytes)?;
            continue;
        }
        if !metadata.is_file() || !is_safe_spark_relative_path(&relative) {
            omitted.push(relative);
            continue;
        }
        if files.len() >= limits.max_files {
            omitted.push(relative);
            continue;
        }
        if metadata.len() > limits.max_file_bytes {
            omitted.push(relative);
            continue;
        }
        if total_bytes.saturating_add(metadata.len()) > limits.max_total_bytes {
            omitted.push(relative);
            continue;
        }
        let bytes = fs::read(&path).map_err(|source| SparkSnapshotError::Io {
            path: path.display().to_string(),
            source,
        })?;
        let actual_bytes = bytes.len() as u64;
        if actual_bytes > limits.max_file_bytes
            || total_bytes.saturating_add(actual_bytes) > limits.max_total_bytes
        {
            omitted.push(relative);
            continue;
        }
        *total_bytes = total_bytes.saturating_add(actual_bytes);
        files.push(CollectedFile {
            path: relative,
            sha256: sha256_hex(&bytes),
            mode: file_mode(&metadata),
            bytes,
        });
    }
    Ok(())
}

fn content_hash(files: &[CollectedFile]) -> String {
    let mut hasher = Sha256::new();
    for file in files {
        hasher.update(file.path.as_bytes());
        hasher.update(b"\0");
        hasher.update(file.sha256.as_bytes());
        hasher.update(b"\0");
        hasher.update(file.mode.to_le_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn file_mode(metadata: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 != 0 {
            return 0o100755;
        }
    }
    let _ = metadata;
    0o100644
}

fn checked_join(root: &Path, relative: &str) -> Result<PathBuf, SparkSnapshotError> {
    if !is_safe_spark_relative_path(relative) {
        return Err(SparkSnapshotError::InvalidPath(relative.to_string()));
    }
    let mut path = root.to_path_buf();
    for component in relative.split('/') {
        path.push(component);
    }
    Ok(path)
}

fn ensure_real_directory(path: &Path) -> Result<(), SparkSnapshotError> {
    fs::create_dir_all(path).map_err(|source| SparkSnapshotError::Io {
        path: path.display().to_string(),
        source,
    })?;
    require_real_directory(path)
}

fn require_real_directory(path: &Path) -> Result<(), SparkSnapshotError> {
    let metadata = fs::symlink_metadata(path).map_err(|source| SparkSnapshotError::Io {
        path: path.display().to_string(),
        source,
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(SparkSnapshotError::InvalidPath(path.display().to_string()));
    }
    Ok(())
}

fn verify_removal_ancestors(root: &Path, relative: &str) -> Result<(), SparkSnapshotError> {
    let components: Vec<&str> = relative.split('/').collect();
    let mut current = root.to_path_buf();
    for component in components.iter().take(components.len().saturating_sub(1)) {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(SparkSnapshotError::Corrupt {
                    path: relative.to_string(),
                    reason: format!(
                        "removal parent path {} is a symlink; refusing to unlink through it",
                        current.display()
                    ),
                })
            }
            Ok(metadata) if !metadata.is_dir() => {
                return Err(SparkSnapshotError::Corrupt {
                    path: relative.to_string(),
                    reason: format!(
                        "removal parent path {} is not a directory",
                        current.display()
                    ),
                })
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(source) => {
                return Err(SparkSnapshotError::Io {
                    path: current.display().to_string(),
                    source,
                })
            }
        }
    }
    Ok(())
}

fn ensure_parent(root: &Path, relative: &str) -> Result<(), SparkSnapshotError> {
    let components: Vec<&str> = relative.split('/').collect();
    let mut current = root.to_path_buf();
    for component in components.iter().take(components.len().saturating_sub(1)) {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(SparkSnapshotError::InvalidPath(
                        current.display().to_string(),
                    ));
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|source| SparkSnapshotError::Io {
                    path: current.display().to_string(),
                    source,
                })?;
            }
            Err(source) => {
                return Err(SparkSnapshotError::Io {
                    path: current.display().to_string(),
                    source,
                })
            }
        }
    }
    Ok(())
}

fn collect_nested_entries(
    root: &Path,
    directory: &Path,
    entries: &mut BTreeSet<String>,
) -> Result<(), SparkSnapshotError> {
    let children = fs::read_dir(directory).map_err(|source| SparkSnapshotError::Io {
        path: directory.display().to_string(),
        source,
    })?;
    for child in children {
        let child = child.map_err(|source| SparkSnapshotError::Io {
            path: directory.display().to_string(),
            source,
        })?;
        let path = child.path();
        let relative_path = match path.strip_prefix(root) {
            Ok(relative) => relative,
            Err(_) => continue,
        };
        let Some(relative) = relative_path.to_str() else {
            return Err(SparkSnapshotError::Corrupt {
                path: relative_path.display().to_string(),
                reason: "rollback target directory contains a non-UTF-8 path".to_string(),
            });
        };
        let relative = relative.replace('\\', "/");
        let metadata = fs::symlink_metadata(&path).map_err(|source| SparkSnapshotError::Io {
            path: path.display().to_string(),
            source,
        })?;
        if metadata.is_dir() && !metadata.file_type().is_symlink() {
            collect_nested_entries(root, &path, entries)?;
        } else {
            entries.insert(relative);
        }
    }
    Ok(())
}

fn prune_empty_parents(root: &Path, path: &Path) {
    let mut current = path.parent();
    while let Some(directory) = current {
        if directory == root || !directory.starts_with(root) {
            break;
        }
        if fs::remove_dir(directory).is_err() {
            break;
        }
        current = directory.parent();
    }
}

fn write_source_file(
    root: &Path,
    relative: &str,
    bytes: &[u8],
    mode: u32,
) -> Result<(), SparkSnapshotError> {
    let target = checked_join(root, relative)?;
    ensure_parent(root, relative)?;
    if let Ok(metadata) = fs::symlink_metadata(&target) {
        if metadata.file_type().is_symlink() {
            fs::remove_file(&target).map_err(|source| SparkSnapshotError::Io {
                path: target.display().to_string(),
                source,
            })?;
        } else if metadata.is_dir() {
            // The rollback preflight verified that every file and symlink
            // below this directory is a recorded current source file and was
            // removed. Only empty directories can remain, so removing the
            // subtree cannot discard unrecorded content.
            fs::remove_dir_all(&target).map_err(|source| SparkSnapshotError::Io {
                path: target.display().to_string(),
                source,
            })?;
        }
    }
    let parent = target
        .parent()
        .ok_or_else(|| SparkSnapshotError::InvalidPath(relative.to_string()))?;
    let temp = parent.join(format!(".flint-snapshot-{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temp, bytes).map_err(|source| SparkSnapshotError::Io {
        path: temp.display().to_string(),
        source,
    })?;
    if let Err(source) = apply_mode(&temp, mode) {
        let _ = fs::remove_file(&temp);
        return Err(SparkSnapshotError::Io {
            path: temp.display().to_string(),
            source,
        });
    }
    replace_file(&temp, &target).map_err(|source| SparkSnapshotError::Io {
        path: target.display().to_string(),
        source,
    })?;
    Ok(())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), SparkSnapshotError> {
    let parent = path
        .parent()
        .ok_or_else(|| SparkSnapshotError::InvalidPath(path.display().to_string()))?;
    fs::create_dir_all(parent).map_err(|source| SparkSnapshotError::Io {
        path: parent.display().to_string(),
        source,
    })?;
    let temp = parent.join(format!(".flint-snapshot-{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temp, bytes).map_err(|source| SparkSnapshotError::Io {
        path: temp.display().to_string(),
        source,
    })?;
    replace_file(&temp, path).map_err(|source| SparkSnapshotError::Io {
        path: path.display().to_string(),
        source,
    })
}

fn replace_file(temp: &Path, target: &Path) -> std::io::Result<()> {
    match fs::rename(temp, target) {
        Ok(()) => Ok(()),
        Err(_) if target.exists() => {
            let parent = target.parent().ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing target parent")
            })?;
            let backup = parent.join(format!(".flint-snapshot-{}.bak", uuid::Uuid::new_v4()));
            if let Err(error) = fs::rename(target, &backup) {
                let _ = fs::remove_file(temp);
                return Err(error);
            }
            match fs::rename(temp, target) {
                Ok(()) => {
                    let _ = fs::remove_file(&backup);
                    Ok(())
                }
                Err(error) => {
                    let _ = fs::rename(&backup, target);
                    let _ = fs::remove_file(temp);
                    Err(error)
                }
            }
        }
        Err(error) => {
            let _ = fs::remove_file(temp);
            Err(error)
        }
    }
}

fn apply_mode(path: &Path, mode: u32) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let permissions = if mode & 0o111 != 0 { 0o755 } else { 0o644 };
        fs::set_permissions(path, fs::Permissions::from_mode(permissions))?;
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
    }
    Ok(())
}

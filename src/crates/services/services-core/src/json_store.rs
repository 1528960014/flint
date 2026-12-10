//! Generic JSON file store with synced, same-directory atomic publication.
//!
//! This module owns reusable local JSON file IO. Product/session code should
//! keep schema decisions outside this module and use it only for file-level
//! read/write behavior.

#[cfg(windows)]
mod windows_security;

use fs2::FileExt;
use log::{debug, warn};
use serde::{de::DeserializeOwned, Serialize};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::fs;
use tokio::sync::Mutex;

const JSON_WRITE_MAX_RETRIES: usize = 5;
const JSON_WRITE_RETRY_BASE_DELAY_MS: u64 = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AtomicWritePolicy {
    Replace,
    CreateNew,
}

/// Owns only an exclusively created staging file, never the destination.
struct StagedJsonFile {
    path: PathBuf,
    published: bool,
}

impl Drop for StagedJsonFile {
    fn drop(&mut self) {
        if !self.published {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

impl StagedJsonFile {
    fn create_synced(
        previous: Option<&Path>,
        path: PathBuf,
        write: impl FnOnce(&mut std::fs::File) -> io::Result<()>,
        sync: fn(&std::fs::File) -> io::Result<()>,
    ) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(windows)]
        if previous.is_some() {
            windows_security::configure_stage(&mut options);
        }
        #[cfg(unix)]
        if let Some(target) = previous {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            match std::fs::metadata(target) {
                Ok(metadata) => {
                    options.mode(metadata.permissions().mode() & 0o777);
                }
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        let mut file = options.open(&path)?;
        let staged = Self {
            path,
            published: false,
        };
        let result = (|| {
            #[cfg(windows)]
            if let Some(target) = previous {
                windows_security::preserve_target_dacl(target, &file)?;
            }
            write(&mut file)?;
            sync(&file)
        })();
        drop(file);
        result.map(|()| staged)
    }
}

static JSON_FILE_WRITE_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();

#[derive(Debug, thiserror::Error)]
pub enum JsonFileStoreError {
    #[error("Target path has no parent directory: {path}")]
    NoParentDirectory { path: PathBuf },
    #[error("Failed to read JSON metadata {path}: {source}")]
    ReadMetadata {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("Failed to read JSON file {path}: {source}")]
    Read {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("Failed to deserialize JSON file {path}: {source}")]
    Deserialize {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("Failed to create parent directory: {source}")]
    CreateParent {
        #[source]
        source: std::io::Error,
    },
    #[error("Failed to serialize JSON: {source}")]
    Serialize {
        #[source]
        source: serde_json::Error,
    },
    #[error("Failed to write temp JSON file: {source}")]
    WriteTemp {
        #[source]
        source: std::io::Error,
    },
    #[error("Failed fallback JSON overwrite {path}: {source}")]
    FallbackOverwrite {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("Failed to replace JSON file: {source}")]
    Replace {
        #[source]
        source: std::io::Error,
    },
    #[error("Failed to replace JSON file {path}: unknown error")]
    ReplaceUnknown { path: PathBuf },
    #[error("Failed to lock JSON file {path}: {source}")]
    CrossProcessLock {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("JSON file lock task failed: {source}")]
    CrossProcessLockTask {
        #[source]
        source: tokio::task::JoinError,
    },
}

impl JsonFileStoreError {
    pub fn is_deserialization(&self) -> bool {
        matches!(self, Self::Deserialize { .. })
    }

    pub fn is_serialization(&self) -> bool {
        matches!(self, Self::Serialize { .. })
    }

    pub fn is_already_exists(&self) -> bool {
        matches!(self, Self::Replace { source } if source.kind() == ErrorKind::AlreadyExists)
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct JsonFileStore;

/// Filesystem revision for rebuildable index caches. Replacement creation time
/// and (on Unix) inode/change time also detect replacement with preserved mtime.
/// This is not a content identity for externally edited history bodies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonFileRevision {
    pub len: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

impl JsonFileStore {
    pub async fn revision(
        &self,
        path: &Path,
    ) -> Result<Option<JsonFileRevision>, JsonFileStoreError> {
        let stat = match fs::metadata(path).await {
            Ok(stat) => stat,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(source) => {
                return Err(JsonFileStoreError::ReadMetadata {
                    path: path.to_owned(),
                    source,
                })
            }
        };
        let modified = stat
            .modified()
            .map_err(|source| JsonFileStoreError::ReadMetadata {
                path: path.to_owned(),
                source,
            })?;
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::MetadataExt;
            (stat.dev(), stat.ino(), stat.ctime(), stat.ctime_nsec())
        };
        Ok(Some(JsonFileRevision {
            len: stat.len(),
            modified,
            created: stat.created().ok(),
            #[cfg(unix)]
            identity,
        }))
    }
}

/// Held OS advisory lock for a JSON-owned transaction.
///
/// Callers may use this guard when a read/modify/write transaction includes
/// additional side effects that cannot fit inside [`JsonFileStore::update_locked`].
pub struct JsonFileCrossProcessLock(std::fs::File);

impl Drop for JsonFileCrossProcessLock {
    fn drop(&mut self) {
        let _ = FileExt::unlock(&self.0);
    }
}

impl JsonFileStore {
    pub async fn read_locked_optional<T: DeserializeOwned>(
        &self,
        path: &Path,
    ) -> Result<Option<T>, JsonFileStoreError> {
        let _lock = self.acquire_cross_process_lock(path).await?;
        self.read_optional(path).await
    }

    pub async fn update_locked<T, R>(
        &self,
        path: &Path,
        default: T,
        update: impl FnOnce(&mut T) -> R,
    ) -> Result<(R, T), JsonFileStoreError>
    where
        T: DeserializeOwned + Serialize,
    {
        let _lock = self.acquire_cross_process_lock(path).await?;
        let mut value = self.read_optional(path).await?.unwrap_or(default);
        let result = update(&mut value);
        self.write_atomic_strict(path, &value).await?;
        Ok((result, value))
    }

    pub async fn read_optional<T: DeserializeOwned>(
        &self,
        path: &Path,
    ) -> Result<Option<T>, JsonFileStoreError> {
        let started_at = Instant::now();
        let metadata_started_at = Instant::now();
        let metadata = match fs::metadata(path).await {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(JsonFileStoreError::ReadMetadata {
                    path: path.to_path_buf(),
                    source: error,
                });
            }
        };
        let metadata_duration = metadata_started_at.elapsed();

        let read_started_at = Instant::now();
        let content =
            fs::read_to_string(path)
                .await
                .map_err(|source| JsonFileStoreError::Read {
                    path: path.to_path_buf(),
                    source,
                })?;
        let read_duration = read_started_at.elapsed();

        let parse_started_at = Instant::now();
        let value = serde_json::from_str::<T>(&content).map_err(|source| {
            JsonFileStoreError::Deserialize {
                path: path.to_path_buf(),
                source,
            }
        })?;
        let parse_duration = parse_started_at.elapsed();
        let total_duration = started_at.elapsed();

        if total_duration >= Duration::from_millis(80) || metadata.len() >= 1024 * 1024 {
            debug!(
                "Read JSON file: path={} type={} size_bytes={} metadata_duration_ms={} read_duration_ms={} parse_duration_ms={} total_duration_ms={}",
                path.display(),
                std::any::type_name::<T>(),
                metadata.len(),
                metadata_duration.as_millis(),
                read_duration.as_millis(),
                parse_duration.as_millis(),
                total_duration.as_millis()
            );
        }

        Ok(Some(value))
    }

    pub async fn write_atomic<T: Serialize>(
        &self,
        path: &Path,
        value: &T,
    ) -> Result<(), JsonFileStoreError> {
        self.write_atomic_strict(path, value).await
    }

    /// Writes JSON using a same-volume atomic replacement and never deletes or
    /// directly overwrites an existing target as a fallback.
    pub async fn write_atomic_strict<T: Serialize>(
        &self,
        path: &Path,
        value: &T,
    ) -> Result<(), JsonFileStoreError> {
        self.write_bytes_atomic_strict(path, Self::serialize(value)?)
            .await
    }

    fn serialize<T: Serialize>(value: &T) -> Result<Vec<u8>, JsonFileStoreError> {
        // Compact serialization: pretty output is 30-50% larger on hot paths.
        serde_json::to_vec(value).map_err(|source| JsonFileStoreError::Serialize { source })
    }

    /// Atomically replace a plain UTF-8 text file using the same locking and
    /// retry policy as JSON persistence. Session transcript artifacts use this
    /// instead of open-coded `fs::write` so readers never observe a partial
    /// generated reference.
    pub async fn write_text_atomic(
        &self,
        path: &Path,
        text: &str,
    ) -> Result<(), JsonFileStoreError> {
        self.write_text_atomic_strict(path, text).await
    }

    /// Atomically replace a UTF-8 text file without falling back to a direct
    /// overwrite when another process temporarily blocks replacement.
    pub async fn write_text_atomic_strict(
        &self,
        path: &Path,
        text: &str,
    ) -> Result<(), JsonFileStoreError> {
        self.write_bytes_atomic_strict(path, text.as_bytes().to_vec())
            .await
    }

    /// Publish binary runtime artifacts with the same strict atomic replacement
    /// used by text artifacts. Readers must never observe a partial attachment.
    pub async fn write_bytes_atomic_strict(
        &self,
        path: &Path,
        bytes: Vec<u8>,
    ) -> Result<(), JsonFileStoreError> {
        self.write_file_atomic(path, AtomicWritePolicy::Replace, move |file| {
            file.write_all(&bytes)
        })
        .await
    }

    /// Copy an existing file to a strictly atomically published destination
    /// without loading the file into the process heap.
    pub async fn copy_file_atomic_strict(
        &self,
        source: &Path,
        path: &Path,
    ) -> Result<(), JsonFileStoreError> {
        let source = source.to_owned();
        self.write_file_atomic(path, AtomicWritePolicy::Replace, move |output| {
            let mut input = std::fs::File::open(source)?;
            io::copy(&mut input, output)?;
            output.set_permissions(input.metadata()?.permissions())
        })
        .await
    }

    async fn write_file_atomic(
        &self,
        path: &Path,
        policy: AtomicWritePolicy,
        write: impl FnOnce(&mut std::fs::File) -> io::Result<()> + Send + 'static,
    ) -> Result<(), JsonFileStoreError> {
        let parent = path
            .parent()
            .ok_or_else(|| JsonFileStoreError::NoParentDirectory {
                path: path.to_path_buf(),
            })?;
        fs::create_dir_all(parent)
            .await
            .map_err(|source| JsonFileStoreError::CreateParent { source })?;
        let lock = Self::get_file_write_lock(path).await;
        let _lock_guard = lock.lock().await;
        let tmp_path = Self::build_temp_json_path(path)?;
        // Sync this handle before publishing. A short write, sync failure or
        // cancelled staging task cannot touch the previously committed bytes.
        let previous = (policy == AtomicWritePolicy::Replace).then(|| path.to_owned());
        let mut staged = tokio::task::spawn_blocking(move || {
            StagedJsonFile::create_synced(
                previous.as_deref(),
                tmp_path,
                write,
                std::fs::File::sync_all,
            )
        })
        .await
        .map_err(io::Error::other)
        .and_then(|result| result)
        .map_err(|source| JsonFileStoreError::WriteTemp { source })?;
        let mut attempt = 0;
        loop {
            let result = match policy {
                AtomicWritePolicy::Replace => {
                    Self::replace_file_from_temp_strict(path, &staged.path).await
                }
                AtomicWritePolicy::CreateNew => {
                    Self::publish_file_from_temp_new(path, &staged.path).await
                }
            };
            match result {
                Ok(()) => {
                    staged.published = true;
                    return Ok(());
                }
                Err(error)
                    if policy == AtomicWritePolicy::Replace
                        && attempt < JSON_WRITE_MAX_RETRIES
                        && Self::is_retryable_write_error(&error) =>
                {
                    tokio::time::sleep(Self::retry_delay(attempt)).await;
                    attempt += 1;
                }
                Err(source) => return Err(JsonFileStoreError::Replace { source }),
            }
        }
    }

    /// Atomically publish a new UTF-8 text file, failing without changing the
    /// target when another process creates it first.
    pub async fn write_text_atomic_create_new(
        &self,
        path: &Path,
        text: &str,
    ) -> Result<(), JsonFileStoreError> {
        let bytes = text.as_bytes().to_owned();
        self.write_file_atomic(path, AtomicWritePolicy::CreateNew, move |file| {
            file.write_all(&bytes)
        })
        .await
    }

    async fn get_file_write_lock(path: &Path) -> Arc<Mutex<()>> {
        let registry = JSON_FILE_WRITE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
        let mut registry_guard = registry.lock().await;
        if let Some(existing) = registry_guard.get(path).and_then(Weak::upgrade) {
            return existing;
        }
        // Weak entries keep the map from growing without bound over the
        // process lifetime; drop dead entries before inserting a new one.
        registry_guard.retain(|_, weak| weak.strong_count() > 0);
        let lock = Arc::new(Mutex::new(()));
        registry_guard.insert(path.to_path_buf(), Arc::downgrade(&lock));
        lock
    }

    pub async fn acquire_cross_process_lock(
        &self,
        path: &Path,
    ) -> Result<JsonFileCrossProcessLock, JsonFileStoreError> {
        let parent = path
            .parent()
            .ok_or_else(|| JsonFileStoreError::NoParentDirectory {
                path: path.to_path_buf(),
            })?;
        fs::create_dir_all(parent)
            .await
            .map_err(|source| JsonFileStoreError::CreateParent { source })?;
        let file_name = path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| "data.json".to_string());
        let lock_path = path.with_file_name(format!("{file_name}.lock"));
        tokio::task::spawn_blocking(move || {
            // The lock file carries no payload; it exists only to hold the
            // advisory `flock`. Never truncate it — another process may already
            // be holding the lock on this same inode.
            let file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .truncate(false)
                .open(&lock_path)
                .map_err(|source| JsonFileStoreError::CrossProcessLock {
                    path: lock_path.clone(),
                    source,
                })?;
            file.lock_exclusive()
                .map_err(|source| JsonFileStoreError::CrossProcessLock {
                    path: lock_path,
                    source,
                })?;
            Ok(JsonFileCrossProcessLock(file))
        })
        .await
        .map_err(|source| JsonFileStoreError::CrossProcessLockTask { source })?
    }

    fn build_temp_json_path(path: &Path) -> Result<PathBuf, JsonFileStoreError> {
        let parent = path
            .parent()
            .ok_or_else(|| JsonFileStoreError::NoParentDirectory {
                path: path.to_path_buf(),
            })?;

        use std::sync::atomic::{AtomicU64, Ordering};
        static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let temp_name = format!(".flint-json-{}-{nonce}-{seq}.tmp", std::process::id());
        Ok(parent.join(temp_name))
    }

    async fn publish_file_from_temp_new(
        target_path: &Path,
        tmp_path: &Path,
    ) -> std::io::Result<()> {
        // A same-directory hard link publishes the fully written inode in one
        // step and fails with AlreadyExists instead of replacing a racing file.
        fs::hard_link(tmp_path, target_path).await?;
        if let Err(error) = fs::remove_file(tmp_path).await {
            warn!(
                "Published new file {} but could not remove temporary link {}: {}",
                target_path.display(),
                tmp_path.display(),
                error
            );
        }
        Ok(())
    }

    #[cfg(windows)]
    async fn replace_file_from_temp_strict(
        target_path: &Path,
        tmp_path: &Path,
    ) -> std::io::Result<()> {
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };

        let temp = Self::windows_extended_path(tmp_path)?;
        let target = Self::windows_extended_path(target_path)?;
        // One same-volume rename for both create and replace; no delete window.
        unsafe {
            MoveFileExW(
                PCWSTR(temp.as_ptr()),
                PCWSTR(target.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        }
        // MoveFileExW returns HRESULT_FROM_WIN32(GetLastError()) via windows-rs.
        .map_err(|error| io::Error::from_raw_os_error(error.code().0 & 0xffff))
    }

    #[cfg(windows)]
    fn windows_extended_path(path: &Path) -> std::io::Result<Vec<u16>> {
        use std::os::windows::ffi::OsStrExt;

        // `\\?\` disables Win32 normalization. Resolve separators plus dot
        // segments before adding the prefix so both new and existing targets
        // keep normal Path semantics at extended lengths.
        let absolute = std::path::absolute(path)?;
        let path = absolute.as_os_str().encode_wide().collect::<Vec<_>>();
        let slash = b'\\' as u16;
        let mut extended = if path.starts_with(&[slash, slash, b'?' as u16, slash])
            || path.starts_with(&[slash, slash, b'.' as u16, slash])
        {
            path
        } else if path.starts_with(&[slash, slash]) {
            r"\\?\UNC\"
                .encode_utf16()
                .chain(path.into_iter().skip(2))
                .collect()
        } else if path.len() >= 3 && path[1] == b':' as u16 && path[2] == slash {
            r"\\?\".encode_utf16().chain(path).collect()
        } else {
            path
        };
        extended.push(0);
        Ok(extended)
    }

    #[cfg(not(windows))]
    async fn replace_file_from_temp_strict(
        target_path: &Path,
        tmp_path: &Path,
    ) -> std::io::Result<()> {
        fs::rename(tmp_path, target_path).await
    }

    fn is_retryable_write_error(error: &std::io::Error) -> bool {
        #[cfg(windows)]
        if matches!(error.raw_os_error(), Some(32 | 33)) {
            return true; // ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION
        }
        matches!(
            error.kind(),
            ErrorKind::PermissionDenied
                | ErrorKind::WouldBlock
                | ErrorKind::Interrupted
                | ErrorKind::TimedOut
                | ErrorKind::AlreadyExists
                | ErrorKind::Other
        )
    }

    fn retry_delay(attempt: usize) -> Duration {
        let exp = attempt.min(6) as u32;
        Duration::from_millis(JSON_WRITE_RETRY_BASE_DELAY_MS * (1u64 << exp))
    }
}

#[cfg(test)]
mod tests {
    use super::JsonFileStore;

    #[tokio::test]
    async fn strict_staging_failure_never_publishes_partial_output() {
        use std::io::{self, Write};
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("turn.json");
        let old = br#"{"committed":true}"#;
        std::fs::write(&target, old).unwrap();

        let result = JsonFileStore
            .write_file_atomic(&target, super::AtomicWritePolicy::Replace, |file| {
                file.write_all(b"partial")?;
                Err(io::Error::other("injected staging failure"))
            })
            .await;

        assert!(matches!(
            result,
            Err(super::JsonFileStoreError::WriteTemp { .. })
        ));
        assert_eq!(std::fs::read(&target).unwrap(), old);
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn default_session_writers_never_overwrite_through_a_deny_delete_handle() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("turn.json");
        std::fs::write(&path, b"42").unwrap();
        let _reader = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&path)
            .unwrap();
        JsonFileStore
            .write_atomic(&path, &7)
            .await
            .expect_err("cannot replace");
        assert_eq!(std::fs::read(&path).unwrap(), b"42");
        JsonFileStore
            .write_text_atomic(&path, "8")
            .await
            .expect_err("cannot replace");
        assert_eq!(std::fs::read(&path).unwrap(), b"42");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn default_session_writers_keep_private_mode_on_replacement() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("turn.json");
        std::fs::write(&path, b"42").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o400)).unwrap();
        JsonFileStore.write_atomic(&path, &7).await.unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"7");
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o400
        );
        JsonFileStore.write_text_atomic(&path, "8").await.unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"8");
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o400
        );
    }

    #[test]
    fn failed_final_sync_discards_even_a_fully_written_stage() {
        use std::io::{self, Write};
        let dir = tempfile::tempdir().unwrap();
        let tmp = dir.path().join("stage");
        let result = super::StagedJsonFile::create_synced(
            Some(&dir.path().join("authority.json")),
            tmp.clone(),
            |file| file.write_all(b"complete"),
            |file| {
                assert_eq!(file.metadata()?.len(), 8);
                Err(io::Error::other("injected sync_all failure"))
            },
        );
        assert!(result.is_err());
        assert!(!tmp.exists());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn strict_json_retries_transient_sharing_conflict() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("turn.json");
        std::fs::write(&target, b"0").unwrap();
        // Permit direct writes but not atomic replacement.
        let reader = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&target)
            .unwrap();
        let (write, ()) = tokio::join!(JsonFileStore.write_atomic_strict(&target, &1), async {
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            assert_eq!(std::fs::read(&target).unwrap(), b"0");
            drop(reader);
        });
        write.unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"1");
    }

    #[tokio::test]
    async fn strict_replace_failure_preserves_the_existing_target() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("preferences.json");
        let missing_replacement = root.path().join("missing.tmp");
        tokio::fs::write(&target, b"old preferences").await.unwrap();

        JsonFileStore::replace_file_from_temp_strict(&target, &missing_replacement)
            .await
            .expect_err("missing replacement must fail");

        assert_eq!(tokio::fs::read(&target).await.unwrap(), b"old preferences");
    }

    #[tokio::test]
    async fn strict_text_write_creates_parents_and_replaces_complete_utf8() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("exports").join("session.md");
        let store = JsonFileStore;

        store
            .write_text_atomic_strict(&target, "first")
            .await
            .unwrap();
        store
            .write_text_atomic_strict(&target, "second 你好")
            .await
            .unwrap();

        assert_eq!(
            tokio::fs::read_to_string(target).await.unwrap(),
            "second 你好"
        );
    }

    #[tokio::test]
    async fn create_new_text_write_never_replaces_a_racing_target() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("exports").join("session.md");
        let store = JsonFileStore;

        store
            .write_text_atomic_create_new(&target, "first")
            .await
            .unwrap();
        let error = store
            .write_text_atomic_create_new(&target, "second")
            .await
            .unwrap_err();

        assert!(error.is_already_exists(), "{error}");
        assert_eq!(tokio::fs::read_to_string(target).await.unwrap(), "first");
    }
}

//! Self-contained atomic locked JSON file I/O (zero external base dependencies).

use fs2::FileExt;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, thiserror::Error)]
pub enum JsonFileError {
    #[error("I/O error on {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("JSON parse/serialize error on {path}: {source}")]
    Json {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
}

impl JsonFileError {
    pub fn is_deserialization(&self) -> bool {
        matches!(self, Self::Json { .. })
    }
}

fn lock_path_for(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".lock");
    PathBuf::from(os)
}

fn ensure_parent(path: &Path) -> Result<(), JsonFileError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|source| JsonFileError::Io {
            path: parent.to_path_buf(),
            source,
        })?;
    }
    Ok(())
}

fn write_atomic_sync(path: &Path, bytes: &[u8]) -> Result<(), JsonFileError> {
    ensure_parent(path)?;
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let tmp_name = format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("spark"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = parent.join(tmp_name);
    let mut tmp = fs::File::create_new(&tmp_path).map_err(|source| JsonFileError::Io {
        path: tmp_path.clone(),
        source,
    })?;
    let written = tmp.write_all(bytes);
    drop(tmp);
    // Same-directory rename replaces atomically on Unix and Windows. A sharing
    // violation is a write failure, not permission to delete the previous value.
    written
        .and_then(|()| fs::rename(&tmp_path, path))
        .map_err(|source| {
            let _ = fs::remove_file(&tmp_path);
            JsonFileError::Io {
                path: path.to_owned(),
                source,
            }
        })
}

pub(crate) fn read_optional_json_sync<T: DeserializeOwned>(
    path: &Path,
) -> Result<Option<T>, JsonFileError> {
    match fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|source| JsonFileError::Json {
                    path: path.to_owned(),
                    source,
                })
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(source) => Err(JsonFileError::Io {
            path: path.to_owned(),
            source,
        }),
    }
}

pub async fn read_optional_json<T>(path: &Path) -> Result<Option<T>, JsonFileError>
where
    T: DeserializeOwned + Send + 'static,
{
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || read_optional_json_sync(&path))
        .await
        .map_err(task_error)?
}

fn task_error(err: tokio::task::JoinError) -> JsonFileError {
    JsonFileError::Io {
        path: PathBuf::new(),
        source: io::Error::other(err),
    }
}

pub async fn write_json_atomic<T>(path: &Path, value: &T) -> Result<(), JsonFileError>
where
    T: Serialize,
{
    let bytes = serde_json::to_vec_pretty(value).map_err(|source| JsonFileError::Json {
        path: path.to_path_buf(),
        source,
    })?;
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || write_atomic_sync(&path, &bytes))
        .await
        .map_err(task_error)?
}

// The stable sidecar, not the replaced data file, owns the advisory lock.
// It stays locked through the rename and unlocks on drop on every exit path.
fn with_file_lock<T>(
    path: &Path,
    run: impl FnOnce() -> Result<T, JsonFileError>,
) -> Result<T, JsonFileError> {
    ensure_parent(path)?;
    let lock_path = lock_path_for(path);
    let lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|source| JsonFileError::Io {
            path: lock_path.clone(),
            source,
        })?;
    lock.lock_exclusive().map_err(|source| JsonFileError::Io {
        path: lock_path,
        source,
    })?;
    run()
}

pub(crate) fn init_storage_if_missing(path: &Path) -> Result<(), JsonFileError> {
    with_file_lock(path, || match path.try_exists() {
        Ok(true) => Ok(()),
        Ok(false) => write_atomic_sync(path, b"{}"),
        Err(source) => Err(JsonFileError::Io {
            path: path.to_owned(),
            source,
        }),
    })
}

pub(crate) fn update_locked_json_sync<T: Serialize + DeserializeOwned>(
    path: &Path,
    default_value: T,
    mutator: impl FnOnce(&mut T),
) -> Result<T, JsonFileError> {
    with_file_lock(path, || {
        let mut current = read_optional_json_sync(path)?.unwrap_or(default_value);
        mutator(&mut current);
        let bytes = serde_json::to_vec_pretty(&current).map_err(|source| JsonFileError::Json {
            path: path.to_owned(),
            source,
        })?;
        write_atomic_sync(path, &bytes)?;
        Ok(current)
    })
}

pub async fn update_locked_json<T, F>(
    path: &Path,
    default_value: T,
    mutator: F,
) -> Result<T, JsonFileError>
where
    T: Serialize + DeserializeOwned + Send + 'static,
    F: FnOnce(&mut T) + Send + 'static,
{
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || update_locked_json_sync(&path, default_value, mutator))
        .await
        .map_err(task_error)?
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    #[test]
    fn failed_replace_leaves_previous_json_and_cleans_temp() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("storage.json");
        let original = br#"{"old":true}"#;
        fs::write(&path, original).unwrap();
        // Allow reading and writing, but not deleting/renaming this open file.
        let held = OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&path)
            .unwrap();
        assert!(write_atomic_sync(&path, b"{}").is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        drop(held);
        write_atomic_sync(&path, b"{}").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"{}");
    }
}

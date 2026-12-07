//! Self-contained atomic locked JSON file I/O (zero external base dependencies).

use fs2::FileExt;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io;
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
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("spark"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = parent.join(tmp_name);
    fs::write(&tmp_path, bytes).map_err(|source| JsonFileError::Io {
        path: tmp_path.clone(),
        source,
    })?;
    if let Err(err) = fs::rename(&tmp_path, path) {
        // On Windows, rename fails if target already exists or is transiently held.
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        if let Err(err2) = fs::rename(&tmp_path, path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(JsonFileError::Io {
                path: path.to_path_buf(),
                source: if err2.kind() == io::ErrorKind::NotFound {
                    err
                } else {
                    err2
                },
            });
        }
    }
    Ok(())
}

pub async fn read_optional_json<T>(path: &Path) -> Result<Option<T>, JsonFileError>
where
    T: DeserializeOwned + Send + 'static,
{
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || match fs::read(&path) {
        Ok(bytes) => {
            if bytes.is_empty() {
                return Ok(None);
            }
            let parsed = serde_json::from_slice::<T>(&bytes).map_err(|source| JsonFileError::Json {
                path: path.clone(),
                source,
            })?;
            Ok(Some(parsed))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(source) => Err(JsonFileError::Io { path, source }),
    })
    .await
    .map_err(|err| JsonFileError::Io {
        path: PathBuf::new(),
        source: io::Error::other(err.to_string()),
    })?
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
        .map_err(|err| JsonFileError::Io {
            path: PathBuf::new(),
            source: io::Error::other(err.to_string()),
        })?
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
    tokio::task::spawn_blocking(move || {
        ensure_parent(&path)?;
        let lock_file_path = lock_path_for(&path);
        let lock_file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&lock_file_path)
            .map_err(|source| JsonFileError::Io {
                path: lock_file_path.clone(),
                source,
            })?;
        lock_file
            .lock_exclusive()
            .map_err(|source| JsonFileError::Io {
                path: lock_file_path.clone(),
                source,
            })?;

        let mut current: T = match fs::read(&path) {
            Ok(bytes) if !bytes.is_empty() => {
                serde_json::from_slice(&bytes).map_err(|source| JsonFileError::Json {
                    path: path.clone(),
                    source,
                })?
            }
            Ok(_) => default_value,
            Err(err) if err.kind() == io::ErrorKind::NotFound => default_value,
            Err(source) => return Err(JsonFileError::Io { path, source }),
        };

        mutator(&mut current);

        let bytes = serde_json::to_vec_pretty(&current).map_err(|source| JsonFileError::Json {
            path: path.clone(),
            source,
        })?;
        write_atomic_sync(&path, &bytes)?;
        let _ = lock_file.unlock();
        Ok(current)
    })
    .await
    .map_err(|err| JsonFileError::Io {
        path: PathBuf::new(),
        source: io::Error::other(err.to_string()),
    })?
}

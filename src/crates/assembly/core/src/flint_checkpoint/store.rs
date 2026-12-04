//! Per-session checkpoint index and safety-copy store.
//!
//! Layout below the configured storage root:
//!
//! ```text
//! <root>/<session_id>/session-workspace-checkpoints.json
//! <root>/<session_id>/rewind-safety/<snapshot_id>.json
//! <root>/<session_id>/rewind-recovery-<mutation_id>.json
//! ```
//!
//! The index is written atomically. A corrupt index is renamed to
//! `session-workspace-checkpoints.corrupt-<unix_ms>.json` and treated as empty;
//! it is never deleted. A newer schema is an error and is left untouched so an
//! older build cannot truncate data written by a newer one.

use super::types::{
    CheckpointCapabilities, RewindRecoveryJournal, RewindSafetySnapshot, TurnCheckpointRecord,
    CHECKPOINT_SCHEMA_VERSION,
};
use super::CheckpointError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const INDEX_FILE: &str = "session-workspace-checkpoints.json";
const RECOVERY_PREFIX: &str = "rewind-recovery-";
const MAX_CHECKPOINTS: usize = 512;
const MAX_SESSION_ID_BYTES: usize = 128;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointIndex {
    pub schema_version: u32,
    pub session_id: String,
    #[serde(default)]
    pub checkpoints: Vec<TurnCheckpointRecord>,
}

impl CheckpointIndex {
    pub fn empty(session_id: impl Into<String>) -> Self {
        Self {
            schema_version: CHECKPOINT_SCHEMA_VERSION,
            session_id: session_id.into(),
            checkpoints: Vec::new(),
        }
    }
}

#[derive(Debug)]
pub struct CheckpointStore {
    root: PathBuf,
    lock: Mutex<()>,
}

impl CheckpointStore {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            lock: Mutex::new(()),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn session_dir(&self, session_id: &str) -> Result<PathBuf, CheckpointError> {
        validate_session_id(session_id)?;
        let directory = self.root.join(session_id);
        match fs::symlink_metadata(&directory) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                return Err(CheckpointError::InvalidPath(format!(
                    "checkpoint session directory is not a regular directory: {}",
                    directory.display()
                )))
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(CheckpointError::Io {
                    path: directory.display().to_string(),
                    source,
                })
            }
        }
        Ok(directory)
    }

    pub fn capabilities(&self) -> CheckpointCapabilities {
        CheckpointCapabilities::supported()
    }

    pub fn list_checkpoints(
        &self,
        session_id: &str,
    ) -> Result<Vec<TurnCheckpointRecord>, CheckpointError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CheckpointError::LockPoisoned)?;
        Ok(self.read_index(session_id)?.checkpoints)
    }

    pub fn get_checkpoint(
        &self,
        session_id: &str,
        turn_id: &str,
        boundary: Option<super::types::TurnCheckpointBoundary>,
    ) -> Result<Option<TurnCheckpointRecord>, CheckpointError> {
        let records = self.list_checkpoints(session_id)?;
        Ok(records.into_iter().find(|record| {
            record.turn_id == turn_id && boundary.map_or(true, |value| record.boundary == value)
        }))
    }

    pub fn upsert_checkpoint(&self, record: TurnCheckpointRecord) -> Result<(), CheckpointError> {
        validate_session_id(&record.session_id)?;
        if record.checkpoint_id.is_empty() {
            return Err(CheckpointError::InvalidRequest(
                "checkpoint_id is empty".to_string(),
            ));
        }
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CheckpointError::LockPoisoned)?;
        let mut index = self.read_index(&record.session_id)?;
        if let Some(existing) = index
            .checkpoints
            .iter_mut()
            .find(|existing| existing.checkpoint_id == record.checkpoint_id)
        {
            *existing = record;
        } else {
            if index.checkpoints.len() >= MAX_CHECKPOINTS {
                // The turn executor must never fail a user turn because the
                // history cap was reached. Drop the oldest boundary; the Git
                // objects remain reachable through the hidden refs.
                index.checkpoints.remove(0);
            }
            index.checkpoints.push(record);
        }
        index.checkpoints.sort_by(|left, right| {
            let rank = |boundary: super::types::TurnCheckpointBoundary| {
                if boundary == super::types::TurnCheckpointBoundary::BeforeTurn {
                    0
                } else {
                    1
                }
            };
            left.turn_index
                .cmp(&right.turn_index)
                .then_with(|| rank(left.boundary).cmp(&rank(right.boundary)))
                .then_with(|| left.checkpoint_id.cmp(&right.checkpoint_id))
        });
        self.write_index(&index)
    }

    /// Remove every record at or after `boundary_turn` and return the removed
    /// records. Git objects and safety copies are intentionally retained.
    pub fn truncate_at_or_after(
        &self,
        session_id: &str,
        boundary_turn: u32,
    ) -> Result<Vec<TurnCheckpointRecord>, CheckpointError> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CheckpointError::LockPoisoned)?;
        let mut index = self.read_index(session_id)?;
        let mut removed = Vec::new();
        let mut kept = Vec::new();
        for record in index.checkpoints.drain(..) {
            if record.turn_index >= boundary_turn {
                removed.push(record);
            } else {
                kept.push(record);
            }
        }
        index.checkpoints = kept;
        if !removed.is_empty() {
            self.write_index(&index)?;
        }
        Ok(removed)
    }

    pub fn save_safety_snapshot(
        &self,
        snapshot: &RewindSafetySnapshot,
    ) -> Result<PathBuf, CheckpointError> {
        validate_session_id(&snapshot.session_id)?;
        validate_file_id(&snapshot.snapshot_id)?;
        let directory = self
            .session_dir(&snapshot.session_id)?
            .join("rewind-safety");
        fs::create_dir_all(&directory).map_err(|source| CheckpointError::Io {
            path: directory.display().to_string(),
            source,
        })?;
        match fs::symlink_metadata(&directory) {
            Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
            Ok(_) => {
                return Err(CheckpointError::InvalidPath(format!(
                    "safety snapshot directory is not a regular directory: {}",
                    directory.display()
                )))
            }
            Err(source) => {
                return Err(CheckpointError::Io {
                    path: directory.display().to_string(),
                    source,
                })
            }
        }
        let path = directory.join(format!("{}.json", snapshot.snapshot_id));
        write_json_atomic(&path, snapshot)?;
        Ok(path)
    }

    pub fn load_safety_snapshot(
        &self,
        session_id: &str,
        snapshot_id: &str,
    ) -> Result<RewindSafetySnapshot, CheckpointError> {
        validate_session_id(session_id)?;
        validate_file_id(snapshot_id)?;
        let path = self
            .session_dir(session_id)?
            .join("rewind-safety")
            .join(format!("{snapshot_id}.json"));
        let text = fs::read_to_string(&path).map_err(|source| {
            if source.kind() == std::io::ErrorKind::NotFound {
                CheckpointError::SafetySnapshotNotFound {
                    snapshot_id: snapshot_id.to_string(),
                }
            } else {
                CheckpointError::Io {
                    path: path.display().to_string(),
                    source,
                }
            }
        })?;
        let snapshot: RewindSafetySnapshot =
            serde_json::from_str(&text).map_err(|source| CheckpointError::CorruptStore {
                path: path.display().to_string(),
                source,
            })?;
        if snapshot.session_id != session_id || snapshot.checkpoint.session_id != session_id {
            return Err(CheckpointError::InvalidRequest(
                "safety snapshot belongs to another session".to_string(),
            ));
        }
        Ok(snapshot)
    }

    pub fn save_recovery_journal(
        &self,
        journal: &RewindRecoveryJournal,
    ) -> Result<PathBuf, CheckpointError> {
        validate_session_id(&journal.session_id)?;
        validate_file_id(&journal.mutation_id)?;
        let directory = self.session_dir(&journal.session_id)?;
        fs::create_dir_all(&directory).map_err(|source| CheckpointError::Io {
            path: directory.display().to_string(),
            source,
        })?;
        let path = directory.join(format!("{RECOVERY_PREFIX}{}.json", journal.mutation_id));
        write_json_atomic(&path, journal)?;
        Ok(path)
    }

    pub fn load_recovery_journals(
        &self,
        session_id: &str,
    ) -> Result<Vec<RewindRecoveryJournal>, CheckpointError> {
        let directory = self.session_dir(session_id)?;
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(source) => {
                return Err(CheckpointError::Io {
                    path: directory.display().to_string(),
                    source,
                })
            }
        };
        let mut journals = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|source| CheckpointError::Io {
                path: directory.display().to_string(),
                source,
            })?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if !name.starts_with(RECOVERY_PREFIX) || !name.ends_with(".json") {
                continue;
            }
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path).map_err(|source| CheckpointError::Io {
                path: path.display().to_string(),
                source,
            })?;
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                continue;
            }
            let text = fs::read_to_string(&path).map_err(|source| CheckpointError::Io {
                path: path.display().to_string(),
                source,
            })?;
            let journal: RewindRecoveryJournal =
                serde_json::from_str(&text).map_err(|source| CheckpointError::CorruptStore {
                    path: path.display().to_string(),
                    source,
                })?;
            if journal.session_id != session_id {
                return Err(CheckpointError::CorruptIndex {
                    path: path.display().to_string(),
                    reason: format!(
                        "recovery journal belongs to session {} instead of {session_id}",
                        journal.session_id
                    ),
                });
            }
            journals.push(journal);
        }
        journals.sort_by(|left: &RewindRecoveryJournal, right| {
            left.created_at_ms.cmp(&right.created_at_ms)
        });
        Ok(journals)
    }

    fn index_path(&self, session_id: &str) -> Result<PathBuf, CheckpointError> {
        Ok(self.session_dir(session_id)?.join(INDEX_FILE))
    }

    fn read_index(&self, session_id: &str) -> Result<CheckpointIndex, CheckpointError> {
        let path = self.index_path(session_id)?;
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(CheckpointIndex::empty(session_id))
            }
            Err(source) => {
                return Err(CheckpointError::Io {
                    path: path.display().to_string(),
                    source,
                })
            }
        };
        match serde_json::from_str::<CheckpointIndex>(&text) {
            Ok(index) => {
                if index.schema_version > CHECKPOINT_SCHEMA_VERSION {
                    return Err(CheckpointError::UnsupportedSchema {
                        found: index.schema_version,
                        supported: CHECKPOINT_SCHEMA_VERSION,
                    });
                }
                if index.session_id != session_id {
                    return Err(CheckpointError::CorruptIndex {
                        path: path.display().to_string(),
                        reason: format!(
                            "index belongs to session {} instead of {session_id}",
                            index.session_id
                        ),
                    });
                }
                if let Some(record) = index
                    .checkpoints
                    .iter()
                    .find(|record| record.session_id != session_id)
                {
                    return Err(CheckpointError::CorruptIndex {
                        path: path.display().to_string(),
                        reason: format!(
                            "checkpoint {} belongs to session {}",
                            record.checkpoint_id, record.session_id
                        ),
                    });
                }
                Ok(index)
            }
            Err(source) => {
                // Never rewrite or delete an unreadable index: keep it as
                // evidence and start with an empty in-memory index only after
                // the quarantine rename succeeded.
                let corrupt = path.with_file_name(format!(
                    "session-workspace-checkpoints.corrupt-{}-{}.json",
                    super::types::now_ms(),
                    uuid::Uuid::new_v4()
                ));
                fs::rename(&path, &corrupt).map_err(|rename_source| {
                    CheckpointError::CorruptIndex {
                        path: path.display().to_string(),
                        reason: format!(
                            "index is unreadable ({source}) and could not be quarantined ({rename_source})"
                        ),
                    }
                })?;
                Ok(CheckpointIndex::empty(session_id))
            }
        }
    }

    fn write_index(&self, index: &CheckpointIndex) -> Result<(), CheckpointError> {
        let directory = self.session_dir(&index.session_id)?;
        fs::create_dir_all(&directory).map_err(|source| CheckpointError::Io {
            path: directory.display().to_string(),
            source,
        })?;
        let path = directory.join(INDEX_FILE);
        write_json_atomic(&path, index)
    }
}

pub fn validate_session_id(session_id: &str) -> Result<(), CheckpointError> {
    if session_id.is_empty()
        || session_id.len() > MAX_SESSION_ID_BYTES
        || session_id == "."
        || session_id == ".."
        || session_id.contains('/')
        || session_id.contains('\\')
        || session_id.contains('\0')
        || session_id.contains(':')
        || session_id.chars().any(|character| character.is_control())
        || is_windows_reserved_component(session_id)
    {
        return Err(CheckpointError::InvalidSessionId(session_id.to_string()));
    }
    Ok(())
}

fn validate_file_id(id: &str) -> Result<(), CheckpointError> {
    if id.is_empty()
        || id.len() > 128
        || id == "."
        || id == ".."
        || id.contains('/')
        || id.contains('\\')
        || id.contains('\0')
        || id.contains(':')
        || id.chars().any(|character| character.is_control())
        || is_windows_reserved_component(id)
    {
        return Err(CheckpointError::InvalidRequest(format!(
            "invalid file id: {id}"
        )));
    }
    Ok(())
}

fn is_windows_reserved_component(value: &str) -> bool {
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    if value.ends_with(' ') || value.ends_with('.') {
        return true;
    }
    let stem = value.split('.').next().unwrap_or(value);
    RESERVED.contains(&stem.to_ascii_lowercase().as_str())
}

pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), CheckpointError> {
    let bytes = serde_json::to_vec_pretty(value).map_err(CheckpointError::Json)?;
    let parent = path
        .parent()
        .ok_or_else(|| CheckpointError::InvalidPath(path.display().to_string()))?;
    fs::create_dir_all(parent).map_err(|source| CheckpointError::Io {
        path: parent.display().to_string(),
        source,
    })?;
    let temp = parent.join(format!(".flint-store-{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&temp, bytes).map_err(|source| CheckpointError::Io {
        path: temp.display().to_string(),
        source,
    })?;
    match fs::rename(&temp, path) {
        Ok(()) => Ok(()),
        Err(_) if path.exists() => {
            let backup = parent.join(format!(".flint-store-{}.bak", uuid::Uuid::new_v4()));
            if let Err(source) = fs::rename(path, &backup) {
                let _ = fs::remove_file(&temp);
                return Err(CheckpointError::Io {
                    path: path.display().to_string(),
                    source,
                });
            }
            match fs::rename(&temp, path) {
                Ok(()) => {
                    let _ = fs::remove_file(&backup);
                    Ok(())
                }
                Err(source) => {
                    let _ = fs::rename(&backup, path);
                    let _ = fs::remove_file(&temp);
                    Err(CheckpointError::Io {
                        path: path.display().to_string(),
                        source,
                    })
                }
            }
        }
        Err(source) => {
            let _ = fs::remove_file(&temp);
            Err(CheckpointError::Io {
                path: path.display().to_string(),
                source,
            })
        }
    }
}

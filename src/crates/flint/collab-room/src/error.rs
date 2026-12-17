use thiserror::Error;

pub type CollabRoomResult<T> = Result<T, CollabRoomError>;

#[derive(Debug, Error)]
pub enum CollabRoomError {
    #[error("Collab protocol error: {0}")]
    Protocol(#[from] flint_collab_protocol::CollabProtocolError),

    #[error("SQLite journal error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("Memory engine error: {0}")]
    Memory(#[from] flint_memory2::MemoryError),

    #[error("Room not found: {0}")]
    RoomNotFound(String),

    #[error("Room already exists: {0}")]
    RoomAlreadyExists(String),

    #[error("Missing epoch key for room '{room_id}' epoch {epoch}")]
    MissingEpochKey { room_id: String, epoch: u64 },

    #[error("Sender '{device_id}' is not an active member of room '{room_id}' at epoch {epoch}")]
    UnauthorizedSender {
        room_id: String,
        device_id: String,
        epoch: u64,
    },

    #[error("Permission denied: {0}")]
    PermissionDenied(String),

    #[error("Invalid invite: {0}")]
    InvalidInvite(String),

    #[error("Invalid path: {0}")]
    InvalidPath(String),

    #[error("Invalid room state: {0}")]
    InvalidState(String),
}

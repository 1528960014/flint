use thiserror::Error;

pub type CollabProtocolResult<T> = Result<T, CollabProtocolError>;

#[derive(Debug, Error)]
pub enum CollabProtocolError {
    #[error("Underlying mobile protocol error: {0}")]
    MobileProtocol(#[from] flint_mobile_protocol::ProtocolError),

    #[error("Invalid room id: {0}")]
    InvalidRoomId(String),

    #[error("Invalid invite token: {0}")]
    InvalidInviteToken(String),

    #[error("Invite token expired (expires_at={expires_at}, now={now})")]
    InviteExpired { expires_at: i64, now: i64 },

    #[error("Invalid HLC timestamp: {0}")]
    InvalidHlc(String),

    #[error("Invalid signature for {context}")]
    InvalidSignature { context: &'static str },

    #[error("Key derivation failed")]
    KeyDerivationFailed,

    #[error("AEAD encryption failed")]
    EncryptionFailed,

    #[error("AEAD decryption failed (wrong epoch key or tampered ciphertext/AAD)")]
    DecryptionFailed,

    #[error("Unexpected envelope tag: expected '{expected}', got '{actual}'")]
    UnexpectedTag {
        expected: &'static str,
        actual: String,
    },

    #[error("Epoch mismatch: expected {expected}, got {actual}")]
    EpochMismatch { expected: u64, actual: u64 },

    #[error("Room mismatch: expected '{expected}', got '{actual}'")]
    RoomMismatch { expected: String, actual: String },

    #[error("Serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("UTF-8 decode error: {0}")]
    Utf8(#[from] std::string::FromUtf8Error),
}

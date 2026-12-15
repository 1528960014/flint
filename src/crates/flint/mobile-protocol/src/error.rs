use thiserror::Error;

/// Errors produced by Flint Mobile v1 protocol encoding, cryptography, and frame validation.
#[derive(Debug, Error)]
pub enum ProtocolError {
    #[error("invalid base64url encoding: {0}")]
    InvalidBase64Url(String),

    #[error("invalid hex encoding: {0}")]
    InvalidHex(String),

    #[error("invalid byte length for {context}: expected {expected}, got {actual}")]
    InvalidLength {
        context: &'static str,
        expected: usize,
        actual: usize,
    },

    #[error("invalid Ed25519 public key: {0}")]
    InvalidPublicKey(String),

    #[error("invalid Ed25519 signature")]
    InvalidSignature,

    #[error("HKDF key derivation failed")]
    KeyDerivationFailed,

    #[error("AES-256-GCM encryption failed")]
    EncryptionFailed,

    #[error("AES-256-GCM decryption failed")]
    DecryptionFailed,

    #[error("unexpected frame tag: expected '{expected}', got '{actual}'")]
    UnexpectedFrameTag {
        expected: &'static str,
        actual: String,
    },

    #[error("invalid QR pairing URI: {0}")]
    InvalidPairingUri(String),

    #[error("unsupported protocol version: {0}")]
    UnsupportedVersion(u8),

    #[error("timestamp {ts} is outside allowed replay window (now={now}, max_skew={max_skew}s)")]
    ClockSkew { ts: i64, now: i64, max_skew: u64 },

    #[error("nonce mismatch")]
    NonceMismatch,

    #[error("invalid relay role: {0}")]
    InvalidRelayRole(String),

    #[error("JSON serialization/deserialization failed: {0}")]
    Json(#[from] serde_json::Error),

    #[error("invalid UTF-8 payload: {0}")]
    Utf8(#[from] std::string::FromUtf8Error),
}

use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    crypto::{
        sign_auth_hello, sign_auth_ok, sign_pair_init, sign_pair_ok, verify_auth_hello_signature,
        verify_auth_ok_signature, verify_pair_init_signature, verify_pair_ok_signature,
        verify_timestamp_window, IdentityKeyPair,
    },
    encoding::b64u_decode_array,
    error::ProtocolError,
};

/// Encrypted wire envelope: `{"t":"enc","n":"<b64u_12B>","c":"<b64u_ct_and_tag>"}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EncryptedEnvelope {
    pub t: String,
    pub n: String,
    pub c: String,
}

impl EncryptedEnvelope {
    /// Expected tag value (`"enc"`).
    pub const TAG: &'static str = "enc";

    /// Construct a new encrypted envelope with `t = "enc"`.
    pub fn new(n: impl Into<String>, c: impl Into<String>) -> Self {
        Self {
            t: Self::TAG.to_string(),
            n: n.into(),
            c: c.into(),
        }
    }
}

// ---------------------------------------------------------------------------
// Inner Handshake Frames (Section 5)
// ---------------------------------------------------------------------------

/// Client -> Host initial pairing frame (`t = "pair_init"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairInitFrame {
    pub host_id: String,
    pub client_id: String,
    pub client_name: String,
    pub client_x25519: String,
    pub pair_token: String,
    pub ts: i64,
    pub sig: String,
}

impl PairInitFrame {
    /// Build and sign a `pair_init` frame with the client's identity keypair.
    pub fn new_signed(
        client_identity: &IdentityKeyPair,
        host_id: impl Into<String>,
        client_name: impl Into<String>,
        pair_token: impl Into<String>,
        ts: i64,
    ) -> Self {
        let host_id = host_id.into();
        let pair_token = pair_token.into();
        let sig = sign_pair_init(client_identity, &host_id, &pair_token, ts);
        Self {
            host_id,
            client_id: client_identity.device_id(),
            client_name: client_name.into(),
            client_x25519: client_identity.x25519_public_b64u(),
            pair_token,
            ts,
            sig,
        }
    }

    /// Verify Ed25519 signature and key lengths without checking clock skew.
    pub fn verify_signature(&self) -> Result<(), ProtocolError> {
        let _ = b64u_decode_array::<32>(&self.client_x25519, "client_x25519")?;
        verify_pair_init_signature(
            &self.host_id,
            &self.client_id,
            &self.client_x25519,
            &self.pair_token,
            self.ts,
            &self.sig,
        )
    }

    /// Verify timestamp replay window (`|now - ts| <= 300s`) and Ed25519 signature.
    pub fn verify(&self, now_unix_secs: i64) -> Result<(), ProtocolError> {
        verify_timestamp_window(self.ts, now_unix_secs)?;
        self.verify_signature()
    }
}

/// Host -> Client pairing acceptance frame (`t = "pair_ok"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairOkFrame {
    pub host_id: String,
    pub host_name: String,
    pub host_x25519: String,
    pub session_salt: String,
    pub ts: i64,
    pub sig: String,
}

impl PairOkFrame {
    /// Build and sign a `pair_ok` frame with the host's identity keypair.
    pub fn new_signed(
        host_identity: &IdentityKeyPair,
        client_id: &str,
        host_name: impl Into<String>,
        session_salt: impl Into<String>,
        ts: i64,
    ) -> Self {
        let session_salt = session_salt.into();
        let sig = sign_pair_ok(host_identity, client_id, &session_salt, ts);
        Self {
            host_id: host_identity.device_id(),
            host_name: host_name.into(),
            host_x25519: host_identity.x25519_public_b64u(),
            session_salt,
            ts,
            sig,
        }
    }

    /// Verify Ed25519 signature and field byte lengths without checking clock skew.
    pub fn verify_signature(&self, client_id: &str) -> Result<(), ProtocolError> {
        let _ = b64u_decode_array::<32>(&self.host_x25519, "host_x25519")?;
        let _ = b64u_decode_array::<32>(&self.session_salt, "session_salt")?;
        verify_pair_ok_signature(
            &self.host_id,
            client_id,
            &self.host_x25519,
            &self.session_salt,
            self.ts,
            &self.sig,
        )
    }

    /// Verify timestamp replay window (`|now - ts| <= 300s`) and Ed25519 signature.
    pub fn verify(&self, client_id: &str, now_unix_secs: i64) -> Result<(), ProtocolError> {
        verify_timestamp_window(self.ts, now_unix_secs)?;
        self.verify_signature(client_id)
    }
}

/// Client -> Host session resume frame (`t = "auth_hello"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthHelloFrame {
    pub host_id: String,
    pub client_id: String,
    pub client_ephemeral_x25519: String,
    pub client_nonce: String,
    pub ts: i64,
    pub sig: String,
}

impl AuthHelloFrame {
    /// Build and sign an `auth_hello` frame with the client's identity keypair.
    pub fn new_signed(
        client_identity: &IdentityKeyPair,
        host_id: impl Into<String>,
        client_ephemeral_x25519: impl Into<String>,
        client_nonce: impl Into<String>,
        ts: i64,
    ) -> Self {
        let host_id = host_id.into();
        let client_ephemeral_x25519 = client_ephemeral_x25519.into();
        let client_nonce = client_nonce.into();
        let sig = sign_auth_hello(
            client_identity,
            &host_id,
            &client_ephemeral_x25519,
            &client_nonce,
            ts,
        );
        Self {
            host_id,
            client_id: client_identity.device_id(),
            client_ephemeral_x25519,
            client_nonce,
            ts,
            sig,
        }
    }

    /// Verify Ed25519 signature and field byte lengths without checking clock skew.
    pub fn verify_signature(&self) -> Result<(), ProtocolError> {
        let _ = b64u_decode_array::<32>(&self.client_ephemeral_x25519, "client_ephemeral_x25519")?;
        let _ = b64u_decode_array::<32>(&self.client_nonce, "client_nonce")?;
        verify_auth_hello_signature(
            &self.host_id,
            &self.client_id,
            &self.client_ephemeral_x25519,
            &self.client_nonce,
            self.ts,
            &self.sig,
        )
    }

    /// Verify timestamp replay window (`|now - ts| <= 300s`) and Ed25519 signature.
    pub fn verify(&self, now_unix_secs: i64) -> Result<(), ProtocolError> {
        verify_timestamp_window(self.ts, now_unix_secs)?;
        self.verify_signature()
    }
}

/// Host -> Client session resume acknowledgement (`t = "auth_ok"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthOkFrame {
    pub host_id: String,
    pub host_name: String,
    pub host_ephemeral_x25519: String,
    pub client_nonce: String,
    pub session_salt: String,
    pub ts: i64,
    pub sig: String,
}

impl AuthOkFrame {
    /// Build and sign an `auth_ok` frame with the host's identity keypair.
    pub fn new_signed(
        host_identity: &IdentityKeyPair,
        client_id: &str,
        host_name: impl Into<String>,
        host_ephemeral_x25519: impl Into<String>,
        client_nonce: impl Into<String>,
        session_salt: impl Into<String>,
        ts: i64,
    ) -> Self {
        let host_ephemeral_x25519 = host_ephemeral_x25519.into();
        let client_nonce = client_nonce.into();
        let session_salt = session_salt.into();
        let sig = sign_auth_ok(
            host_identity,
            client_id,
            &host_ephemeral_x25519,
            &client_nonce,
            &session_salt,
            ts,
        );
        Self {
            host_id: host_identity.device_id(),
            host_name: host_name.into(),
            host_ephemeral_x25519,
            client_nonce,
            session_salt,
            ts,
            sig,
        }
    }

    /// Verify Ed25519 signature, expected `client_nonce`, and field byte lengths.
    pub fn verify_signature(
        &self,
        client_id: &str,
        expected_client_nonce: &str,
    ) -> Result<(), ProtocolError> {
        if self.client_nonce != expected_client_nonce {
            return Err(ProtocolError::NonceMismatch);
        }
        let _ = b64u_decode_array::<32>(&self.host_ephemeral_x25519, "host_ephemeral_x25519")?;
        let _ = b64u_decode_array::<32>(&self.session_salt, "session_salt")?;
        verify_auth_ok_signature(
            &self.host_id,
            client_id,
            &self.host_ephemeral_x25519,
            &self.client_nonce,
            &self.session_salt,
            self.ts,
            &self.sig,
        )
    }

    /// Verify timestamp replay window, expected `client_nonce`, and Ed25519 signature.
    pub fn verify(
        &self,
        client_id: &str,
        expected_client_nonce: &str,
        now_unix_secs: i64,
    ) -> Result<(), ProtocolError> {
        verify_timestamp_window(self.ts, now_unix_secs)?;
        self.verify_signature(client_id, expected_client_nonce)
    }
}

/// Error codes returned in `auth_error` handshake frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthErrorCode {
    InvalidToken,
    ExpiredToken,
    UntrustedDevice,
    InvalidSignature,
    ClockSkew,
}

/// Host -> Client handshake rejection frame (`t = "auth_error"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthErrorFrame {
    pub code: AuthErrorCode,
    pub message: String,
}

impl AuthErrorFrame {
    pub fn new(code: AuthErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

/// Unified end-to-end wire frame carried over LAN Direct WS or unwrapped from Relay `relay_fwd`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t")]
pub enum ProtocolFrame {
    #[serde(rename = "pair_init")]
    PairInit(PairInitFrame),
    #[serde(rename = "pair_ok")]
    PairOk(PairOkFrame),
    #[serde(rename = "auth_hello")]
    AuthHello(AuthHelloFrame),
    #[serde(rename = "auth_ok")]
    AuthOk(AuthOkFrame),
    #[serde(rename = "auth_error")]
    AuthError(AuthErrorFrame),
    #[serde(rename = "enc")]
    Enc { n: String, c: String },
    #[serde(rename = "ping")]
    Ping {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<i64>,
    },
    #[serde(rename = "pong")]
    Pong {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ts: Option<i64>,
    },
}

impl From<EncryptedEnvelope> for ProtocolFrame {
    fn from(env: EncryptedEnvelope) -> Self {
        Self::Enc { n: env.n, c: env.c }
    }
}

impl ProtocolFrame {
    /// Extract an `EncryptedEnvelope` if this frame is `ProtocolFrame::Enc`.
    pub fn as_encrypted_envelope(&self) -> Option<EncryptedEnvelope> {
        match self {
            Self::Enc { n, c } => Some(EncryptedEnvelope::new(n.clone(), c.clone())),
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------
// Relay Control Frames (Section 4.2)
// ---------------------------------------------------------------------------

/// Peer role when connecting to `flint-relay` `/v1/tunnel`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RelayRole {
    Host,
    Client,
}

impl RelayRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Host => "host",
            Self::Client => "client",
        }
    }
}

impl fmt::Display for RelayRole {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for RelayRole {
    type Err = ProtocolError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "host" => Ok(Self::Host),
            "client" => Ok(Self::Client),
            other => Err(ProtocolError::InvalidRelayRole(other.to_string())),
        }
    }
}

/// Error codes returned in `relay_error` frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelayErrorCode {
    AuthFailed,
    HostOffline,
    ClientOffline,
    InvalidFrame,
    FrameTooLarge,
    BadRequest,
}

/// Response payload for `GET /healthz` on `flint-relay`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayHealthResponse {
    pub ok: bool,
    pub version: String,
    pub hosts_online: usize,
    pub clients_online: usize,
}

/// Control & forwarding frames exchanged with `flint-relay`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t")]
pub enum RelayFrame {
    #[serde(rename = "relay_challenge")]
    Challenge { challenge: String },

    #[serde(rename = "relay_auth")]
    Auth { sig: String },

    #[serde(rename = "relay_ready")]
    Ready {
        #[serde(rename = "peerOnline")]
        peer_online: bool,
    },

    #[serde(rename = "relay_error")]
    Error {
        code: RelayErrorCode,
        message: String,
    },

    #[serde(rename = "relay_peer_status")]
    PeerStatus {
        #[serde(rename = "peerId")]
        peer_id: String,
        online: bool,
    },

    #[serde(rename = "relay_fwd")]
    Forward {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        from: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        to: Option<String>,
        frame: Value,
    },
}

impl RelayFrame {
    /// Construct a `relay_error` frame.
    pub fn error(code: RelayErrorCode, message: impl Into<String>) -> Self {
        Self::Error {
            code,
            message: message.into(),
        }
    }

    /// Construct a Relay -> Host forwarding frame (`{"t":"relay_fwd","from":...,"frame":...}`).
    pub fn forward_from_client(from: impl Into<String>, frame: Value) -> Self {
        Self::Forward {
            from: Some(from.into()),
            to: None,
            frame,
        }
    }

    /// Construct a Host -> Relay forwarding frame (`{"t":"relay_fwd","to":...,"frame":...}`).
    pub fn forward_to_client(to: impl Into<String>, frame: Value) -> Self {
        Self::Forward {
            from: None,
            to: Some(to.into()),
            frame,
        }
    }
}

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::crypto::{JoinRequest, KeyEnvelope, SignedRoomEnvelope};
use crate::events::MountedAgentInfo;
use crate::hlc::SyncVector;

/// Parse `rm_<Ed25519 device id>_<128-bit nonce>` without splitting on base64url `_`.
/// Legacy random-only IDs have no trustworthy route owner.
pub fn room_route_owner(room_id: &str) -> Option<&str> {
    let route = room_id.strip_prefix("rm_")?;
    if route.len() != 43 + 1 + 22 {
        return None;
    }
    let owner = route.get(..43)?;
    let nonce = route.get(43..)?.strip_prefix('_')?;
    let key = crate::b64u_decode_array::<32>(owner, "device_id").ok()?;
    if ed25519_dalek::VerifyingKey::from_bytes(&key).ok()?.is_weak() {
        return None;
    }
    crate::b64u_decode_array::<16>(nonce, "room_nonce").ok()?;
    Some(owner)
}

/// Capability flags advertised in `PresencePayload` for cross-version negotiation.
pub const CAPABILITY_CHAT_V1: &str = "collab_v1_chat";
pub const CAPABILITY_ROOM_MEMORY_V1: &str = "collab_v1_room_memory";
pub const CAPABILITY_GIT_REMOTE_V1: &str = "collab_v1_git_remote";
pub const CAPABILITY_PAGINATED_SYNC_V1: &str = "collab_v1_paginated_sync";
pub const CAPABILITY_KEY_ACK_V1: &str = "collab_v1_key_ack";

/// Minimal ephemeral presence metadata broadcast over `/v2/room` (P1-12).
///
/// Detailed agent manifests (`assistant_id`, tiers, project memory flags) are exchanged
/// exclusively inside E2EE `member.update` events and must NOT be sent to the blind Relay.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresencePayload {
    #[serde(default)]
    pub host_kind: String,
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// Legacy optional display_name (kept empty by hardened clients to avoid metadata leakage).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub display_name: String,
    /// Legacy optional mounted_agents (kept empty by hardened clients; full data travels E2EE).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mounted_agents: Vec<MountedAgentInfo>,
    /// Non-sensitive count of locally mounted agents (0 or more).
    #[serde(default)]
    pub mounted_agent_count: usize,
}

/// Online peer descriptor returned in `Subscribed` and `Presence` frames.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerPresence {
    pub device_id: String,
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<PresencePayload>,
}

/// Typed payload carried inside a `RoomRelayFrame::DirectSignal`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "signal", rename_all = "snake_case")]
pub enum DirectSignalKind {
    JoinRequest {
        request: JoinRequest,
    },
    KeyEnvelope {
        envelope: KeyEnvelope,
    },
    /// Idempotent delivery confirmation for a received `KeyEnvelope` (P1-08, P1-R03).
    KeyEnvelopeAck {
        epoch: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        envelope_digest: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        acked_epochs: Vec<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sig: Option<String>,
    },
    /// Request any missing epoch keys (beyond `current_epoch` or gaps vs `have_epochs`) from online Owner/Admin (P1-08, P1-R03).
    KeySyncRequest {
        current_epoch: u64,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        have_epochs: Vec<u64>,
    },
    /// Paginated P2P catch-up request (P1-06, P1-10).
    SyncVectorRequest {
        vector: SyncVector,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_bytes: Option<usize>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cursor: Option<String>,
    },
    /// Paginated P2P catch-up response bounded well under the 2 MiB WebSocket frame limit (P1-10).
    SyncVectorBatch {
        envelopes: Vec<SignedRoomEnvelope>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        batch_id: Option<String>,
        #[serde(default)]
        has_more: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        next_cursor: Option<String>,
    },
}

/// Structured error codes returned by `flint-relay-server` `/v2/room`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomRelayErrorCode {
    BadRequest,
    AuthFailed,
    RoomAuthFailed,
    NotSubscribed,
    InvalidFrame,
    FrameTooLarge,
    PeerOffline,
    RateLimited,
    QuotaExceeded,
}

/// Wire frames exchanged between a host and `flint-relay-server` on `/v2/room`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum RoomRelayFrame {
    /// Server -> Client: random 32B base64url challenge for Ed25519 authentication.
    Challenge { challenge: String },
    /// Client -> Server: Ed25519 signature over `flint-collab-relay-v2\n{device_id}\n{challenge}`.
    Auth {
        #[serde(rename = "deviceId")]
        device_id: String,
        sig: String,
    },
    /// Server -> Client: authentication succeeded; advertises relay spool settings & generation.
    Ready {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "relayGeneration", default)]
        relay_generation: String,
        #[serde(rename = "spoolEnabled")]
        spool_enabled: bool,
        #[serde(rename = "spoolMaxBytesPerRoom")]
        spool_max_bytes_per_room: usize,
        #[serde(rename = "spoolTtlSecs")]
        spool_ttl_secs: u64,
    },
    /// Client -> Server: subscribe to a room with `room_auth_tag` isolation.
    Subscribe {
        #[serde(rename = "roomId")]
        room_id: String,
        #[serde(rename = "roomAuthTag")]
        room_auth_tag: String,
        #[serde(rename = "sinceSpoolSeq", default, skip_serializing_if = "Option::is_none")]
        since_spool_seq: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        presence: Option<PresencePayload>,
    },
    /// Server -> Client: subscription accepted + online peers + latest spool seq + relay generation.
    Subscribed {
        #[serde(rename = "roomId")]
        room_id: String,
        #[serde(rename = "relayGeneration", default)]
        relay_generation: String,
        #[serde(rename = "onlinePeers")]
        online_peers: Vec<PeerPresence>,
        #[serde(rename = "latestSpoolSeq")]
        latest_spool_seq: u64,
    },
    /// Client -> Server: rotate the room's `room_auth_tag` on Rekey and evict revoked/stale peers (P0-R08, P1-12).
    RotateRoomAuthTag {
        #[serde(rename = "roomId")]
        room_id: String,
        #[serde(rename = "currentAuthTag")]
        current_auth_tag: String,
        #[serde(rename = "newAuthTag")]
        new_auth_tag: String,
        #[serde(rename = "rotationSeq", default)]
        rotation_seq: u64,
        #[serde(rename = "adminSig", default, skip_serializing_if = "Option::is_none")]
        admin_sig: Option<String>,
        #[serde(rename = "revokedDeviceIds", default, skip_serializing_if = "Vec::is_empty")]
        revoked_device_ids: Vec<String>,
    },
    /// Server -> Owner: this rotation was applied, or its exact retry was already applied.
    RoomAuthRotated {
        #[serde(rename = "roomId")]
        room_id: String,
        #[serde(rename = "newAuthTag")]
        new_auth_tag: String,
        #[serde(rename = "rotationSeq", default)]
        rotation_seq: u64,
    },
    /// Client -> Server: unsubscribe from a room.
    Unsubscribe {
        #[serde(rename = "roomId")]
        room_id: String,
    },
    /// Bidirectional: encrypted room event envelope (opaque ciphertext to Relay).
    RoomEvent {
        #[serde(rename = "roomId")]
        room_id: String,
        #[serde(rename = "spoolSeq", default, skip_serializing_if = "Option::is_none")]
        spool_seq: Option<u64>,
        /// Opaque signed & encrypted envelope JSON (Relay never parses plaintext).
        envelope: Value,
    },
    /// Bidirectional: direct or room-scoped control signal (join handshake, key wrap, SyncVector).
    DirectSignal {
        #[serde(rename = "roomId")]
        room_id: String,
        #[serde(rename = "targetDeviceId", default, skip_serializing_if = "Option::is_none")]
        target_device_id: Option<String>,
        #[serde(rename = "fromDeviceId", default, skip_serializing_if = "Option::is_none")]
        from_device_id: Option<String>,
        payload: Value,
    },
    /// Bidirectional: ephemeral peer presence update.
    Presence {
        #[serde(rename = "roomId")]
        room_id: String,
        #[serde(rename = "deviceId")]
        device_id: String,
        online: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        payload: Option<PresencePayload>,
    },
    /// Server -> Client: explicit backpressure / resync signal when outbound queue overflowed (P1-10).
    ResyncRequired {
        #[serde(rename = "roomId")]
        room_id: String,
        reason: String,
    },
    /// Server -> Client: structured protocol error.
    Error {
        code: RoomRelayErrorCode,
        message: String,
    },
    /// Keepalive ping/pong frames.
    Ping,
    Pong,
}

impl RoomRelayFrame {
    pub fn error(code: RoomRelayErrorCode, message: impl Into<String>) -> Self {
        Self::Error {
            code,
            message: message.into(),
        }
    }
}

//! Flint Collab Room v1 — IO-free wire protocol, E2EE Epoch Group Key cryptography,
//! HLC / SyncVector causality primitives, access tiers, and versioned event contracts.
//!
//! Reuses Ed25519 / X25519 / base64url / hex primitives from `flint-mobile-protocol`.

pub mod crypto;
pub mod error;
pub mod events;
pub mod hlc;
pub mod relay;

#[cfg(test)]
mod tests;

/// Current Collab Room protocol schema version.
pub const COLLAB_PROTOCOL_VERSION: u32 = 1;

/// URI prefix for encoded Collab Room invite tokens.
pub const COLLAB_INVITE_URI_PREFIX: &str = "flint-collab:v1:";

/// Default bounded ciphertext spool size per room on `flint-relay-server` (16 MiB).
pub const DEFAULT_ROOM_SPOOL_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Default bounded ciphertext spool TTL on `flint-relay-server` (72 hours).
pub const DEFAULT_ROOM_SPOOL_TTL_SECS: u64 = 72 * 60 * 60;

/// Maximum serialized size of a single WebSocket room frame (2 MiB).
pub const MAX_ROOM_FRAME_BYTES: usize = flint_mobile_protocol::MAX_WS_MESSAGE_BYTES;

pub use crypto::{
    canonical_envelope_aad, canonical_envelope_signing_bytes, canonical_invite_signing_bytes,
    canonical_join_request_signing_bytes, canonical_key_envelope_ack_bytes,
    canonical_key_envelope_signing_bytes, canonical_room_auth_rotation_bytes,
    canonical_room_relay_auth_message, compute_join_proof, compute_room_auth_tag,
    constant_time_eq, derive_key_wrap_key, derive_room_routing_key, generate_room_id,
    generate_room_key, key_envelope_digest, open_key_envelope, open_room_event, seal_key_envelope,
    seal_key_envelope_with_nonce, seal_room_event, seal_room_event_with_nonce,
    sign_key_envelope_ack, sign_room_auth_rotation, sign_room_relay_auth, validate_room_id,
    verify_ed25519_strict, verify_envelope_signature, verify_join_proof, verify_key_envelope_ack,
    verify_room_auth_rotation, verify_room_relay_auth, CollabInviteToken, EpochKeyEntry,
    JoinRequest, KeyEnvelope, MemberSnapshotEntry, RoomId, SignedRoomEnvelope, WrappedRoomKeys,
    COLLAB_EVENT_TAG,
};
pub use error::{CollabProtocolError, CollabProtocolResult};
pub use events::{
    AgentStatus, ApprovalNoticePayload, ArtifactRefPayload, AutopilotAction,
    AutopilotControlPayload, ChatMessagePayload, GitBranchRef, GitCollabMetadata,
    HandoffAckPayload, HandoffAckStatus, HandoffDispatchPayload, ItemOpAction, ItemOpPayload,
    MemberRole, MemberUpdateAction, MemberUpdatePayload, MentionTarget, MountedAgentInfo,
    RoomAccessTier, RoomEventPayload, RoomMetaPayload, RoomPlaybook, SenderRole, DOT_ROLE_BUILDER,
    DOT_ROLE_GENERAL, DOT_ROLE_REVIEWER, ENGINE_TYPE_ACP, ENGINE_TYPE_DOT_WEBHOOK,
    ENGINE_TYPE_STANDARD,
};
pub use flint_mobile_protocol::{
    b64u_decode, b64u_decode_array, b64u_encode, hex_decode, hex_decode_array, hex_encode,
    now_unix_secs, random_b64u, random_bytes, validate_device_id, IdentityKeyPair,
    IdentityKeySeeds,
};
pub use hlc::{HlcClock, HlcTimestamp, SyncVector};
pub use relay::{
    room_route_owner, DirectSignalKind, PeerPresence, PresencePayload, RoomRelayErrorCode,
    RoomRelayFrame, CAPABILITY_CHAT_V1, CAPABILITY_GIT_REMOTE_V1, CAPABILITY_KEY_ACK_V1,
    CAPABILITY_PAGINATED_SYNC_V1, CAPABILITY_ROOM_MEMORY_V1,
};

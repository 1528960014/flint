//! Flint Collab Room local engine (`flint-collab-room`).
//!
//! Platform-agnostic (zero `tauri` dependency, POSIX relative path validation):
//! - Durable SQLite WAL event journal (`.flint/collab/rooms/<room_id>/journal.sqlite3`)
//! - Atomic `BEGIN IMMEDIATE` transactions, physical `local_agent_grants` isolation
//! - Causal ordering (`HLC`, `event_id`) and gap-free `SyncVector` paginated catch-up
//! - Member & Epoch Group Key + Relay `routing_key` Rekey state machine
//! - Blind-relay-safe HMAC invite proof handshake
//! - `PolicyGuard` (`L0 Observe` & `L1 ReadOnly` + randomized prompt fencing + Owner-Only Approval)
//! - Room-isolated `flint-memory2` bridge (`MemoryAccessPolicy::RoomIsolated`)
//! - Unified `/v2/room` WebSocket runtime (`runtime` feature) shared by Daemon & Desktop

#[cfg(feature = "runtime")]
pub mod dot_bridge;
pub mod autopilot;
pub mod dot_store;
pub mod dot_templates;
pub mod engine;
pub mod error;
pub mod journal;
mod jobs;
pub mod policy;
#[cfg(feature = "runtime")]
pub mod runtime;

#[cfg(test)]
mod tests;

#[cfg(feature = "runtime")]
pub use dot_bridge::{
    DeleteDotEndpointOutput, DispatchingCollabInvoker, DotBridgeControlInput, DotBridgeService,
    DotBridgeStatus, COLLAB_DOT_BRIDGE_UPDATED_EVENT, COLLAB_DOT_PROGRESS_EVENT,
};
pub use dot_store::{
    compute_standard_webhook_signature, compute_webhook_signature, parse_refresh_before,
    verify_standard_webhook_signature, verify_webhook_signature, DotBridgeConfig, DotBridgeStore,
    DotEndpointRecord, DotEndpointView, DotSubscriptionRecord, DotSubscriptionView, DotTaskRecord,
    DotThreadHopsRecord, HopAdvanceOutcome, SubscriptionLiveness, UpsertDotEndpointInput,
    DEFAULT_DOT_BRIDGE_PORT, DEFAULT_DOT_MAX_HOPS, DOT_EVENT_MENTIONED,
    SUBSCRIPTION_EXPIRING_SOON_WINDOW_SECS,
};
pub use dot_templates::{build_dot_prompt_templates, DotPromptTemplate, DotPromptTemplateQuery};
pub use engine::{
    CollabRoomManager, CreateInviteOutput, CreateRoomInput, HandoffJobTrigger, IngestOutcome,
    JoinAcceptedOutput, JoinPreparedOutput, PostMessageInput, RekeyOutput, RoomDetailView,
    RoomLifecycleStatus, RoomSummaryView, TriggeredMention, UpdateAgentConfigInput,
};
pub use error::{CollabRoomError, CollabRoomResult};
pub use journal::{
    parse_item_notes, DeferredEnvelopeRecord, HandoffJobRecord, MemberRecord, MentionJobRecord,
    PaginatedMissingBatch, PendingInviteRecord, PendingJoinRecord, PendingKeyDelivery,
    RoomArtifactView, RoomAutopilotStateView, RoomHandoffView, RoomItemNote, RoomItemView,
    RoomJournal, TimelineItem, TopicSummary,
};
pub use policy::{
    validate_playbook_guide_path, validate_posix_relative_path, verify_owner_approval,
    wrap_untrusted_peer_message, wrap_untrusted_peer_message_ex, PeerTrustClass, PolicyDecision,
    PolicyGuard, L1_READ_ONLY_TOOLS, L2_SANDBOX_WRITE_TOOLS,
};

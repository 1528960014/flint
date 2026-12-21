use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use flint_collab_protocol::{
    b64u_decode_array, b64u_encode, compute_room_auth_tag, derive_room_routing_key,
    generate_room_key, now_unix_secs, open_key_envelope, open_room_event, random_bytes,
    room_route_owner, seal_key_envelope, seal_room_event, verify_envelope_signature,
    verify_key_envelope_ack, ArtifactRefPayload, AutopilotControlPayload, ChatMessagePayload,
    CollabInviteToken, EpochKeyEntry, GitCollabMetadata, HlcClock, HlcTimestamp,
    HandoffAckPayload, HandoffDispatchPayload, IdentityKeyPair, IdentityKeySeeds, ItemOpPayload,
    JoinRequest, KeyEnvelope, MemberRole, MemberSnapshotEntry, MemberUpdateAction,
    MemberUpdatePayload, MentionTarget, MountedAgentInfo, RoomAccessTier, RoomEventPayload,
    RoomId, RoomMetaPayload, RoomPlaybook, SenderRole, SignedRoomEnvelope, SyncVector,
    WrappedRoomKeys,
};
use flint_memory2::{MemoryAccessPolicy, MemoryEngine, MemoryRoots};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::autopilot::{AutopilotEvent, MAX_HANDOFF_HOPS_LIMIT};
use crate::policy::{validate_posix_relative_path, PolicyGuard};
use crate::error::{CollabRoomError, CollabRoomResult};
use crate::journal::{
    all_epoch_keys_conn, apply_autopilot_event_conn, clear_pending_join_conn,
    current_heads_conn, delete_deferred_envelope_conn, enqueue_handoff_job_conn,
    enqueue_key_delivery_conn, enqueue_pending_broadcast_conn,
    get_epoch_key_conn, get_member_conn, insert_event_checked_conn,
    list_local_agent_grants_conn, list_members_conn, load_meta_conn, load_pending_invite_conn,
    mark_invite_consumed_conn, next_sender_seq_conn, project_artifact_ref_conn,
    project_handoff_ack_conn, project_handoff_dispatch_conn, project_item_op_conn,
    project_room_meta_playbook_conn, put_epoch_key_conn, record_pending_rotation_conn,
    revoke_all_room_mentions_conn, revoke_member_state_conn, save_invite_admission_conn,
    save_meta_conn, save_pending_join_conn, upsert_local_agent_grant_conn, upsert_member_conn,
    HandoffJobRecord, MemberRecord, MentionJobRecord, PaginatedMissingBatch, PendingJoinRecord,
    PendingKeyDelivery, PendingRotationRecord, RoomArtifactView, RoomAutopilotStateView,
    RoomHandoffView, RoomItemView, RoomJournal, RoomJournalMeta, TimelineItem, TopicSummary,
};

/// Maximum plaintext markdown body per chat message (256 KiB, keeps encrypted envelopes well under 2 MiB WS cap, P1-R07).
pub const MAX_CHAT_BODY_BYTES: usize = 256 * 1024;
/// Maximum serialized JSON size for any single `SignedRoomEnvelope` (512 KiB, P1-R07).
pub const MAX_ENVELOPE_JSON_BYTES: usize = 512 * 1024;

/// Lifecycle state of a local room entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomLifecycleStatus {
    PendingJoin,
    Active,
    Left,
}

impl RoomLifecycleStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PendingJoin => "pending_join",
            Self::Active => "active",
            Self::Left => "left",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "pending_join" => Self::PendingJoin,
            "left" => Self::Left,
            "active" => Self::Active,
            _ => Self::Left,
        }
    }
}

/// Input parameters for creating a new Collab Room.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRoomInput {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub project_slug: Option<String>,
    #[serde(default)]
    pub relay_urls: Vec<String>,
    #[serde(default)]
    pub git_collab: Option<GitCollabMetadata>,
    #[serde(default)]
    pub owner_display_name: String,
}

/// Input parameters for posting a chat message to a room.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostMessageInput {
    #[serde(default)]
    pub thread_id: Option<String>,
    pub body_markdown: String,
    #[serde(default)]
    pub mentions: Vec<MentionTarget>,
    #[serde(default)]
    pub reply_to_event_id: Option<String>,
    #[serde(default)]
    pub sender_role: SenderRole,
    #[serde(default)]
    pub sender_agent_id: Option<String>,
    #[serde(default)]
    pub sender_display_name: Option<String>,
}

/// Compact summary of a Collab Room returned by `collab_list_rooms`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomSummaryView {
    pub room_id: String,
    pub name: String,
    pub description: String,
    pub project_slug: Option<String>,
    pub current_epoch: u64,
    pub status: RoomLifecycleStatus,
    pub relay_urls: Vec<String>,
    pub git_collab: Option<GitCollabMetadata>,
    /// Phase 2 room playbook (serde-default for backward compatibility).
    #[serde(default)]
    pub playbook: Option<RoomPlaybook>,
    pub member_count: usize,
    pub local_device_id: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Full room state projection returned by `collab_get_room`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomDetailView {
    pub summary: RoomSummaryView,
    pub members: Vec<MemberRecord>,
    pub topics: Vec<TopicSummary>,
    pub timeline: Vec<TimelineItem>,
    pub sync_vector: SyncVector,
    /// Phase 2 shared item board projection.
    #[serde(default)]
    pub items: Vec<RoomItemView>,
    /// Phase 2 artifact projection.
    #[serde(default)]
    pub artifacts: Vec<RoomArtifactView>,
    /// Phase 2 handoff projection.
    #[serde(default)]
    pub handoffs: Vec<RoomHandoffView>,
    /// Phase 2 Autopilot run state (latest run, if any).
    #[serde(default)]
    pub autopilot: Option<RoomAutopilotStateView>,
}

/// Output of creating an out-of-band invite token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateInviteOutput {
    pub room_id: String,
    pub invite_uri: String,
    pub token: CollabInviteToken,
    pub expires_at: i64,
}

/// Output of preparing a join request from an invite URI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinPreparedOutput {
    pub summary: RoomSummaryView,
    pub inviter_device_id: String,
    pub relay_urls: Vec<String>,
    pub room_auth_tag: String,
    pub join_request: JoinRequest,
}

/// Output of handling a join request (including any epoch-rotation envelopes when `share_history=false`).
#[derive(Debug, Clone)]
pub struct JoinAcceptedOutput {
    pub joiner_key_envelope: KeyEnvelope,
    pub extra_key_envelopes: Vec<KeyEnvelope>,
    pub member_event_envelope: SignedRoomEnvelope,
}

/// Output of removing a member and rotating both the Epoch Group Key and the Relay `room_auth_tag`.
#[derive(Debug, Clone)]
pub struct RekeyOutput {
    pub event_envelope: SignedRoomEnvelope,
    pub key_envelopes: Vec<KeyEnvelope>,
    pub old_auth_tag: String,
    pub new_auth_tag: String,
    pub rotation_seq: u64,
}

/// Locally mounted agent explicitly `@mention`ed in an incoming current-epoch message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggeredMention {
    pub room_id: String,
    pub event_id: String,
    pub thread_id: Option<String>,
    pub sender_device_id: String,
    pub sender_display_name: String,
    pub sender_role: SenderRole,
    #[serde(default)]
    pub sender_agent_id: Option<String>,
    pub body_markdown: String,
    pub agent: MountedAgentInfo,
    pub effective_tier: RoomAccessTier,
    #[serde(default)]
    pub epoch: u64,
    #[serde(default)]
    pub grant_version: i64,
}

/// Outcome of ingesting a remote signed envelope into the local journal.
#[derive(Debug, Clone)]
pub struct IngestOutcome {
    pub inserted: bool,
    pub item: Option<TimelineItem>,
    pub triggered_mentions: Vec<TriggeredMention>,
    /// Durable local handoff execution jobs enqueued by this event (Phase 2 Autopilot).
    pub triggered_handoffs: Vec<HandoffJobRecord>,
}

/// Durable local handoff execution trigger serialized into `handoff_jobs.payload_json` (Phase 2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffJobTrigger {
    pub room_id: String,
    pub event_id: String,
    pub thread_id: Option<String>,
    pub sender_device_id: String,
    pub sender_display_name: String,
    pub handoff: HandoffDispatchPayload,
    pub agent: MountedAgentInfo,
    pub effective_tier: RoomAccessTier,
    pub epoch: u64,
    pub grant_version: i64,
}

/// Input for [`CollabRoomManager::update_agent_config`] — `None` leaves a field unchanged.
#[derive(Debug, Clone, Default)]
pub struct UpdateAgentConfigInput {
    pub display_name: Option<String>,
    pub role_tags: Option<Vec<String>>,
    pub role_preset: Option<Option<String>>,
    pub acp_client_id: Option<Option<String>>,
    pub capabilities: Option<Vec<String>>,
    pub self_owned_trusted: Option<bool>,
    pub allow_project_memory_read: Option<bool>,
}

/// Multi-room manager owning host identity, per-room SQLite journals, per-room serialization
/// locks, HLC clocks, member/rekey state transitions, and RoomIsolated memory construction.
pub struct CollabRoomManager {
    collab_root: PathBuf,
    rooms_root_canon: PathBuf,
    identity: IdentityKeyPair,
    clocks: Mutex<HashMap<String, HlcClock>>,
    room_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl CollabRoomManager {
    /// Open or initialize a `CollabRoomManager` under `collab_root` (typically `.flint/collab`).
    pub fn open(collab_root: impl AsRef<Path>) -> CollabRoomResult<Self> {
        let root = collab_root.as_ref().to_path_buf();
        let rooms_dir = root.join("rooms");
        std::fs::create_dir_all(&rooms_dir)?;
        let rooms_root_canon = rooms_dir.canonicalize().unwrap_or(rooms_dir);
        let identity = load_or_create_identity(&root.join("identity.json"))?;
        Ok(Self {
            collab_root: root,
            rooms_root_canon,
            identity,
            clocks: Mutex::new(HashMap::new()),
            room_locks: Mutex::new(HashMap::new()),
        })
    }

    /// Construct a manager with an explicit deterministic `IdentityKeyPair` (for tests or shared identity).
    pub fn open_with_identity(
        collab_root: impl AsRef<Path>,
        identity: IdentityKeyPair,
    ) -> CollabRoomResult<Self> {
        let root = collab_root.as_ref().to_path_buf();
        let rooms_dir = root.join("rooms");
        std::fs::create_dir_all(&rooms_dir)?;
        let rooms_root_canon = rooms_dir.canonicalize().unwrap_or(rooms_dir);
        Ok(Self {
            collab_root: root,
            rooms_root_canon,
            identity,
            clocks: Mutex::new(HashMap::new()),
            room_locks: Mutex::new(HashMap::new()),
        })
    }

    pub fn collab_root(&self) -> &Path {
        &self.collab_root
    }

    /// Path to the host-local Dot Webhook bridge SQLite store (`<collab_root>/dot_bridge.sqlite3`).
    pub fn dot_store_path(&self) -> PathBuf {
        self.collab_root.join("dot_bridge.sqlite3")
    }

    /// Open the host-local Dot Webhook bridge SQLite store.
    pub fn open_dot_store(&self) -> CollabRoomResult<crate::dot_store::DotBridgeStore> {
        crate::dot_store::DotBridgeStore::open(self.dot_store_path())
    }

    /// Best-effort reset of `dot_thread_hops` whenever any human posts a live-epoch message.
    pub fn reset_dot_thread_hops_best_effort(
        &self,
        room_id: &str,
        thread_key: &str,
        human_event_id: Option<&str>,
    ) {
        if let Ok(store) = self.open_dot_store() {
            let _ = store.reset_thread_hops(room_id, thread_key, human_event_id);
        }
    }

    pub fn identity(&self) -> &IdentityKeyPair {
        &self.identity
    }

    pub fn device_id(&self) -> String {
        self.identity.device_id()
    }

    /// Strictly validate `room_id` and confine its storage directory under `<collab_root>/rooms/`
    /// rejecting path traversal, separators, drive letters, and symlinks/junctions escaping root (P0-08).
    pub fn room_dir_checked(&self, room_id: &str) -> CollabRoomResult<PathBuf> {
        let rid = RoomId::parse(room_id)?;
        let candidate = self.rooms_root_canon.join(rid.as_str());
        if candidate.symlink_metadata().is_ok() {
            let meta = std::fs::symlink_metadata(&candidate)?;
            if meta.file_type().is_symlink() {
                return Err(CollabRoomError::InvalidPath(
                    "symlinked room directory is forbidden".to_string(),
                ));
            }
            let canon = candidate.canonicalize()?;
            if !canon.starts_with(&self.rooms_root_canon) || canon == self.rooms_root_canon {
                return Err(CollabRoomError::InvalidPath(
                    "room directory escapes authorized collab root".to_string(),
                ));
            }
            Ok(canon)
        } else {
            Ok(candidate)
        }
    }

    pub fn journal_path_checked(&self, room_id: &str) -> CollabRoomResult<PathBuf> {
        let dir = self.room_dir_checked(room_id)?;
        let db = dir.join("journal.sqlite3");
        if db.symlink_metadata().is_ok() {
            let meta = std::fs::symlink_metadata(&db)?;
            if meta.file_type().is_symlink() {
                return Err(CollabRoomError::InvalidPath(
                    "symlinked journal file is forbidden".to_string(),
                ));
            }
            let canon = db.canonicalize()?;
            if !canon.starts_with(&self.rooms_root_canon) {
                return Err(CollabRoomError::InvalidPath(
                    "journal path escapes authorized collab root".to_string(),
                ));
            }
        }
        Ok(db)
    }

    pub fn room_memory_dir_checked(&self, room_id: &str) -> CollabRoomResult<PathBuf> {
        let dir = self.room_dir_checked(room_id)?;
        let mem = dir.join("memory");
        if mem.symlink_metadata().is_ok() {
            let meta = std::fs::symlink_metadata(&mem)?;
            if meta.file_type().is_symlink() {
                return Err(CollabRoomError::InvalidPath(
                    "symlinked room memory directory is forbidden".to_string(),
                ));
            }
            let canon = mem.canonicalize()?;
            if !canon.starts_with(&self.rooms_root_canon) {
                return Err(CollabRoomError::InvalidPath(
                    "room memory path escapes authorized collab root".to_string(),
                ));
            }
        }
        Ok(mem)
    }

    fn room_lock(&self, room_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self
            .room_locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Arc::clone(
            locks
                .entry(room_id.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    pub(crate) fn open_existing_journal(&self, room_id: &str) -> CollabRoomResult<RoomJournal> {
        let path = self.journal_path_checked(room_id)?;
        if !path.is_file() {
            return Err(CollabRoomError::RoomNotFound(room_id.to_string()));
        }
        let journal=RoomJournal::open(path)?;
        if !journal.load_meta()?.is_some_and(|m| m.room_id==room_id) {return Err(CollabRoomError::InvalidState("room identity mismatch".into()));}
        Ok(journal)
    }

    fn next_hlc(&self, room_id: &str) -> String {
        let mut clocks = self
            .clocks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let clock = clocks
            .entry(room_id.to_string())
            .or_insert_with(|| HlcClock::new(&self.identity.device_id()));
        clock.tick().to_canonical_string()
    }

    fn observe_hlc(&self, room_id: &str, remote_hlc: &str) {
        if let Ok(parsed) = HlcTimestamp::parse(remote_hlc) {
            let mut clocks = self
                .clocks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let clock = clocks
                .entry(room_id.to_string())
                .or_insert_with(|| HlcClock::new(&self.identity.device_id()));
            let _ = clock.observe(&parsed);
        }
    }

    /// Compute the `/v2/room` subscription `room_auth_tag` for an existing local room.
    pub fn room_auth_tag(&self, room_id: &str) -> CollabRoomResult<String> {
        let journal = self.open_existing_journal(room_id)?;
        let meta = journal
            .load_meta()?
            .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
        let routing_key = b64u_decode_array::<32>(&meta.routing_key_b64u, "routing_key")
            .map_err(flint_collab_protocol::CollabProtocolError::from)?;
        Ok(compute_room_auth_tag(room_id, &routing_key))
    }

    /// Open a hard-isolated `flint-memory2` engine rooted at `.flint/collab/rooms/<room_id>/memory/`
    /// with `MemoryAccessPolicy::RoomIsolated`.
    pub fn open_room_memory_engine(
        &self,
        room_id: &str,
        optional_project_root: Option<(&Path, &Path)>,
        allow_project_read: bool,
    ) -> CollabRoomResult<MemoryEngine> {
        let room_mem = self.room_memory_dir_checked(room_id)?;
        std::fs::create_dir_all(&room_mem)?;
        let mut roots = MemoryRoots::for_room(&room_mem);
        if allow_project_read {
            if let Some((project_private_root, project_workspace)) = optional_project_root {
                roots = roots.with_project(project_private_root, project_workspace);
            }
        }
        let policy = MemoryAccessPolicy::room_isolated(room_id, allow_project_read);
        Ok(MemoryEngine::open_with_policy(roots, policy)?)
    }

    /// Create a brand-new E2EE Collab Room (epoch 1) atomically in one `BEGIN IMMEDIATE` transaction.
    pub fn create_room(&self, input: CreateRoomInput) -> CollabRoomResult<RoomSummaryView> {
        let name = input.name.trim().to_string();
        if name.is_empty() {
            return Err(CollabRoomError::InvalidState(
                "room name must not be empty".to_string(),
            ));
        }
        let room_id = format!("rm_{}_{}", self.device_id(), b64u_encode(&random_bytes::<16>()));
        let lock = self.room_lock(&room_id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let room_key_1 = generate_room_key();
        let routing_seed = random_bytes::<32>();
        let routing_key = derive_room_routing_key(&room_id, &routing_seed)?;

        let short_id: String = room_id.chars().take(11).collect();
        let git_collab = input.git_collab.or_else(|| {
            Some(GitCollabMetadata {
                remote_name: Some("origin".to_string()),
                remote_url_hint: None,
                branch_prefix: format!("collab/{short_id}"),
                default_branch: Some("main".to_string()),
                branches: Vec::new(),
            })
        });

        let now = now_unix_secs();
        let db_path = self.journal_path_checked(&room_id)?;
        let mut journal = RoomJournal::open(db_path)?;

        let owner_name = if input.owner_display_name.trim().is_empty() {
            "Owner".to_string()
        } else {
            input.owner_display_name.trim().to_string()
        };
        let meta = RoomJournalMeta {
            room_id: room_id.clone(),
            name: name.clone(),
            description: input.description.clone(),
            project_slug: input.project_slug.clone(),
            current_epoch: 1,
            routing_key_b64u: b64u_encode(&routing_key),
            routing_generation: 1,
            relay_urls: input.relay_urls.clone(),
            git_collab: git_collab.clone(),
            playbook: None,
            status: RoomLifecycleStatus::Active.as_str().to_string(),
            inviter_device_id: None,
            inviter_x25519: None,
            last_spool_seq: 0,
            relay_generation: None,
            created_at: now,
            updated_at: now,
        };
        let owner = MemberRecord {
            device_id: self.identity.device_id(),
            principal_id: self.identity.device_id(),
            x25519_pub: self.identity.x25519_public_b64u(),
            display_name: owner_name.clone(),
            role: MemberRole::Owner,
            active: true,
            joined_epoch: 1,
            removed_epoch: None,
            mounted_agents: Vec::new(),
        };
        let meta_payload = RoomEventPayload::room_meta(RoomMetaPayload {
            name,
            description: input.description,
            project_slug: input.project_slug,
            git_collab,
            playbook: None,
        })?;
        let owner_payload = RoomEventPayload::member_update(MemberUpdatePayload {
            action: MemberUpdateAction::Joined,
            device_id: owner.device_id.clone(),
            principal_id: Some(owner.principal_id.clone()),
            x25519_pub: Some(owner.x25519_pub.clone()),
            display_name: Some(owner_name),
            role: MemberRole::Owner,
            new_epoch: Some(1),
            mounted_agents: Vec::new(),
        })?;

        journal.with_immediate_tx(|tx| {
            save_meta_conn(tx, &meta)?;
            put_epoch_key_conn(tx, 1, &room_key_1, &self.identity.device_id())?;
            upsert_member_conn(tx, &owner)?;
            self.append_local_event_tx(tx, &room_id, 1, &room_key_1, &meta_payload)?;
            self.append_local_event_tx(tx, &room_id, 1, &room_key_1, &owner_payload)?;
            Ok(())
        })?;

        self.build_summary(&journal)
    }

    /// Generate a signed single-use out-of-band invite token (Owner/Admin only).
    pub fn create_invite(
        &self,
        room_id: &str,
        ttl_secs: u64,
        share_history: bool,
        relay_urls_override: Option<Vec<String>>,
    ) -> CollabRoomResult<CreateInviteOutput> {
        self.create_invite_targeted(room_id, ttl_secs, share_history, relay_urls_override, None)
    }

    /// Generate a signed single-use invite token optionally pre-bound to `target_device_id` (P0-04).
    pub fn create_invite_targeted(
        &self,
        room_id: &str,
        ttl_secs: u64,
        share_history: bool,
        relay_urls_override: Option<Vec<String>>,
        target_device_id: Option<String>,
    ) -> CollabRoomResult<CreateInviteOutput> {
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let journal = self.open_existing_journal(rid.as_str())?;
        let meta = journal
            .load_meta()?
            .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
        let self_member = journal
            .get_member(&self.identity.device_id())?
            .ok_or_else(|| {
                CollabRoomError::PermissionDenied("local device is not a room member".to_string())
            })?;
        if !self_member.active || self_member.role != MemberRole::Owner || meta.status != "active"
            || flint_collab_protocol::relay::room_route_owner(room_id) != Some(self.device_id().as_str()) {
            return Err(CollabRoomError::PermissionDenied(
                "only the active founding owner can create invites".to_string(),
            ));
        }

        let routing_key = b64u_decode_array::<32>(&meta.routing_key_b64u, "routing_key")
            .map_err(flint_collab_protocol::CollabProtocolError::from)?;
        let relay_urls = relay_urls_override
            .filter(|urls| !urls.is_empty())
            .unwrap_or_else(|| meta.relay_urls.clone());
        let expires_at = now_unix_secs() + ttl_secs.clamp(60, 7 * 24 * 3600) as i64;
        let token = CollabInviteToken::create_signed_targeted(
            &self.identity,
            rid.as_str(),
            &meta.name,
            relay_urls,
            &routing_key,
            expires_at,
            target_device_id.clone(),
        )?;
        let invite_uri = token.encode_uri()?;
        journal.save_pending_invite(
            &token.invite_id,
            &token.invite_secret,
            target_device_id.as_deref(),
            expires_at,
            share_history,
        )?;
        Ok(CreateInviteOutput {
            room_id: rid.into(),
            invite_uri,
            token,
            expires_at,
        })
    }

    /// Parse & verify an invite URI, durably persist `pending_join` state (P1-08),
    /// and construct a blind-relay-safe `JoinRequest` (P0-04: zero `invite_secret` on wire).
    pub fn prepare_join_from_invite(
        &self,
        invite_uri: &str,
        display_name: &str,
    ) -> CollabRoomResult<JoinPreparedOutput> {
        let token = CollabInviteToken::decode_uri(invite_uri)?;
        token.verify(now_unix_secs())?;
        if let Some(ref target) = token.target_device_id {
            if target != &self.identity.device_id() {
                return Err(CollabRoomError::InvalidInvite(
                    "invite token is pre-bound to a different device".to_string(),
                ));
            }
        }
        let rid = RoomId::parse(&token.room_id)?;
        // Enforce cryptographic room-owner binding on owner-encoded room IDs (P0-R05).
        if let Some(route_owner) = room_route_owner(rid.as_str()) {
            if route_owner != token.inviter_device_id {
                return Err(CollabRoomError::InvalidInvite(
                    "invite signer does not match founding room owner".to_string(),
                ));
            }
        }
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let routing_key = token.routing_key_bytes()?;
        let room_auth_tag = compute_room_auth_tag(rid.as_str(), &routing_key);

        let now = now_unix_secs();
        let db_path = self.journal_path_checked(rid.as_str())?;
        let mut journal = RoomJournal::open(db_path)?;

        let my_name = if display_name.trim().is_empty() {
            "Member".to_string()
        } else {
            display_name.trim().to_string()
        };
        let join_request =
            JoinRequest::create_signed_from_token(&self.identity, &token, my_name.clone())?;

        journal.with_immediate_tx(|tx| {
            let existing_meta = load_meta_conn(tx)?;
            let inviter_role = if room_route_owner(rid.as_str())
                == Some(token.inviter_device_id.as_str())
            {
                MemberRole::Owner
            } else {
                MemberRole::Admin
            };
            let meta = match existing_meta {
                Some(mut existing) => {
                    let prev_status = RoomLifecycleStatus::parse(&existing.status);
                    // Refuse to pollute an already Active room with a fresh invite (P0-R05).
                    if prev_status == RoomLifecycleStatus::Active {
                        return Err(CollabRoomError::InvalidState(
                            "room is already active; refusing to overwrite trusted room state with invite"
                                .to_string(),
                        ));
                    }
                    // Verify trust root continuity against existing room owner / inviter (P0-R05).
                    if let Some(ref prev_inviter) = existing.inviter_device_id {
                        if prev_inviter != &token.inviter_device_id {
                            return Err(CollabRoomError::InvalidInvite(
                                "invite signer conflicts with existing room trust root".to_string(),
                            ));
                        }
                    }
                    let existing_members = list_members_conn(tx)?;
                    if existing_members
                        .iter()
                        .any(|m| m.role == MemberRole::Owner && m.device_id != token.inviter_device_id)
                    {
                        return Err(CollabRoomError::InvalidInvite(
                            "invite signer conflicts with known room owner".to_string(),
                        ));
                    }
                    existing.relay_urls = token.relay_urls.clone();
                    existing.routing_key_b64u = token.routing_key.clone();
                    existing.status = RoomLifecycleStatus::PendingJoin.as_str().to_string();
                    existing.inviter_device_id = Some(token.inviter_device_id.clone());
                    existing.inviter_x25519 = Some(token.inviter_x25519.clone());
                    existing.updated_at = now;
                    existing
                }
                None => RoomJournalMeta {
                    room_id: token.room_id.clone(),
                    name: if token.room_name.trim().is_empty() {
                        token.room_id.clone()
                    } else {
                        token.room_name.clone()
                    },
                    description: String::new(),
                    project_slug: None,
                    current_epoch: 1,
                    routing_key_b64u: token.routing_key.clone(),
                    routing_generation: 1,
                    relay_urls: token.relay_urls.clone(),
                    git_collab: None,
                    playbook: None,
                    status: RoomLifecycleStatus::PendingJoin.as_str().to_string(),
                    inviter_device_id: Some(token.inviter_device_id.clone()),
                    inviter_x25519: Some(token.inviter_x25519.clone()),
                    last_spool_seq: 0,
                    relay_generation: None,
                    created_at: now,
                    updated_at: now,
                },
            };
            save_meta_conn(tx, &meta)?;

            // Seed inviter ONLY if not already present (never clobber existing history/roles, P0-R05).
            if get_member_conn(tx, &token.inviter_device_id)?.is_none() {
                upsert_member_conn(
                    tx,
                    &MemberRecord {
                        device_id: token.inviter_device_id.clone(),
                        principal_id: token.inviter_device_id.clone(),
                        x25519_pub: token.inviter_x25519.clone(),
                        display_name: "Owner".to_string(),
                        role: inviter_role,
                        active: true,
                        joined_epoch: 1,
                        removed_epoch: None,
                        mounted_agents: Vec::new(),
                    },
                )?;
            }
            if get_member_conn(tx, &self.identity.device_id())?.is_none() {
                upsert_member_conn(
                    tx,
                    &MemberRecord {
                        device_id: self.identity.device_id(),
                        principal_id: self.identity.device_id(),
                        x25519_pub: self.identity.x25519_public_b64u(),
                        display_name: my_name,
                        role: MemberRole::Member,
                        active: true,
                        joined_epoch: 1,
                        removed_epoch: None,
                        mounted_agents: Vec::new(),
                    },
                )?;
            }
            save_pending_join_conn(tx, rid.as_str(), &token.inviter_device_id, &join_request)?;
            Ok(())
        })?;

        let summary = self.build_summary(&journal)?;
        Ok(JoinPreparedOutput {
            summary,
            inviter_device_id: token.inviter_device_id,
            relay_urls: token.relay_urls,
            room_auth_tag,
            join_request,
        })
    }

    /// Inviter-side handling of a `JoinRequest` (P0-04, P1-05, P1-08, §5.3):
    /// - Verifies Ed25519 signature + HMAC-SHA256 `join_proof` against out-of-band `invite_secret`.
    /// - Verifies optional `target_device_id` pre-binding and expiry.
    /// - Executes invite consumption, member registration, optional epoch rotation (when
    ///   `share_history == false` so new joiner genuinely cannot decrypt pre-join epoch!),
    ///   key delivery outbox persistence, and `member.update(Joined)` atomically in ONE transaction.
    /// - Supports idempotent retry from the SAME `joiner_device_id` until `KeyEnvelopeAck` arrives.
    pub fn handle_join_request(
        &self,
        room_id: &str,
        request: &JoinRequest,
    ) -> CollabRoomResult<JoinAcceptedOutput> {
        let rid = RoomId::parse(room_id)?;
        request.verify()?;
        if request.room_id != rid.as_str() {
            return Err(CollabRoomError::InvalidInvite(
                "join request room_id mismatch".to_string(),
            ));
        }
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let mut journal = self.open_existing_journal(rid.as_str())?;
        let now = now_unix_secs();

        journal.with_immediate_tx(|tx| {
            let mut meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            let self_member = get_member_conn(tx, &self.identity.device_id())?.ok_or_else(|| {
                CollabRoomError::PermissionDenied("local device is not a room member".to_string())
            })?;
            if !self_member.active || !self_member.role.can_manage_members() {
                return Err(CollabRoomError::PermissionDenied(
                    "only active owner/admin can approve join requests".to_string(),
                ));
            }

            let Some(invite) = load_pending_invite_conn(tx, &request.invite_id)? else {
                return Err(CollabRoomError::InvalidInvite(
                    "invite_id is unknown".to_string(),
                ));
            };
            if invite.revoked_at.is_some() {
                return Err(CollabRoomError::InvalidInvite(
                    "invite has been revoked".to_string(),
                ));
            }
            if now > invite.expires_at {
                return Err(CollabRoomError::InvalidInvite("invite has expired".to_string()));
            }
            if let Some(ref target) = invite.target_device_id {
                if target != &request.joiner_device_id {
                    return Err(CollabRoomError::InvalidInvite(
                        "joiner does not match pre-bound invite target".to_string(),
                    ));
                }
            }

            // Verify HMAC possession proof against out-of-band invite_secret (P0-04).
            let secret = b64u_decode_array::<32>(&invite.invite_secret_b64u, "invite_secret")
                .map_err(|_| {
                    CollabRoomError::InvalidInvite("stored invite secret is missing/invalid".into())
                })?;
            request
                .verify_with_secret(&self.identity.device_id(), &secret)
                .map_err(|_| {
                    CollabRoomError::InvalidInvite(
                        "invalid join_proof: requester does not possess invite_secret".to_string(),
                    )
                })?;

            // Enforce single-use + immutable-admission retry semantics (P0-R04):
            // A retry may ONLY replay the original approved KeyEnvelope & Joined event if the
            // member is STILL active in that original admission lifecycle (NEVER resurrects a
            // revoked member or appends a duplicate Joined event!).
            match invite.consumed_by.as_deref() {
                None => {}
                Some(prev) if prev == request.joiner_device_id && invite.key_delivered_at.is_none() => {
                    let still_active = get_member_conn(tx, &request.joiner_device_id)?.is_some_and(|m| {
                        m.active
                            && m.removed_epoch.is_none()
                            && invite.admission_epoch.map_or(true, |ep| m.joined_epoch == ep)
                    });
                    if !still_active {
                        return Err(CollabRoomError::InvalidInvite(
                            "invite retry rejected: member is no longer active in this admission"
                                .to_string(),
                        ));
                    }
                    let Some(ke_raw) = invite.admission_key_envelope_json.as_deref() else {
                        return Err(CollabRoomError::InvalidInvite(
                            "invite retry missing immutable admission envelope".to_string(),
                        ));
                    };
                    let Some(ev_raw) = invite.admission_event_json.as_deref() else {
                        return Err(CollabRoomError::InvalidInvite(
                            "invite retry missing immutable admission event".to_string(),
                        ));
                    };
                    let joiner_key_envelope: KeyEnvelope = serde_json::from_str(ke_raw)?;
                    let member_event_envelope: SignedRoomEnvelope = serde_json::from_str(ev_raw)?;
                    return Ok(JoinAcceptedOutput {
                        joiner_key_envelope,
                        extra_key_envelopes: Vec::new(),
                        member_event_envelope,
                    });
                }
                Some(_) => {
                    return Err(CollabRoomError::InvalidInvite(
                        "invite has already been consumed".to_string(),
                    ));
                }
            }

            if !mark_invite_consumed_conn(tx, &invite.invite_id, &request.joiner_device_id, now)? {
                return Err(CollabRoomError::InvalidInvite(
                    "invite already consumed concurrently".to_string(),
                ));
            }

            let mut extra_key_envelopes = Vec::new();
            let (target_epoch, target_key) = if !invite.share_history {
                // Rotate epoch at join boundary so new joiner cannot decrypt pre-join history (§5.3).
                let next_epoch = meta.current_epoch + 1;
                let next_key = generate_room_key();
                put_epoch_key_conn(tx, next_epoch, &next_key, &self.identity.device_id())?;
                meta.current_epoch = next_epoch;
                meta.updated_at = now;
                save_meta_conn(tx, &meta)?;
                (next_epoch, next_key)
            } else {
                let ep = meta.current_epoch;
                let key = get_epoch_key_conn(tx, ep)?.ok_or_else(|| {
                    CollabRoomError::MissingEpochKey {
                        room_id: room_id.to_string(),
                        epoch: ep,
                    }
                })?;
                (ep, key)
            };

            let member = MemberRecord {
                device_id: request.joiner_device_id.clone(),
                principal_id: request.joiner_device_id.clone(),
                x25519_pub: request.joiner_x25519.clone(),
                display_name: request.display_name.clone(),
                role: MemberRole::Member,
                active: true,
                joined_epoch: target_epoch,
                removed_epoch: None,
                mounted_agents: Vec::new(),
            };
            upsert_member_conn(tx, &member)?;

            // Build authoritative signed active-member snapshot AFTER registering joiner (P1-R04).
            let members_snapshot = build_member_snapshot_conn(tx)?;

            if !invite.share_history {
                for existing_member in list_members_conn(tx)? {
                    if !existing_member.active
                        || existing_member.device_id == self.identity.device_id()
                        || existing_member.device_id == request.joiner_device_id
                        || existing_member.x25519_pub.is_empty()
                    {
                        continue;
                    }
                    let wrapped = WrappedRoomKeys {
                        room_id: rid.as_str().to_string(),
                        current_epoch: target_epoch,
                        keys: vec![EpochKeyEntry::from_bytes(target_epoch, &target_key)],
                        routing_key_b64u: None,
                        routing_generation: meta.routing_generation,
                        members_snapshot: members_snapshot.clone(),
                    };
                    let env = seal_key_envelope(
                        &self.identity,
                        &existing_member.device_id,
                        &existing_member.x25519_pub,
                        &wrapped,
                    )?;
                    enqueue_key_delivery_conn(tx, &existing_member.device_id, target_epoch, &env)?;
                    extra_key_envelopes.push(env);
                }
            }

            let keys: Vec<EpochKeyEntry> = if invite.share_history {
                all_epoch_keys_conn(tx)?
                    .into_iter()
                    .map(|(e, k)| EpochKeyEntry::from_bytes(e, &k))
                    .collect()
            } else {
                vec![EpochKeyEntry::from_bytes(target_epoch, &target_key)]
            };

            let wrapped = WrappedRoomKeys {
                room_id: rid.as_str().to_string(),
                current_epoch: target_epoch,
                keys,
                routing_key_b64u: Some(meta.routing_key_b64u.clone()),
                routing_generation: meta.routing_generation,
                members_snapshot,
            };
            let joiner_key_envelope = seal_key_envelope(
                &self.identity,
                &request.joiner_device_id,
                &request.joiner_x25519,
                &wrapped,
            )?;
            enqueue_key_delivery_conn(
                tx,
                &request.joiner_device_id,
                target_epoch,
                &joiner_key_envelope,
            )?;

            let member_event = RoomEventPayload::member_update(MemberUpdatePayload {
                action: MemberUpdateAction::Joined,
                device_id: member.device_id,
                principal_id: Some(member.principal_id),
                x25519_pub: Some(member.x25519_pub),
                display_name: Some(member.display_name),
                role: MemberRole::Member,
                new_epoch: Some(target_epoch),
                mounted_agents: Vec::new(),
            })?;
            let member_event_envelope = self.append_local_event_tx(
                tx,
                rid.as_str(),
                target_epoch,
                &target_key,
                &member_event,
            )?;
            save_invite_admission_conn(
                tx,
                &invite.invite_id,
                target_epoch,
                &joiner_key_envelope,
                &member_event_envelope,
            )?;

            Ok(JoinAcceptedOutput {
                joiner_key_envelope,
                extra_key_envelopes,
                member_event_envelope,
            })
        })
    }

    /// Joiner/member-side processing of an incoming ECDH `KeyEnvelope` (initial join or Rekey) (P0-05).
    ///
    /// Hardened invariants:
    /// - Sender MUST be an active Owner/Admin (or `inviter_device_id` ONLY while status is `PendingJoin`).
    /// - Never flips a `Left` room back to `Active`.
    /// - Refuses silent overwrite of any existing epoch with a different key.
    /// - Advances `current_epoch` strictly monotonically.
    /// - Atomically persists keys, updated routing key, status, and clears `pending_joins`.
    pub fn apply_key_envelope(
        &self,
        room_id: &str,
        key_envelope: &KeyEnvelope,
    ) -> CollabRoomResult<(RoomSummaryView, bool /* routing_key_rotated */)> {
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let mut journal = self.open_existing_journal(rid.as_str())?;
        let routing_rotated = journal.with_immediate_tx(|tx| {
            let mut meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            let status = RoomLifecycleStatus::parse(&meta.status);
            if status == RoomLifecycleStatus::Left {
                return Err(CollabRoomError::InvalidState(
                    "refusing to apply KeyEnvelope to a room the host has left".to_string(),
                ));
            }

            let sender_member = get_member_conn(tx, &key_envelope.sender_device_id)?;
            let sender_is_active_admin = sender_member
                .as_ref()
                .is_some_and(|m| m.active && m.role.can_manage_members());
            let sender_is_pending_inviter = status == RoomLifecycleStatus::PendingJoin
                && meta
                    .inviter_device_id
                    .as_deref()
                    .is_some_and(|inv| inv == key_envelope.sender_device_id);
            let route_owner = room_route_owner(rid.as_str());
            let sender_is_owner = sender_member
                .as_ref()
                .is_some_and(|m| m.active && m.role == MemberRole::Owner)
                || (sender_is_pending_inviter
                    && route_owner == Some(key_envelope.sender_device_id.as_str()));

            if !sender_is_active_admin && !sender_is_pending_inviter {
                return Err(CollabRoomError::PermissionDenied(format!(
                    "key envelope sender '{}' is not authorized for room '{room_id}'",
                    key_envelope.sender_device_id
                )));
            }

            let wrapped = open_key_envelope(&self.identity, key_envelope, None)?;
            if wrapped.room_id != rid.as_str() {
                return Err(CollabRoomError::InvalidState(
                    "key envelope room_id mismatch".to_string(),
                ));
            }
            if wrapped.keys.is_empty() {
                return Err(CollabRoomError::InvalidState(
                    "key envelope contains no epoch keys".to_string(),
                ));
            }

            let prev_epoch = meta.current_epoch;
            let prev_routing_gen = meta.routing_generation;

            for entry in &wrapped.keys {
                let key_bytes = entry.key_bytes()?;
                put_epoch_key_conn(tx, entry.epoch, &key_bytes, &key_envelope.sender_device_id)?;
            }
            if wrapped.current_epoch > meta.current_epoch {
                meta.current_epoch = wrapped.current_epoch;
            }

            // Strictly monotonic routing_key transition (P0-R06):
            // Historical / stale KeyEnvelopes may backfill missing epoch keys ONLY and MUST NEVER
            // roll back `routing_key_b64u` or trigger a reconnect to an obsolete auth tag.
            let mut rotated = false;
            if let Some(new_routing) = wrapped.routing_key_b64u {
                let incoming_gen = wrapped.routing_generation;
                if status == RoomLifecycleStatus::PendingJoin {
                    if new_routing != meta.routing_key_b64u {
                        meta.routing_key_b64u = new_routing;
                        rotated = true;
                    }
                    if incoming_gen > meta.routing_generation {
                        meta.routing_generation = incoming_gen;
                    }
                } else if incoming_gen > 0 {
                    if incoming_gen > prev_routing_gen {
                        meta.routing_generation = incoming_gen;
                        if new_routing != meta.routing_key_b64u {
                            meta.routing_key_b64u = new_routing;
                            rotated = true;
                        }
                    } else if incoming_gen == prev_routing_gen
                        && new_routing != meta.routing_key_b64u
                    {
                        return Err(CollabRoomError::InvalidState(format!(
                            "conflicting routing key at routing_generation {incoming_gen}"
                        )));
                    }
                    // incoming_gen < prev_routing_gen => stale envelope, ignore routing_key!
                } else if wrapped.current_epoch > prev_epoch {
                    // Legacy peer compatibility (routing_generation == 0): accept only on strictly newer epoch.
                    if new_routing != meta.routing_key_b64u {
                        meta.routing_key_b64u = new_routing;
                        meta.routing_generation = meta.routing_generation.saturating_add(1);
                        rotated = true;
                    }
                } else if wrapped.current_epoch == prev_epoch
                    && new_routing != meta.routing_key_b64u
                {
                    return Err(CollabRoomError::InvalidState(format!(
                        "conflicting routing key at epoch {prev_epoch}"
                    )));
                }
            }

            // Hydrate signed active member snapshot on initial join or current/newer epoch sync (P1-R04, BL-P0-3).
            if !wrapped.members_snapshot.is_empty()
                && (status == RoomLifecycleStatus::PendingJoin || wrapped.current_epoch >= prev_epoch)
            {
                let local_id = self.identity.device_id();
                let local_grants = list_local_agent_grants_conn(tx)?;
                for snap in &wrapped.members_snapshot {
                    let existing = get_member_conn(tx, &snap.device_id)?;
                    // Never allow anyone (even via snapshot) to demote the cryptographic route_owner.
                    let is_route_owner = route_owner == Some(snap.device_id.as_str());
                    if is_route_owner && snap.role != MemberRole::Owner {
                        return Err(CollabRoomError::PermissionDenied(
                            "members_snapshot cannot assign non-Owner role to room route_owner"
                                .to_string(),
                        ));
                    }
                    // Role permission matrix equivalent to `apply_authorized_member_update_tx` (BL-P0-3):
                    // Non-Owner senders (Admins) MUST NOT mutate any existing Owner, assign Owner/Admin
                    // roles, or alter the route_owner's identity/role.
                    if !sender_is_owner {
                        let existing_is_owner = existing
                            .as_ref()
                            .is_some_and(|m| m.role == MemberRole::Owner);
                        if existing_is_owner || is_route_owner {
                            if let Some(ref prev) = existing {
                                if snap.role != MemberRole::Owner
                                    || snap.x25519_pub != prev.x25519_pub
                                    || snap.principal_id != prev.principal_id
                                {
                                    return Err(CollabRoomError::PermissionDenied(
                                        "non-owner KeyEnvelope snapshot cannot tamper with Owner record"
                                            .to_string(),
                                    ));
                                }
                                // Legitimate unchanged Owner entry echoed by Admin -> leave local Owner untouched.
                                continue;
                            }
                            if snap.role != MemberRole::Owner {
                                return Err(CollabRoomError::PermissionDenied(
                                    "non-owner KeyEnvelope snapshot cannot alter route_owner role"
                                        .to_string(),
                                ));
                            }
                        } else if snap.role == MemberRole::Owner {
                            return Err(CollabRoomError::PermissionDenied(
                                "non-owner KeyEnvelope snapshot cannot grant Owner role".to_string(),
                            ));
                        } else if snap.role == MemberRole::Admin {
                            let unchanged_existing_admin = existing.as_ref().is_some_and(|prev| {
                                prev.role == MemberRole::Admin
                                    && snap.x25519_pub == prev.x25519_pub
                                    && snap.principal_id == prev.principal_id
                            });
                            if !unchanged_existing_admin {
                                return Err(CollabRoomError::PermissionDenied(
                                    "non-owner KeyEnvelope snapshot cannot grant or alter Admin role"
                                        .to_string(),
                                ));
                            }
                        }
                    }

                    if let Some(ref prev) = existing {
                        // Never resurrect a member removed at or after this snapshot's epoch (BL-P0-3).
                        if !prev.active
                            && prev
                                .removed_epoch
                                .is_some_and(|rem| rem >= wrapped.current_epoch)
                        {
                            continue;
                        }
                    }
                    let mounted_agents = if snap.device_id == local_id {
                        local_grants.clone()
                    } else {
                        snap.mounted_agents.clone()
                    };
                    upsert_member_conn(
                        tx,
                        &MemberRecord {
                            device_id: snap.device_id.clone(),
                            principal_id: snap.principal_id.clone(),
                            x25519_pub: snap.x25519_pub.clone(),
                            display_name: snap.display_name.clone(),
                            role: snap.role,
                            active: true,
                            joined_epoch: snap.joined_epoch,
                            removed_epoch: None,
                            mounted_agents,
                        },
                    )?;
                }
            }

            if status == RoomLifecycleStatus::PendingJoin {
                meta.status = RoomLifecycleStatus::Active.as_str().to_string();
                clear_pending_join_conn(tx, rid.as_str())?;
            }
            meta.updated_at = now_unix_secs();
            save_meta_conn(tx, &meta)?;
            Ok(rotated)
        })?;

        Ok((self.build_summary(&journal)?, routing_rotated))
    }

    /// Remove a member and atomically rotate BOTH the Epoch Group Key (`epoch -> epoch + 1`)
    /// AND the Relay `routing_key` (P0-05, P1-05, P1-08, P1-12).
    ///
    /// All generated `KeyEnvelope`s are persisted into `pending_key_deliveries` inside the same
    /// transaction so offline legitimate members reliably receive the new epoch & routing key
    /// whenever they reconnect.
    pub fn remove_member_and_rekey(
        &self,
        room_id: &str,
        target_device_id: &str,
    ) -> CollabRoomResult<RekeyOutput> {
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let mut journal = self.open_existing_journal(rid.as_str())?;
        journal.with_immediate_tx(|tx| {
            let mut meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            if RoomLifecycleStatus::parse(&meta.status) != RoomLifecycleStatus::Active {
                return Err(CollabRoomError::InvalidState(
                    "cannot remove member from a non-active room".to_string(),
                ));
            }
            let self_member = get_member_conn(tx, &self.identity.device_id())?.ok_or_else(|| {
                CollabRoomError::PermissionDenied("local device is not a room member".to_string())
            })?;
            if !self_member.active || !self_member.role.can_manage_members() {
                return Err(CollabRoomError::PermissionDenied(
                    "only room owner or admin can remove members and rekey".to_string(),
                ));
            }
            if target_device_id == self.identity.device_id() {
                return Err(CollabRoomError::InvalidState(
                    "owner cannot remove self via remove_member_and_rekey; use leave_room"
                        .to_string(),
                ));
            }

            let mut target = get_member_conn(tx, target_device_id)?.ok_or_else(|| {
                CollabRoomError::InvalidState(format!("member '{target_device_id}' not found"))
            })?;
            if target.role == MemberRole::Owner && self_member.role != MemberRole::Owner {
                return Err(CollabRoomError::PermissionDenied(
                    "admin cannot remove room owner".to_string(),
                ));
            }

            let now = now_unix_secs();
            let old_routing_key = b64u_decode_array::<32>(&meta.routing_key_b64u, "routing_key")
                .map_err(flint_collab_protocol::CollabProtocolError::from)?;
            let old_auth_tag = compute_room_auth_tag(rid.as_str(), &old_routing_key);

            let new_epoch = meta.current_epoch + 1;
            let new_routing_gen = meta.routing_generation.saturating_add(1);
            let new_key = generate_room_key();
            let new_routing_seed = random_bytes::<32>();
            let new_routing_key = derive_room_routing_key(rid.as_str(), &new_routing_seed)?;
            let new_routing_b64u = b64u_encode(&new_routing_key);
            let new_auth_tag = compute_room_auth_tag(rid.as_str(), &new_routing_key);

            put_epoch_key_conn(tx, new_epoch, &new_key, &self.identity.device_id())?;

            target.active = false;
            target.removed_epoch = Some(new_epoch);
            target.mounted_agents.clear();
            upsert_member_conn(tx, &target)?;

            // Atomically revoke pending invites, un-ACKed key deliveries, and queued/running mentions (P0-R04, P0-R07).
            revoke_member_state_conn(tx, target_device_id, now)?;

            meta.current_epoch = new_epoch;
            meta.routing_key_b64u = new_routing_b64u.clone();
            meta.routing_generation = new_routing_gen;
            meta.updated_at = now;
            save_meta_conn(tx, &meta)?;

            let members_snapshot = build_member_snapshot_conn(tx)?;
            let mut key_envelopes = Vec::new();
            for member in list_members_conn(tx)? {
                if !member.active || member.device_id == self.identity.device_id() {
                    continue;
                }
                if member.x25519_pub.is_empty() {
                    continue;
                }
                let wrapped = WrappedRoomKeys {
                    room_id: rid.as_str().to_string(),
                    current_epoch: new_epoch,
                    keys: vec![EpochKeyEntry::from_bytes(new_epoch, &new_key)],
                    routing_key_b64u: Some(new_routing_b64u.clone()),
                    routing_generation: new_routing_gen,
                    members_snapshot: members_snapshot.clone(),
                };
                let env = seal_key_envelope(
                    &self.identity,
                    &member.device_id,
                    &member.x25519_pub,
                    &wrapped,
                )?;
                enqueue_key_delivery_conn(tx, &member.device_id, new_epoch, &env)?;
                key_envelopes.push(env);
            }

            let payload = RoomEventPayload::member_update(MemberUpdatePayload {
                action: MemberUpdateAction::Removed,
                device_id: target.device_id.clone(),
                principal_id: Some(target.principal_id),
                x25519_pub: None,
                display_name: Some(target.display_name),
                role: target.role,
                new_epoch: Some(new_epoch),
                mounted_agents: Vec::new(),
            })?;
            let event_envelope =
                self.append_local_event_tx(tx, rid.as_str(), new_epoch, &new_key, &payload)?;
            record_pending_rotation_conn(
                tx,
                &old_auth_tag,
                &new_auth_tag,
                new_routing_gen,
                &[target.device_id],
                &event_envelope,
            )?;
            enqueue_pending_broadcast_conn(tx, &event_envelope)?;

            Ok(RekeyOutput {
                event_envelope,
                key_envelopes,
                old_auth_tag,
                new_auth_tag,
                rotation_seq: new_routing_gen,
            })
        })
    }

    /// Wrap any epoch keys missing for an active member requesting key sync (P1-08, P1-R03, P1-R04).
    pub fn wrap_missing_keys_for_member(
        &self,
        room_id: &str,
        requester_device_id: &str,
        peer_current_epoch: u64,
    ) -> CollabRoomResult<Option<KeyEnvelope>> {
        self.wrap_missing_keys_for_member_set(room_id, requester_device_id, peer_current_epoch, &[])
    }

    /// Wrap ALL epoch keys `>= requester.joined_epoch` that the peer does not yet own (including
    /// missing middle epochs) along with the current signed active member snapshot (P1-R03, P1-R04).
    pub fn wrap_missing_keys_for_member_set(
        &self,
        room_id: &str,
        requester_device_id: &str,
        peer_current_epoch: u64,
        peer_have_epochs: &[u64],
    ) -> CollabRoomResult<Option<KeyEnvelope>> {
        let rid = RoomId::parse(room_id)?;
        let journal = self.open_existing_journal(rid.as_str())?;
        let meta = journal
            .load_meta()?
            .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
        if RoomLifecycleStatus::parse(&meta.status) != RoomLifecycleStatus::Active {
            return Ok(None);
        }
        let self_member = journal
            .get_member(&self.identity.device_id())?
            .ok_or_else(|| {
                CollabRoomError::PermissionDenied("local device is not a member".to_string())
            })?;
        if !self_member.active || !self_member.role.can_manage_members() {
            return Ok(None);
        }
        let Some(requester) = journal.get_member(requester_device_id)? else {
            return Ok(None);
        };
        if !requester.active || requester.x25519_pub.is_empty() {
            return Ok(None);
        }
        let keys: Vec<EpochKeyEntry> = journal
            .all_epoch_keys()?
            .into_iter()
            .filter(|(ep, _)| {
                if *ep < requester.joined_epoch {
                    return false;
                }
                if !peer_have_epochs.is_empty() {
                    !peer_have_epochs.contains(ep)
                } else {
                    *ep > peer_current_epoch
                }
            })
            .map(|(ep, k)| EpochKeyEntry::from_bytes(ep, &k))
            .collect();
        if keys.is_empty() && meta.current_epoch <= peer_current_epoch {
            return Ok(None);
        }
        let members_snapshot = build_member_snapshot_conn(&journal.conn)?;
        let wrapped = WrappedRoomKeys {
            room_id: rid.as_str().to_string(),
            current_epoch: meta.current_epoch,
            keys,
            routing_key_b64u: Some(meta.routing_key_b64u),
            routing_generation: meta.routing_generation,
            members_snapshot,
        };
        let env = seal_key_envelope(
            &self.identity,
            &requester.device_id,
            &requester.x25519_pub,
            &wrapped,
        )?;
        Ok(Some(env))
    }

    pub fn list_owned_epochs(&self, room_id: &str) -> CollabRoomResult<Vec<u64>> {
        let journal = self.open_existing_journal(room_id)?;
        Ok(journal.all_epoch_keys()?.into_iter().map(|(e, _)| e).collect())
    }

    /// Mount or update a local L1 assistant into the authoritative `local_agent_grants` table
    /// and emit a signed `member.update` for peer visibility (P0-03).
    pub fn mount_agent(&self, room_id:&str, agent:MountedAgentInfo) -> CollabRoomResult<(RoomSummaryView,SignedRoomEnvelope)> {
        self.mount_agent_in_workspace(room_id,agent,None)
    }

    pub fn mount_agent_in_workspace(&self, room_id:&str, agent:MountedAgentInfo, root:Option<PathBuf>) -> CollabRoomResult<(RoomSummaryView,SignedRoomEnvelope)> {
        let root = root.map(|p| self.validate_project_root(&p)).transpose()?;
        self.change_grant(room_id,Some(root),false,move |_| Ok(agent))
    }

    /// Phase 2 extended mount: additionally accepts `L2 SandboxWrite` tiers and ACP/extended
    /// fields (`acp_client_id`, `capabilities`, `self_owned_trusted`). Existing `mount_agent`
    /// stays Phase-1-strict for backward compatibility.
    pub fn mount_agent_extended(&self, room_id:&str, agent:MountedAgentInfo) -> CollabRoomResult<(RoomSummaryView,SignedRoomEnvelope)> {
        self.change_grant(room_id,None,true,move |_| Ok(agent))
    }

    /// Phase 2: update extended configuration of an existing locally mounted agent
    /// (display name, role tags/preset, ACP client id, capabilities, self-owned trust flag).
    /// Tiers are intentionally untouched here — use `update_agent_tier`.
    pub fn update_agent_config(
        &self,
        room_id: &str,
        room_agent_id: &str,
        input: UpdateAgentConfigInput,
    ) -> CollabRoomResult<(RoomSummaryView, SignedRoomEnvelope)> {
        self.change_grant(room_id, None, true, |tx| {
            let mut agent = crate::journal::get_local_agent_grant_conn(tx, room_agent_id)?
                .ok_or_else(|| CollabRoomError::InvalidState("local grant not found".into()))?;
            if let Some(name) = input.display_name {
                let trimmed = name.trim();
                if trimmed.is_empty() || trimmed.len() > 96 {
                    return Err(CollabRoomError::InvalidState(
                        "display_name must be 1..=96 characters".into(),
                    ));
                }
                agent.display_name = trimmed.to_string();
            }
            if let Some(tags) = input.role_tags {
                agent.role_tags = tags;
            }
            if let Some(preset) = input.role_preset {
                agent.role_preset = preset;
            }
            if let Some(acp) = input.acp_client_id {
                agent.acp_client_id = acp;
            }
            if let Some(caps) = input.capabilities {
                agent.capabilities = caps;
            }
            if let Some(trusted) = input.self_owned_trusted {
                agent.self_owned_trusted = trusted;
            }
            if let Some(allow) = input.allow_project_memory_read {
                agent.allow_project_memory_read = allow;
            }
            Ok(agent)
        })
    }

    fn change_grant(&self, room_id:&str, binding:Option<Option<PathBuf>>, allow_sandbox_write_tiers:bool, edit:impl FnOnce(&rusqlite::Connection)->CollabRoomResult<MountedAgentInfo>) -> CollabRoomResult<(RoomSummaryView,SignedRoomEnvelope)> {
        let rid=RoomId::parse(room_id)?;
        let lock=self.room_lock(room_id);
        let _guard=lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal=self.open_existing_journal(room_id)?;
        let env=journal.with_immediate_tx(|tx| {
            let meta=load_meta_conn(tx)?.ok_or_else(|| CollabRoomError::RoomNotFound(room_id.into()))?;
            let mut member = get_member_conn(tx,&self.device_id())?.filter(|m| m.active && meta.status=="active")
                .ok_or_else(||CollabRoomError::PermissionDenied("inactive membership".into()))?;
            let mut agent=edit(tx)?;
            if agent.assistant_id.trim().is_empty() || (!allow_sandbox_write_tiers && [agent.access_tier,agent.offline_access_tier].iter().any(|t| t.allows_sandbox_write())) {
                return Err(CollabRoomError::PermissionDenied("invalid Phase 1 grant".into()));
            }
            if agent.capabilities.len() > 32 || agent.capabilities.iter().any(|c| c.len() > 48 || c.trim() != c || c.trim().is_empty()) {
                return Err(CollabRoomError::InvalidState(
                    "capabilities must contain at most 32 trimmed entries of at most 48 characters".into(),
                ));
            }
            if let Some(ref acp) = agent.acp_client_id {
                if !MountedAgentInfo::validate_endpoint_slug(acp) {
                    return Err(CollabRoomError::InvalidState(
                        "invalid acp_client_id: must be a short opaque slug (never a URL, path, or secret)".into(),
                    ));
                }
            }
            // Validate optional role_preset and endpoint_slug so URLs, secrets, or paths NEVER enter E2EE events.
            if let Some(ref raw_preset) = agent.role_preset {
                let normalized = MountedAgentInfo::normalize_role_preset(raw_preset).ok_or_else(|| {
                    CollabRoomError::InvalidState(format!(
                        "invalid role_preset '{raw_preset}': expected builder, reviewer, or general"
                    ))
                })?;
                agent.role_preset = Some(normalized.to_string());
            }
            if let Some(ref raw_slug) = agent.endpoint_slug {
                let slug = raw_slug.trim().to_ascii_lowercase();
                if !MountedAgentInfo::validate_endpoint_slug(&slug) {
                    return Err(CollabRoomError::InvalidState(
                        "invalid endpoint_slug: must be a short alphanumeric slug (never a URL, path, or secret)"
                            .to_string(),
                    ));
                }
                agent.endpoint_slug = Some(slug);
            }
            if agent.is_dot_webhook() {
                agent.engine_type = flint_collab_protocol::ENGINE_TYPE_DOT_WEBHOOK.to_string();
                if agent.endpoint_slug.is_none() {
                    let fallback = agent.assistant_id.trim().to_ascii_lowercase();
                    if MountedAgentInfo::validate_endpoint_slug(&fallback) {
                        agent.endpoint_slug = Some(fallback);
                    } else {
                        return Err(CollabRoomError::InvalidState(
                            "dot_webhook agent requires a valid endpoint_slug".to_string(),
                        ));
                    }
                }
            }
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;

            let my_id = self.identity.device_id();
            agent.principal_id = my_id.clone();
            if agent.room_agent_id.trim().is_empty() {
                let short: String = my_id.chars().take(8).collect();
                agent.room_agent_id = format!("{short}:{}", agent.assistant_id);
            }

            // Authoritative local grant table (never writable by remote events!).
            upsert_local_agent_grant_conn(tx, &agent)?;
            let all_local_grants = list_local_agent_grants_conn(tx)?;

            crate::jobs::replace_binding(tx,&agent.room_agent_id,binding)?;
            member.mounted_agents = all_local_grants.clone();
            upsert_member_conn(tx, &member)?;

            let payload = RoomEventPayload::member_update(MemberUpdatePayload {
                action: MemberUpdateAction::Updated,
                device_id: member.device_id,
                principal_id: Some(member.principal_id),
                x25519_pub: Some(member.x25519_pub),
                display_name: Some(member.display_name),
                role: member.role,
                new_epoch: None,
                mounted_agents: all_local_grants,
            })?;
            let env = self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            Ok(env)
        })?;

        Ok((self.build_summary(&journal)?, env))
    }

    /// Update the access tier (`online` / `offline`) of a locally mounted agent in `local_agent_grants`.
    pub fn update_agent_tier(
        &self,
        room_id: &str,
        room_agent_id: &str,
        access_tier: RoomAccessTier,
        offline_access_tier: Option<RoomAccessTier>,
        allow_project_memory_read: Option<bool>,
    ) -> CollabRoomResult<(RoomSummaryView, SignedRoomEnvelope)> {
        self.change_grant(room_id,None,false,|tx| {
            let mut agent=crate::journal::get_local_agent_grant_conn(tx,room_agent_id)?
                .ok_or_else(||CollabRoomError::InvalidState("local grant not found".into()))?;
            agent.access_tier=access_tier;
            if let Some(off)=offline_access_tier { agent.offline_access_tier=off; }
            if let Some(allow)=allow_project_memory_read {agent.allow_project_memory_read=allow;}
            Ok(agent)
        })
    }

    /// Unmount a locally mounted agent, revoke its pending mentions, and broadcast `member.update`.
    pub fn unmount_agent(
        &self,
        room_id: &str,
        room_agent_id: &str,
    ) -> CollabRoomResult<(RoomSummaryView, SignedRoomEnvelope)> {
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        let env = journal.with_immediate_tx(|tx| {
            let meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.into()))?;
            let mut member = get_member_conn(tx, &self.device_id())?
                .filter(|m| m.active && meta.status == "active")
                .ok_or_else(|| CollabRoomError::PermissionDenied("inactive membership".into()))?;
            let removed = crate::journal::delete_local_agent_grant_conn(tx, room_agent_id)?;
            if !removed {
                return Err(CollabRoomError::InvalidState(format!(
                    "mounted agent '{room_agent_id}' not found"
                )));
            }
            let remaining = list_local_agent_grants_conn(tx)?;
            member.mounted_agents = remaining.clone();
            upsert_member_conn(tx, &member)?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = RoomEventPayload::member_update(MemberUpdatePayload {
                action: MemberUpdateAction::Updated,
                device_id: member.device_id,
                principal_id: Some(member.principal_id),
                x25519_pub: Some(member.x25519_pub),
                display_name: Some(member.display_name),
                role: member.role,
                new_epoch: None,
                mounted_agents: remaining,
            })?;
            let env = self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            Ok(env)
        })?;
        Ok((self.build_summary(&journal)?, env))
    }

    /// Update room name / description and broadcast `room.meta`.
    pub fn rename_room(
        &self,
        room_id: &str,
        name: String,
        description: Option<String>,
    ) -> CollabRoomResult<(RoomSummaryView, SignedRoomEnvelope)> {
        let trimmed = name.trim();
        if trimmed.is_empty() || trimmed.len() > 120 {
            return Err(CollabRoomError::InvalidState(
                "room name must be 1..=120 characters".into(),
            ));
        }
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        let env = journal.with_immediate_tx(|tx| {
            let mut meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.into()))?;
            let member = get_member_conn(tx, &self.device_id())?
                .filter(|m| m.active && meta.status == "active")
                .ok_or_else(|| CollabRoomError::PermissionDenied("inactive membership".into()))?;
            if !member.role.can_manage_members() {
                return Err(CollabRoomError::PermissionDenied(
                    "only room owner or admin can rename the room".into(),
                ));
            }
            meta.name = trimmed.to_string();
            if let Some(desc) = description {
                meta.description = desc.trim().to_string();
            }
            meta.updated_at = now_unix_secs();
            save_meta_conn(tx, &meta)?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = RoomEventPayload::room_meta(RoomMetaPayload {
                name: meta.name.clone(),
                description: meta.description.clone(),
                project_slug: meta.project_slug.clone(),
                git_collab: meta.git_collab.clone(),
                playbook: meta.playbook.clone(),
            })?;
            let env = self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            Ok(env)
        })?;
        Ok((self.build_summary(&journal)?, env))
    }

    /// Persist a relay URL into room metadata so reconnects and invites keep it.
    pub fn persist_relay_url(&self, room_id: &str, relay_url: &str) -> CollabRoomResult<()> {
        let trimmed = relay_url.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        journal.with_immediate_tx(|tx| {
            let Some(mut meta) = load_meta_conn(tx)? else {
                return Ok(());
            };
            meta.relay_urls.retain(|u| u != trimmed);
            meta.relay_urls.insert(0, trimmed.to_string());
            meta.updated_at = now_unix_secs();
            save_meta_conn(tx, &meta)?;
            Ok(())
        })
    }

    /// Permanently delete local room journal & room memory directory.
    pub fn delete_room(&self, room_id: &str) -> CollabRoomResult<()> {
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let dir = self.room_dir_checked(rid.as_str())?;
        if dir.exists() {
            std::fs::remove_dir_all(&dir)?;
        }
        Ok(())
    }

    pub(crate) fn validate_project_root(&self, path:&Path)->CollabRoomResult<PathBuf> {
        let root=path.canonicalize()?;
        let private=self.collab_root.canonicalize()?;
        if !path.is_absolute() || !root.is_dir() || root.parent().is_none() || root.starts_with(&private) || private.starts_with(&root) || root.to_str().is_none() {
            return Err(CollabRoomError::InvalidPath("unsafe project root".into()));
        }
        Ok(root)
    }

    /// Encrypt, sign, and atomically persist a `chat.message` event in ONE `BEGIN IMMEDIATE` tx (P1-04).
    pub fn post_chat_message(
        &self,
        room_id: &str,
        input: PostMessageInput,
    ) -> CollabRoomResult<(TimelineItem, SignedRoomEnvelope)> {
        let (item, env, _) = self.post_chat_message_with_mentions(room_id, input, false)?;
        Ok((item, env))
    }

    /// Post a chat message, enforce hard size limits (P1-R07), persist durable broadcast queue,
    /// and enqueue any local `@mention` jobs for the host's own mounted agents (P1-R06).
    pub fn post_chat_message_with_mentions(
        &self,
        room_id: &str,
        input: PostMessageInput,
        is_owner_online: bool,
    ) -> CollabRoomResult<(TimelineItem, SignedRoomEnvelope, Vec<TriggeredMention>)> {
        let rid = RoomId::parse(room_id)?;
        if input.body_markdown.trim().is_empty() {
            return Err(CollabRoomError::InvalidState(
                "message body must not be empty".to_string(),
            ));
        }
        if input.body_markdown.len() > MAX_CHAT_BODY_BYTES {
            return Err(CollabRoomError::InvalidState(format!(
                "message body exceeds maximum size of {} bytes",
                MAX_CHAT_BODY_BYTES
            )));
        }
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let mut journal = self.open_existing_journal(rid.as_str())?;
        journal.with_immediate_tx(|tx| {
            let meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            if RoomLifecycleStatus::parse(&meta.status) != RoomLifecycleStatus::Active {
                return Err(CollabRoomError::InvalidState(
                    "cannot post chat message to a room that is not active".to_string(),
                ));
            }
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;

            let sender_display_name = input.sender_display_name.or_else(|| {
                get_member_conn(tx, &self.identity.device_id())
                    .ok()
                    .flatten()
                    .map(|m| m.display_name)
            });

            let chat_payload = ChatMessagePayload {
                thread_id: input.thread_id,
                body_markdown: input.body_markdown,
                mentions: input.mentions,
                reply_to_event_id: input.reply_to_event_id,
                sender_role: input.sender_role,
                sender_agent_id: input.sender_agent_id,
                sender_display_name,
            };
            let payload = RoomEventPayload::chat_message(chat_payload.clone())?;
            let env = self.append_local_event_tx(
                tx,
                rid.as_str(),
                meta.current_epoch,
                &epoch_key,
                &payload,
            )?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            let is_human = chat_payload.sender_role == SenderRole::Human;
            let thread_key_for_hops = chat_payload
                .thread_id
                .clone()
                .unwrap_or_else(|| "main".to_string());
            // Unified mention enqueue for local human / dot-relay messages targeting locally mounted agents (P1-R06).
            let triggered = crate::jobs::enqueue(
                tx,
                &self.identity.device_id(),
                &env,
                chat_payload,
                is_owner_online,
            )?;
            // Phase 2 human preemption: any live human chat.message pauses a running Autopilot.
            if is_human {
                let _ = apply_autopilot_event_conn(tx, &AutopilotEvent::HumanChatMessage, "")?;
            }
            let item = TimelineItem {
                event_id: env.event_id.clone(),
                room_id: env.room_id.clone(),
                epoch: env.epoch,
                sender_device_id: env.sender_device_id.clone(),
                sender_seq: env.sender_seq,
                hlc: env.hlc.clone(),
                kind: payload.kind.clone(),
                thread_id: payload
                    .data
                    .get("threadId")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                schema_version: payload.schema_version,
                payload,
                degraded: false,
                received_at: now_unix_secs(),
            };
            Ok((item, env, triggered, is_human, thread_key_for_hops))
        })
        .map(|(item, env, triggered, is_human, thread_key_for_hops)| {
            if is_human {
                self.reset_dot_thread_hops_best_effort(
                    rid.as_str(),
                    &thread_key_for_hops,
                    Some(&item.event_id),
                );
            }
            (item, env, triggered)
        })
    }

    /// Post an encrypted E2EE `chat.message` strictly as a locally mounted `MountedAgent`
    /// (used by Dot Webhook MCP tools `collab_post_reply` / `collab_yield_human`).
    #[allow(clippy::too_many_arguments)]
    pub fn post_agent_message_with_mentions(
        &self,
        room_id: &str,
        room_agent_id: &str,
        thread_id: Option<String>,
        body_markdown: String,
        mentions: Vec<MentionTarget>,
        reply_to_event_id: Option<String>,
        is_owner_online: bool,
    ) -> CollabRoomResult<(TimelineItem, SignedRoomEnvelope, Vec<TriggeredMention>)> {
        let journal = self.open_existing_journal(room_id)?;
        let Some(grant) = journal.get_local_agent_grant(room_agent_id)? else {
            return Err(CollabRoomError::PermissionDenied(format!(
                "mounted agent '{room_agent_id}' is not locally authorized in room '{room_id}'"
            )));
        };
        if grant.principal_id != self.device_id() {
            return Err(CollabRoomError::PermissionDenied(
                "cannot post as an agent owned by another principal".to_string(),
            ));
        }
        drop(journal);

        self.post_chat_message_with_mentions(
            room_id,
            PostMessageInput {
                thread_id,
                body_markdown,
                mentions,
                reply_to_event_id,
                sender_role: SenderRole::Agent,
                sender_agent_id: Some(grant.room_agent_id),
                sender_display_name: Some(grant.display_name),
            },
            is_owner_online,
        )
    }

    // -----------------------------------------------------------------------
    // Phase 2: item board / artifacts / handoffs / Autopilot public API
    // -----------------------------------------------------------------------

    /// Phase 2 atomic projection of one live-epoch room event into SQLite
    /// (`room_items` / `room_artifacts` / `room_handoffs` / `room_autopilot_runs` +
    /// durable local handoff jobs). Must be called inside the SAME `BEGIN IMMEDIATE` tx
    /// that persisted the event. Returns enqueued local handoff execution jobs.
    fn project_phase2_event_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        room_id: &str,
        epoch: u64,
        event_id: &str,
        sender_device_id: &str,
        payload: &RoomEventPayload,
        is_owner_online: bool,
    ) -> CollabRoomResult<Vec<HandoffJobRecord>> {
        let mut jobs = Vec::new();
        if let Some(op) = payload.as_item_op() {
            project_item_op_conn(tx, event_id, sender_device_id, &op)?;
            apply_autopilot_event_conn(tx, &AutopilotEvent::ItemProgress, "")?;
        } else if let Some(art) = payload.as_artifact_ref() {
            project_artifact_ref_conn(tx, event_id, sender_device_id, &art)?;
            apply_autopilot_event_conn(tx, &AutopilotEvent::ArtifactProgress, "")?;
        } else if let Some(d) = payload.as_handoff_dispatch() {
            project_handoff_dispatch_conn(tx, event_id, sender_device_id, &d)?;
            let transition = apply_autopilot_event_conn(
                tx,
                &AutopilotEvent::HandoffDispatch {
                    autopilot_run_id: d.autopilot_run_id.clone(),
                    hop_index: d.hop_index,
                    manual: d.is_manual,
                },
                &d.autopilot_run_id,
            )?;
            if !transition.hop_accepted {
                // Circuit breaker fired: mark the handoff rejected with the deterministic reason.
                let _ = tx.execute(
                    "UPDATE room_handoffs SET status = 'rejected', ack_note = ?1, updated_at = ?2
                     WHERE handoff_id = ?3",
                    rusqlite::params![
                        transition
                            .breaker_reason
                            .clone()
                            .unwrap_or_else(|| "circuit_breaker".to_string()),
                        now_unix_secs(),
                        d.handoff_id
                    ],
                )?;
                return Ok(jobs);
            }
            // Enqueue a durable execution job when the dispatch targets a locally mounted agent.
            if let Some(agent) = list_local_agent_grants_conn(tx)?.into_iter().find(|a| {
                a.room_agent_id == d.target_agent_id && a.principal_id == self.device_id()
            }) {
                let tier = PolicyGuard::effective_tier(
                    agent.access_tier,
                    agent.offline_access_tier,
                    is_owner_online,
                );
                let sender_active = get_member_conn(tx, sender_device_id)?.is_some_and(|m| m.active);
                let sender_display = get_member_conn(tx, sender_device_id)?
                    .map(|m| m.display_name)
                    .unwrap_or_else(|| sender_device_id.to_string());
                let (grant_version, _) = crate::jobs::binding(tx, &agent.room_agent_id)?;
                if tier.allows_agent_trigger() && sender_active && grant_version > 0 {
                    let trigger = HandoffJobTrigger {
                        room_id: room_id.to_string(),
                        event_id: event_id.to_string(),
                        sender_device_id: sender_device_id.to_string(),
                        sender_display_name: sender_display,
                        thread_id: None,
                        handoff: d.clone(),
                        agent: agent.clone(),
                        effective_tier: tier,
                        epoch,
                        grant_version,
                    };
                    let json = serde_json::to_string(&trigger)?;
                    if enqueue_handoff_job_conn(tx, &d.handoff_id, event_id, &agent.room_agent_id, &json)? {
                        jobs.push(HandoffJobRecord {
                            handoff_id: d.handoff_id.clone(),
                            event_id: event_id.to_string(),
                            room_agent_id: agent.room_agent_id.clone(),
                            payload_json: json,
                        });
                    }
                }
            }
        } else if let Some(ack) = payload.as_handoff_ack() {
            project_handoff_ack_conn(tx, &ack)?;
            if ack.status == flint_collab_protocol::HandoffAckStatus::Completed {
                apply_autopilot_event_conn(tx, &AutopilotEvent::HandoffAckCompleted, "")?;
            }
        } else if let Some(ctl) = payload.as_autopilot_control() {
            // Sender-role attribution for the three breakers: a sender that is one of THIS host's
            // mounted agents counts as `Agent`; anyone else (local owner or remote peer) is
            // conservatively treated as `Human` so human preemption can never be bypassed.
            let sender_is_local_agent = list_local_agent_grants_conn(tx)?
                .iter()
                .any(|a| a.principal_id == sender_device_id);
            let control_sender_role = if sender_is_local_agent {
                SenderRole::Agent
            } else {
                SenderRole::Human
            };
            apply_autopilot_event_conn(
                tx,
                &AutopilotEvent::Control {
                    action: ctl.action,
                    autopilot_run_id: ctl.autopilot_run_id.clone(),
                    max_handoff_hops: ctl.max_handoff_hops,
                    goal: ctl.goal.clone(),
                    sender_role: control_sender_role,
                },
                &ctl.autopilot_run_id,
            )?;
        } else if let Some(chat) = payload.as_chat_message() {
            // Remote human chat preemption (local posts preempt inside `post_chat_message_with_mentions`).
            if chat.sender_role == SenderRole::Human {
                apply_autopilot_event_conn(tx, &AutopilotEvent::HumanChatMessage, "")?;
            }
        }
        Ok(jobs)
    }

    /// Phase 2: update the room playbook and broadcast `room.meta` (Owner/Admin only).
    pub fn update_playbook(
        &self,
        room_id: &str,
        playbook: Option<RoomPlaybook>,
    ) -> CollabRoomResult<(RoomSummaryView, SignedRoomEnvelope)> {
        if let Some(ref pb) = playbook {
            if pb.repo_guide_paths.len() > 32 {
                return Err(CollabRoomError::InvalidState(
                    "playbook repo_guide_paths must contain at most 32 entries".into(),
                ));
            }
            for path in &pb.repo_guide_paths {
                validate_posix_relative_path(path)?;
            }
            if pb.shared_rules_markdown.len() > 64 * 1024 {
                return Err(CollabRoomError::InvalidState(
                    "playbook shared_rules_markdown exceeds 64 KiB".into(),
                ));
            }
        }
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        let env = journal.with_immediate_tx(|tx| {
            let mut meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.into()))?;
            let member = get_member_conn(tx, &self.device_id())?
                .filter(|m| m.active && meta.status == "active")
                .ok_or_else(|| CollabRoomError::PermissionDenied("inactive membership".into()))?;
            if !member.role.can_manage_members() {
                return Err(CollabRoomError::PermissionDenied(
                    "only room owner or admin can update the room playbook".into(),
                ));
            }
            meta.playbook = playbook.clone();
            meta.updated_at = now_unix_secs();
            save_meta_conn(tx, &meta)?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = RoomEventPayload::room_meta(RoomMetaPayload {
                name: meta.name.clone(),
                description: meta.description.clone(),
                project_slug: meta.project_slug.clone(),
                git_collab: meta.git_collab.clone(),
                playbook,
            })?;
            let env = self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            Ok(env)
        })?;
        Ok((self.build_summary(&journal)?, env))
    }

    /// Phase 2: post an `item.op` board event and project it atomically.
    pub fn post_item_op(
        &self,
        room_id: &str,
        op: ItemOpPayload,
    ) -> CollabRoomResult<(TimelineItem, SignedRoomEnvelope)> {
        if op.item_id.trim().is_empty() || op.item_id.len() > 128 {
            return Err(CollabRoomError::InvalidState(
                "item_id must be 1..=128 characters".into(),
            ));
        }
        if let Some(t) = op.title.as_deref() {
            if t.len() > 256 {
                return Err(CollabRoomError::InvalidState(
                    "item title must be at most 256 characters".into(),
                ));
            }
        }
        if let Some(n) = op.note.as_deref() {
            if n.len() > 8 * 1024 {
                return Err(CollabRoomError::InvalidState(
                    "item note must be at most 8 KiB".into(),
                ));
            }
        }
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        journal.with_immediate_tx(|tx| {
            let meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            if RoomLifecycleStatus::parse(&meta.status) != RoomLifecycleStatus::Active {
                return Err(CollabRoomError::InvalidState(
                    "cannot post item.op to a room that is not active".into(),
                ));
            }
            let sender = get_member_conn(tx, &self.device_id())?
                .filter(|m| m.active)
                .ok_or_else(|| CollabRoomError::PermissionDenied("inactive membership".into()))?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = RoomEventPayload::item_op(op)?;
            let env = self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            self.project_phase2_event_tx(tx, rid.as_str(), meta.current_epoch, &env.event_id, &sender.device_id, &payload, true)?;
            let item = build_local_timeline_item(&env, &payload);
            Ok((item, env))
        })
    }

    /// Phase 2: post an `artifact.ref` event and project it atomically.
    pub fn post_artifact_ref(
        &self,
        room_id: &str,
        art: ArtifactRefPayload,
    ) -> CollabRoomResult<(TimelineItem, SignedRoomEnvelope)> {
        if art.summary.trim().is_empty() {
            return Err(CollabRoomError::InvalidState(
                "artifact summary must not be empty".into(),
            ));
        }
        if art.summary.len() > 8 * 1024 {
            return Err(CollabRoomError::InvalidState(
                "artifact summary must be at most 8 KiB".into(),
            ));
        }
        if art.relative_paths.len() > 256 {
            return Err(CollabRoomError::InvalidState(
                "artifact relative_paths must contain at most 256 entries".into(),
            ));
        }
        for path in &art.relative_paths {
            validate_posix_relative_path(path)?;
        }
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        journal.with_immediate_tx(|tx| {
            let meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            if RoomLifecycleStatus::parse(&meta.status) != RoomLifecycleStatus::Active {
                return Err(CollabRoomError::InvalidState(
                    "cannot post artifact.ref to a room that is not active".into(),
                ));
            }
            let sender = get_member_conn(tx, &self.device_id())?
                .filter(|m| m.active)
                .ok_or_else(|| CollabRoomError::PermissionDenied("inactive membership".into()))?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = RoomEventPayload::artifact_ref(art)?;
            let env = self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            self.project_phase2_event_tx(tx, rid.as_str(), meta.current_epoch, &env.event_id, &sender.device_id, &payload, true)?;
            let item = build_local_timeline_item(&env, &payload);
            Ok((item, env))
        })
    }

    /// Phase 2: post a `handoff.dispatch` event targeting `target_agent_id`, project it, and —
    /// when the target is a locally mounted agent whose effective tier allows triggers —
    /// atomically enqueue a durable execution job (same durability as `@mention`).
    pub fn dispatch_handoff(
        &self,
        room_id: &str,
        handoff: HandoffDispatchPayload,
    ) -> CollabRoomResult<(TimelineItem, SignedRoomEnvelope)> {
        if handoff.handoff_id.trim().is_empty() || handoff.handoff_id.len() > 128 {
            return Err(CollabRoomError::InvalidState(
                "handoff_id must be 1..=128 characters".into(),
            ));
        }
        if handoff.autopilot_run_id.trim().is_empty() || handoff.autopilot_run_id.len() > 128 {
            return Err(CollabRoomError::InvalidState(
                "autopilot_run_id must be 1..=128 characters".into(),
            ));
        }
        if handoff.target_agent_id.trim().is_empty() {
            return Err(CollabRoomError::InvalidState(
                "target_agent_id must not be empty".into(),
            ));
        }
        if handoff.hop_index >= MAX_HANDOFF_HOPS_LIMIT {
            return Err(CollabRoomError::InvalidState(format!(
                "hop_index {} exceeds the hard limit of {MAX_HANDOFF_HOPS_LIMIT}",
                handoff.hop_index
            )));
        }
        if handoff.objective.trim().is_empty() || handoff.objective.len() > 32 * 1024 {
            return Err(CollabRoomError::InvalidState(
                "handoff objective must be 1..=32 KiB".into(),
            ));
        }
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        journal.with_immediate_tx(|tx| {
            let meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            if RoomLifecycleStatus::parse(&meta.status) != RoomLifecycleStatus::Active {
                return Err(CollabRoomError::InvalidState(
                    "cannot dispatch handoff in a room that is not active".into(),
                ));
            }
            let sender = get_member_conn(tx, &self.device_id())?
                .filter(|m| m.active)
                .ok_or_else(|| CollabRoomError::PermissionDenied("inactive membership".into()))?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = RoomEventPayload::handoff_dispatch(handoff)?;
            let env = self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            self.project_phase2_event_tx(tx, rid.as_str(), meta.current_epoch, &env.event_id, &sender.device_id, &payload, true)?;
            let item = build_local_timeline_item(&env, &payload);
            Ok((item, env))
        })
    }

    /// Phase 2: post a `handoff.ack` event (claimed/completed/rejected/yielded) and project it.
    pub fn ack_handoff(
        &self,
        room_id: &str,
        ack: HandoffAckPayload,
    ) -> CollabRoomResult<(TimelineItem, SignedRoomEnvelope)> {
        if ack.handoff_id.trim().is_empty() || ack.handoff_id.len() > 128 {
            return Err(CollabRoomError::InvalidState(
                "handoff_id must be 1..=128 characters".into(),
            ));
        }
        if let Some(note) = ack.note.as_deref() {
            if note.len() > 8 * 1024 {
                return Err(CollabRoomError::InvalidState(
                    "handoff ack note must be at most 8 KiB".into(),
                ));
            }
        }
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        journal.with_immediate_tx(|tx| {
            let meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            if RoomLifecycleStatus::parse(&meta.status) != RoomLifecycleStatus::Active {
                return Err(CollabRoomError::InvalidState(
                    "cannot ack handoff in a room that is not active".into(),
                ));
            }
            let sender = get_member_conn(tx, &self.device_id())?
                .filter(|m| m.active)
                .ok_or_else(|| CollabRoomError::PermissionDenied("inactive membership".into()))?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = RoomEventPayload::handoff_ack(ack)?;
            let env = self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            self.project_phase2_event_tx(tx, rid.as_str(), meta.current_epoch, &env.event_id, &sender.device_id, &payload, true)?;
            let item = build_local_timeline_item(&env, &payload);
            Ok((item, env))
        })
    }

    /// Phase 2: post an `autopilot.control` event (Start/Pause/Resume/Stop) and project it.
    pub fn control_autopilot(
        &self,
        room_id: &str,
        control: AutopilotControlPayload,
    ) -> CollabRoomResult<(TimelineItem, SignedRoomEnvelope)> {
        if control.autopilot_run_id.trim().is_empty() || control.autopilot_run_id.len() > 128 {
            return Err(CollabRoomError::InvalidState(
                "autopilot_run_id must be 1..=128 characters".into(),
            ));
        }
        if let Some(goal) = control.goal.as_deref() {
            if goal.len() > 32 * 1024 {
                return Err(CollabRoomError::InvalidState(
                    "autopilot goal must be at most 32 KiB".into(),
                ));
            }
        }
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        journal.with_immediate_tx(|tx| {
            let meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            if RoomLifecycleStatus::parse(&meta.status) != RoomLifecycleStatus::Active {
                return Err(CollabRoomError::InvalidState(
                    "cannot control autopilot in a room that is not active".into(),
                ));
            }
            let sender = get_member_conn(tx, &self.device_id())?
                .filter(|m| m.active)
                .ok_or_else(|| CollabRoomError::PermissionDenied("inactive membership".into()))?;
            let epoch_key = get_epoch_key_conn(tx, meta.current_epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: meta.current_epoch,
                }
            })?;
            let payload = RoomEventPayload::autopilot_control(control)?;
            let env = self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload)?;
            enqueue_pending_broadcast_conn(tx, &env)?;
            self.project_phase2_event_tx(tx, rid.as_str(), meta.current_epoch, &env.event_id, &sender.device_id, &payload, true)?;
            let item = build_local_timeline_item(&env, &payload);
            Ok((item, env))
        })
    }

    /// Phase 2: verify signature & strict membership/role authorization, decrypt, atomically persist event +
    /// projection + durable `@mention` jobs inside ONE `BEGIN IMMEDIATE` transaction (P0-03, P0-05,
    /// P1-04, P1-05, P1-09, P1-13, P2-03).
    pub fn ingest_envelope(
        &self,
        room_id: &str,
        envelope: &SignedRoomEnvelope,
        is_owner_online: bool,
    ) -> CollabRoomResult<IngestOutcome> {
        self.ingest_envelope_inner(room_id, envelope, is_owner_online, None)
    }

    fn ingest_envelope_inner(
        &self,
        room_id: &str,
        envelope: &SignedRoomEnvelope,
        is_owner_online: bool,
        delete_deferred_event_id: Option<&str>,
    ) -> CollabRoomResult<IngestOutcome> {
        let rid = RoomId::parse(room_id)?;
        if envelope.room_id != rid.as_str() {
            return Err(CollabRoomError::Protocol(
                flint_collab_protocol::CollabProtocolError::RoomMismatch {
                    expected: room_id.to_string(),
                    actual: envelope.room_id.clone(),
                },
            ));
        }

        // Step 1: Verify strict Ed25519 signature BEFORE touching SQLite or decrypting ciphertext.
        verify_envelope_signature(envelope)?;

        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

        let mut journal = self.open_existing_journal(rid.as_str())?;
        let outcome = journal.with_immediate_tx(|tx| {
            let mut meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            // Reject ingesting events into a room the host has left (P0-R07).
            if RoomLifecycleStatus::parse(&meta.status) == RoomLifecycleStatus::Left {
                return Err(CollabRoomError::InvalidState(
                    "refusing to ingest event into a room the host has left".to_string(),
                ));
            }

            // Step 2: Obtain epoch key (fail with MissingEpochKey so caller can defer & retry).
            let epoch_key = get_epoch_key_conn(tx, envelope.epoch)?.ok_or_else(|| {
                CollabRoomError::MissingEpochKey {
                    room_id: room_id.to_string(),
                    epoch: envelope.epoch,
                }
            })?;

            // Step 3: Decrypt with AEAD AAD check.
            let payload: RoomEventPayload = open_room_event(&epoch_key, envelope)?;

            // Step 4: Strict sender membership & revocation check (P0-03, P0-05).
            let sender_member = get_member_conn(tx, &envelope.sender_device_id)?;
            let sender_member = match sender_member {
                Some(m) => {
                    if !m.active {
                        // Removed members are strictly rejected at or after `removed_epoch`.
                        if m.removed_epoch
                            .map_or(true, |removed| envelope.epoch >= removed)
                        {
                            return Err(CollabRoomError::UnauthorizedSender {
                                room_id: room_id.to_string(),
                                device_id: envelope.sender_device_id.clone(),
                                epoch: envelope.epoch,
                            });
                        }
                    }
                    m
                }
                None => {
                    // Reject unknown senders! Never let an unknown device enter trusted projections.
                    return Err(CollabRoomError::UnauthorizedSender {
                        room_id: room_id.to_string(),
                        device_id: envelope.sender_device_id.clone(),
                        epoch: envelope.epoch,
                    });
                }
            };

            // Step 5: Idempotent checked SQLite insert (distinguishes duplicate vs conflict, P1-04).
            let inserted = insert_event_checked_conn(tx, envelope, &payload)?;
            if let Some(def_id) = delete_deferred_event_id {
                // Atomically clear deferred row inside the SAME commit that persisted the event (P1-R02).
                delete_deferred_envelope_conn(tx, def_id)?;
            }
            if !inserted {
                return Ok(IngestOutcome {
                    inserted: false,
                    item: None,
                    triggered_mentions: Vec::new(),
                    triggered_handoffs: Vec::new(),
                });
            }

            // Distinguish historical backfill (`envelope.epoch < meta.current_epoch`) from live
            // current-epoch events (`envelope.epoch >= meta.current_epoch`) (P0-05).
            // Historical events are archived in `events` for history viewing ONLY — they NEVER
            // modify current active membership, metadata, or trigger `@mention` jobs!
            let is_live_epoch = envelope.epoch >= meta.current_epoch;
            let supported = payload.is_supported_for_projection();

            let mut triggered_mentions = Vec::new();
            let mut triggered_handoffs = Vec::new();
            if supported && is_live_epoch {
                if let Some(rm) = payload.as_room_meta() {
                    // Only active Owner/Admin may mutate room metadata (P0-03).
                    if sender_member.active && sender_member.role.can_manage_members() {
                        meta.name = rm.name;
                        meta.description = rm.description;
                        meta.project_slug = rm.project_slug;
                        if rm.git_collab.is_some() {
                            meta.git_collab = rm.git_collab;
                        }
                        meta.updated_at = now_unix_secs();
                        save_meta_conn(tx, &meta)?;
                        project_room_meta_playbook_conn(tx, rm.playbook.as_ref())?;
                    }
                } else if let Some(mu) = payload.as_member_update() {
                    apply_authorized_member_update_tx(
                        tx,
                        &self.identity.device_id(),
                        &mut meta,
                        &sender_member,
                        envelope,
                        mu,
                    )?;
                } else {
                    // Unified mention enqueue using authoritative `local_agent_grants` & `local_bindings` (P0-R07, P1-R06).
                    if let Some(chat) = payload.as_chat_message() {
                        triggered_mentions = crate::jobs::enqueue(
                            tx,
                            &self.identity.device_id(),
                            envelope,
                            chat,
                            is_owner_online,
                        )?;
                    }
                    // Phase 2 atomic projections (items / artifacts / handoffs / autopilot).
                    triggered_handoffs = self.project_phase2_event_tx(
                        tx,
                        rid.as_str(),
                        envelope.epoch,
                        &envelope.event_id,
                        &envelope.sender_device_id,
                        &payload,
                        is_owner_online,
                    )?;
                }
            }

            let thread_id = payload
                .data
                .get("threadId")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let degraded = !supported;
            let item = TimelineItem {
                event_id: envelope.event_id.clone(),
                room_id: envelope.room_id.clone(),
                epoch: envelope.epoch,
                sender_device_id: envelope.sender_device_id.clone(),
                sender_seq: envelope.sender_seq,
                hlc: envelope.hlc.clone(),
                kind: payload.kind.clone(),
                thread_id,
                schema_version: payload.schema_version,
                payload,
                degraded,
                received_at: now_unix_secs(),
            };

            Ok(IngestOutcome {
                inserted: true,
                item: Some(item),
                triggered_mentions,
                triggered_handoffs,
            })
        })?;

        self.observe_hlc(rid.as_str(), &envelope.hlc);
        // Any live-epoch human message resets Dot ping-pong hop counters for that thread.
        if outcome.inserted {
            if let Some(ref item) = outcome.item {
                if let Some(chat) = item.payload.as_chat_message() {
                    if chat.sender_role == SenderRole::Human {
                        let thread_key = item
                            .thread_id
                            .as_deref()
                            .unwrap_or("main");
                        self.reset_dot_thread_hops_best_effort(
                            rid.as_str(),
                            thread_key,
                            Some(&item.event_id),
                        );
                    }
                }
            }
        }
        Ok(outcome)
    }

    pub fn build_sync_vector(&self, room_id: &str) -> CollabRoomResult<SyncVector> {
        let journal = self.open_existing_journal(room_id)?;
        journal.sync_vector()
    }

    pub fn collect_missing_envelopes(
        &self,
        room_id: &str,
        peer_vector: &SyncVector,
    ) -> CollabRoomResult<Vec<SignedRoomEnvelope>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.events_missing_for(peer_vector)
    }

    pub fn collect_missing_envelopes_paginated(
        &self,
        room_id: &str,
        peer_vector: &SyncVector,
        max_bytes: usize,
        after_cursor: Option<&str>,
    ) -> CollabRoomResult<PaginatedMissingBatch> {
        let journal = self.open_existing_journal(room_id)?;
        journal.events_missing_for_paginated(peer_vector, max_bytes, after_cursor)
    }

    pub fn observe_relay_generation(
        &self,
        room_id: &str,
        relay_generation: &str,
    ) -> CollabRoomResult<bool> {
        let journal = self.open_existing_journal(room_id)?;
        journal.observe_relay_generation(relay_generation)
    }

    pub fn record_spool_seq(
        &self,
        room_id: &str,
        relay_generation: Option<&str>,
        spool_seq: u64,
    ) -> CollabRoomResult<()> {
        let journal = self.open_existing_journal(room_id)?;
        journal.update_spool_cursor(relay_generation, spool_seq)
    }

    pub fn last_spool_seq(&self, room_id: &str) -> CollabRoomResult<u64> {
        let journal = self.open_existing_journal(room_id)?;
        Ok(journal.load_meta()?.map(|m| m.last_spool_seq).unwrap_or(0))
    }

    pub fn current_epoch(&self, room_id: &str) -> CollabRoomResult<u64> {
        let journal = self.open_existing_journal(room_id)?;
        Ok(journal.load_meta()?.map(|m| m.current_epoch).unwrap_or(1))
    }

    pub fn load_pending_join(&self, room_id: &str) -> CollabRoomResult<Option<PendingJoinRecord>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.load_pending_join(room_id)
    }

    pub fn list_pending_key_deliveries(
        &self,
        room_id: &str,
        recipient_device_id: Option<&str>,
    ) -> CollabRoomResult<Vec<PendingKeyDelivery>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.list_pending_key_deliveries(recipient_device_id)
    }

    pub fn ack_key_delivery(
        &self,
        room_id: &str,
        recipient_device_id: &str,
        epoch: u64,
    ) -> CollabRoomResult<usize> {
        let journal = self.open_existing_journal(room_id)?;
        journal.ack_key_delivery(recipient_device_id, epoch)
    }

    /// Verify mandatory Ed25519 signature and delivery digest, marking only the exact matching delivery ACKed (P1-R03, BL-P1-1).
    pub fn ack_key_delivery_verified(
        &self,
        room_id: &str,
        recipient_device_id: &str,
        epoch: u64,
        envelope_digest: Option<&str>,
        acked_epochs: &[u64],
        sig: Option<&str>,
    ) -> CollabRoomResult<usize> {
        let Some(digest) = envelope_digest.map(str::trim).filter(|d| !d.is_empty()) else {
            return Err(CollabRoomError::PermissionDenied(
                "KeyEnvelopeAck requires non-empty envelope_digest and Ed25519 signature"
                    .to_string(),
            ));
        };
        let Some(signature) = sig.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(CollabRoomError::PermissionDenied(
                "delivery-bound KeyEnvelopeAck requires Ed25519 signature".to_string(),
            ));
        };
        verify_key_envelope_ack(
            recipient_device_id,
            room_id,
            epoch,
            digest,
            acked_epochs,
            signature,
        )?;
        let journal = self.open_existing_journal(room_id)?;
        journal.ack_key_delivery_bound(recipient_device_id, epoch, Some(digest), acked_epochs)
    }

    /// Return `(current_auth_tag, routing_generation, revoked_device_ids)` for owner-signed Relay
    /// hijack reclaim after Relay restart (BL-P0-2).
    pub fn room_routing_reclaim_info(
        &self,
        room_id: &str,
    ) -> CollabRoomResult<(String, u64, Vec<String>)> {
        let journal = self.open_existing_journal(room_id)?;
        let meta = journal
            .load_meta()?
            .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
        let routing_key = b64u_decode_array::<32>(&meta.routing_key_b64u, "routing_key")
            .map_err(|e| CollabRoomError::InvalidState(e.to_string()))?;
        let auth_tag = compute_room_auth_tag(&meta.room_id, &routing_key);
        let revoked: Vec<String> = journal
            .list_members()?
            .into_iter()
            .filter(|m| !m.active)
            .map(|m| m.device_id)
            .collect();
        Ok((auth_tag, meta.routing_generation.max(1), revoked))
    }

    pub fn list_unconfirmed_rotations(
        &self,
        room_id: &str,
    ) -> CollabRoomResult<Vec<PendingRotationRecord>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.list_unconfirmed_rotations()
    }

    pub fn confirm_rotation(
        &self,
        room_id: &str,
        new_tag: &str,
        rotation_seq: u64,
    ) -> CollabRoomResult<usize> {
        let journal = self.open_existing_journal(room_id)?;
        journal.confirm_rotation(new_tag, rotation_seq)
    }

    pub fn list_pending_broadcasts(
        &self,
        room_id: &str,
    ) -> CollabRoomResult<Vec<(String, SignedRoomEnvelope)>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.list_pending_broadcasts()
    }

    pub fn delete_pending_broadcast(
        &self,
        room_id: &str,
        event_id: &str,
    ) -> CollabRoomResult<()> {
        let journal = self.open_existing_journal(room_id)?;
        journal.delete_pending_broadcast(event_id)
    }

    pub fn store_deferred_envelope(
        &self,
        room_id: &str,
        envelope: &SignedRoomEnvelope,
        spool_seq: Option<u64>,
    ) -> CollabRoomResult<()> {
        let journal = self.open_existing_journal(room_id)?;
        journal.store_deferred_envelope(envelope, spool_seq)
    }

    pub fn list_deferred_envelopes(
        &self,
        room_id: &str,
    ) -> CollabRoomResult<Vec<crate::journal::DeferredEnvelopeRecord>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.list_deferred_envelopes_up_to(u64::MAX / 2)
    }

    /// Replay deferred envelopes whose epoch keys are now available using atomic
    /// peek -> ingest+delete in ONE `BEGIN IMMEDIATE` transaction (P1-R02).
    /// Never deletes before ingest succeeds, and preserves rows still waiting on keys or member snapshots.
    pub fn replay_deferred_envelopes(
        &self,
        room_id: &str,
        is_owner_online: bool,
    ) -> CollabRoomResult<Vec<IngestOutcome>> {
        let journal = self.open_existing_journal(room_id)?;
        let current_epoch = journal.load_meta()?.map(|m| m.current_epoch).unwrap_or(1);
        let deferred = journal.list_deferred_envelopes_up_to(current_epoch)?;
        drop(journal);

        let mut outcomes = Vec::new();
        for rec in deferred {
            match self.ingest_envelope_inner(
                room_id,
                &rec.envelope,
                is_owner_online,
                Some(&rec.event_id),
            ) {
                Ok(out) => outcomes.push(out),
                // Preserve rows that are transiently waiting on keys, member snapshot, or DB availability.
                Err(CollabRoomError::MissingEpochKey { .. })
                | Err(CollabRoomError::UnauthorizedSender { .. })
                | Err(CollabRoomError::Sqlite(_))
                | Err(CollabRoomError::Io(_)) => {}
                // Permanently malformed or invalid-signature deferred record: remove cleanly.
                Err(CollabRoomError::Protocol(_)) => {
                    if let Ok(j) = self.open_existing_journal(room_id) {
                        let _ = delete_deferred_envelope_conn(&j.conn, &rec.event_id);
                    }
                }
                Err(_) => {}
            }
        }
        Ok(outcomes)
    }

    pub fn list_pending_mention_jobs(&self, room_id: &str) -> CollabRoomResult<Vec<MentionJobRecord>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.list_pending_mention_jobs()
    }

    pub fn mark_mention_job_status(
        &self,
        room_id: &str,
        event_id: &str,
        room_agent_id: &str,
        status: &str,
    ) -> CollabRoomResult<()> {
        let journal = self.open_existing_journal(room_id)?;
        journal.mark_mention_job_status(event_id, room_agent_id, status)
    }

    pub fn list_local_agent_grants(&self, room_id: &str) -> CollabRoomResult<Vec<MountedAgentInfo>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.list_local_agent_grants()
    }

    /// Phase 2: load the persisted room playbook (from `room.meta` projection).
    pub fn load_room_playbook(&self, room_id: &str) -> CollabRoomResult<Option<RoomPlaybook>> {
        let journal = self.open_existing_journal(room_id)?;
        Ok(journal.load_meta()?.and_then(|m| m.playbook))
    }

    /// Phase 2: pending durable `handoff.dispatch` execution jobs for locally mounted agents.
    pub fn list_pending_handoff_jobs(&self, room_id: &str) -> CollabRoomResult<Vec<HandoffJobRecord>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.list_pending_handoff_jobs()
    }

    /// Phase 2: transition a handoff job row (`completed` / `failed` / …).
    pub fn mark_handoff_job_status(
        &self,
        room_id: &str,
        handoff_id: &str,
        room_agent_id: &str,
        status: &str,
    ) -> CollabRoomResult<()> {
        let journal = self.open_existing_journal(room_id)?;
        journal.mark_handoff_job_status(handoff_id, room_agent_id, status)
    }

    pub fn get_or_create_agent_session(
        &self,
        room_id: &str,
        room_agent_id: &str,
        thread_key: &str,
        candidate_new_session_id: &str,
    ) -> CollabRoomResult<(String, bool)> {
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        journal.get_or_create_agent_session(room_agent_id, thread_key, candidate_new_session_id)
    }

    pub fn get_agent_session(
        &self,
        room_id: &str,
        room_agent_id: &str,
        thread_key: &str,
    ) -> CollabRoomResult<Option<String>> {
        let journal = self.open_existing_journal(room_id)?;
        journal.get_agent_session(room_agent_id, thread_key)
    }

    pub fn set_agent_session(
        &self,
        room_id: &str,
        room_agent_id: &str,
        thread_key: &str,
        local_session_id: &str,
    ) -> CollabRoomResult<()> {
        let journal = self.open_existing_journal(room_id)?;
        journal.set_agent_session(room_agent_id, thread_key, local_session_id)
    }

    /// Mark a local room as `left` without destroying historical ledger data.
    pub fn leave_room(&self, room_id: &str) -> CollabRoomResult<RoomSummaryView> {
        let (summary, _) = self.leave_room_with_broadcast(room_id)?;
        Ok(summary)
    }

    /// Mark a local room as `left` and produce an encrypted `member.update(Left)` envelope if active.
    pub fn leave_room_with_broadcast(
        &self,
        room_id: &str,
    ) -> CollabRoomResult<(RoomSummaryView, Option<SignedRoomEnvelope>)> {
        let rid = RoomId::parse(room_id)?;
        let lock = self.room_lock(rid.as_str());
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut journal = self.open_existing_journal(rid.as_str())?;
        let env = journal.with_immediate_tx(|tx| {
            let mut meta = load_meta_conn(tx)?
                .ok_or_else(|| CollabRoomError::RoomNotFound(room_id.to_string()))?;
            let maybe_env = if meta.status == "active" {
                if let (Some(member), Some(epoch_key)) = (
                    get_member_conn(tx, &self.device_id())?.filter(|m| m.active),
                    get_epoch_key_conn(tx, meta.current_epoch)?,
                ) {
                    let payload = RoomEventPayload::member_update(MemberUpdatePayload {
                        action: MemberUpdateAction::Updated,
                        device_id: member.device_id,
                        principal_id: Some(member.principal_id),
                        x25519_pub: None,
                        display_name: Some(member.display_name),
                        role: member.role,
                        new_epoch: None,
                        mounted_agents: Vec::new(),
                    })?;
                    self.append_local_event_tx(tx, rid.as_str(), meta.current_epoch, &epoch_key, &payload).ok()
                } else {
                    None
                }
            } else {
                None
            };
            let now = now_unix_secs();
            meta.status = RoomLifecycleStatus::Left.as_str().to_string();
            meta.updated_at = now;
            save_meta_conn(tx, &meta)?;
            clear_pending_join_conn(tx, rid.as_str())?;
            revoke_all_room_mentions_conn(tx, now)?;
            Ok(maybe_env)
        })?;
        Ok((self.build_summary(&journal)?, env))
    }

    /// List all local rooms stored under `<collab_root>/rooms/`.
    pub fn list_rooms(&self) -> CollabRoomResult<Vec<RoomSummaryView>> {
        if !self.rooms_root_canon.is_dir() {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&self.rooms_root_canon)? {
            let entry = entry?;
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if RoomId::parse(&name).is_err() {
                continue;
            }
            let Ok(db_path) = self.journal_path_checked(&name) else {
                continue;
            };
            if !db_path.is_file() {
                continue;
            }
            if let Ok(journal) = RoomJournal::open(&db_path) {
                if let Ok(summary) = self.build_summary(&journal) {
                    out.push(summary);
                }
            }
        }
        out.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.room_id.cmp(&b.room_id))
        });
        Ok(out)
    }

    /// Return full projected detail (summary, members with local grants merged, topics, timeline, SyncVector).
    pub fn get_room_detail(
        &self,
        room_id: &str,
        thread_id: Option<&str>,
        limit: usize,
    ) -> CollabRoomResult<RoomDetailView> {
        let journal = self.open_existing_journal(room_id)?;
        let summary = self.build_summary(&journal)?;
        let mut members = journal.list_members()?;
        let local_grants = journal.list_local_agent_grants()?;
        let my_id = self.identity.device_id();
        for m in &mut members {
            if m.device_id == my_id {
                // Always display authoritative `local_agent_grants` for the local host (P0-03).
                m.mounted_agents = local_grants.clone();
            }
        }
        let topics = journal.list_topics()?;
        let timeline = journal.list_timeline(thread_id, limit)?;
        let sync_vector = journal.sync_vector()?;
        let items = journal.list_items()?;
        let artifacts = journal.list_artifacts()?;
        let handoffs = journal.list_handoffs()?;
        let autopilot = journal.get_autopilot_state()?;
        Ok(RoomDetailView {
            summary,
            members,
            topics,
            timeline,
            sync_vector,
            items,
            artifacts,
            handoffs,
            autopilot,
        })
    }

    pub(crate) fn append_local_event_tx(
        &self,
        tx: &rusqlite::Transaction<'_>,
        room_id: &str,
        epoch: u64,
        epoch_key: &[u8; 32],
        payload: &RoomEventPayload,
    ) -> CollabRoomResult<SignedRoomEnvelope> {
        let sender_id = self.identity.device_id();
        let sender_seq = next_sender_seq_conn(tx, &sender_id)?;
        let event_id = format!("evt_{}", Uuid::new_v4().simple());
        let hlc = self.next_hlc(room_id);
        let prev_heads = current_heads_conn(tx, 4)?;

        let envelope = seal_room_event(
            &self.identity,
            epoch_key,
            room_id,
            epoch,
            &event_id,
            sender_seq,
            &hlc,
            prev_heads,
            payload,
        )?;
        let raw_len = serde_json::to_string(&envelope)?.len();
        if raw_len > MAX_ENVELOPE_JSON_BYTES {
            return Err(CollabRoomError::InvalidState(format!(
                "encrypted envelope exceeds hard size limit ({raw_len} > {MAX_ENVELOPE_JSON_BYTES})"
            )));
        }
        let inserted = insert_event_checked_conn(tx, &envelope, payload)?;
        if !inserted {
            return Err(CollabRoomError::InvalidState(
                "local event insertion unexpectedly conflicted".to_string(),
            ));
        }
        Ok(envelope)
    }

    fn build_summary(&self, journal: &RoomJournal) -> CollabRoomResult<RoomSummaryView> {
        let meta = journal
            .load_meta()?
            .ok_or_else(|| CollabRoomError::InvalidState("missing room_meta row".to_string()))?;
        let members = journal.list_members()?;
        let active_count = members.iter().filter(|m| m.active).count();
        Ok(RoomSummaryView {
            room_id: meta.room_id,
            name: meta.name,
            description: meta.description,
            project_slug: meta.project_slug,
            current_epoch: meta.current_epoch,
            status: RoomLifecycleStatus::parse(&meta.status),
            relay_urls: meta.relay_urls,
            git_collab: meta.git_collab,
            playbook: meta.playbook,
            member_count: active_count,
            local_device_id: self.identity.device_id(),
            created_at: meta.created_at,
            updated_at: meta.updated_at,
        })
    }
}

/// Build a local [`TimelineItem`] for an event appended inside an open transaction (Phase 2).
fn build_local_timeline_item(
    env: &SignedRoomEnvelope,
    payload: &RoomEventPayload,
) -> TimelineItem {
    TimelineItem {
        event_id: env.event_id.clone(),
        room_id: env.room_id.clone(),
        epoch: env.epoch,
        sender_device_id: env.sender_device_id.clone(),
        sender_seq: env.sender_seq,
        hlc: env.hlc.clone(),
        kind: payload.kind.clone(),
        thread_id: payload
            .data
            .get("threadId")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        schema_version: payload.schema_version,
        payload: payload.clone(),
        degraded: false,
        received_at: now_unix_secs(),
    }
}

/// Strictly enforce sender role & allowed field matrix on `member.update` events (P0-03, P0-05).
fn apply_authorized_member_update_tx(
    tx: &rusqlite::Transaction<'_>,
    local_device_id: &str,
    meta: &mut RoomJournalMeta,
    sender: &MemberRecord,
    envelope: &SignedRoomEnvelope,
    mu: MemberUpdatePayload,
) -> CollabRoomResult<()> {
    if !sender.active {
        return Ok(());
    }
    let sender_is_admin = sender.role.can_manage_members();
    let is_self_target = mu.device_id == sender.device_id;
    let existing = get_member_conn(tx, &mu.device_id)?;

    match mu.action {
        MemberUpdateAction::Removed => {
            if !sender_is_admin {
                // Non-admins CANNOT remove any member (P0-03).
                return Ok(());
            }
            if existing
                .as_ref()
                .is_some_and(|m| m.role == MemberRole::Owner && sender.role != MemberRole::Owner)
            {
                return Ok(());
            }
            let updated = MemberRecord {
                device_id: mu.device_id.clone(),
                principal_id: existing
                    .as_ref()
                    .map(|m| m.principal_id.clone())
                    .unwrap_or_else(|| mu.device_id.clone()),
                x25519_pub: existing
                    .as_ref()
                    .map(|m| m.x25519_pub.clone())
                    .unwrap_or_default(),
                display_name: existing
                    .as_ref()
                    .map(|m| m.display_name.clone())
                    .or(mu.display_name)
                    .unwrap_or_else(|| "Member".to_string()),
                role: existing.as_ref().map(|m| m.role).unwrap_or(MemberRole::Member),
                active: false,
                joined_epoch: existing.as_ref().map(|m| m.joined_epoch).unwrap_or(1),
                removed_epoch: Some(
                    mu.new_epoch
                        .unwrap_or(envelope.epoch)
                        .max(envelope.epoch),
                ),
                mounted_agents: Vec::new(),
            };
            upsert_member_conn(tx, &updated)?;
            // Revoke queued/running mention jobs from the removed member atomically (P0-R07).
            revoke_member_state_conn(tx, &updated.device_id, now_unix_secs())?;
            if let Some(new_ep) = mu.new_epoch {
                if new_ep > meta.current_epoch {
                    meta.current_epoch = new_ep;
                    meta.updated_at = now_unix_secs();
                    save_meta_conn(tx, meta)?;
                }
            }
        }
        MemberUpdateAction::Joined | MemberUpdateAction::Rekeyed => {
            if !sender_is_admin {
                // Non-admins CANNOT admit members or advance epochs (P0-03, P0-05).
                return Ok(());
            }
            // Admin MUST NOT mutate an existing Owner projection through Joined/Rekeyed (P0-R06).
            if existing
                .as_ref()
                .is_some_and(|m| m.role == MemberRole::Owner && sender.role != MemberRole::Owner)
            {
                return Ok(());
            }
            // Only Owner may assign Owner/Admin roles.
            let allowed_role = if matches!(mu.role, MemberRole::Owner | MemberRole::Admin)
                && sender.role != MemberRole::Owner
            {
                existing.as_ref().map(|m| m.role).unwrap_or(MemberRole::Member)
            } else {
                mu.role
            };
            // Never overwrite local host's authoritative `mounted_agents` from a remote event.
            let mounted = if mu.device_id == local_device_id {
                list_local_agent_grants_conn(tx)?
            } else {
                existing
                    .as_ref()
                    .map(|m| m.mounted_agents.clone())
                    .unwrap_or_default()
            };
            // Re-admitting a previously removed member starts a NEW lifecycle at `envelope.epoch` (P0-R06).
            let next_joined_epoch = match existing.as_ref() {
                Some(prev) if prev.active => prev.joined_epoch,
                _ => envelope.epoch,
            };
            let updated = MemberRecord {
                device_id: mu.device_id.clone(),
                principal_id: mu
                    .principal_id
                    .or_else(|| existing.as_ref().map(|m| m.principal_id.clone()))
                    .unwrap_or_else(|| mu.device_id.clone()),
                x25519_pub: mu
                    .x25519_pub
                    .or_else(|| existing.as_ref().map(|m| m.x25519_pub.clone()))
                    .unwrap_or_default(),
                display_name: mu
                    .display_name
                    .or_else(|| existing.as_ref().map(|m| m.display_name.clone()))
                    .unwrap_or_else(|| "Member".to_string()),
                role: allowed_role,
                active: true,
                joined_epoch: next_joined_epoch,
                removed_epoch: None,
                mounted_agents: mounted,
            };
            upsert_member_conn(tx, &updated)?;
            if let Some(new_ep) = mu.new_epoch {
                if new_ep > meta.current_epoch {
                    meta.current_epoch = new_ep;
                    meta.updated_at = now_unix_secs();
                    save_meta_conn(tx, meta)?;
                }
            }
        }
        MemberUpdateAction::Updated => {
            // Non-admin may ONLY update their OWN display_name & remote mounted_agents projection;
            // they CANNOT touch another device, change role, rotate x25519_pub, reactivate, or
            // advance epoch (P0-03).
            if !is_self_target && !sender_is_admin {
                return Ok(());
            }
            let Some(prev) = existing else {
                return Ok(());
            };
            if !prev.active {
                // `Updated` can NEVER reactivate a removed member (P0-05).
                return Ok(());
            }
            // Remote events can NEVER overwrite the local host's `mounted_agents` or grants!
            let next_mounted = if mu.device_id == local_device_id {
                list_local_agent_grants_conn(tx)?
            } else if is_self_target {
                // Sanitize principal_id on peer's advertised agents so they match the sender.
                mu.mounted_agents
                    .into_iter()
                    .map(|mut a| {
                        a.principal_id = sender.device_id.clone();
                        a
                    })
                    .collect()
            } else {
                prev.mounted_agents.clone()
            };
            let next_role = if !is_self_target && sender.role == MemberRole::Owner {
                mu.role
            } else {
                prev.role
            };
            let updated = MemberRecord {
                device_id: prev.device_id,
                principal_id: prev.principal_id,
                x25519_pub: prev.x25519_pub,
                display_name: if is_self_target {
                    mu.display_name
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(prev.display_name)
                } else {
                    prev.display_name
                },
                role: next_role,
                active: prev.active,
                joined_epoch: prev.joined_epoch,
                removed_epoch: prev.removed_epoch,
                mounted_agents: next_mounted,
            };
            upsert_member_conn(tx, &updated)?;
        }
    }

    Ok(())
}

/// Build a snapshot of all currently active members for inclusion in signed `WrappedRoomKeys` (P1-R04).
fn build_member_snapshot_conn(
    conn: &rusqlite::Connection,
) -> CollabRoomResult<Vec<MemberSnapshotEntry>> {
    let members = list_members_conn(conn)?;
    Ok(members
        .into_iter()
        .filter(|m| m.active)
        .map(|m| MemberSnapshotEntry {
            device_id: m.device_id,
            principal_id: m.principal_id,
            x25519_pub: m.x25519_pub,
            display_name: m.display_name,
            role: m.role,
            joined_epoch: m.joined_epoch,
            mounted_agents: m.mounted_agents,
        })
        .collect())
}

/// Fail-closed identity loader with atomic creation (P2-06).
/// NEVER silently regenerates & overwrites an existing corrupted `identity.json`.
fn load_or_create_identity(path: &Path) -> CollabRoomResult<IdentityKeyPair> {
    if path.exists() {
        let raw = std::fs::read_to_string(path)?;
        let seeds: IdentityKeySeeds = serde_json::from_str(&raw).map_err(|err| {
            CollabRoomError::InvalidState(format!(
                "corrupted collab host identity file (refusing to overwrite): {err}"
            ))
        })?;
        return IdentityKeyPair::from_serialized_seeds(&seeds).map_err(|err| {
            CollabRoomError::InvalidState(format!(
                "invalid collab host identity keys (refusing to overwrite): {err}"
            ))
        });
    }

    let kp = IdentityKeyPair::generate();
    let seeds = kp.to_serialized_seeds();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(&seeds)?;
    let tmp_path = path.with_extension(format!("json.tmp.{}", Uuid::new_v4().simple()));
    std::fs::write(&tmp_path, json)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp_path, path)?;
    Ok(kp)
}

use std::path::{Path, PathBuf};
use std::time::Duration;

use flint_collab_protocol::{
    b64u_decode_array, b64u_encode, constant_time_eq, key_envelope_digest, now_unix_secs,
    ArtifactRefPayload, GitCollabMetadata, HandoffAckPayload, HandoffAckStatus,
    HandoffDispatchPayload, ItemOpPayload, JoinRequest, KeyEnvelope, MemberRole, MountedAgentInfo,
    RoomAccessTier, RoomEventPayload, RoomPlaybook, SignedRoomEnvelope, SyncVector,
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};

use crate::autopilot::{
    apply_autopilot_event, AutopilotEvent, AutopilotRunStatus, AutopilotState, AutopilotTransition,
};
use crate::error::{CollabRoomError, CollabRoomResult};

fn default_routing_generation() -> u64 {
    1
}

/// Persisted room metadata row inside `journal.sqlite3`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomJournalMeta {
    pub room_id: String,
    pub name: String,
    pub description: String,
    pub project_slug: Option<String>,
    pub current_epoch: u64,
    pub routing_key_b64u: String,
    #[serde(default = "default_routing_generation")]
    pub routing_generation: u64,
    pub relay_urls: Vec<String>,
    pub git_collab: Option<GitCollabMetadata>,
    /// Phase 2 room playbook projected from `room.meta`.
    #[serde(default)]
    pub playbook: Option<RoomPlaybook>,
    pub status: String,
    pub inviter_device_id: Option<String>,
    pub inviter_x25519: Option<String>,
    pub last_spool_seq: u64,
    #[serde(default)]
    pub relay_generation: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Member state row stored in SQLite (`members` remote projection).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberRecord {
    pub device_id: String,
    pub principal_id: String,
    pub x25519_pub: String,
    pub display_name: String,
    pub role: MemberRole,
    pub active: bool,
    pub joined_epoch: u64,
    pub removed_epoch: Option<u64>,
    #[serde(default)]
    pub mounted_agents: Vec<MountedAgentInfo>,
}

/// Decrypted & causally ordered timeline event projected for UI and agent feeds.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineItem {
    pub event_id: String,
    pub room_id: String,
    pub epoch: u64,
    pub sender_device_id: String,
    pub sender_seq: u64,
    pub hlc: String,
    pub kind: String,
    pub thread_id: Option<String>,
    pub schema_version: u32,
    pub payload: RoomEventPayload,
    pub degraded: bool,
    pub received_at: i64,
}

/// Topic / thread summary projection derived from the SQLite event ledger.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicSummary {
    pub thread_id: String,
    pub message_count: usize,
    pub latest_hlc: String,
    pub latest_event_id: String,
}

/// Structured note entry attached to a Phase 2 shared item (`room_items.notes`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomItemNote {
    pub author: String,
    pub body: String,
    pub created_at: i64,
}

/// Parses persisted `room_items.notes` text into structured [`RoomItemNote`] items.
/// Tolerates both the current JSON array format and legacy newline-delimited plain text.
pub fn parse_item_notes(raw: &str, fallback_ts: i64) -> Vec<RoomItemNote> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.starts_with('[') {
        if let Ok(parsed) = serde_json::from_str::<Vec<RoomItemNote>>(trimmed) {
            return parsed;
        }
    }
    trimmed
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(|line| RoomItemNote {
            author: "legacy".to_string(),
            body: line.to_string(),
            created_at: fallback_ts,
        })
        .collect()
}

/// Phase 2 shared item board projection (`room_items`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomItemView {
    pub item_id: String,
    pub title: String,
    pub status: String,
    pub assignee: Option<String>,
    #[serde(default)]
    pub notes: Vec<RoomItemNote>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_event_id: String,
}

/// Phase 2 artifact projection (`room_artifacts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomArtifactView {
    pub event_id: String,
    pub thread_id: Option<String>,
    pub sender_device_id: String,
    pub sender_agent_id: Option<String>,
    pub branch: Option<String>,
    pub commit_sha: Option<String>,
    pub git_remote_ref: Option<String>,
    pub diff_stats: Option<String>,
    pub summary: String,
    pub relative_paths: Vec<String>,
    pub created_at: i64,
}

/// Phase 2 handoff projection (`room_handoffs`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomHandoffView {
    pub handoff_id: String,
    pub autopilot_run_id: String,
    pub hop_index: u32,
    pub from_device_id: String,
    pub target_agent_id: String,
    pub objective: String,
    pub expected_action: String,
    pub done_criteria: Vec<String>,
    pub artifact_refs: Vec<String>,
    pub summary: String,
    pub status: String,
    pub ack_note: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Phase 2 Autopilot run state projection (`room_autopilot_runs`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomAutopilotStateView {
    pub autopilot_run_id: String,
    pub status: AutopilotRunStatus,
    pub goal: String,
    pub max_handoff_hops: u32,
    pub current_hop: u32,
    pub stagnation_count: u32,
    pub pause_reason: Option<String>,
    pub updated_at: i64,
}

/// Durable pending invite record (P0-04, P0-R04, P1-08).
#[derive(Debug, Clone)]
pub struct PendingInviteRecord {
    pub invite_id: String,
    pub invite_secret_b64u: String,
    pub target_device_id: Option<String>,
    pub expires_at: i64,
    pub share_history: bool,
    pub consumed_by: Option<String>,
    pub consumed_at: Option<i64>,
    pub key_delivered_at: Option<i64>,
    pub admission_epoch: Option<u64>,
    pub admission_key_envelope_json: Option<String>,
    pub admission_event_json: Option<String>,
    pub revoked_at: Option<i64>,
}

/// Durable Relay auth-tag rotation task awaiting `RoomAuthRotated` ACK (P0-R08, P1-R10).
#[derive(Debug, Clone)]
pub struct PendingRotationRecord {
    pub id: i64,
    pub old_tag: String,
    pub new_tag: String,
    pub rotation_seq: u64,
    pub revoked_device_ids: Vec<String>,
    pub event_envelope: SignedRoomEnvelope,
    pub confirmed: bool,
}

/// Durable outbound KeyEnvelope awaiting ACK from `recipient_device_id` (P1-08).
#[derive(Debug, Clone)]
pub struct PendingKeyDelivery {
    pub id: i64,
    pub recipient_device_id: String,
    pub epoch: u64,
    pub envelope: KeyEnvelope,
}

/// Durable pending join handshake record (P1-08).
#[derive(Debug, Clone)]
pub struct PendingJoinRecord {
    pub room_id: String,
    pub inviter_device_id: String,
    pub join_request: JoinRequest,
}

/// Durable deferred encrypted envelope waiting for its missing epoch key (P1-07).
#[derive(Debug, Clone)]
pub struct DeferredEnvelopeRecord {
    pub event_id: String,
    pub epoch: u64,
    pub envelope: SignedRoomEnvelope,
    pub spool_seq: Option<u64>,
}

/// Durable `@mention` job row persisted atomically with the triggering event (P1-09).
#[derive(Debug, Clone)]
pub struct MentionJobRecord {
    pub event_id: String,
    pub room_agent_id: String,
    pub payload_json: String,
}

/// Durable `handoff.dispatch` job row for a locally mounted target agent (Phase 2).
#[derive(Debug, Clone)]
pub struct HandoffJobRecord {
    pub handoff_id: String,
    pub event_id: String,
    pub room_agent_id: String,
    pub payload_json: String,
}

/// Paginated P2P catch-up batch returned by `events_missing_for_paginated` (P1-10).
#[derive(Debug, Clone)]
pub struct PaginatedMissingBatch {
    pub envelopes: Vec<SignedRoomEnvelope>,
    pub has_more: bool,
    pub next_cursor: Option<String>,
}

/// Durable SQLite WAL event ledger for one Collab Room
/// (`.flint/collab/rooms/<room_id>/journal.sqlite3`).
pub struct RoomJournal {
    path: PathBuf,
    pub(crate) conn: Connection,
}

impl RoomJournal {
    /// Open or create the room SQLite ledger at `db_path` with WAL, busy timeout, and migrations.
    pub fn open(db_path: impl AsRef<Path>) -> CollabRoomResult<Self> {
        let path = db_path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(&path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(SCHEMA_SQL)?;
        migrate_schema(&conn)?;
        Ok(Self { path, conn })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Execute a closure inside a SQLite `BEGIN IMMEDIATE` transaction (P1-04, P1-05).
    /// Prevents read-then-write race conditions on `sender_seq`, invite consumption, and
    /// event+projection atomicity.
    pub fn with_immediate_tx<T>(
        &mut self,
        f: impl FnOnce(&Transaction<'_>) -> CollabRoomResult<T>,
    ) -> CollabRoomResult<T> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    pub fn save_meta(&self, meta: &RoomJournalMeta) -> CollabRoomResult<()> {
        save_meta_conn(&self.conn, meta)
    }

    pub fn load_meta(&self) -> CollabRoomResult<Option<RoomJournalMeta>> {
        load_meta_conn(&self.conn)
    }

    pub fn update_spool_cursor(
        &self,
        relay_generation: Option<&str>,
        spool_seq: u64,
    ) -> CollabRoomResult<()> {
        if let Some(gen_id) = relay_generation.filter(|s| !s.is_empty()) {
            let current_gen: Option<String> = self
                .conn
                .query_row(
                    "SELECT relay_generation FROM room_meta WHERE id = 1",
                    [],
                    |r| r.get(0),
                )
                .optional()?
                .flatten();
            if current_gen.as_deref() != Some(gen_id) {
                self.conn.execute(
                    "UPDATE room_meta SET relay_generation = ?1, last_spool_seq = ?2, updated_at = ?3 WHERE id = 1",
                    params![gen_id, spool_seq as i64, now_unix_secs()],
                )?;
                return Ok(());
            }
        }
        self.conn.execute(
            "UPDATE room_meta SET last_spool_seq = MAX(last_spool_seq, ?1), updated_at = ?2 WHERE id = 1",
            params![spool_seq as i64, now_unix_secs()],
        )?;
        Ok(())
    }

    /// Update relay generation when connecting; resets `last_spool_seq` to 0 if generation changed (P1-07).
    /// Returns `true` if the relay generation changed (signaling the caller to trigger SyncVector).
    pub fn observe_relay_generation(&self, relay_generation: &str) -> CollabRoomResult<bool> {
        if relay_generation.trim().is_empty() {
            return Ok(false);
        }
        let current: Option<String> = self
            .conn
            .query_row(
                "SELECT relay_generation FROM room_meta WHERE id = 1",
                [],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        if current.as_deref() == Some(relay_generation) {
            return Ok(false);
        }
        self.conn.execute(
            "UPDATE room_meta SET relay_generation = ?1, last_spool_seq = 0, updated_at = ?2 WHERE id = 1",
            params![relay_generation, now_unix_secs()],
        )?;
        Ok(current.is_some())
    }

    /// Store an epoch key. NEVER silently overwrites an existing epoch with a different key (P0-05).
    pub fn put_epoch_key(
        &self,
        epoch: u64,
        key: &[u8; 32],
        created_by: &str,
    ) -> CollabRoomResult<()> {
        put_epoch_key_conn(&self.conn, epoch, key, created_by)
    }

    pub fn get_epoch_key(&self, epoch: u64) -> CollabRoomResult<Option<[u8; 32]>> {
        get_epoch_key_conn(&self.conn, epoch)
    }

    pub fn all_epoch_keys(&self) -> CollabRoomResult<Vec<(u64, [u8; 32])>> {
        all_epoch_keys_conn(&self.conn)
    }

    pub fn upsert_member(&self, member: &MemberRecord) -> CollabRoomResult<()> {
        upsert_member_conn(&self.conn, member)
    }

    pub fn get_member(&self, device_id: &str) -> CollabRoomResult<Option<MemberRecord>> {
        get_member_conn(&self.conn, device_id)
    }

    pub fn list_members(&self) -> CollabRoomResult<Vec<MemberRecord>> {
        list_members_conn(&self.conn)
    }

    // -----------------------------------------------------------------------
    // Authoritative Local Agent Grants (physically separated from `members`, P0-03)
    // -----------------------------------------------------------------------

    pub fn upsert_local_agent_grant(&self, agent: &MountedAgentInfo) -> CollabRoomResult<()> {
        upsert_local_agent_grant_conn(&self.conn, agent)
    }

    pub fn get_local_agent_grant(
        &self,
        room_agent_id: &str,
    ) -> CollabRoomResult<Option<MountedAgentInfo>> {
        get_local_agent_grant_conn(&self.conn, room_agent_id)
    }

    pub fn list_local_agent_grants(&self) -> CollabRoomResult<Vec<MountedAgentInfo>> {
        list_local_agent_grants_conn(&self.conn)
    }

    // -----------------------------------------------------------------------
    // Invites, Pending Joins, Key Delivery Outbox, Deferred Envelopes, Mention Jobs
    // -----------------------------------------------------------------------

    pub fn save_pending_invite(
        &self,
        invite_id: &str,
        invite_secret_b64u: &str,
        target_device_id: Option<&str>,
        expires_at: i64,
        share_history: bool,
    ) -> CollabRoomResult<()> {
        self.conn.execute(
            "INSERT INTO pending_invites (
                invite_nonce, invite_secret_b64u, target_device_id, expires_at, share_history
             ) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                invite_id,
                invite_secret_b64u,
                target_device_id,
                expires_at,
                if share_history { 1 } else { 0 }
            ],
        )?;
        Ok(())
    }

    pub fn save_pending_join(
        &self,
        room_id: &str,
        inviter_device_id: &str,
        join_request: &JoinRequest,
    ) -> CollabRoomResult<()> {
        save_pending_join_conn(&self.conn, room_id, inviter_device_id, join_request)
    }

    pub fn load_pending_join(&self, room_id: &str) -> CollabRoomResult<Option<PendingJoinRecord>> {
        let row: Option<(String, String)> = self
            .conn
            .query_row(
                "SELECT inviter_device_id, join_request_json FROM pending_joins WHERE room_id = ?1",
                params![room_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        match row {
            Some((inviter_device_id, raw)) => {
                let join_request: JoinRequest = serde_json::from_str(&raw)?;
                Ok(Some(PendingJoinRecord {
                    room_id: room_id.to_string(),
                    inviter_device_id,
                    join_request,
                }))
            }
            None => Ok(None),
        }
    }

    pub fn clear_pending_join(&self, room_id: &str) -> CollabRoomResult<()> {
        clear_pending_join_conn(&self.conn, room_id)
    }

    pub fn list_pending_key_deliveries(
        &self,
        recipient_device_id: Option<&str>,
    ) -> CollabRoomResult<Vec<PendingKeyDelivery>> {
        let mut out = Vec::new();
        let sql = if recipient_device_id.is_some() {
            "SELECT id, recipient_device_id, epoch, key_envelope_json
             FROM pending_key_deliveries
             WHERE acked_at IS NULL AND recipient_device_id = ?1
             ORDER BY epoch ASC, id ASC"
        } else {
            "SELECT id, recipient_device_id, epoch, key_envelope_json
             FROM pending_key_deliveries
             WHERE acked_at IS NULL
             ORDER BY epoch ASC, id ASC"
        };
        let mut stmt = self.conn.prepare(sql)?;
        let mut rows = if let Some(recipient) = recipient_device_id {
            stmt.query(params![recipient])?
        } else {
            stmt.query([])?
        };
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            let recipient: String = row.get(1)?;
            let epoch = row.get::<_, i64>(2)?.max(0) as u64;
            let raw: String = row.get(3)?;
            if let Ok(envelope) = serde_json::from_str::<KeyEnvelope>(&raw) {
                out.push(PendingKeyDelivery {
                    id,
                    recipient_device_id: recipient,
                    epoch,
                    envelope,
                });
            }
        }
        Ok(out)
    }

    pub fn ack_key_delivery(
        &self,
        recipient_device_id: &str,
        epoch: u64,
    ) -> CollabRoomResult<usize> {
        self.ack_key_delivery_bound(recipient_device_id, epoch, None, &[])
    }

    /// Delivery-bound ACK updating ONLY the exact matching envelope digest,
    /// never accepting unsigned/digest-less ACKs or sweeping unrelated deliveries (P1-R03, BL-P1-1).
    pub fn ack_key_delivery_bound(
        &self,
        recipient_device_id: &str,
        epoch: u64,
        envelope_digest: Option<&str>,
        acked_epochs: &[u64],
    ) -> CollabRoomResult<usize> {
        let Some(digest) = envelope_digest.map(str::trim).filter(|d| !d.is_empty()) else {
            return Err(CollabRoomError::PermissionDenied(
                "delivery-bound ACK requires a non-empty envelope_digest".to_string(),
            ));
        };
        let now = now_unix_secs();
        let exact = self.conn.execute(
            "UPDATE pending_key_deliveries
             SET acked_at = ?1
             WHERE recipient_device_id = ?2 AND envelope_digest = ?3 AND acked_at IS NULL",
            params![now, recipient_device_id, digest],
        )?;
        let n = if exact > 0 {
            exact
        } else {
            // Backward compat for legacy rows written before envelope_digest column existed.
            self.conn.execute(
                "UPDATE pending_key_deliveries
                 SET acked_at = ?1
                 WHERE recipient_device_id = ?2 AND epoch = ?3 AND envelope_digest = '' AND acked_at IS NULL",
                params![now, recipient_device_id, epoch as i64],
            )?
        };
        for &ep in acked_epochs {
            let _ = self.conn.execute(
                "UPDATE pending_key_deliveries
                 SET acked_at = ?1
                 WHERE recipient_device_id = ?2 AND epoch = ?3 AND acked_at IS NULL",
                params![now, recipient_device_id, ep as i64],
            );
        }
        // Only mark the invite whose admission_epoch matches the acknowledged epoch(s).
        let mut epochs_to_mark: Vec<u64> = acked_epochs.to_vec();
        if !epochs_to_mark.contains(&epoch) {
            epochs_to_mark.push(epoch);
        }
        for ep in epochs_to_mark {
            let _ = self.conn.execute(
                "UPDATE pending_invites
                 SET key_delivered_at = COALESCE(key_delivered_at, ?1)
                 WHERE consumed_by = ?2 AND key_delivered_at IS NULL
                   AND revoked_at IS NULL
                   AND (admission_epoch = ?3 OR admission_epoch IS NULL)",
                params![now, recipient_device_id, ep as i64],
            );
        }
        Ok(n)
    }

    pub fn store_deferred_envelope(
        &self,
        envelope: &SignedRoomEnvelope,
        spool_seq: Option<u64>,
    ) -> CollabRoomResult<()> {
        store_deferred_envelope_conn(&self.conn, envelope, spool_seq)
    }

    /// Peek deferred envelopes whose epoch is `<= max_epoch` WITHOUT deleting them (P1-R02).
    /// Deletion happens atomically inside the same `BEGIN IMMEDIATE` transaction that commits the event.
    pub fn list_deferred_envelopes_up_to(
        &self,
        max_epoch: u64,
    ) -> CollabRoomResult<Vec<DeferredEnvelopeRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT event_id, epoch, raw_envelope_json, spool_seq
             FROM deferred_envelopes
             WHERE epoch <= ?1
             ORDER BY epoch ASC, received_at ASC",
        )?;
        let mut rows = stmt.query(params![max_epoch as i64])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let event_id: String = row.get(0)?;
            let epoch = row.get::<_, i64>(1)?.max(0) as u64;
            let raw: String = row.get(2)?;
            let spool_seq = row.get::<_, Option<i64>>(3)?.map(|s| s.max(0) as u64);
            if let Ok(envelope) = serde_json::from_str::<SignedRoomEnvelope>(&raw) {
                out.push(DeferredEnvelopeRecord {
                    event_id,
                    epoch,
                    envelope,
                    spool_seq,
                });
            }
        }
        Ok(out)
    }

    pub fn list_unconfirmed_rotations(&self) -> CollabRoomResult<Vec<PendingRotationRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, old_tag, new_tag, rotation_seq, revoked, event_json, confirmed
             FROM local_rotations
             WHERE confirmed = 0
             ORDER BY rotation_seq ASC, id ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let id: i64 = row.get(0)?;
            let old_tag: String = row.get(1)?;
            let new_tag: String = row.get(2)?;
            let rotation_seq = row.get::<_, i64>(3)?.max(0) as u64;
            let revoked_raw: String = row.get(4)?;
            let event_raw: String = row.get(5)?;
            let confirmed = row.get::<_, i64>(6)? != 0;
            let revoked_device_ids: Vec<String> =
                serde_json::from_str(&revoked_raw).unwrap_or_default();
            if let Ok(event_envelope) = serde_json::from_str::<SignedRoomEnvelope>(&event_raw) {
                out.push(PendingRotationRecord {
                    id,
                    old_tag,
                    new_tag,
                    rotation_seq,
                    revoked_device_ids,
                    event_envelope,
                    confirmed,
                });
            }
        }
        Ok(out)
    }

    pub fn confirm_rotation(&self, new_tag: &str, rotation_seq: u64) -> CollabRoomResult<usize> {
        let n = self.conn.execute(
            "UPDATE local_rotations SET confirmed = 1
             WHERE new_tag = ?1 OR (rotation_seq > 0 AND rotation_seq <= ?2)",
            params![new_tag, rotation_seq as i64],
        )?;
        Ok(n)
    }

    pub fn list_pending_broadcasts(&self) -> CollabRoomResult<Vec<(String, SignedRoomEnvelope)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT event_id, envelope FROM pending_broadcasts ORDER BY rowid ASC")?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let event_id: String = row.get(0)?;
            let raw: String = row.get(1)?;
            if let Ok(env) = serde_json::from_str::<SignedRoomEnvelope>(&raw) {
                out.push((event_id, env));
            }
        }
        Ok(out)
    }

    pub fn delete_pending_broadcast(&self, event_id: &str) -> CollabRoomResult<()> {
        self.conn.execute(
            "DELETE FROM pending_broadcasts WHERE event_id = ?1",
            params![event_id],
        )?;
        Ok(())
    }

    pub fn list_pending_mention_jobs(&self) -> CollabRoomResult<Vec<MentionJobRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT event_id, room_agent_id, payload_json
             FROM mention_jobs
             WHERE status = 'pending'
             ORDER BY created_at ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            out.push(MentionJobRecord {
                event_id: row.get(0)?,
                room_agent_id: row.get(1)?,
                payload_json: row.get(2)?,
            });
        }
        Ok(out)
    }

    pub fn mark_mention_job_status(
        &self,
        event_id: &str,
        room_agent_id: &str,
        status: &str,
    ) -> CollabRoomResult<()> {
        self.conn.execute(
            "UPDATE mention_jobs SET status = ?1, completed_at = ?2
             WHERE event_id = ?3 AND room_agent_id = ?4",
            params![status, now_unix_secs(), event_id, room_agent_id],
        )?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Gap-Free SyncVector & Paginated Catch-up (P1-06, P1-10)
    // -----------------------------------------------------------------------

    /// Compute the gap-free `SyncVector` (contiguous watermark + `received_above`) (P1-06).
    pub fn sync_vector(&self) -> CollabRoomResult<SyncVector> {
        let mut stmt = self.conn.prepare(
            "SELECT sender_device_id, sender_seq
             FROM events
             ORDER BY sender_device_id ASC, sender_seq ASC",
        )?;
        let mut rows = stmt.query([])?;
        let mut vec = SyncVector::new();
        while let Some(row) = rows.next()? {
            let sender: String = row.get(0)?;
            let seq = row.get::<_, i64>(1)?.max(0) as u64;
            vec.observe(sender, seq);
        }
        Ok(vec)
    }

    /// Return all stored signed envelopes missing from `peer_vector`, causally ordered.
    pub fn events_missing_for(
        &self,
        peer_vector: &SyncVector,
    ) -> CollabRoomResult<Vec<SignedRoomEnvelope>> {
        let mut all = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let page = self.events_missing_for_paginated(
                peer_vector,
                usize::MAX / 2,
                cursor.as_deref(),
            )?;
            all.extend(page.envelopes);
            if !page.has_more {
                break;
            }
            cursor = page.next_cursor;
            if cursor.is_none() {
                break;
            }
        }
        Ok(all)
    }

    /// Return a strictly byte-bounded page of stored signed envelopes missing from `peer_vector` (P1-10, P1-R07).
    /// `after_cursor` has the format `"<hlc>|<event_id>"`.
    /// Accounts for outer `DirectSignal` + `SyncVectorBatch` JSON wrapper overhead and enforces
    /// the frame limit on EVERY record including the first.
    pub fn events_missing_for_paginated(
        &self,
        peer_vector: &SyncVector,
        max_bytes: usize,
        after_cursor: Option<&str>,
    ) -> CollabRoomResult<PaginatedMissingBatch> {
        const FRAME_ENVELOPE_OVERHEAD: usize = 512;
        const HARD_MAX_BATCH_BYTES: usize = 1024 * 1024;
        let budget = max_bytes.clamp(4 * 1024, HARD_MAX_BATCH_BYTES);
        let parsed_cursor = after_cursor.and_then(|c| c.split_once('|'));

        let mut stmt = if parsed_cursor.is_some() {
            self.conn.prepare(
                "SELECT sender_device_id, sender_seq, hlc, event_id, raw_envelope_json
                 FROM events
                 WHERE (hlc > ?1) OR (hlc = ?1 AND event_id > ?2)
                 ORDER BY hlc ASC, event_id ASC",
            )?
        } else {
            self.conn.prepare(
                "SELECT sender_device_id, sender_seq, hlc, event_id, raw_envelope_json
                 FROM events
                 ORDER BY hlc ASC, event_id ASC",
            )?
        };

        let mut rows = if let Some((c_hlc, c_eid)) = parsed_cursor {
            stmt.query(params![c_hlc, c_eid])?
        } else {
            stmt.query([])?
        };

        let mut out = Vec::new();
        let mut used_bytes = FRAME_ENVELOPE_OVERHEAD;
        let mut last_cursor: Option<String> = None;
        let mut has_more = false;

        while let Some(row) = rows.next()? {
            let sender: String = row.get(0)?;
            let seq = row.get::<_, i64>(1)?.max(0) as u64;
            if !peer_vector.is_missing(&sender, seq) {
                continue;
            }
            let hlc: String = row.get(2)?;
            let event_id: String = row.get(3)?;
            let raw: String = row.get(4)?;
            let entry_bytes = raw.len() + 2; // JSON array comma + framing

            if used_bytes + entry_bytes > budget {
                if out.is_empty() {
                    // Even the first record exceeds budget: if it fits within HARD_MAX_BATCH_BYTES
                    // when caller chose a tiny budget, advance cursor or refuse oversized frame.
                    if FRAME_ENVELOPE_OVERHEAD + entry_bytes > HARD_MAX_BATCH_BYTES {
                        // Skip permanently un-transmittable corrupted record without deadlocking sync.
                        last_cursor = Some(format!("{hlc}|{event_id}"));
                        continue;
                    }
                } else {
                    has_more = true;
                    break;
                }
            }
            if let Ok(env) = serde_json::from_str::<SignedRoomEnvelope>(&raw) {
                used_bytes += entry_bytes;
                last_cursor = Some(format!("{hlc}|{event_id}"));
                out.push(env);
            }
        }

        Ok(PaginatedMissingBatch {
            envelopes: out,
            has_more,
            next_cursor: if has_more { last_cursor } else { None },
        })
    }

    // -----------------------------------------------------------------------
    // Timeline & Topics (P2-04: latest-N reversed to ASC)
    // -----------------------------------------------------------------------

    /// Project the **latest `limit`** causally ordered timeline items (optionally filtered by
    /// `thread_id`), returned in ascending chronological `(hlc, event_id)` order (P2-04).
    pub fn list_timeline(
        &self,
        thread_id: Option<&str>,
        limit: usize,
    ) -> CollabRoomResult<Vec<TimelineItem>> {
        let limit_i64 = limit.clamp(1, 500) as i64;
        let is_main_thread = thread_id == Some("main");
        let sql = if is_main_thread {
            "SELECT event_id, room_id, epoch, sender_device_id, sender_seq, hlc,
                    kind, thread_id, schema_version, decrypted_payload_json, received_at
             FROM events
             WHERE thread_id IS NULL OR thread_id = 'main'
             ORDER BY hlc DESC, event_id DESC
             LIMIT ?1"
        } else if thread_id.is_some() {
            "SELECT event_id, room_id, epoch, sender_device_id, sender_seq, hlc,
                    kind, thread_id, schema_version, decrypted_payload_json, received_at
             FROM events
             WHERE thread_id = ?1
             ORDER BY hlc DESC, event_id DESC
             LIMIT ?2"
        } else {
            "SELECT event_id, room_id, epoch, sender_device_id, sender_seq, hlc,
                    kind, thread_id, schema_version, decrypted_payload_json, received_at
             FROM events
             ORDER BY hlc DESC, event_id DESC
             LIMIT ?1"
        };

        let mut stmt = self.conn.prepare(sql)?;
        let mut out = Vec::new();
        let mut rows = if is_main_thread {
            stmt.query(params![limit_i64])?
        } else if let Some(tid) = thread_id {
            stmt.query(params![tid, limit_i64])?
        } else {
            stmt.query(params![limit_i64])?
        };
        while let Some(row) = rows.next()? {
            let event_id: String = row.get(0)?;
            let room_id: String = row.get(1)?;
            let epoch = row.get::<_, i64>(2)?.max(0) as u64;
            let sender_device_id: String = row.get(3)?;
            let sender_seq = row.get::<_, i64>(4)?.max(0) as u64;
            let hlc: String = row.get(5)?;
            let kind: String = row.get(6)?;
            let thread_id: Option<String> = row.get(7)?;
            let schema_version = row.get::<_, i64>(8)?.max(1) as u32;
            let payload_raw: String = row.get(9)?;
            let received_at: i64 = row.get(10)?;

            let payload: RoomEventPayload = serde_json::from_str(&payload_raw).unwrap_or_else(|_| {
                RoomEventPayload {
                    schema_version,
                    kind: kind.clone(),
                    data: serde_json::json!({ "degraded": true }),
                }
            });
            let degraded = !payload.is_supported_for_projection();
            out.push(TimelineItem {
                event_id,
                room_id,
                epoch,
                sender_device_id,
                sender_seq,
                hlc,
                kind,
                thread_id,
                schema_version,
                payload,
                degraded,
                received_at,
            });
        }
        // Reverse DESC window back into chronological ASC order for rendering.
        out.reverse();
        Ok(out)
    }

    pub fn list_topics(&self) -> CollabRoomResult<Vec<TopicSummary>> {
        let mut stmt = self.conn.prepare(
            "SELECT COALESCE(thread_id, 'main') AS tid, COUNT(*) AS cnt, MAX(hlc) AS max_hlc
             FROM events
             WHERE kind = 'chat.message'
             GROUP BY tid
             ORDER BY max_hlc DESC",
        )?;
        let mut rows = stmt.query([])?;
        let mut topics = Vec::new();
        while let Some(row) = rows.next()? {
            let tid: String = row.get(0)?;
            let cnt = row.get::<_, i64>(1)?.max(0) as usize;
            let latest_hlc: String = row.get(2)?;
            let latest_event_id: String = self
                .conn
                .query_row(
                    "SELECT event_id FROM events
                     WHERE COALESCE(thread_id, 'main') = ?1 AND hlc = ?2
                     ORDER BY event_id DESC LIMIT 1",
                    params![&tid, &latest_hlc],
                    |r| r.get(0),
                )
                .optional()?
                .unwrap_or_default();
            topics.push(TopicSummary {
                thread_id: tid,
                message_count: cnt,
                latest_hlc,
                latest_event_id,
            });
        }
        Ok(topics)
    }

    /// Atomically fetch or create a persisted local session ID for `(room_agent_id, thread_key)` (P2-05).
    /// Returns `(local_session_id, reused_existing)`.
    pub fn get_or_create_agent_session(
        &mut self,
        room_agent_id: &str,
        thread_key: &str,
        candidate_new_session_id: &str,
    ) -> CollabRoomResult<(String, bool)> {
        self.with_immediate_tx(|tx| {
            let existing: Option<String> = tx
                .query_row(
                    "SELECT local_session_id FROM agent_sessions
                     WHERE room_agent_id = ?1 AND thread_key = ?2",
                    params![room_agent_id, thread_key],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(sid) = existing {
                return Ok((sid, true));
            }
            tx.execute(
                "INSERT INTO agent_sessions (room_agent_id, thread_key, local_session_id, updated_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    room_agent_id,
                    thread_key,
                    candidate_new_session_id,
                    now_unix_secs()
                ],
            )?;
            Ok((candidate_new_session_id.to_string(), false))
        })
    }

    pub fn get_agent_session(
        &self,
        room_agent_id: &str,
        thread_key: &str,
    ) -> CollabRoomResult<Option<String>> {
        let session_id: Option<String> = self
            .conn
            .query_row(
                "SELECT local_session_id FROM agent_sessions
                 WHERE room_agent_id = ?1 AND thread_key = ?2",
                params![room_agent_id, thread_key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(session_id)
    }

    pub fn set_agent_session(
        &self,
        room_agent_id: &str,
        thread_key: &str,
        local_session_id: &str,
    ) -> CollabRoomResult<()> {
        self.conn.execute(
            "INSERT INTO agent_sessions (room_agent_id, thread_key, local_session_id, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(room_agent_id, thread_key) DO UPDATE SET
                local_session_id = excluded.local_session_id,
                updated_at = excluded.updated_at",
            params![
                room_agent_id,
                thread_key,
                local_session_id,
                now_unix_secs()
            ],
        )?;
        Ok(())
    }

    pub fn event_count(&self) -> CollabRoomResult<usize> {
        let cnt: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?;
        Ok(cnt.max(0) as usize)
    }

    // -----------------------------------------------------------------------
    // Phase 2 Projections: room_items / room_artifacts / room_handoffs / room_autopilot_runs
    // -----------------------------------------------------------------------

    pub fn list_items(&self) -> CollabRoomResult<Vec<RoomItemView>> {
        list_items_conn(&self.conn)
    }

    pub fn list_artifacts(&self) -> CollabRoomResult<Vec<RoomArtifactView>> {
        list_artifacts_conn(&self.conn)
    }

    pub fn list_handoffs(&self) -> CollabRoomResult<Vec<RoomHandoffView>> {
        list_handoffs_conn(&self.conn)
    }

    pub fn get_autopilot_state(&self) -> CollabRoomResult<Option<RoomAutopilotStateView>> {
        get_autopilot_state_conn(&self.conn)
    }

    pub fn list_pending_handoff_jobs(&self) -> CollabRoomResult<Vec<HandoffJobRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT handoff_id, event_id, room_agent_id, payload_json
             FROM handoff_jobs
             WHERE status = 'pending'
             ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(HandoffJobRecord {
                handoff_id: r.get(0)?,
                event_id: r.get(1)?,
                room_agent_id: r.get(2)?,
                payload_json: r.get(3)?,
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    pub fn mark_handoff_job_status(
        &self,
        handoff_id: &str,
        room_agent_id: &str,
        status: &str,
    ) -> CollabRoomResult<()> {
        self.conn.execute(
            "UPDATE handoff_jobs SET status = ?1, completed_at = ?2
             WHERE handoff_id = ?3 AND room_agent_id = ?4",
            params![status, now_unix_secs(), handoff_id, room_agent_id],
        )?;
        Ok(())
    }
}

// ============================================================================
// Transactional Connection Helpers (accepting `&Connection` or `&Transaction`)
// ============================================================================

pub(crate) fn save_meta_conn(conn: &Connection, meta: &RoomJournalMeta) -> CollabRoomResult<()> {
    let relay_urls_json = serde_json::to_string(&meta.relay_urls)?;
    let git_collab_json = meta
        .git_collab
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    let playbook_json = meta
        .playbook
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    conn.execute(
        "INSERT INTO room_meta (
            id, room_id, name, description, project_slug, current_epoch,
            routing_key_b64u, routing_generation, relay_urls_json, git_collab_json, playbook_json, status,
            inviter_device_id, inviter_x25519, last_spool_seq, relay_generation,
            created_at, updated_at
         ) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
         ON CONFLICT(id) DO UPDATE SET
            room_id = excluded.room_id,
            name = excluded.name,
            description = excluded.description,
            project_slug = excluded.project_slug,
            current_epoch = excluded.current_epoch,
            routing_key_b64u = excluded.routing_key_b64u,
            routing_generation = excluded.routing_generation,
            relay_urls_json = excluded.relay_urls_json,
            git_collab_json = excluded.git_collab_json,
            playbook_json = excluded.playbook_json,
            status = excluded.status,
            inviter_device_id = excluded.inviter_device_id,
            inviter_x25519 = excluded.inviter_x25519,
            last_spool_seq = excluded.last_spool_seq,
            relay_generation = excluded.relay_generation,
            updated_at = excluded.updated_at",
        params![
            meta.room_id,
            meta.name,
            meta.description,
            meta.project_slug,
            meta.current_epoch as i64,
            meta.routing_key_b64u,
            meta.routing_generation.max(1) as i64,
            relay_urls_json,
            git_collab_json,
            playbook_json,
            meta.status,
            meta.inviter_device_id,
            meta.inviter_x25519,
            meta.last_spool_seq as i64,
            meta.relay_generation,
            meta.created_at,
            meta.updated_at,
        ],
    )?;
    Ok(())
}

pub(crate) fn load_meta_conn(conn: &Connection) -> CollabRoomResult<Option<RoomJournalMeta>> {
    let row = conn
        .query_row(
            "SELECT room_id, name, description, project_slug, current_epoch,
                    routing_key_b64u, routing_generation, relay_urls_json, git_collab_json,
                    playbook_json, status,
                    inviter_device_id, inviter_x25519, last_spool_seq, relay_generation,
                    created_at, updated_at
             FROM room_meta WHERE id = 1",
            [],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, Option<String>>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, String>(10)?,
                    row.get::<_, Option<String>>(11)?,
                    row.get::<_, Option<String>>(12)?,
                    row.get::<_, i64>(13)?,
                    row.get::<_, Option<String>>(14)?,
                    row.get::<_, i64>(15)?,
                    row.get::<_, i64>(16)?,
                ))
            },
        )
        .optional()?;

    let Some((
        room_id,
        name,
        description,
        project_slug,
        current_epoch,
        routing_key_b64u,
        routing_generation,
        relay_urls_raw,
        git_collab_raw,
        playbook_raw,
        status,
        inviter_device_id,
        inviter_x25519,
        last_spool_seq,
        relay_generation,
        created_at,
        updated_at,
    )) = row
    else {
        return Ok(None);
    };

    let relay_urls: Vec<String> = serde_json::from_str(&relay_urls_raw).unwrap_or_default();
    let git_collab: Option<GitCollabMetadata> = git_collab_raw
        .as_deref()
        .and_then(|raw| serde_json::from_str(raw).ok());
    let playbook: Option<RoomPlaybook> = playbook_raw
        .as_deref()
        .and_then(|raw| serde_json::from_str(raw).ok());

    Ok(Some(RoomJournalMeta {
        room_id,
        name,
        description,
        project_slug,
        current_epoch: current_epoch.max(0) as u64,
        routing_key_b64u,
        routing_generation: routing_generation.max(1) as u64,
        relay_urls,
        git_collab,
        playbook,
        status,
        inviter_device_id,
        inviter_x25519,
        last_spool_seq: last_spool_seq.max(0) as u64,
        relay_generation,
        created_at,
        updated_at,
    }))
}

/// Insert an epoch key; refuses to silently overwrite an existing epoch with a different key (P0-05).
pub(crate) fn put_epoch_key_conn(
    conn: &Connection,
    epoch: u64,
    key: &[u8; 32],
    created_by: &str,
) -> CollabRoomResult<()> {
    let encoded = b64u_encode(key);
    let existing: Option<String> = conn
        .query_row(
            "SELECT key_b64u FROM epoch_keys WHERE epoch = ?1",
            params![epoch as i64],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(prev) = existing {
        if constant_time_eq(prev.as_bytes(), encoded.as_bytes()) {
            return Ok(());
        }
        return Err(CollabRoomError::InvalidState(format!(
            "conflicting epoch key for epoch {epoch}; silent overwrite is forbidden"
        )));
    }
    conn.execute(
        "INSERT INTO epoch_keys (epoch, key_b64u, created_at, created_by)
         VALUES (?1, ?2, ?3, ?4)",
        params![epoch as i64, encoded, now_unix_secs(), created_by],
    )?;
    Ok(())
}

pub(crate) fn get_epoch_key_conn(
    conn: &Connection,
    epoch: u64,
) -> CollabRoomResult<Option<[u8; 32]>> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT key_b64u FROM epoch_keys WHERE epoch = ?1",
            params![epoch as i64],
            |row| row.get(0),
        )
        .optional()?;
    match raw {
        Some(b64u) => Ok(Some(
            b64u_decode_array::<32>(&b64u, "stored_epoch_key")
                .map_err(flint_collab_protocol::CollabProtocolError::from)?,
        )),
        None => Ok(None),
    }
}

pub(crate) fn all_epoch_keys_conn(conn: &Connection) -> CollabRoomResult<Vec<(u64, [u8; 32])>> {
    let mut stmt = conn.prepare("SELECT epoch, key_b64u FROM epoch_keys ORDER BY epoch ASC")?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let epoch = row.get::<_, i64>(0)?.max(0) as u64;
        let b64u: String = row.get(1)?;
        let key = b64u_decode_array::<32>(&b64u, "stored_epoch_key")
            .map_err(flint_collab_protocol::CollabProtocolError::from)?;
        out.push((epoch, key));
    }
    Ok(out)
}

pub(crate) fn upsert_member_conn(conn: &Connection, member: &MemberRecord) -> CollabRoomResult<()> {
    let role_str = serde_json::to_string(&member.role)?;
    let agents_json = serde_json::to_string(&member.mounted_agents)?;
    conn.execute(
        "INSERT INTO members (
            device_id, principal_id, x25519_pub, display_name, role_json,
            active, joined_epoch, removed_epoch, mounted_agents_json
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(device_id) DO UPDATE SET
            principal_id = excluded.principal_id,
            x25519_pub = CASE WHEN excluded.x25519_pub != '' THEN excluded.x25519_pub ELSE members.x25519_pub END,
            display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE members.display_name END,
            role_json = excluded.role_json,
            active = excluded.active,
            joined_epoch = CASE WHEN members.active = 0 AND excluded.active = 1 THEN excluded.joined_epoch ELSE MIN(members.joined_epoch, excluded.joined_epoch) END,
            removed_epoch = excluded.removed_epoch,
            mounted_agents_json = excluded.mounted_agents_json",
        params![
            member.device_id,
            member.principal_id,
            member.x25519_pub,
            member.display_name,
            role_str,
            if member.active { 1 } else { 0 },
            member.joined_epoch as i64,
            member.removed_epoch.map(|e| e as i64),
            agents_json,
        ],
    )?;
    Ok(())
}

pub(crate) fn get_member_conn(
    conn: &Connection,
    device_id: &str,
) -> CollabRoomResult<Option<MemberRecord>> {
    let row = conn
        .query_row(
            "SELECT device_id, principal_id, x25519_pub, display_name, role_json,
                    active, joined_epoch, removed_epoch, mounted_agents_json
             FROM members WHERE device_id = ?1",
            params![device_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, Option<i64>>(7)?,
                    row.get::<_, String>(8)?,
                ))
            },
        )
        .optional()?;
    Ok(row.map(parse_member_row))
}

pub(crate) fn list_members_conn(conn: &Connection) -> CollabRoomResult<Vec<MemberRecord>> {
    let mut stmt = conn.prepare(
        "SELECT device_id, principal_id, x25519_pub, display_name, role_json,
                active, joined_epoch, removed_epoch, mounted_agents_json
         FROM members ORDER BY active DESC, joined_epoch ASC, device_id ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, i64>(6)?,
            row.get::<_, Option<i64>>(7)?,
            row.get::<_, String>(8)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(parse_member_row(row?));
    }
    Ok(out)
}

pub(crate) fn upsert_local_agent_grant_conn(
    conn: &Connection,
    agent: &MountedAgentInfo,
) -> CollabRoomResult<()> {
    let role_tags_json = serde_json::to_string(&agent.role_tags)?;
    let capabilities_json = serde_json::to_string(&agent.capabilities)?;
    conn.execute(
        "INSERT INTO local_agent_grants (
            room_agent_id, principal_id, assistant_id, display_name, engine_type,
            role_tags_json, access_tier, offline_access_tier, priority,
            allow_project_memory_read, role_preset, endpoint_slug,
            acp_client_id, capabilities_json, self_owned_trusted, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT(room_agent_id) DO UPDATE SET
            principal_id = excluded.principal_id,
            assistant_id = excluded.assistant_id,
            display_name = excluded.display_name,
            engine_type = excluded.engine_type,
            role_tags_json = excluded.role_tags_json,
            access_tier = excluded.access_tier,
            offline_access_tier = excluded.offline_access_tier,
            priority = excluded.priority,
            allow_project_memory_read = excluded.allow_project_memory_read,
            role_preset = excluded.role_preset,
            endpoint_slug = excluded.endpoint_slug,
            acp_client_id = excluded.acp_client_id,
            capabilities_json = excluded.capabilities_json,
            self_owned_trusted = excluded.self_owned_trusted,
            updated_at = excluded.updated_at",
        params![
            agent.room_agent_id,
            agent.principal_id,
            agent.assistant_id,
            agent.display_name,
            agent.engine_type,
            role_tags_json,
            agent.access_tier.as_str(),
            agent.offline_access_tier.as_str(),
            agent.priority as i64,
            if agent.allow_project_memory_read { 1 } else { 0 },
            agent.role_preset,
            agent.endpoint_slug,
            agent.acp_client_id,
            capabilities_json,
            if agent.self_owned_trusted { 1 } else { 0 },
            now_unix_secs(),
        ],
    )?;
    Ok(())
}

pub(crate) fn delete_local_agent_grant_conn(
    conn: &Connection,
    room_agent_id: &str,
) -> CollabRoomResult<bool> {
    let affected = conn.execute(
        "DELETE FROM local_agent_grants WHERE room_agent_id = ?1",
        params![room_agent_id],
    )?;
    conn.execute(
        "DELETE FROM local_bindings WHERE room_agent_id = ?1",
        params![room_agent_id],
    )?;
    conn.execute(
        "DELETE FROM agent_sessions WHERE room_agent_id = ?1",
        params![room_agent_id],
    )?;
    conn.execute(
        "UPDATE mention_jobs SET status = 'revoked', completed_at = ?2
         WHERE room_agent_id = ?1 AND status IN ('pending', 'running')",
        params![room_agent_id, now_unix_secs()],
    )?;
    Ok(affected > 0)
}

pub(crate) fn get_local_agent_grant_conn(
    conn: &Connection,
    room_agent_id: &str,
) -> CollabRoomResult<Option<MountedAgentInfo>> {
    let row = conn
        .query_row(
            "SELECT room_agent_id, principal_id, assistant_id, display_name, engine_type,
                    role_tags_json, access_tier, offline_access_tier, priority,
                    allow_project_memory_read, role_preset, endpoint_slug,
                    acp_client_id, capabilities_json, self_owned_trusted
             FROM local_agent_grants WHERE room_agent_id = ?1",
            params![room_agent_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, i64>(8)?,
                    r.get::<_, i64>(9)?,
                    r.get::<_, Option<String>>(10)?,
                    r.get::<_, Option<String>>(11)?,
                    r.get::<_, Option<String>>(12)?,
                    r.get::<_, String>(13)?,
                    r.get::<_, i64>(14)?,
                ))
            },
        )
        .optional()?;
    Ok(row.map(parse_local_agent_grant_row))
}

pub(crate) fn list_local_agent_grants_conn(
    conn: &Connection,
) -> CollabRoomResult<Vec<MountedAgentInfo>> {
    let mut stmt = conn.prepare(
        "SELECT room_agent_id, principal_id, assistant_id, display_name, engine_type,
                role_tags_json, access_tier, offline_access_tier, priority,
                allow_project_memory_read, role_preset, endpoint_slug,
                acp_client_id, capabilities_json, self_owned_trusted
         FROM local_agent_grants ORDER BY priority ASC, room_agent_id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, String>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, String>(7)?,
            r.get::<_, i64>(8)?,
            r.get::<_, i64>(9)?,
            r.get::<_, Option<String>>(10)?,
            r.get::<_, Option<String>>(11)?,
            r.get::<_, Option<String>>(12)?,
            r.get::<_, String>(13)?,
            r.get::<_, i64>(14)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(parse_local_agent_grant_row(row?));
    }
    Ok(out)
}

pub(crate) fn load_pending_invite_conn(
    conn: &Connection,
    invite_id: &str,
) -> CollabRoomResult<Option<PendingInviteRecord>> {
    let row = conn
        .query_row(
            "SELECT invite_nonce, invite_secret_b64u, target_device_id, expires_at,
                    share_history, consumed_by, consumed_at, key_delivered_at,
                    admission_epoch, admission_key_envelope_json, admission_event_json, revoked_at
             FROM pending_invites WHERE invite_nonce = ?1",
            params![invite_id],
            |r| {
                Ok(PendingInviteRecord {
                    invite_id: r.get(0)?,
                    invite_secret_b64u: r.get(1)?,
                    target_device_id: r.get(2)?,
                    expires_at: r.get(3)?,
                    share_history: r.get::<_, i64>(4)? != 0,
                    consumed_by: r.get(5)?,
                    consumed_at: r.get(6)?,
                    key_delivered_at: r.get(7)?,
                    admission_epoch: r.get::<_, Option<i64>>(8)?.map(|e| e.max(0) as u64),
                    admission_key_envelope_json: r.get(9)?,
                    admission_event_json: r.get(10)?,
                    revoked_at: r.get(11)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub(crate) fn mark_invite_consumed_conn(
    conn: &Connection,
    invite_id: &str,
    joiner_device_id: &str,
    now_secs: i64,
) -> CollabRoomResult<bool> {
    let changed = conn.execute(
        "UPDATE pending_invites SET consumed_by = ?1, consumed_at = ?2
         WHERE invite_nonce = ?3 AND consumed_by IS NULL AND revoked_at IS NULL",
        params![joiner_device_id, now_secs, invite_id],
    )?;
    Ok(changed == 1)
}

pub(crate) fn save_invite_admission_conn(
    conn: &Connection,
    invite_id: &str,
    admission_epoch: u64,
    key_envelope: &KeyEnvelope,
    member_event_envelope: &SignedRoomEnvelope,
) -> CollabRoomResult<()> {
    let ke_json = serde_json::to_string(key_envelope)?;
    let ev_json = serde_json::to_string(member_event_envelope)?;
    conn.execute(
        "UPDATE pending_invites
         SET admission_epoch = ?1, admission_key_envelope_json = ?2, admission_event_json = ?3
         WHERE invite_nonce = ?4",
        params![admission_epoch as i64, ke_json, ev_json, invite_id],
    )?;
    Ok(())
}

pub(crate) fn store_deferred_envelope_conn(
    conn: &Connection,
    envelope: &SignedRoomEnvelope,
    spool_seq: Option<u64>,
) -> CollabRoomResult<()> {
    let raw = serde_json::to_string(envelope)?;
    conn.execute(
        "INSERT OR IGNORE INTO deferred_envelopes (event_id, epoch, raw_envelope_json, spool_seq, received_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            envelope.event_id,
            envelope.epoch as i64,
            raw,
            spool_seq.map(|s| s as i64),
            now_unix_secs()
        ],
    )?;
    Ok(())
}

pub(crate) fn delete_deferred_envelope_conn(
    conn: &Connection,
    event_id: &str,
) -> CollabRoomResult<()> {
    conn.execute(
        "DELETE FROM deferred_envelopes WHERE event_id = ?1",
        params![event_id],
    )?;
    Ok(())
}

pub(crate) fn record_pending_rotation_conn(
    conn: &Connection,
    old_tag: &str,
    new_tag: &str,
    rotation_seq: u64,
    revoked_device_ids: &[String],
    event_envelope: &SignedRoomEnvelope,
) -> CollabRoomResult<()> {
    let revoked_json = serde_json::to_string(revoked_device_ids)?;
    let event_json = serde_json::to_string(event_envelope)?;
    conn.execute(
        "INSERT OR IGNORE INTO local_rotations (old_tag, new_tag, rotation_seq, revoked, event_json, confirmed)
         VALUES (?1, ?2, ?3, ?4, ?5, 0)",
        params![old_tag, new_tag, rotation_seq as i64, revoked_json, event_json],
    )?;
    Ok(())
}

pub(crate) fn enqueue_pending_broadcast_conn(
    conn: &Connection,
    envelope: &SignedRoomEnvelope,
) -> CollabRoomResult<()> {
    let raw = serde_json::to_string(envelope)?;
    conn.execute(
        "INSERT OR IGNORE INTO pending_broadcasts (event_id, envelope) VALUES (?1, ?2)",
        params![envelope.event_id, raw],
    )?;
    Ok(())
}

/// Atomically revoke all pending invites, un-ACKed key deliveries, and queued/running mention jobs
/// associated with `target_device_id` inside the same removal transaction (P0-R04, P0-R07).
pub(crate) fn revoke_member_state_conn(
    conn: &Connection,
    target_device_id: &str,
    now_secs: i64,
) -> CollabRoomResult<()> {
    conn.execute(
        "UPDATE pending_invites
         SET revoked_at = COALESCE(revoked_at, ?1)
         WHERE consumed_by = ?2 OR target_device_id = ?2",
        params![now_secs, target_device_id],
    )?;
    conn.execute(
        "DELETE FROM pending_key_deliveries WHERE recipient_device_id = ?1",
        params![target_device_id],
    )?;
    // Revoke any queued or running mention jobs triggered by the revoked sender.
    let mut stmt = conn.prepare(
        "SELECT event_id, room_agent_id, payload_json
         FROM mention_jobs
         WHERE status IN ('pending', 'running')",
    )?;
    let candidates: Vec<(String, String, String)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .filter_map(Result::ok)
        .collect();
    drop(stmt);
    for (event_id, room_agent_id, payload_json) in candidates {
        let sender_matches = serde_json::from_str::<serde_json::Value>(&payload_json)
            .ok()
            .and_then(|v| v.get("senderDeviceId").and_then(|s| s.as_str()).map(str::to_string))
            .is_some_and(|sid| sid == target_device_id);
        if sender_matches {
            conn.execute(
                "UPDATE mention_jobs SET status = 'revoked', completed_at = ?1, lease_until = NULL
                 WHERE event_id = ?2 AND room_agent_id = ?3 AND status IN ('pending', 'running')",
                params![now_secs, event_id, room_agent_id],
            )?;
        }
    }
    Ok(())
}

pub(crate) fn revoke_all_room_mentions_conn(
    conn: &Connection,
    now_secs: i64,
) -> CollabRoomResult<()> {
    conn.execute(
        "UPDATE mention_jobs SET status = 'revoked', completed_at = ?1, lease_until = NULL
         WHERE status IN ('pending', 'running')",
        params![now_secs],
    )?;
    Ok(())
}

pub(crate) fn save_pending_join_conn(
    conn: &Connection,
    room_id: &str,
    inviter_device_id: &str,
    join_request: &JoinRequest,
) -> CollabRoomResult<()> {
    let raw = serde_json::to_string(join_request)?;
    conn.execute(
        "INSERT INTO pending_joins (room_id, inviter_device_id, join_request_json, created_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(room_id) DO UPDATE SET
            inviter_device_id = excluded.inviter_device_id,
            join_request_json = excluded.join_request_json,
            created_at = excluded.created_at",
        params![room_id, inviter_device_id, raw, now_unix_secs()],
    )?;
    Ok(())
}

pub(crate) fn clear_pending_join_conn(conn: &Connection, room_id: &str) -> CollabRoomResult<()> {
    conn.execute(
        "DELETE FROM pending_joins WHERE room_id = ?1",
        params![room_id],
    )?;
    Ok(())
}

pub(crate) fn enqueue_key_delivery_conn(
    conn: &Connection,
    recipient_device_id: &str,
    epoch: u64,
    envelope: &KeyEnvelope,
) -> CollabRoomResult<()> {
    let raw = serde_json::to_string(envelope)?;
    let digest = key_envelope_digest(envelope);
    conn.execute(
        "INSERT INTO pending_key_deliveries (recipient_device_id, epoch, key_envelope_json, envelope_digest, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(recipient_device_id, epoch) DO UPDATE SET
            key_envelope_json = excluded.key_envelope_json,
            envelope_digest = excluded.envelope_digest,
            acked_at = NULL",
        params![recipient_device_id, epoch as i64, raw, digest, now_unix_secs()],
    )?;
    Ok(())
}

pub(crate) fn enqueue_mention_job_conn(
    conn: &Connection,
    event_id: &str,
    room_agent_id: &str,
    payload_json: &str,
) -> CollabRoomResult<bool> {
    let affected = conn.execute(
        "INSERT OR IGNORE INTO mention_jobs (event_id, room_agent_id, payload_json, status, created_at)
         VALUES (?1, ?2, ?3, 'pending', ?4)",
        params![event_id, room_agent_id, payload_json, now_unix_secs()],
    )?;
    Ok(affected > 0)
}

pub(crate) fn next_sender_seq_conn(
    conn: &Connection,
    sender_device_id: &str,
) -> CollabRoomResult<u64> {
    let max_seq: Option<i64> = conn
        .query_row(
            "SELECT MAX(sender_seq) FROM events WHERE sender_device_id = ?1",
            params![sender_device_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(max_seq.unwrap_or(0).max(0) as u64 + 1)
}

pub(crate) fn current_heads_conn(
    conn: &Connection,
    limit: usize,
) -> CollabRoomResult<Vec<String>> {
    let mut stmt =
        conn.prepare("SELECT event_id FROM events ORDER BY hlc DESC, event_id DESC LIMIT ?1")?;
    let rows = stmt.query_map(params![limit.max(1) as i64], |r| r.get::<_, String>(0))?;
    let mut heads = Vec::new();
    for row in rows {
        heads.push(row?);
    }
    Ok(heads)
}

/// Insert an event idempotently while distinguishing true duplicate replays from conflicting
/// sequence collisions (P1-04).
pub(crate) fn insert_event_checked_conn(
    conn: &Connection,
    envelope: &SignedRoomEnvelope,
    payload: &RoomEventPayload,
) -> CollabRoomResult<bool> {
    let raw_envelope_json = serde_json::to_string(envelope)?;
    let decrypted_payload_json = serde_json::to_string(payload)?;
    let prev_heads_json = serde_json::to_string(&envelope.prev_heads)?;
    let thread_id = payload
        .data
        .get("threadId")
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let received_at = now_unix_secs();

    // Check existing by event_id OR (sender_device_id, sender_seq).
    let existing: Option<(String, String)> = conn
        .query_row(
            "SELECT event_id, raw_envelope_json FROM events
             WHERE event_id = ?1 OR (sender_device_id = ?2 AND sender_seq = ?3)
             LIMIT 1",
            params![
                envelope.event_id,
                envelope.sender_device_id,
                envelope.sender_seq as i64
            ],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;

    if let Some((prev_id, prev_raw)) = existing {
        if prev_id == envelope.event_id && prev_raw == raw_envelope_json {
            return Ok(false);
        }
        return Err(CollabRoomError::InvalidState(format!(
            "conflicting event for sender '{}' seq {} (existing={}, incoming={})",
            envelope.sender_device_id, envelope.sender_seq, prev_id, envelope.event_id
        )));
    }

    conn.execute(
        "INSERT INTO events (
            event_id, room_id, epoch, sender_device_id, sender_seq, hlc,
            prev_heads_json, raw_envelope_json, decrypted_payload_json,
            kind, thread_id, schema_version, received_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
        params![
            envelope.event_id,
            envelope.room_id,
            envelope.epoch as i64,
            envelope.sender_device_id,
            envelope.sender_seq as i64,
            envelope.hlc,
            prev_heads_json,
            raw_envelope_json,
            decrypted_payload_json,
            payload.kind,
            thread_id,
            payload.schema_version as i64,
            received_at,
        ],
    )?;
    Ok(true)
}

#[allow(clippy::type_complexity)]
fn parse_member_row(
    row: (
        String,
        String,
        String,
        String,
        String,
        i64,
        i64,
        Option<i64>,
        String,
    ),
) -> MemberRecord {
    let (
        device_id,
        principal_id,
        x25519_pub,
        display_name,
        role_json,
        active,
        joined_epoch,
        removed_epoch,
        agents_json,
    ) = row;
    let role: MemberRole = serde_json::from_str(&role_json).unwrap_or(MemberRole::Member);
    let mounted_agents: Vec<MountedAgentInfo> =
        serde_json::from_str(&agents_json).unwrap_or_default();
    MemberRecord {
        device_id,
        principal_id,
        x25519_pub,
        display_name,
        role,
        active: active != 0,
        joined_epoch: joined_epoch.max(1) as u64,
        removed_epoch: removed_epoch.map(|e| e.max(1) as u64),
        mounted_agents,
    }
}

#[allow(clippy::type_complexity)]
fn parse_local_agent_grant_row(
    row: (
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        i64,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
        i64,
    ),
) -> MountedAgentInfo {
    let (
        room_agent_id,
        principal_id,
        assistant_id,
        display_name,
        engine_type,
        role_tags_json,
        access_tier_raw,
        offline_tier_raw,
        priority,
        allow_project,
        role_preset,
        endpoint_slug,
        acp_client_id,
        capabilities_json,
        self_owned_trusted,
    ) = row;
    let role_tags: Vec<String> = serde_json::from_str(&role_tags_json).unwrap_or_default();
    let capabilities: Vec<String> = serde_json::from_str(&capabilities_json).unwrap_or_default();
    MountedAgentInfo {
        room_agent_id,
        principal_id,
        assistant_id,
        display_name,
        engine_type,
        role_tags,
        access_tier: RoomAccessTier::parse(&access_tier_raw).unwrap_or(RoomAccessTier::Observe),
        offline_access_tier: RoomAccessTier::parse(&offline_tier_raw)
            .unwrap_or(RoomAccessTier::Observe),
        status: flint_collab_protocol::AgentStatus::Idle,
        priority: priority.max(0) as u32,
        allow_project_memory_read: allow_project != 0,
        role_preset,
        endpoint_slug,
        acp_client_id,
        capabilities,
        self_owned_trusted: self_owned_trusted != 0,
    }
}

// ============================================================================
// Phase 2 Projections (transactional helpers; all accept &Connection/&Transaction)
// ============================================================================

/// Persist the playbook carried by a `room.meta` event into `room_meta.playbook_json`.
pub(crate) fn project_room_meta_playbook_conn(
    conn: &Connection,
    playbook: Option<&RoomPlaybook>,
) -> CollabRoomResult<()> {
    let playbook_json = playbook.map(serde_json::to_string).transpose()?;
    conn.execute(
        "UPDATE room_meta SET playbook_json = ?1, updated_at = ?2 WHERE id = 1",
        params![playbook_json, now_unix_secs()],
    )?;
    Ok(())
}

/// Atomic `item.op` projection into `room_items`.
/// Stores `notes` as a JSON array of [`RoomItemNote`] so wire responses match the frontend
/// structured array contract while remaining upgrade-compatible with legacy plain-text rows.
pub(crate) fn project_item_op_conn(
    conn: &Connection,
    event_id: &str,
    sender_device_id: &str,
    op: &ItemOpPayload,
) -> CollabRoomResult<()> {
    let now = now_unix_secs();
    let author = get_member_conn(conn, sender_device_id)
        .ok()
        .flatten()
        .map(|m| m.display_name)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| sender_device_id.to_string());
    let existing: Option<(String, String, Option<String>, String, i64)> = conn
        .query_row(
            "SELECT title, status, assignee, notes, updated_at FROM room_items WHERE item_id = ?1",
            params![op.item_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    let Some((title, status, assignee, notes_raw, prev_updated_at)) = existing else {
        let initial_notes: Vec<RoomItemNote> = match &op.note {
            Some(n) if !n.trim().is_empty() => vec![RoomItemNote {
                author,
                body: n.trim().to_string(),
                created_at: now,
            }],
            _ => Vec::new(),
        };
        let notes_json = serde_json::to_string(&initial_notes)?;
        conn.execute(
            "INSERT INTO room_items (item_id, title, status, assignee, notes, created_at, updated_at, last_event_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)",
            params![
                op.item_id,
                op.title.clone().unwrap_or_default(),
                op.status.clone().unwrap_or_else(|| "open".to_string()),
                op.assignee,
                notes_json,
                now,
                event_id,
            ],
        )?;
        return Ok(());
    };
    let title = op.title.clone().unwrap_or(title);
    let status = op.status.clone().unwrap_or(status);
    let assignee = if op.assignee.is_some() {
        op.assignee.clone()
    } else {
        assignee
    };
    let mut notes = parse_item_notes(&notes_raw, prev_updated_at);
    if let Some(n) = &op.note {
        let trimmed = n.trim();
        if !trimmed.is_empty() {
            notes.push(RoomItemNote {
                author,
                body: trimmed.to_string(),
                created_at: now,
            });
        }
    }
    let notes_json = serde_json::to_string(&notes)?;
    conn.execute(
        "UPDATE room_items
         SET title = ?1, status = ?2, assignee = ?3, notes = ?4, updated_at = ?5, last_event_id = ?6
         WHERE item_id = ?7",
        params![title, status, assignee, notes_json, now, event_id, op.item_id],
    )?;
    Ok(())
}

/// Atomic `artifact.ref` projection into `room_artifacts`.
pub(crate) fn project_artifact_ref_conn(
    conn: &Connection,
    event_id: &str,
    sender_device_id: &str,
    art: &ArtifactRefPayload,
) -> CollabRoomResult<()> {
    let paths_json = serde_json::to_string(&art.relative_paths)?;
    conn.execute(
        "INSERT OR IGNORE INTO room_artifacts (
            event_id, thread_id, sender_device_id, sender_agent_id,
            branch, commit_sha, git_remote_ref, diff_stats, summary,
            relative_paths_json, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            event_id,
            art.thread_id,
            sender_device_id,
            art.sender_agent_id,
            art.branch,
            art.commit_sha,
            art.git_remote_ref,
            art.diff_stats,
            art.summary,
            paths_json,
            now_unix_secs(),
        ],
    )?;
    Ok(())
}

/// Atomic `handoff.dispatch` projection into `room_handoffs`.
/// NOTE: the `room_handoffs` projection is keyed by `handoff_id`; the originating `event_id`
/// is carried by the durable `handoff_jobs` row instead of this table.
pub(crate) fn project_handoff_dispatch_conn(
    conn: &Connection,
    _event_id: &str,
    from_device_id: &str,
    d: &HandoffDispatchPayload,
) -> CollabRoomResult<()> {
    let done_json = serde_json::to_string(&d.done_criteria)?;
    let refs_json = serde_json::to_string(&d.artifact_refs)?;
    conn.execute(
        "INSERT OR IGNORE INTO room_handoffs (
            handoff_id, autopilot_run_id, hop_index, from_device_id, target_agent_id,
            objective, expected_action, done_criteria_json, artifact_refs_json, summary,
            status, created_at, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'dispatched', ?11, ?11)",
        params![
            d.handoff_id,
            d.autopilot_run_id,
            d.hop_index as i64,
            from_device_id,
            d.target_agent_id,
            d.objective,
            d.expected_action,
            done_json,
            refs_json,
            d.summary,
            now_unix_secs(),
        ],
    )?;
    Ok(())
}

/// Atomic `handoff.ack` projection updating the target handoff row status.
pub(crate) fn project_handoff_ack_conn(
    conn: &Connection,
    ack: &HandoffAckPayload,
) -> CollabRoomResult<()> {
    let status = match ack.status {
        HandoffAckStatus::Claimed => "claimed",
        HandoffAckStatus::Completed => "completed",
        HandoffAckStatus::Rejected => "rejected",
        HandoffAckStatus::Yielded => "yielded",
    };
    conn.execute(
        "UPDATE room_handoffs SET status = ?1, ack_note = COALESCE(?2, ack_note), updated_at = ?3
         WHERE handoff_id = ?4",
        params![status, ack.note, now_unix_secs(), ack.handoff_id],
    )?;
    Ok(())
}

/// Load the latest Autopilot run row (most recently updated) as the FSM input state.
pub(crate) fn get_autopilot_state_conn(
    conn: &Connection,
) -> CollabRoomResult<Option<RoomAutopilotStateView>> {
    let row = conn
        .query_row(
            "SELECT autopilot_run_id, status, goal, max_handoff_hops, current_hop,
                    stagnation_count, pause_reason, updated_at
             FROM room_autopilot_runs
             ORDER BY updated_at DESC, autopilot_run_id DESC
             LIMIT 1",
            [],
            |r| {
                Ok(RoomAutopilotStateView {
                    autopilot_run_id: r.get(0)?,
                    status: AutopilotRunStatus::parse(&r.get::<_, String>(1)?),
                    goal: r.get(2)?,
                    max_handoff_hops: r.get::<_, i64>(3)?.max(1) as u32,
                    current_hop: r.get::<_, i64>(4)?.max(0) as u32,
                    stagnation_count: r.get::<_, i64>(5)?.max(0) as u32,
                    pause_reason: r.get(6)?,
                    updated_at: r.get(7)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

fn upsert_autopilot_state_conn(
    conn: &Connection,
    state: &AutopilotState,
) -> CollabRoomResult<()> {
    conn.execute(
        "INSERT INTO room_autopilot_runs (
            autopilot_run_id, status, goal, max_handoff_hops, current_hop,
            stagnation_count, pause_reason, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(autopilot_run_id) DO UPDATE SET
            status = excluded.status,
            goal = excluded.goal,
            max_handoff_hops = excluded.max_handoff_hops,
            current_hop = excluded.current_hop,
            stagnation_count = excluded.stagnation_count,
            pause_reason = excluded.pause_reason,
            updated_at = excluded.updated_at",
        params![
            state.autopilot_run_id,
            state.status.as_str(),
            state.goal,
            state.max_handoff_hops as i64,
            state.current_hop as i64,
            state.stagnation_count as i64,
            state.pause_reason,
            now_unix_secs(),
        ],
    )?;
    Ok(())
}

/// Apply one Autopilot FSM event to the latest persisted run atomically and persist the result.
pub(crate) fn apply_autopilot_event_conn(
    conn: &Connection,
    event: &AutopilotEvent,
    fallback_run_id: &str,
) -> CollabRoomResult<AutopilotTransition> {
    let persisted = get_autopilot_state_conn(conn)?;
    let state = match persisted {
        Some(view) => AutopilotState {
            autopilot_run_id: view.autopilot_run_id,
            status: view.status,
            goal: view.goal,
            max_handoff_hops: view.max_handoff_hops,
            current_hop: view.current_hop,
            stagnation_count: view.stagnation_count,
            pause_reason: view.pause_reason,
        },
        None => AutopilotState {
            autopilot_run_id: fallback_run_id.to_string(),
            ..AutopilotState::default()
        },
    };
    let transition = apply_autopilot_event(&state, event);
    let mut next = transition.state.clone();
    if next.autopilot_run_id.trim().is_empty() {
        next.autopilot_run_id = fallback_run_id.to_string();
    }
    if !matches!(
        event,
        AutopilotEvent::HandoffDispatch { .. }
            | AutopilotEvent::ArtifactProgress
            | AutopilotEvent::ItemProgress
            | AutopilotEvent::HumanChatMessage
    ) || next.status != AutopilotRunStatus::Idle
    {
        upsert_autopilot_state_conn(conn, &next)?;
    }
    Ok(AutopilotTransition {
        state: next,
        hop_accepted: transition.hop_accepted,
        breaker_reason: transition.breaker_reason,
    })
}

/// Atomically enqueue a durable `handoff.dispatch` execution job for a locally mounted agent.
pub(crate) fn enqueue_handoff_job_conn(
    conn: &Connection,
    handoff_id: &str,
    event_id: &str,
    room_agent_id: &str,
    payload_json: &str,
) -> CollabRoomResult<bool> {
    let affected = conn.execute(
        "INSERT OR IGNORE INTO handoff_jobs (handoff_id, event_id, room_agent_id, payload_json, status, created_at)
         VALUES (?1, ?2, ?3, ?4, 'pending', ?5)",
        params![handoff_id, event_id, room_agent_id, payload_json, now_unix_secs()],
    )?;
    Ok(affected > 0)
}

pub(crate) fn list_items_conn(conn: &Connection) -> CollabRoomResult<Vec<RoomItemView>> {
    let mut stmt = conn.prepare(
        "SELECT item_id, title, status, assignee, notes, created_at, updated_at, last_event_id
         FROM room_items ORDER BY created_at ASC, item_id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let notes_raw: String = r.get(4)?;
        let updated_at: i64 = r.get(6)?;
        Ok(RoomItemView {
            item_id: r.get(0)?,
            title: r.get(1)?,
            status: r.get(2)?,
            assignee: r.get(3)?,
            notes: parse_item_notes(&notes_raw, updated_at),
            created_at: r.get(5)?,
            updated_at,
            last_event_id: r.get(7)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub(crate) fn list_artifacts_conn(conn: &Connection) -> CollabRoomResult<Vec<RoomArtifactView>> {
    let mut stmt = conn.prepare(
        "SELECT event_id, thread_id, sender_device_id, sender_agent_id, branch, commit_sha,
                git_remote_ref, diff_stats, summary, relative_paths_json, created_at
         FROM room_artifacts ORDER BY created_at ASC, event_id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let paths_raw: String = r.get(9)?;
        Ok(RoomArtifactView {
            event_id: r.get(0)?,
            thread_id: r.get(1)?,
            sender_device_id: r.get(2)?,
            sender_agent_id: r.get(3)?,
            branch: r.get(4)?,
            commit_sha: r.get(5)?,
            git_remote_ref: r.get(6)?,
            diff_stats: r.get(7)?,
            summary: r.get(8)?,
            relative_paths: serde_json::from_str(&paths_raw).unwrap_or_default(),
            created_at: r.get(10)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

pub(crate) fn list_handoffs_conn(conn: &Connection) -> CollabRoomResult<Vec<RoomHandoffView>> {
    let mut stmt = conn.prepare(
        "SELECT handoff_id, autopilot_run_id, hop_index, from_device_id, target_agent_id,
                objective, expected_action, done_criteria_json, artifact_refs_json, summary,
                status, ack_note, created_at, updated_at
         FROM room_handoffs ORDER BY created_at ASC, handoff_id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let done_raw: String = r.get(7)?;
        let refs_raw: String = r.get(8)?;
        Ok(RoomHandoffView {
            handoff_id: r.get(0)?,
            autopilot_run_id: r.get(1)?,
            hop_index: r.get::<_, i64>(2)?.max(0) as u32,
            from_device_id: r.get(3)?,
            target_agent_id: r.get(4)?,
            objective: r.get(5)?,
            expected_action: r.get(6)?,
            done_criteria: serde_json::from_str(&done_raw).unwrap_or_default(),
            artifact_refs: serde_json::from_str(&refs_raw).unwrap_or_default(),
            summary: r.get(9)?,
            status: r.get(10)?,
            ack_note: r.get(11)?,
            created_at: r.get(12)?,
            updated_at: r.get(13)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

/// Tolerant in-place schema migration for existing Phase 1 SQLite ledgers (upgrade compatibility).
fn migrate_schema(conn: &Connection) -> CollabRoomResult<()> {
    let add_col_if_missing = |table: &str, col: &str, ddl_suffix: &str| -> CollabRoomResult<()> {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))?
            .filter_map(Result::ok)
            .collect();
        if !cols.iter().any(|c| c == col) {
            conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {col} {ddl_suffix}"), [])?;
        }
        Ok(())
    };

    add_col_if_missing("mention_jobs", "claim", "TEXT")?;
    add_col_if_missing("mention_jobs", "lease_until", "INTEGER")?;
    add_col_if_missing("room_meta", "relay_generation", "TEXT")?;
    add_col_if_missing("room_meta", "routing_generation", "INTEGER NOT NULL DEFAULT 1")?;
    add_col_if_missing("pending_invites", "invite_secret_b64u", "TEXT NOT NULL DEFAULT ''")?;
    add_col_if_missing("pending_invites", "target_device_id", "TEXT")?;
    add_col_if_missing("pending_invites", "key_delivered_at", "INTEGER")?;
    add_col_if_missing("pending_invites", "admission_epoch", "INTEGER")?;
    add_col_if_missing("pending_invites", "admission_key_envelope_json", "TEXT")?;
    add_col_if_missing("pending_invites", "admission_event_json", "TEXT")?;
    add_col_if_missing("pending_invites", "revoked_at", "INTEGER")?;
    add_col_if_missing("pending_key_deliveries", "envelope_digest", "TEXT NOT NULL DEFAULT ''")?;
    add_col_if_missing("local_rotations", "rotation_seq", "INTEGER NOT NULL DEFAULT 0")?;
    add_col_if_missing("local_agent_grants", "role_preset", "TEXT")?;
    add_col_if_missing("local_agent_grants", "endpoint_slug", "TEXT")?;
    add_col_if_missing("room_meta", "playbook_json", "TEXT")?;
    add_col_if_missing("local_agent_grants", "acp_client_id", "TEXT")?;
    add_col_if_missing(
        "local_agent_grants",
        "capabilities_json",
        "TEXT NOT NULL DEFAULT '[]'",
    )?;
    add_col_if_missing(
        "local_agent_grants",
        "self_owned_trusted",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    Ok(())
}

const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS room_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    room_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    project_slug TEXT,
    current_epoch INTEGER NOT NULL DEFAULT 1,
    routing_key_b64u TEXT NOT NULL,
    routing_generation INTEGER NOT NULL DEFAULT 1,
    relay_urls_json TEXT NOT NULL DEFAULT '[]',
    git_collab_json TEXT,
    playbook_json TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    inviter_device_id TEXT,
    inviter_x25519 TEXT,
    last_spool_seq INTEGER NOT NULL DEFAULT 0,
    relay_generation TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS epoch_keys (
    epoch INTEGER PRIMARY KEY,
    key_b64u TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
    device_id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    x25519_pub TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL DEFAULT '',
    role_json TEXT NOT NULL DEFAULT '"member"',
    active INTEGER NOT NULL DEFAULT 1,
    joined_epoch INTEGER NOT NULL DEFAULT 1,
    removed_epoch INTEGER,
    mounted_agents_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS local_bindings (
 room_agent_id TEXT PRIMARY KEY, root TEXT, revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS local_rotations (
 id INTEGER PRIMARY KEY AUTOINCREMENT, old_tag TEXT NOT NULL, new_tag TEXT UNIQUE NOT NULL,
 rotation_seq INTEGER NOT NULL DEFAULT 0,
 revoked TEXT NOT NULL, event_json TEXT NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pending_broadcasts (
 event_id TEXT PRIMARY KEY, envelope TEXT NOT NULL, job_event TEXT, agent TEXT
);
CREATE TABLE IF NOT EXISTS local_agent_grants (
    room_agent_id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    assistant_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    engine_type TEXT NOT NULL DEFAULT 'standard',
    role_tags_json TEXT NOT NULL DEFAULT '[]',
    access_tier TEXT NOT NULL DEFAULT 'observe',
    offline_access_tier TEXT NOT NULL DEFAULT 'observe',
    priority INTEGER NOT NULL DEFAULT 100,
    allow_project_memory_read INTEGER NOT NULL DEFAULT 0,
    role_preset TEXT,
    endpoint_slug TEXT,
    acp_client_id TEXT,
    capabilities_json TEXT NOT NULL DEFAULT '[]',
    self_owned_trusted INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    sender_device_id TEXT NOT NULL,
    sender_seq INTEGER NOT NULL,
    hlc TEXT NOT NULL,
    prev_heads_json TEXT NOT NULL DEFAULT '[]',
    raw_envelope_json TEXT NOT NULL,
    decrypted_payload_json TEXT NOT NULL,
    kind TEXT NOT NULL,
    thread_id TEXT,
    schema_version INTEGER NOT NULL DEFAULT 1,
    received_at INTEGER NOT NULL,
    UNIQUE(sender_device_id, sender_seq)
);

CREATE INDEX IF NOT EXISTS idx_events_hlc ON events(hlc, event_id);
CREATE INDEX IF NOT EXISTS idx_events_thread ON events(thread_id, hlc);

CREATE TABLE IF NOT EXISTS pending_invites (
    invite_nonce TEXT PRIMARY KEY,
    invite_secret_b64u TEXT NOT NULL DEFAULT '',
    target_device_id TEXT,
    expires_at INTEGER NOT NULL,
    share_history INTEGER NOT NULL DEFAULT 1,
    consumed_by TEXT,
    consumed_at INTEGER,
    key_delivered_at INTEGER,
    admission_epoch INTEGER,
    admission_key_envelope_json TEXT,
    admission_event_json TEXT,
    revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS pending_joins (
    room_id TEXT PRIMARY KEY,
    inviter_device_id TEXT NOT NULL,
    join_request_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_key_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient_device_id TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    key_envelope_json TEXT NOT NULL,
    envelope_digest TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    acked_at INTEGER,
    UNIQUE(recipient_device_id, epoch)
);

CREATE TABLE IF NOT EXISTS deferred_envelopes (
    event_id TEXT PRIMARY KEY,
    epoch INTEGER NOT NULL,
    raw_envelope_json TEXT NOT NULL,
    spool_seq INTEGER,
    received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mention_jobs (
    event_id TEXT NOT NULL,
    room_agent_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    completed_at INTEGER,
    claim TEXT,
    lease_until INTEGER,
    PRIMARY KEY (event_id, room_agent_id)
);

CREATE TABLE IF NOT EXISTS agent_sessions (
    room_agent_id TEXT NOT NULL,
    thread_key TEXT NOT NULL,
    local_session_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (room_agent_id, thread_key)
);

-- Phase 2 projections ---------------------------------------------------

CREATE TABLE IF NOT EXISTS room_items (
    item_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open',
    assignee TEXT,
    notes TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_event_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_room_items_status ON room_items(status, updated_at);

CREATE TABLE IF NOT EXISTS room_artifacts (
    event_id TEXT PRIMARY KEY,
    thread_id TEXT,
    sender_device_id TEXT NOT NULL DEFAULT '',
    sender_agent_id TEXT,
    branch TEXT,
    commit_sha TEXT,
    git_remote_ref TEXT,
    diff_stats TEXT,
    summary TEXT NOT NULL DEFAULT '',
    relative_paths_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_room_artifacts_created ON room_artifacts(created_at);

CREATE TABLE IF NOT EXISTS room_handoffs (
    handoff_id TEXT PRIMARY KEY,
    autopilot_run_id TEXT NOT NULL DEFAULT '',
    hop_index INTEGER NOT NULL DEFAULT 0,
    from_device_id TEXT NOT NULL DEFAULT '',
    target_agent_id TEXT NOT NULL DEFAULT '',
    objective TEXT NOT NULL DEFAULT '',
    expected_action TEXT NOT NULL DEFAULT '',
    done_criteria_json TEXT NOT NULL DEFAULT '[]',
    artifact_refs_json TEXT NOT NULL DEFAULT '[]',
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'dispatched',
    ack_note TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_room_handoffs_run ON room_handoffs(autopilot_run_id, hop_index);

CREATE TABLE IF NOT EXISTS room_autopilot_runs (
    autopilot_run_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'idle',
    goal TEXT NOT NULL DEFAULT '',
    max_handoff_hops INTEGER NOT NULL DEFAULT 6,
    current_hop INTEGER NOT NULL DEFAULT 0,
    stagnation_count INTEGER NOT NULL DEFAULT 0,
    pause_reason TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS handoff_jobs (
    handoff_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    room_agent_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    completed_at INTEGER,
    claim TEXT,
    lease_until INTEGER,
    PRIMARY KEY (handoff_id, room_agent_id)
);
"#;
